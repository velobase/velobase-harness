import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  createWaffoProvider,
  createWaffoSubscriptionProvider,
  formatWaffoAmount,
  normalizeWaffoPem,
  parseWaffoAmountToCents,
  resolveWaffoEnvironment,
  resolveWaffoProductId,
  verifyWaffoWebhookEvent,
  WaffoWebhookError,
  type WaffoClientLike,
} from "./waffo";

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } =
  crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

function signWaffoWebhook(rawBody: string, timestampMs = Date.now()): string {
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${timestampMs}.${rawBody}`);
  const signature = signer.sign(TEST_PRIVATE_KEY, "base64");
  return `t=${timestampMs},v1=${signature}`;
}

function makeWebhookRequest(
  payload: Record<string, unknown>,
  options?: { signature?: string; timestampMs?: number },
): Request {
  const rawBody = JSON.stringify(payload);
  const signature =
    options?.signature ?? signWaffoWebhook(rawBody, options?.timestampMs);
  return new Request("https://example.com/api/webhooks/waffo", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-waffo-signature": signature,
    },
    body: rawBody,
  });
}

function createMockClient() {
  const calls: {
    createSession: Array<Record<string, unknown>>;
    expireSession: Array<{ checkoutSessionId: string }>;
    cancelSubscription: Array<{ orderId: string }>;
    graphql: Array<{ query: string; variables?: Record<string, unknown> }>;
  } = {
    createSession: [],
    expireSession: [],
    cancelSubscription: [],
    graphql: [],
  };

  let graphqlHandler: (params: {
    query: string;
    variables?: Record<string, unknown>;
  }) => Promise<{ data: unknown }> = async () => ({ data: null });

  const client: WaffoClientLike = {
    checkout: {
      async createSession(params) {
        calls.createSession.push(params as unknown as Record<string, unknown>);
        return {
          sessionId: "cs_test_123",
          checkoutUrl: "https://checkout.waffo.ai/store/checkout/cs_test_123",
          expiresAt: "2026-04-11T08:30:00.000Z",
          checkoutVersion: "v2",
        };
      },
      async expireSession(params) {
        calls.expireSession.push(params);
        return {
          checkoutSessionId: params.checkoutSessionId,
          status: "expired",
        };
      },
    },
    orders: {
      async cancelSubscription(params) {
        calls.cancelSubscription.push(params);
        return { orderId: params.orderId, status: "canceling" };
      },
    },
    graphql: {
      async query<T>(params: {
        query: string;
        variables?: Record<string, unknown>;
      }) {
        calls.graphql.push(params);
        return (await graphqlHandler(params)) as { data: T | null };
      },
    },
  };

  return {
    client,
    calls,
    setGraphqlHandler(
      fn: (params: {
        query: string;
        variables?: Record<string, unknown>;
      }) => Promise<{ data: unknown }>,
    ) {
      graphqlHandler = fn;
    },
  };
}

void test("should format minor units into Waffo decimal display strings", () => {
  assert.equal(formatWaffoAmount(2900, "usd"), "29.00");
  assert.equal(formatWaffoAmount(999, "EUR"), "9.99");
  assert.equal(formatWaffoAmount(0, "usd"), "0.00");
  assert.equal(formatWaffoAmount(4500, "jpy"), "4500");
  assert.throws(() => formatWaffoAmount(-100, "usd"));
});

void test("should parse Waffo decimal display strings back to minor units without float drift", () => {
  assert.equal(parseWaffoAmountToCents("19.99", "USD"), 1999);
  assert.equal(parseWaffoAmountToCents("9.9", "USD"), 990);
  assert.equal(parseWaffoAmountToCents("0.00", "USD"), 0);
  assert.equal(parseWaffoAmountToCents("4500", "JPY"), 4500);
  assert.equal(parseWaffoAmountToCents("-5.00", "USD"), undefined);
  assert.equal(parseWaffoAmountToCents("not-a-number", "USD"), undefined);
});

void test("should normalize PEM keys from escaped newlines and base64", () => {
  const escaped = TEST_PUBLIC_KEY.replace(/\n/g, "\\n");
  assert.equal(normalizeWaffoPem(escaped), TEST_PUBLIC_KEY.trim());

  const b64 = Buffer.from(TEST_PUBLIC_KEY, "utf8").toString("base64");
  assert.equal(normalizeWaffoPem(b64), TEST_PUBLIC_KEY.trim());
});

void test("should resolve Waffo product IDs from metadata and non-prod test fallbacks", () => {
  assert.equal(
    resolveWaffoProductId(
      {
        id: "ord_1",
        amount: 1000,
        currency: "usd",
        productSnapshot: { metadata: { waffo: { productId: "PROD_nested" } } },
      },
      false,
      { nodeEnv: "production" },
    ),
    "PROD_nested",
  );

  assert.equal(
    resolveWaffoProductId(
      {
        id: "ord_2",
        amount: 1000,
        currency: "usd",
        productSnapshot: { metadata: { waffoProductId: "PROD_flat" } },
      },
      true,
      { nodeEnv: "production" },
    ),
    "PROD_flat",
  );

  assert.equal(
    resolveWaffoProductId(
      { id: "ord_3", amount: 1000, currency: "usd", productSnapshot: {} },
      false,
      { nodeEnv: "development", testProductId: "PROD_test_oneoff" },
    ),
    "PROD_test_oneoff",
  );

  assert.equal(
    resolveWaffoProductId(
      { id: "ord_4", amount: 1000, currency: "usd", productSnapshot: {} },
      true,
      {
        nodeEnv: "development",
        testSubscriptionProductId: "PROD_test_sub",
      },
    ),
    "PROD_test_sub",
  );

  assert.throws(
    () =>
      resolveWaffoProductId(
        { id: "ord_5", amount: 1000, currency: "usd", productSnapshot: {} },
        false,
        { nodeEnv: "production", testProductId: "PROD_should_not_use" },
      ),
    /Waffo product id is required/,
  );
});

void test("should resolve Waffo environment from explicit config or NODE_ENV", () => {
  assert.equal(
    resolveWaffoEnvironment({ environment: "prod", nodeEnv: "development" }),
    "prod",
  );
  assert.equal(
    resolveWaffoEnvironment({ environment: "test", nodeEnv: "production" }),
    "test",
  );
  assert.equal(resolveWaffoEnvironment({ nodeEnv: "production" }), "prod");
  assert.equal(resolveWaffoEnvironment({ nodeEnv: "development" }), "test");
});

void test("should verify a valid RSA-SHA256 signed Waffo webhook event", () => {
  const payload = {
    id: "PAY_1",
    timestamp: "2026-04-10T08:30:00.000Z",
    eventType: "order.completed",
    eventId: "PAY_1",
    storeId: "STO_abc",
    storeName: "Test Store",
    mode: "test",
    data: { orderId: "ORD_1", paymentId: "PAY_1" },
  };
  const rawBody = JSON.stringify(payload);
  const sig = signWaffoWebhook(rawBody);

  const event = verifyWaffoWebhookEvent(rawBody, sig, {
    environment: "test",
    storeId: "STO_abc",
    webhookPublicKey: TEST_PUBLIC_KEY,
  });
  assert.equal(event.eventType, "order.completed");
  assert.equal(event.eventId, "PAY_1");
});

void test("should reject missing Waffo signature with 400 and tampered body with 401", () => {
  assert.throws(
    () =>
      verifyWaffoWebhookEvent("{}", null, {
        environment: "test",
        webhookPublicKey: TEST_PUBLIC_KEY,
      }),
    (err: unknown) =>
      err instanceof WaffoWebhookError && err.statusCode === 400,
  );

  const rawBody = JSON.stringify({
    eventType: "order.completed",
    mode: "test",
  });
  const sig = signWaffoWebhook(rawBody);
  assert.throws(
    () =>
      verifyWaffoWebhookEvent(`${rawBody} `, sig, {
        environment: "test",
        webhookPublicKey: TEST_PUBLIC_KEY,
      }),
    (err: unknown) =>
      err instanceof WaffoWebhookError && err.statusCode === 401,
  );
});

void test("should reject Waffo environment or storeId mismatches with 403", () => {
  const payload = {
    id: "PAY_1",
    timestamp: "2026-04-10T08:30:00.000Z",
    eventType: "order.completed",
    eventId: "PAY_1",
    storeId: "STO_other",
    storeName: "Test Store",
    mode: "test",
    data: {},
  };
  const rawBody = JSON.stringify(payload);
  const sig = signWaffoWebhook(rawBody);

  assert.throws(
    () =>
      verifyWaffoWebhookEvent(rawBody, sig, {
        environment: "prod",
        webhookPublicKey: TEST_PUBLIC_KEY,
      }),
    (err: unknown) =>
      err instanceof WaffoWebhookError && err.statusCode === 403,
  );

  assert.throws(
    () =>
      verifyWaffoWebhookEvent(rawBody, sig, {
        environment: "test",
        storeId: "STO_expected",
        webhookPublicKey: TEST_PUBLIC_KEY,
      }),
    (err: unknown) =>
      err instanceof WaffoWebhookError && err.statusCode === 403,
  );
});

void test("should create one-time Waffo checkout session and omit non-HTTPS successUrl", async () => {
  const mock = createMockClient();
  const provider = createWaffoProvider({
    getClient: () => mock.client,
    getConfig: () => ({
      environment: "test",
      webhookPublicKey: TEST_PUBLIC_KEY,
      nodeEnv: "development",
    }),
  });

  const result = await provider.createPayment({
    payment: {
      id: "pay_123",
      extra: {
        SuccessURL: "http://localhost:3000/payment/success",
        CancelURL: "http://localhost:3000/pricing",
        buyerEmail: "  Alice@Example.COM ",
        metadata: { source: "pricing-page" },
      },
    },
    order: {
      id: "ord_123",
      amount: 2900,
      currency: "usd",
      productSnapshot: {
        name: "Starter Credits",
        metadata: { waffoProductId: "PROD_credits" },
      },
    },
  });

  assert.equal(
    result.paymentUrl,
    "https://checkout.waffo.ai/store/checkout/cs_test_123",
  );
  assert.equal(result.checkoutSessionId, "cs_test_123");
  assert.equal(mock.calls.createSession.length, 1);

  const sent = mock.calls.createSession[0]!;
  assert.equal(sent.productId, "PROD_credits");
  assert.equal(sent.currency, "USD");
  assert.equal(sent.orderMerchantExternalId, "pay_123");
  assert.equal(sent.buyerEmail, "alice@example.com");
  assert.equal(sent.successUrl, undefined);
  assert.deepEqual(sent.priceSnapshot, {
    amount: "29.00",
    taxCategory: "digital_goods",
  });
  assert.deepEqual(sent.metadata, {
    orderId: "ord_123",
    paymentId: "pay_123",
    isSubscription: "false",
    source: "pricing-page",
  });
});

void test("should include HTTPS successUrl and skip over-64-char buyerEmail on subscription checkout", async () => {
  const mock = createMockClient();
  const provider = createWaffoProvider({
    getClient: () => mock.client,
    getConfig: () => ({
      environment: "prod",
      webhookPublicKey: TEST_PUBLIC_KEY,
      nodeEnv: "production",
    }),
  });

  await provider.createSubscription({
    payment: {
      id: "pay_sub_1",
      extra: {
        SuccessURL: "https://app.example.com/payment/success?orderId=ord_sub",
        buyerEmail: `${"a".repeat(60)}@example.com`,
      },
    },
    order: {
      id: "ord_sub",
      amount: 9900,
      currency: "usd",
      productSnapshot: {
        name: "Pro Plan",
        metadata: {
          waffo: { productId: "PROD_sub", useProductPrice: true },
        },
      },
    },
  });

  const sent = mock.calls.createSession[0]!;
  assert.equal(
    sent.successUrl,
    "https://app.example.com/payment/success?orderId=ord_sub",
  );
  assert.equal(sent.buyerEmail, undefined);
  assert.equal(sent.priceSnapshot, undefined);
});

void test("should confirm payment status via Waffo GraphQL", async () => {
  const mock = createMockClient();
  mock.setGraphqlHandler(async () => ({
    data: {
      payments: [
        {
          id: "PAY_confirmed",
          orderId: "ORD_sub_confirmed",
          status: "succeeded",
          periodNumber: 1,
        },
      ],
    },
  }));

  const provider = createWaffoProvider({
    getClient: () => mock.client,
    getConfig: () => ({
      environment: "test",
      webhookPublicKey: TEST_PUBLIC_KEY,
    }),
  });

  const confirmed = await provider.confirmPayment?.({
    checkoutSessionId: "pay_123",
  });
  assert.deepEqual(confirmed, {
    isPaid: true,
    gatewayTransactionId: "PAY_confirmed",
    gatewaySubscriptionId: "ORD_sub_confirmed",
  });
});

void test("should parse order.completed, subscription lifecycle, renewal, and refund webhooks", async () => {
  const mock = createMockClient();
  const provider = createWaffoProvider({
    getClient: () => mock.client,
    getConfig: () => ({
      environment: "test",
      storeId: "STO_1",
      webhookPublicKey: TEST_PUBLIC_KEY,
    }),
  });

  // 1. One-time order completed
  const orderReq = makeWebhookRequest({
    id: "PAY_oneoff",
    timestamp: "2026-04-10T08:30:00.000Z",
    eventType: "order.completed",
    eventId: "PAY_oneoff",
    storeId: "STO_1",
    storeName: "Test Store",
    mode: "test",
    data: {
      orderId: "ORD_oneoff",
      paymentId: "PAY_oneoff",
      currency: "USD",
      chargedAmount: "29.00",
      orderMetadata: { orderId: "local_ord_1", paymentId: "local_pay_1" },
    },
  });
  const orderRes = await provider.handlePaymentWebhook(orderReq);
  assert.ok(orderRes);
  assert.equal(orderRes.getStatus(), "SUCCEEDED");
  assert.equal(orderRes.getGatewayTransactionId(), "PAY_oneoff");
  assert.equal(orderRes.getAmount(), 2900);
  assert.equal(orderRes.getCurrency(), "usd");

  // 2. Subscription activated
  const activatedReq = makeWebhookRequest({
    id: "ORD_sub_1",
    timestamp: "2026-04-10T08:30:00.000Z",
    eventType: "subscription.activated",
    eventId: "ORD_sub_1",
    storeId: "STO_1",
    storeName: "Test Store",
    mode: "test",
    data: {
      orderId: "ORD_sub_1",
      currency: "USD",
      planPrice: { total: "19.00" },
      periodNumber: 1,
      orderMetadata: {
        orderId: "local_sub_ord",
        paymentId: "local_sub_pay",
        isSubscription: "true",
      },
    },
  });
  const activatedPay = await provider.handlePaymentWebhook(
    activatedReq.clone(),
  );
  assert.ok(activatedPay);
  assert.equal(activatedPay.getGatewaySubscriptionId(), "ORD_sub_1");
  assert.equal(activatedPay.getGatewayTransactionId(), undefined);

  // 3. Subscription renewed (period 2)
  const renewedReq = makeWebhookRequest({
    id: "ORD_sub_1",
    timestamp: "2026-05-10T08:30:00.000Z",
    eventType: "subscription.renewed",
    eventId: "ORD_sub_1-renewed-2026-06-10",
    storeId: "STO_1",
    storeName: "Test Store",
    mode: "test",
    data: {
      orderId: "ORD_sub_1",
      currency: "USD",
      planPrice: { total: "19.00" },
      periodNumber: 2,
      currentPeriodStart: "2026-05-10",
      currentPeriodEnd: "2026-06-10",
    },
  });
  const renewedSub = await provider.handleSubscriptionWebhook(renewedReq);
  assert.ok(renewedSub);
  assert.equal(renewedSub.getStatus(), "SUCCEEDED");
  assert.equal(renewedSub.getGatewaySubscriptionId(), "ORD_sub_1");

  // 4. Subscription canceling -> stays ACTIVE with cancelAtPeriodEnd=true
  const cancelingReq = makeWebhookRequest({
    id: "ORD_sub_1",
    timestamp: "2026-05-15T08:30:00.000Z",
    eventType: "subscription.canceling",
    eventId: "ORD_sub_1-2026-05-15T08:30:00.000Z",
    storeId: "STO_1",
    storeName: "Test Store",
    mode: "test",
    data: {
      orderId: "ORD_sub_1",
      currentPeriodEnd: "2026-06-10",
      canceledAt: "2026-05-15T08:30:00.000Z",
    },
  });
  const cancelingSub = await provider.handleSubscriptionWebhook(cancelingReq);
  assert.ok(cancelingSub);
  assert.equal(cancelingSub.getStatus(), "SUCCEEDED");
  assert.equal(cancelingSub.getNormalizedData().cancelAtPeriodEnd, true);

  // 5. Subscription canceled -> EXPIRED (mapped to CANCELED)
  const canceledReq = makeWebhookRequest({
    id: "ORD_sub_1",
    timestamp: "2026-06-10T00:00:00.000Z",
    eventType: "subscription.canceled",
    eventId: "ORD_sub_1",
    storeId: "STO_1",
    storeName: "Test Store",
    mode: "test",
    data: {
      orderId: "ORD_sub_1",
      currentPeriodEnd: "2026-06-10",
    },
  });
  const canceledSub = await provider.handleSubscriptionWebhook(canceledReq);
  assert.ok(canceledSub);
  assert.equal(canceledSub.getStatus(), "EXPIRED");

  // 6. Refund succeeded
  const refundReq = makeWebhookRequest({
    id: "REF_1",
    timestamp: "2026-04-12T08:30:00.000Z",
    eventType: "refund.succeeded",
    eventId: "REF_1",
    storeId: "STO_1",
    storeName: "Test Store",
    mode: "test",
    data: {
      orderId: "ORD_oneoff",
      paymentId: "PAY_oneoff",
      currency: "USD",
      refundedAmount: "29.00",
    },
  });
  const refundRes = await provider.handlePaymentWebhook(refundReq);
  assert.ok(refundRes);
  assert.equal(refundRes.getStatus(), "REFUNDED");
  assert.equal(refundRes.getGatewayTransactionId(), "PAY_oneoff");
});

void test("should query and cancel subscriptions through Waffo subscription adapter", async () => {
  const mock = createMockClient();
  mock.setGraphqlHandler(async () => ({
    data: {
      subscriptionOrder: {
        id: "ORD_sub_99",
        status: "active",
        currentPeriodStart: "2026-04-10",
        currentPeriodEnd: "2026-05-10",
        canceledAt: null,
      },
    },
  }));

  const adapter = createWaffoSubscriptionProvider({
    getClient: () => mock.client,
  });
  const state = await adapter.cancelSubscription("ORD_sub_99", true);
  assert.equal(mock.calls.cancelSubscription.length, 1);
  assert.equal(state.status, "ACTIVE");
  assert.equal(state.cancelAtPeriodEnd, true);
});
