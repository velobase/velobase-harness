import { reconcileTools } from "./tool-projection";
import { openPostgresStorage, runDurableChat } from "@velobase/ai-chat";
import { createOpenRouterChatModel } from "@velobase/ai-chat-openrouter";
import { db } from "@/server/db";
import { env } from "@/env";
import { isFeatureEnabled } from "@/server/features/state";
import {
  AgentExecutionError,
  AgentExecutionSuspended,
  registerAgentExecutor,
  type AgentExecutor,
} from "@/server/agents/registry";
import { json } from "@/server/agents/service";
import { durableTools } from "@/server/agents/tools";
import { calculateChatCost } from "@/server/billing/config/token-pricing";
import { settleDeduction } from "@/server/billing/services/post-consume";
import type { ChatUIMessage } from "@/types/ai-chat/message";
import { getChatPool } from "./database";
import { chatRunInputSchema } from "./input";
import { interactionPath } from "./history";
import { buildAIProjection } from "./services/projection.service";
import {
  prepareTools,
  filterMessagesForAgent,
} from "./services/tool-preparation.service";

const MAX_STEPS = 12;
const MAX_RUN_AGE = 24 * 60 * 60 * 1000;

const executor: AgentExecutor = {
  async authorize(run) {
    const input = chatRunInputSchema.parse(run.input);
    if (
      await db.agentToolOperation.count({
        where: {
          status: "UNKNOWN",
          runId: { not: run.id },
          run: { serialKey: run.serialKey },
        },
      })
    )
      throw new AgentExecutionError("TOOL_OUTCOME_UNKNOWN");
    if (Date.now() - run.createdAt.getTime() > MAX_RUN_AGE)
      throw new AgentExecutionError("EXECUTION_EXPIRED");
    if (!(await isFeatureEnabled("ai-chat")))
      throw new AgentExecutionSuspended("FEATURE_DISABLED");
    const conversation = await db.conversation.findUnique({
      where: { id: input.conversationId },
    });
    if (
      !conversation ||
      (input.userId
        ? conversation.userId !== input.userId
        : !input.guestOwnerHash ||
          conversation.guestOwnerHash !== input.guestOwnerHash)
    )
      throw new AgentExecutionError("AUTHORITY_REVOKED");
    if (conversation.projectId !== (input.projectId ?? null))
      throw new AgentExecutionError("AUTHORITY_REVOKED");
    if (input.userId) {
      const user = await db.user.findUnique({
        where: { id: input.userId },
        select: { isBlocked: true },
      });
      const installation = await db.userAgent.findFirst({
        where: {
          id: input.userAgentId,
          userId: input.userId,
          agentId: input.agent.id,
          enabled: true,
          agent: { enabled: true },
        },
        include: { agent: true },
      });
      if (
        !user ||
        user.isBlocked ||
        !installation ||
        input.agent.tools.some(
          (tool) => !installation.agent.tools.includes(tool),
        )
      )
        throw new AgentExecutionError("AUTHORITY_REVOKED");
      if (
        input.projectId &&
        !(await db.project.count({
          where: { id: input.projectId, userId: input.userId },
        }))
      )
        throw new AgentExecutionError("AUTHORITY_REVOKED");
    } else if (
      !(await db.agent.count({
        where: { id: input.agent.id, enabled: true, isSystem: true },
      }))
    ) {
      throw new AgentExecutionError("AUTHORITY_REVOKED");
    }
  },
  async execute(context) {
    const input = chatRunInputSchema.parse(context.run.input);
    const rows = await db.interaction.findMany({
      where: { conversationId: input.conversationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 1000,
    });
    const path = interactionPath(rows, input.assistantMessageId);
    const tools = prepareTools(input.userId ? input.agent.tools : [], {
      userId: input.userId,
      conversationId: input.conversationId,
      projectId: input.projectId,
    });
    const durable = durableTools(context, tools);
    let messages = filterMessagesForAgent(
      buildAIProjection(path),
      tools,
      input.conversationId,
    );
    let latest = messages.at(-1)!;
    const save = async (message: ChatUIMessage) => {
      latest = await reconcileTools(context.run.id, message);
      await context.commit((tx) =>
        tx.interaction.update({
          where: { id: input.assistantMessageId },
          data: { parts: json(latest.parts) },
        }),
      );
    };
    const ensureToolsSettled = async () => {
      if (durable.suspended) throw durable.suspended;
      if (
        await db.agentToolOperation.count({
          where: { runId: context.run.id, status: "UNKNOWN" },
        })
      )
        throw new AgentExecutionError("TOOL_OUTCOME_UNKNOWN");
      if (
        await db.agentToolOperation.count({
          where: {
            runId: context.run.id,
            status: { in: ["PREPARED", "RUNNING"] },
          },
        })
      )
        throw new AgentExecutionError("TOOL_FAILED");
    };
    try {
      await durable.restore(messages);
      await save(latest);
      await ensureToolsSettled();
      messages = [...messages.slice(0, -1), latest];
      const priorMessages = messages
        .slice(0, -1)
        .filter((message) => message.parts.length > 0);
      const storage = await openPostgresStorage(getChatPool(), {
        sessionId: `chat:${input.conversationId}:${context.run.id}`,
        fence: async (client) => {
          const locked = await client.query(
            `SELECT id FROM public.agent_runs
             WHERE id = $1 AND epoch = $2 AND status = 'RUNNING'
               AND lease_until > clock_timestamp() FOR UPDATE`,
            [context.run.id, context.run.epoch],
          );
          if (!locked.rowCount) throw new AgentExecutionError("LEASE_LOST");
        },
      });
      let steps = context.run.steps;
      const result = await runDurableChat<ChatUIMessage>({
        model: createOpenRouterChatModel({
          apiKey: env.OPENROUTER_API_KEY ?? "",
          model: input.agent.model,
        }),
        storage,
        messages: [...priorMessages, latest],
        tools: durable.tools,
        toolPolicies: durable.policies,
        system: input.agent.instructions,
        requestId: context.run.id,
        assistantMessageId: input.assistantMessageId,
        maxSteps: MAX_STEPS,
        maxOutputTokens: 4096,
        abortSignal: context.signal,
        onStepStart: async () => {
          await context.check();
          await ensureToolsSettled();
          if (steps >= MAX_STEPS) throw new AgentExecutionError("STEP_LIMIT");
          await context.commit((tx) =>
            tx.agentRun.update({
              where: { id: context.run.id },
              data: { steps: { increment: 1 } },
            }),
          );
          steps++;
        },
        onStepFinish: async ({ usage }) => {
          await context.commit((tx) =>
            tx.agentRun.update({
              where: { id: context.run.id },
              data: {
                inputTokens: { increment: usage.inputTokens ?? 0 },
                outputTokens: { increment: usage.outputTokens ?? 0 },
              },
            }),
          );
        },
        onProgress: async (message) => {
          await save(message);
        },
      });
      await save(result.message);
      await ensureToolsSettled();
      if (result.finishReason !== "stop")
        throw new AgentExecutionError(
          result.finishReason === "length"
            ? "OUTPUT_LIMIT"
            : "INCOMPLETE_RESPONSE",
        );
    } catch (error) {
      // Provider errors may wrap the callback exception. Preserve stable recovery decisions.
      await context.check();
      await save(latest);
      await ensureToolsSettled();
      throw error;
    }
  },
  async settle(run) {
    const input = chatRunInputSchema.parse(run.input);
    if (
      !input.billable ||
      !input.userId ||
      !(run.inputTokens + run.outputTokens)
    )
      return;
    await settleDeduction({
      userId: input.userId,
      amount: calculateChatCost(
        input.agent.model,
        run.inputTokens,
        run.outputTokens,
      ),
      businessId: `chat_${run.id}`,
      businessType: "TOKEN_USAGE",
      description: `AI Chat - ${input.agent.model}`,
    });
  },
};

export function registerChatExecutor() {
  registerAgentExecutor("chat", executor);
}
