# AI chat execution module (`@velobase/ai-chat`)

`@velobase/ai-chat` executes durable agent conversations using `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-schema`, `@earendil-works/chord`, PostgreSQL (`pg`), and Zod.

It provides:

- `PostgresStorage` / `openPostgresStorage(pool, options)`: a conformant PostgreSQL `Storage` implementation for `@earendil-works/pi-durable` storing conversations, entries, tasks, submissions, and documents in the dedicated `pi_durable` schema.
- `runDurableChat(options)`: executes a conversation turn through Pi Durable's `Harness` over a `Storage` backend, projecting streaming partial generations (`pi.live`), tool calls, and tool results into host `UIMessage` parts.
- `ToolRegistry`, `defineChatTool` (`tool`), and `filterUnsupportedToolCalls`: browser-safe tool and UI message helpers in `@velobase/ai-chat/tools`.

`@velobase/ai-chat-openrouter` constructs an explicit Pi AI OpenRouter model adapter; another host can supply another Pi AI provider implementation.

`runDurableChat` requires an explicitly constructed model adapter and storage backend and has no string fallback to a global gateway.

Include `aiChatFeature.id` in deployment membership, expose selected model configuration readiness and check the persisted Admin switch before admitting a turn.

Use `ToolRegistry` per host composition. Explicitly register tool groups, then call `prepare(selectedGroupNames, authenticatedContext)`. Missing groups are omitted; duplicate tool/group names are rejected rather than silently replacing an executor.

`filterUnsupportedToolCalls` handles both static and dynamic tool parts when a selected agent has different tools. Keep tool authorization and durable side-effect identity in the selected business tool implementation.

Default library limits are 10 steps and 4096 output tokens. The Harness Worker enforces a cumulative 12-step run budget with 4096 output tokens per step.

## Recovery and ownership

Use Node 22.13+; Pi Durable uses runtime APIs unavailable in Node 20. CI and container images use Node 22.

- The host step gate is enforced at provider dispatch, including retries. `maxOutputTokens` is forwarded as the provider's `maxTokens`.
- Interrupted model attempts can retry twice using Pi's durable retry state. A retry may incur another provider charge; it does not make model requests exactly-once.
- History import commits atomically. On reopen, a missing request admission resubmits the current user input with its original request ID.
- Host-confirmed tool outcomes repair an interrupted Pi tool result before the next generation. Tool ID, name and arguments must agree. Unsafe tools without a confirmed result remain unknown and are not replayed.
- Multi-worker hosts must provide `PostgresStorageOptions.fence`. It runs inside the transaction for opening session metadata and every commit. Lock and validate the authoritative execution row there, including epoch, running status and lease expiry. The lock must remain held through commit; a preflight check alone is insufficient. A session must have one active owner per epoch.

Run `pnpm test:chat` from the repository root. Set `DATABASE_URL` to an isolated test PostgreSQL database to include storage conformance, SIGKILL recovery and two-worker takeover tests. CI supplies this database.

## Existing application binding

The Harness [chat executor](../../src/server/ai-chat/executor.ts) selects its model through the OpenRouter Pi adapter, opens `PostgresStorage` over the shared `pg` pool (`src/server/ai-chat/database.ts`), runs in the Worker, checkpoints interaction parts, records usage and uses the execution lease's abort signal.

Its [tool composition](../../src/server/api/tools/index.ts) selects document and image tools.

Agent enrollment, ownership, guest policy, attachments, history, billing and response persistence remain explicit host responsibilities.

Packages are workspace sources, not published npm releases.
