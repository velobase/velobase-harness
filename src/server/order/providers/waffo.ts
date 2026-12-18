import {
  TaxCategory,
  WaffoPancake,
  verifyWebhook,
  type CreateCheckoutSessionParams,
  type WebhookEvent,
} from "@waffo/pancake-ts";
import {
  providerStateSchema,
  type ProviderSubscriptionState,
  type SubscriptionProvider,
} from "@velobase/subscriptions";

import { env } from "@/server/shared/env";
import {
  BaseWebhookResult,
  type PaymentProvider,
  type ProviderOrder,
  type ProviderPayment,
} from "./types";

type JsonRecord = Record<string, unknown>;

export type WaffoEnvironment = "test" | "prod";

export interface WaffoWebhookData {
  orderId?: string;
  orderStatus?: string;
  buyerEmail?: string;
  currency?: string;
  chargedAmount?: string;
  refundedAmount?: string;
  amount?: string;
  listPrice?: { total?: string };
  planPrice?: { total?: string };
  orderMetadata?: Record<string, unknown>;
  orderMerchantExternalId?: string;
  paymentId?: string;
  paymentStatus?: string;
  paymentTimestamp?: string;
  periodNumber?: number | null;
  billingPeriod?: string;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  canceledAt?: string;
  refundStatus?: string;
  refundCreatedAt?: string;
  [key: string]: unknown;
}

export class WaffoWebhookError extends Error {
  constructor(
    public readonly statusCode: 400 | 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = "WaffoWebhookError";
  }
}

export interface WaffoRuntimeConfig {
  merchantId?: string;
  privateKey?: string;
  storeId?: string;
  environment?: WaffoEnvironment;
  webhookPublicKey?: string;
  testProductId?: string;
  testSubscriptionProductId?: string;
  nodeEnv?: string;
}

export interface WaffoClientLike {
  checkout: {
    createSession(params: CreateCheckoutSessionParams): Promise<{
      sessionId: string;
      checkoutUrl: string;
      expiresAt: string;
      checkoutVersion?: "v1" | "v2";
    }>;
    expireSession(params: {
      checkoutSessionId: string;
    }): Promise<{ checkoutSessionId: string; status: string }>;
  };
  orders: {
    cancelSubscription(params: {
      orderId: string;
    }): Promise<{ orderId: string; status: string }>;
  };
  graphql: {
    query<T = unknown>(params: {
      query: string;
      variables?: Record<string, unknown>;
    }): Promise<{ data: T | null; errors?: Array<{ message: string }> }>;
  };
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

const VALID_TAX_CATEGORIES = new Set<string>(Object.values(TaxCategory));

function readDefaultConfig(): WaffoRuntimeConfig {
  return {
    merchantId: env.WAFFO_MERCHANT_ID,
    privateKey: env.WAFFO_PRIVATE_KEY,
    storeId: env.WAFFO_STORE_ID,
    environment: env.WAFFO_ENVIRONMENT,
    webhookPublicKey: env.WAFFO_WEBHOOK_PUBLIC_KEY,
    testProductId: env.WAFFO_TEST_PRODUCT_ID,
    testSubscriptionProductId: env.WAFFO_TEST_SUBSCRIPTION_PRODUCT_ID,
    nodeEnv: env.NODE_ENV,
  };
}

export function normalizeWaffoPem(rawKey: string): string {
  const trimmed = rawKey.trim();
  const withNewlines = (
    trimmed.includes("\\n") ? trimmed.replace(/\\n/g, "\n") : trimmed
  ).trim();

  if (withNewlines.includes("-----BEGIN ")) {
    return withNewlines;
  }

  try {
    const decoded = Buffer.from(withNewlines, "base64").toString("utf8").trim();
    if (decoded.includes("-----BEGIN ")) {
      return decoded;
    }
  } catch {
    // Fall through and let the SDK handle raw key formats.
  }

  return withNewlines;
}

export function resolveWaffoEnvironment(
  config: Pick<
    WaffoRuntimeConfig,
    "environment" | "nodeEnv"
  > = readDefaultConfig(),
): WaffoEnvironment {
  if (config.environment === "test" || config.environment === "prod") {
    return config.environment;
  }
  return config.nodeEnv === "production" ? "prod" : "test";
}

export function formatWaffoAmount(
  amountMinorUnits: number,
  currency: string,
): string {
  if (!Number.isFinite(amountMinorUnits) || amountMinorUnits < 0) {
    throw new Error(`Invalid Waffo amount: ${String(amountMinorUnits)}`);
  }
  const upperCurrency = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upperCurrency)) {
    return String(Math.round(amountMinorUnits));
  }
  return (amountMinorUnits / 100).toFixed(2);
}

export function parseWaffoAmountToCents(
  displayAmount: unknown,
  currency: unknown,
): number | undefined {
  if (typeof displayAmount !== "string") return undefined;
  const trimmed = displayAmount.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;

  const upperCurrency =
    typeof currency === "string" ? currency.trim().toUpperCase() : "USD";
  const [wholePart = "0", fracPart = ""] = trimmed.split(".");
  const whole = Number.parseInt(wholePart, 10);
  if (!Number.isSafeInteger(whole)) return undefined;

  if (ZERO_DECIMAL_CURRENCIES.has(upperCurrency)) {
    return whole;
  }

  const paddedFrac = `${fracPart}00`.slice(0, 2);
  const cents = whole * 100 + Number.parseInt(paddedFrac, 10);
  return Number.isSafeInteger(cents) ? cents : undefined;
}

export function resolveWaffoProductId(
  order: ProviderOrder,
  isSubscription: boolean,
  config: Pick<
    WaffoRuntimeConfig,
    "nodeEnv" | "testProductId" | "testSubscriptionProductId"
  > = readDefaultConfig(),
): string {
  const metadata = order.productSnapshot?.metadata;
  const meta =
    metadata && typeof metadata === "object" ? (metadata as JsonRecord) : {};
  const nested =
    meta.waffo && typeof meta.waffo === "object"
      ? (meta.waffo as JsonRecord)
      : {};
  const candidate =
    nested.productId ??
    nested.product_id ??
    meta.waffoProductId ??
    meta.waffo_product_id;

  if (typeof candidate === "string" && candidate.trim().length > 0) {
    return candidate.trim();
  }

  if (config.nodeEnv !== "production") {
    const fallback = isSubscription
      ? config.testSubscriptionProductId
      : config.testProductId;
    if (fallback && fallback.trim().length > 0) {
      return fallback.trim();
    }
  }

  throw new Error(
    "Waffo product id is required in product metadata (waffoProductId or waffo.productId)",
  );
}

function resolveWaffoTaxCategory(
  order: ProviderOrder,
  isSubscription: boolean,
): TaxCategory {
  const metadata = order.productSnapshot?.metadata;
  const meta =
    metadata && typeof metadata === "object" ? (metadata as JsonRecord) : {};
  const nested =
    meta.waffo && typeof meta.waffo === "object"
      ? (meta.waffo as JsonRecord)
      : {};
  const candidate =
    nested.taxCategory ??
    nested.tax_category ??
    meta.waffoTaxCategory ??
    meta.waffo_tax_category;

  if (typeof candidate === "string" && VALID_TAX_CATEGORIES.has(candidate)) {
    return candidate as TaxCategory;
  }

  return isSubscription ? TaxCategory.SaaS : TaxCategory.DigitalGoods;
}

function shouldUseProductPrice(order: ProviderOrder): boolean {
  const metadata = order.productSnapshot?.metadata;
  const meta =
    metadata && typeof metadata === "object" ? (metadata as JsonRecord) : {};
  const nested =
    meta.waffo && typeof meta.waffo === "object"
      ? (meta.waffo as JsonRecord)
      : {};
  return nested.useProductPrice === true || meta.waffoUseProductPrice === true;
}

function resolveWaffoTaxIncluded(order: ProviderOrder): boolean | undefined {
  const metadata = order.productSnapshot?.metadata;
  const meta =
    metadata && typeof metadata === "object" ? (metadata as JsonRecord) : {};
  const nested =
    meta.waffo && typeof meta.waffo === "object"
      ? (meta.waffo as JsonRecord)
      : {};
  if (typeof nested.taxIncluded === "boolean") return nested.taxIncluded;
  if (typeof meta.waffoTaxIncluded === "boolean") return meta.waffoTaxIncluded;
  return undefined;
}

function toHttpsSuccessUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function toValidBuyerEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized.length > 64) return undefined;
  return normalized;
}

function toWaffoMetadata(
  payment: ProviderPayment,
  order: ProviderOrder,
  isSubscription: boolean,
): Record<string, string> {
  const metadata =
    payment.extra &&
    typeof payment.extra === "object" &&
    payment.extra.metadata &&
    typeof payment.extra.metadata === "object"
      ? (payment.extra.metadata as JsonRecord)
      : undefined;

  const result: Record<string, string> = {
    orderId: order.id,
    paymentId: payment.id,
    isSubscription: String(isSubscription),
  };

  if (metadata) {
    for (const [key, value] of Object.entries(metadata)) {
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        result[key] = String(value);
      }
    }
  }

  return result;
}

let cachedClient: WaffoPancake | null = null;
let cachedClientKey = "";

export function getWaffoClient(
  config: Pick<
    WaffoRuntimeConfig,
    "merchantId" | "privateKey" | "environment" | "webhookPublicKey" | "nodeEnv"
  > = readDefaultConfig(),
): WaffoPancake {
  const merchantId = config.merchantId?.trim();
  const privateKey = config.privateKey?.trim();
  if (!merchantId) {
    throw new Error("WAFFO_MERCHANT_ID is required");
  }
  if (!privateKey) {
    throw new Error("WAFFO_PRIVATE_KEY is required");
  }

  const normalizedKey = normalizeWaffoPem(privateKey);
  const environment = resolveWaffoEnvironment(config);
  const webhookPublicKey = config.webhookPublicKey?.trim()
    ? normalizeWaffoPem(config.webhookPublicKey)
    : undefined;
  const cacheKey = `${merchantId}:${environment}:${normalizedKey.length}:${webhookPublicKey?.length ?? 0}`;

  if (cachedClient && cachedClientKey === cacheKey) {
    return cachedClient;
  }

  cachedClient = new WaffoPancake({
    merchantId,
    privateKey: normalizedKey,
    environment,
    ...(webhookPublicKey ? { webhookPublicKey } : {}),
  });
  cachedClientKey = cacheKey;
  return cachedClient;
}

export function verifyWaffoWebhookEvent(
  rawBody: string,
  signatureHeader: string | null | undefined,
  options?: {
    environment?: WaffoEnvironment;
    storeId?: string;
    webhookPublicKey?: string;
    toleranceMs?: number;
  },
): WebhookEvent<WaffoWebhookData> {
  if (!signatureHeader) {
    throw new WaffoWebhookError(400, "Missing x-waffo-signature");
  }

  const defaults = readDefaultConfig();
  const expectedEnvironment =
    options?.environment ?? resolveWaffoEnvironment(defaults);
  const expectedStoreId =
    options?.storeId?.trim() || defaults.storeId?.trim() || undefined;
  const customPublicKey =
    options?.webhookPublicKey?.trim() ||
    defaults.webhookPublicKey?.trim() ||
    undefined;

  let event: WebhookEvent<WaffoWebhookData>;
  try {
    event = verifyWebhook<WaffoWebhookData>(rawBody, signatureHeader, {
      ...(customPublicKey
        ? { publicKey: normalizeWaffoPem(customPublicKey) }
        : { environment: expectedEnvironment }),
      ...(options?.toleranceMs !== undefined
        ? { toleranceMs: options.toleranceMs }
        : {}),
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Invalid Waffo webhook signature";
    throw new WaffoWebhookError(401, message);
  }

  if (event.mode && event.mode !== expectedEnvironment) {
    throw new WaffoWebhookError(
      403,
      `Waffo webhook mode mismatch: expected ${expectedEnvironment}, got ${event.mode}`,
    );
  }

  if (expectedStoreId && event.storeId !== expectedStoreId) {
    throw new WaffoWebhookError(
      403,
      "Waffo webhook storeId does not match WAFFO_STORE_ID",
    );
  }

  return event;
}

function extractWaffoMetadata(data: WaffoWebhookData) {
  const orderMeta =
    data.orderMetadata && typeof data.orderMetadata === "object"
      ? data.orderMetadata
      : {};
  const paymentId =
    typeof orderMeta.paymentId === "string" && orderMeta.paymentId.length > 0
      ? orderMeta.paymentId
      : typeof data.orderMerchantExternalId === "string" &&
          data.orderMerchantExternalId.length > 0
        ? data.orderMerchantExternalId
        : undefined;
  const orderId =
    typeof orderMeta.orderId === "string" && orderMeta.orderId.length > 0
      ? orderMeta.orderId
      : undefined;

  return {
    paymentId,
    orderId,
    isSubscription: orderMeta.isSubscription === "true",
  };
}

function toDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? new Date(ts) : null;
}

function mapWaffoSubscriptionStatus(
  status: string | undefined,
): ProviderSubscriptionState["status"] {
  switch ((status ?? "").toLowerCase()) {
    case "active":
    case "canceling":
      return "ACTIVE";
    case "past_due":
      return "PAST_DUE";
    case "canceled":
    case "closed":
    case "expired":
      return "CANCELED";
    case "pending":
      return "INCOMPLETE";
    default:
      return "UNDEFINED";
  }
}

export function createWaffoProvider(deps?: {
  getClient?: () => WaffoClientLike;
  getConfig?: () => WaffoRuntimeConfig;
  toleranceMs?: number;
}): PaymentProvider {
  const getConfig = deps?.getConfig ?? readDefaultConfig;
  const getClient = deps?.getClient ?? (() => getWaffoClient(getConfig()));

  async function createCheckout(params: {
    payment: ProviderPayment;
    order: ProviderOrder;
    isSubscription: boolean;
  }) {
    const config = getConfig();
    const client = getClient();
    const productId = resolveWaffoProductId(
      params.order,
      params.isSubscription,
      config,
    );
    const currency = (params.order.currency || "usd").trim().toUpperCase();
    const metadata = toWaffoMetadata(
      params.payment,
      params.order,
      params.isSubscription,
    );
    const successUrl = toHttpsSuccessUrl(params.payment.extra?.SuccessURL);
    const cancelUrl =
      typeof params.payment.extra?.CancelURL === "string"
        ? params.payment.extra.CancelURL
        : undefined;
    const buyerEmail = toValidBuyerEmail(params.payment.extra?.buyerEmail);

    const requestParams: CreateCheckoutSessionParams = {
      productId,
      currency,
      metadata,
      orderMerchantExternalId: params.payment.id,
      ...(successUrl ? { successUrl } : {}),
      ...(buyerEmail ? { buyerEmail, lockBuyerEmail: false } : {}),
    };

    if (!shouldUseProductPrice(params.order)) {
      const taxIncluded = resolveWaffoTaxIncluded(params.order);
      requestParams.priceSnapshot = {
        amount: formatWaffoAmount(params.order.amount, currency),
        taxCategory: resolveWaffoTaxCategory(
          params.order,
          params.isSubscription,
        ),
        ...(taxIncluded !== undefined ? { taxIncluded } : {}),
      };
    }

    const session = await client.checkout.createSession(requestParams);
    if (!session.checkoutUrl) {
      throw new Error("Waffo checkout URL missing");
    }

    return {
      paymentUrl: session.checkoutUrl,
      checkoutSessionId: session.sessionId,
      providerExtra: {
        sessionId: session.sessionId,
        productId,
        merchantExternalId: params.payment.id,
        expiresAt: session.expiresAt,
        ...(session.checkoutVersion
          ? { checkoutVersion: session.checkoutVersion }
          : {}),
        ...(cancelUrl ? { cancelUrl } : {}),
      },
    };
  }

  function verifyRequest(rawBody: string, req: Request) {
    const config = getConfig();
    try {
      return verifyWaffoWebhookEvent(
        rawBody,
        req.headers.get("x-waffo-signature"),
        {
          environment: resolveWaffoEnvironment(config),
          storeId: config.storeId,
          webhookPublicKey: config.webhookPublicKey,
          toleranceMs: deps?.toleranceMs,
        },
      );
    } catch {
      return null;
    }
  }

  return {
    createPayment({ payment, order }) {
      return createCheckout({ payment, order, isSubscription: false });
    },

    createSubscription({ payment, order }) {
      return createCheckout({ payment, order, isSubscription: true });
    },

    async confirmPayment({ checkoutSessionId, gatewayTransactionId }) {
      const client = getClient();

      if (gatewayTransactionId?.startsWith("PAY_")) {
        const res = await client.graphql.query<{
          payment: {
            id: string;
            orderId: string;
            status: string;
            periodNumber?: number | null;
          } | null;
        }>({
          query: `query($paymentId: String!) {
            payment(id: $paymentId) {
              id
              orderId
              status
              periodNumber
            }
          }`,
          variables: { paymentId: gatewayTransactionId },
        });
        const payment = res.data?.payment;
        if (payment?.status !== "succeeded") {
          return { isPaid: false };
        }
        return {
          isPaid: true,
          gatewayTransactionId: payment.id,
          ...(payment.periodNumber != null && payment.orderId
            ? { gatewaySubscriptionId: payment.orderId }
            : {}),
        };
      }

      if (!checkoutSessionId) {
        return { isPaid: false };
      }

      const res = await client.graphql.query<{
        payments: Array<{
          id: string;
          orderId: string;
          status: string;
          periodNumber?: number | null;
        }>;
      }>({
        query: `query($ref: String!) {
          payments(filter: { orderMerchantExternalId: { eq: $ref } }, limit: 5) {
            id
            orderId
            status
            periodNumber
          }
        }`,
        variables: { ref: checkoutSessionId },
      });

      const succeeded = res.data?.payments?.find(
        (item) => item.status === "succeeded",
      );
      if (!succeeded) {
        return { isPaid: false };
      }

      let gatewaySubscriptionId: string | undefined =
        succeeded.periodNumber != null && succeeded.orderId
          ? succeeded.orderId
          : undefined;

      if (!gatewaySubscriptionId && succeeded.orderId) {
        const subRes = await client.graphql
          .query<{ subscriptionOrder: { id: string } | null }>({
            query: `query($id: String!) {
              subscriptionOrder(id: $id) {
                id
              }
            }`,
            variables: { id: succeeded.orderId },
          })
          .catch(() => null);
        if (subRes?.data?.subscriptionOrder?.id) {
          gatewaySubscriptionId = subRes.data.subscriptionOrder.id;
        }
      }

      return {
        isPaid: true,
        gatewayTransactionId: succeeded.id,
        ...(gatewaySubscriptionId ? { gatewaySubscriptionId } : {}),
      };
    },

    async expireCheckoutSession(checkoutSessionId: string) {
      const client = getClient();
      await client.checkout.expireSession({ checkoutSessionId });
    },

    async handlePaymentWebhook(req: Request) {
      const rawBody = await req.text();
      const event = verifyRequest(rawBody, req);
      if (!event) return null;

      const data = event.data ?? {};
      const metadata = extractWaffoMetadata(data);
      const currency =
        typeof data.currency === "string"
          ? data.currency.toLowerCase()
          : undefined;

      if (event.eventType === "order.completed") {
        if (metadata.isSubscription) return null;
        return new BaseWebhookResult({
          status: "SUCCEEDED",
          gatewayTransactionId: data.paymentId ?? event.eventId,
          amount: parseWaffoAmountToCents(
            data.chargedAmount ?? data.amount,
            data.currency,
          ),
          currency,
          rawData: {
            ...event,
            metadata: {
              paymentId: metadata.paymentId,
              orderId: metadata.orderId,
            },
            paidAt: data.paymentTimestamp ?? event.timestamp,
          },
        });
      }

      if (event.eventType === "subscription.activated") {
        return new BaseWebhookResult({
          status: "SUCCEEDED",
          gatewaySubscriptionId: data.orderId,
          amount: parseWaffoAmountToCents(
            data.planPrice?.total ?? data.amount,
            data.currency,
          ),
          currency,
          rawData: {
            ...event,
            metadata: {
              paymentId: metadata.paymentId,
              orderId: metadata.orderId,
            },
            paidAt: event.timestamp,
          },
        });
      }

      if (event.eventType === "subscription.payment_succeeded") {
        if (typeof data.periodNumber === "number" && data.periodNumber > 1) {
          return null;
        }
        return new BaseWebhookResult({
          status: "SUCCEEDED",
          gatewayTransactionId: data.paymentId ?? event.eventId,
          gatewaySubscriptionId: data.orderId,
          subscriptionPeriod: 1,
          amount: parseWaffoAmountToCents(
            data.chargedAmount ?? data.amount,
            data.currency,
          ),
          currency,
          rawData: {
            ...event,
            metadata: {
              paymentId: metadata.paymentId,
              orderId: metadata.orderId,
            },
            paidAt: data.paymentTimestamp ?? event.timestamp,
          },
        });
      }

      if (event.eventType === "refund.succeeded") {
        return new BaseWebhookResult({
          status: "REFUNDED",
          gatewayTransactionId: data.paymentId,
          gatewaySubscriptionId:
            data.periodNumber != null ? data.orderId : undefined,
          amount: parseWaffoAmountToCents(
            data.refundedAmount ?? data.amount,
            data.currency,
          ),
          currency,
          rawData: {
            ...event,
            metadata: {
              paymentId: metadata.paymentId,
              orderId: metadata.orderId,
            },
            paidAt: data.refundCreatedAt ?? event.timestamp,
          },
        });
      }

      return null;
    },

    async handleSubscriptionWebhook(req: Request) {
      const rawBody = await req.text();
      const event = verifyRequest(rawBody, req);
      if (!event) return null;

      const data = event.data ?? {};
      const currency =
        typeof data.currency === "string"
          ? data.currency.toLowerCase()
          : undefined;

      if (event.eventType === "subscription.payment_succeeded") {
        if (typeof data.periodNumber !== "number" || data.periodNumber <= 1) {
          return null;
        }
        return new BaseWebhookResult({
          status: "SUCCEEDED",
          gatewayTransactionId: data.paymentId ?? event.eventId,
          gatewaySubscriptionId: data.orderId,
          subscriptionPeriod: data.periodNumber,
          amount: parseWaffoAmountToCents(
            data.chargedAmount ?? data.amount,
            data.currency,
          ),
          currency,
          rawData: {
            ...event,
            paidAt: data.paymentTimestamp ?? event.timestamp,
          },
          isSubscription: true,
        });
      }

      if (event.eventType === "subscription.renewed") {
        const periodNumber =
          typeof data.periodNumber === "number" && data.periodNumber > 1
            ? data.periodNumber
            : 2;
        return new BaseWebhookResult({
          status: "SUCCEEDED",
          gatewayTransactionId: event.eventId,
          gatewaySubscriptionId: data.orderId,
          subscriptionPeriod: periodNumber,
          amount: parseWaffoAmountToCents(
            data.planPrice?.total ?? data.amount,
            data.currency,
          ),
          currency,
          rawData: {
            ...event,
            paidAt: event.timestamp,
          },
          isSubscription: true,
        });
      }

      if (
        event.eventType === "subscription.activated" ||
        event.eventType === "subscription.recovered" ||
        event.eventType === "subscription.uncanceled"
      ) {
        return new BaseWebhookResult({
          status: "SUCCEEDED",
          gatewaySubscriptionId: data.orderId,
          rawData: event,
          isSubscription: true,
          normalizedData: {
            cancelAtPeriodEnd: false,
            cancelAt: null,
            canceledAt: null,
            endedAt: null,
          },
        });
      }

      if (event.eventType === "subscription.canceling") {
        return new BaseWebhookResult({
          status: "SUCCEEDED",
          gatewaySubscriptionId: data.orderId,
          rawData: event,
          isSubscription: true,
          normalizedData: {
            cancelAtPeriodEnd: true,
            cancelAt: toDate(data.currentPeriodEnd),
            canceledAt: toDate(data.canceledAt) ?? new Date(),
            endedAt: null,
          },
        });
      }

      if (event.eventType === "subscription.past_due") {
        return new BaseWebhookResult({
          status: "FAILED",
          gatewaySubscriptionId: data.orderId,
          rawData: event,
          isSubscription: true,
          normalizedData: {
            cancelAtPeriodEnd: false,
          },
        });
      }

      if (event.eventType === "subscription.canceled") {
        return new BaseWebhookResult({
          status: "EXPIRED",
          gatewaySubscriptionId: data.orderId,
          rawData: event,
          isSubscription: true,
          normalizedData: {
            cancelAtPeriodEnd: false,
            canceledAt: toDate(data.canceledAt) ?? new Date(),
            endedAt: toDate(data.currentPeriodEnd) ?? new Date(),
          },
        });
      }

      return null;
    },
  };
}

export function createWaffoSubscriptionProvider(deps?: {
  getClient?: () => WaffoClientLike;
}): SubscriptionProvider {
  const getClient = deps?.getClient ?? (() => getWaffoClient());

  async function fetchSubscriptionState(
    orderId: string,
  ): Promise<ProviderSubscriptionState> {
    const client = getClient();
    const res = await client.graphql.query<{
      subscriptionOrder: {
        id: string;
        status: string;
        currentPeriodStart?: string | null;
        currentPeriodEnd?: string | null;
        canceledAt?: string | null;
      } | null;
    }>({
      query: `query($id: String!) {
        subscriptionOrder(id: $id) {
          id
          status
          currentPeriodStart
          currentPeriodEnd
          canceledAt
        }
      }`,
      variables: { id: orderId },
    });

    const sub = res.data?.subscriptionOrder;
    if (!sub) {
      throw new Error(`Waffo subscription order not found: ${orderId}`);
    }

    const rawStatus = sub.status.toLowerCase();
    const status = mapWaffoSubscriptionStatus(rawStatus);
    const periodStart = toDate(sub.currentPeriodStart);
    const periodEnd = toDate(sub.currentPeriodEnd);
    const canceledAt = toDate(sub.canceledAt);

    return providerStateSchema.parse({
      gatewaySubscriptionId: sub.id,
      status,
      cancelAtPeriodEnd: rawStatus === "canceling",
      canceledAt:
        rawStatus === "canceling" || status === "CANCELED"
          ? (canceledAt ?? new Date())
          : null,
      endedAt: status === "CANCELED" ? (periodEnd ?? new Date()) : null,
      ...(periodStart && periodEnd ? { periodStart, periodEnd } : {}),
    });
  }

  return {
    getSubscription(id: string) {
      return fetchSubscriptionState(id);
    },

    async cancelSubscription(id: string, atPeriodEnd: boolean) {
      const client = getClient();
      const current = await fetchSubscriptionState(id);
      if (current.status === "CANCELED") {
        return current;
      }
      if (atPeriodEnd && current.cancelAtPeriodEnd) {
        return current;
      }

      const result = await client.orders.cancelSubscription({ orderId: id });
      const nextStatus = result.status.toLowerCase();
      const mappedStatus = mapWaffoSubscriptionStatus(nextStatus);
      const now = new Date();

      return providerStateSchema.parse({
        gatewaySubscriptionId: result.orderId || id,
        status: mappedStatus,
        cancelAtPeriodEnd: nextStatus === "canceling",
        canceledAt: current.canceledAt ?? now,
        endedAt: mappedStatus === "CANCELED" ? (current.endedAt ?? now) : null,
        ...(current.periodStart && current.periodEnd
          ? { periodStart: current.periodStart, periodEnd: current.periodEnd }
          : {}),
      });
    },
  };
}

export const waffoProvider: PaymentProvider = createWaffoProvider();
export const waffoSubscriptionProvider: SubscriptionProvider =
  createWaffoSubscriptionProvider();
