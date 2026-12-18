import assert from "node:assert/strict";
import test from "node:test";
import type { WebhookEvent } from "@waffo/pancake-ts";

import { WebhookFulfillmentError } from "./handle-webhooks";
import { WaffoWebhookError, type WaffoWebhookData } from "../providers/waffo";
import {
  createWaffoWebhookPostHandler,
  type WaffoWebhookDeps,
} from "./waffo-webhook";

function sampleEvent(
  overrides?: Partial<WebhookEvent<WaffoWebhookData>>,
): WebhookEvent<WaffoWebhookData> {
  return {
    id: "PAY_123",
    timestamp: "2026-04-10T08:30:00.000Z",
    eventType: "order.completed",
    eventId: "PAY_123",
    storeId: "STO_123",
    storeName: "Test Store",
    mode: "test",
    data: {
      orderId: "ORD_123",
      paymentId: "PAY_123",
      currency: "USD",
      chargedAmount: "29.00",
    },
    ...overrides,
  };
}

function makeDeps(overrides?: Partial<WaffoWebhookDeps>) {
  const calls = {
    init: 0,
    handlePayment: 0,
    handleSubscription: 0,
    updates: [] as Array<{ id: string; status: string; error?: string }>,
  };

  const deps: WaffoWebhookDeps = {
    isEnabled: () => true,
    initProviders: () => {
      calls.init += 1;
    },
    verifyEvent: () => sampleEvent(),
    findLog: async () => null,
    upsertLog: async () => ({ id: "log_1" }),
    updateLog: async (id, data) => {
      calls.updates.push({ id, status: data.status, error: data.error });
    },
    handlePayment: async () => {
      calls.handlePayment += 1;
      return { status: "SUCCEEDED" };
    },
    handleSubscription: async () => {
      calls.handleSubscription += 1;
      return { status: "ignored" };
    },
    ...overrides,
  };

  return { deps, calls };
}

void test("POST /api/webhooks/waffo returns 404 when Waffo module is disabled", async () => {
  const { deps } = makeDeps({ isEnabled: () => false });
  const post = createWaffoWebhookPostHandler(deps);

  const res = await post(
    new Request("https://example.com/api/webhooks/waffo", {
      method: "POST",
      body: "{}",
    }),
  );
  assert.equal(res.status, 404);
});

void test("POST /api/webhooks/waffo returns 400 when x-waffo-signature header is missing", async () => {
  const { deps } = makeDeps();
  const post = createWaffoWebhookPostHandler(deps);

  const res = await post(
    new Request("https://example.com/api/webhooks/waffo", {
      method: "POST",
      body: "{}",
    }),
  );
  assert.equal(res.status, 400);
});

void test("POST /api/webhooks/waffo returns 401 on invalid signature and 403 on store/mode mismatch", async () => {
  const invalid = makeDeps({
    verifyEvent: () => {
      throw new WaffoWebhookError(401, "Invalid signature");
    },
  });
  const res401 = await createWaffoWebhookPostHandler(invalid.deps)(
    new Request("https://example.com/api/webhooks/waffo", {
      method: "POST",
      headers: { "x-waffo-signature": "t=1,v1=bad" },
      body: "{}",
    }),
  );
  assert.equal(res401.status, 401);

  const wrongStore = makeDeps({
    verifyEvent: () => {
      throw new WaffoWebhookError(403, "Store mismatch");
    },
  });
  const res403 = await createWaffoWebhookPostHandler(wrongStore.deps)(
    new Request("https://example.com/api/webhooks/waffo", {
      method: "POST",
      headers: { "x-waffo-signature": "t=1,v1=ok" },
      body: "{}",
    }),
  );
  assert.equal(res403.status, 403);
});

void test("POST /api/webhooks/waffo deduplicates already-processed webhook events without double fulfillment", async () => {
  const { deps, calls } = makeDeps({
    findLog: async () => ({ id: "log_existing", status: "PROCESSED" }),
  });
  const post = createWaffoWebhookPostHandler(deps);

  const res = await post(
    new Request("https://example.com/api/webhooks/waffo", {
      method: "POST",
      headers: { "x-waffo-signature": "t=1,v1=ok" },
      body: JSON.stringify(sampleEvent()),
    }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; deduplicated?: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.deduplicated, true);
  assert.equal(calls.handlePayment, 0);
  assert.equal(calls.handleSubscription, 0);
});

void test("POST /api/webhooks/waffo processes valid events and marks log PROCESSED", async () => {
  const { deps, calls } = makeDeps();
  const post = createWaffoWebhookPostHandler(deps);

  const res = await post(
    new Request("https://example.com/api/webhooks/waffo", {
      method: "POST",
      headers: { "x-waffo-signature": "t=1,v1=ok" },
      body: JSON.stringify(sampleEvent()),
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(calls.handlePayment, 1);
  assert.equal(calls.handleSubscription, 1);
  assert.deepEqual(calls.updates, [
    { id: "log_1", status: "PROCESSED", error: undefined },
  ]);
});

void test("POST /api/webhooks/waffo returns 500 on WebhookFulfillmentError so Waffo retries", async () => {
  const { deps, calls } = makeDeps({
    handlePayment: async () => {
      throw new WebhookFulfillmentError(new Error("DB connection lost"));
    },
  });
  const post = createWaffoWebhookPostHandler(deps);

  const res = await post(
    new Request("https://example.com/api/webhooks/waffo", {
      method: "POST",
      headers: { "x-waffo-signature": "t=1,v1=ok" },
      body: JSON.stringify(sampleEvent()),
    }),
  );
  assert.equal(res.status, 500);
  assert.equal(calls.updates[0]?.status, "FAILED");
});
