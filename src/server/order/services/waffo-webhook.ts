import type { Prisma } from "@prisma/client";
import type { WebhookEvent } from "@waffo/pancake-ts";

import { MODULES } from "@/config/modules";
import { db } from "@/server/db";
import {
  handlePaymentWebhook,
  handleSubscriptionWebhook,
  WebhookFulfillmentError,
} from "@/server/order/services/handle-webhooks";
import { initOrderProviders } from "@/server/order/services/init-providers";
import {
  verifyWaffoWebhookEvent,
  WaffoWebhookError,
  type WaffoWebhookData,
} from "@/server/order/providers/waffo";

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function isIgnoredWebhookResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    (value as { status?: unknown }).status === "ignored"
  );
}

export interface WaffoWebhookDeps {
  isEnabled(): boolean;
  initProviders(): void;
  verifyEvent(
    rawBody: string,
    signature: string | null,
  ): WebhookEvent<WaffoWebhookData>;
  findLog(eventId: string): Promise<{ id: string; status: string } | null>;
  upsertLog(params: {
    eventId: string;
    eventType: string;
    payload: Prisma.JsonObject;
  }): Promise<{ id: string }>;
  updateLog(
    id: string,
    data: { status: string; processedAt: Date; error?: string },
  ): Promise<unknown>;
  handlePayment(req: Request): Promise<unknown>;
  handleSubscription(req: Request): Promise<unknown>;
}

const defaultDeps: WaffoWebhookDeps = {
  isEnabled: () => MODULES.integrations.payment.waffo.enabled,
  initProviders: () => initOrderProviders(),
  verifyEvent: (rawBody, signature) =>
    verifyWaffoWebhookEvent(rawBody, signature),
  findLog: (eventId) =>
    db.paymentWebhookLog.findUnique({
      where: { gateway_eventId: { gateway: "WAFFO", eventId } },
      select: { id: true, status: true },
    }),
  upsertLog: ({ eventId, eventType, payload }) =>
    db.paymentWebhookLog.upsert({
      where: { gateway_eventId: { gateway: "WAFFO", eventId } },
      create: {
        gateway: "WAFFO",
        eventId,
        eventType,
        status: "RECEIVED",
        payload,
      },
      update: {
        status: "RECEIVED",
      },
      select: { id: true },
    }),
  updateLog: (id, data) =>
    db.paymentWebhookLog.update({
      where: { id },
      data,
    }),
  handlePayment: (req) => handlePaymentWebhook("WAFFO", req),
  handleSubscription: (req) => handleSubscriptionWebhook("WAFFO", req),
};

export function createWaffoWebhookPostHandler(
  deps: WaffoWebhookDeps = defaultDeps,
) {
  return async function POST(req: Request): Promise<Response> {
    if (!deps.isEnabled()) {
      return new Response(null, { status: 404 });
    }

    deps.initProviders();

    const rawBody = await req.clone().text();
    const signature = req.headers.get("x-waffo-signature");

    if (!signature) {
      return jsonResponse(
        { ok: false, error: "Missing x-waffo-signature" },
        400,
      );
    }

    let event: WebhookEvent<WaffoWebhookData>;
    try {
      event = deps.verifyEvent(rawBody, signature);
    } catch (err) {
      if (err instanceof WaffoWebhookError) {
        return jsonResponse({ ok: false, error: err.message }, err.statusCode);
      }
      return jsonResponse(
        { ok: false, error: "Invalid Waffo webhook signature" },
        401,
      );
    }

    const eventType = event.eventType || "unknown";
    const businessEventId = event.eventId || event.id || "unknown";
    const dedupeEventId = `${eventType}:${businessEventId}`;

    let logId: string | null = null;
    try {
      const existing = await deps.findLog(dedupeEventId);
      if (existing?.status === "PROCESSED") {
        return Response.json({
          ok: true,
          deduplicated: true,
          eventId: dedupeEventId,
        });
      }

      const log = await deps.upsertLog({
        eventId: dedupeEventId,
        eventType,
        payload: JSON.parse(JSON.stringify(event)) as Prisma.JsonObject,
      });
      logId = log.id;
    } catch {
      return jsonResponse(
        { ok: false, error: "Failed to persist Waffo webhook event" },
        500,
      );
    }

    try {
      const paymentResult = await deps.handlePayment(req.clone());
      const subscriptionResult = await deps.handleSubscription(req);

      if (logId) {
        const isIgnored =
          isIgnoredWebhookResult(paymentResult) &&
          isIgnoredWebhookResult(subscriptionResult);
        await deps.updateLog(logId, {
          status: isIgnored ? "IGNORED" : "PROCESSED",
          processedAt: new Date(),
        });
      }

      return Response.json({
        ok: true,
        payment: paymentResult,
        subscription: subscriptionResult,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";

      if (logId) {
        await deps
          .updateLog(logId, {
            status: "FAILED",
            error: message,
            processedAt: new Date(),
          })
          .catch(() => null);
      }

      if (err instanceof WebhookFulfillmentError) {
        return jsonResponse({ ok: false, error: message }, 500);
      }

      return jsonResponse({ ok: false, error: message }, 400);
    }
  };
}
