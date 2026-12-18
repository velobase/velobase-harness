# Payment Integration

Payment covers products, orders, subscriptions, credits, payment webhooks, and entitlement delivery.

For code-level selection, see the [payments business package](../../../../packages/payments/README.md). Its record lifecycle and provider contracts have no SDK or subscription dependencies. Select the [Stripe technical adapter](../../../../packages/payments-stripe/README.md) separately for one-off hosted checkout and verified evidence. The complete example binds them to its existing tables and retains subscription/cashflow policies; the optional [Core composition](../../../../packages/payments-core/README.md) provides its own checkout persistence, connection versions and customer/Admin pages.

For subscription record and cancellation composition, see the [subscription business service](../../../../packages/subscriptions/README.md) and its separately selected [Stripe lifecycle adapter](../../../../packages/subscriptions-stripe/README.md). Recurring Checkout remains in the complete example. Initial and invoice fulfillment now use the reusable subscription delivery protocol with a host-selected credit consumer and additive receipt tables; apply the subscription delivery migration before deploying.

Supported providers:

- Stripe for card payments and subscriptions.
- LemonSqueezy for optional hosted checkout payments and subscriptions.
- [Waffo Pancake](https://waffo.ai/) for optional global Merchant of Record hosted checkout payments and subscriptions (for indie builders selling software globally without registering a local company entity; [pricing & fees](https://docs.waffo.ai/mor/fees)).
- NowPayments for optional crypto payments.

## Local credit billing

Credits use the in-process [`velobase/velobase`](https://github.com/velobase/velobase) engine through `@velobase/credits-velobase`, backed by `DATABASE_URL`. No external billing service or API key is required. Stripe and other payment providers collect money; credit accounting runs locally.

Run `pnpm db:migrate` before deployment. When using local `db:push`, also run `pnpm billing:migrate` (`pnpm dev:local` does this automatically). Ledger tables live in the separate `velobase_billing` schema. Optional `BILLING_TENANT_ID` and `BILLING_PROJECT_ID` select a stable ledger scope; both default to `default`.

Run Worker for automatic reservation settlement/release and interrupted deduction recovery. Amounts are integer credits; settlement cannot exceed the reservation. Remote balances are not imported or deleted by this change. See the [ledger adapter](../../../../packages/credits-velobase/README.md) for persistence and operation details.

## Rules

- Get Stripe through `getStripe()` from `@/server/order/services/stripe/client`.
- Do not call payment SDKs directly from frontend code.
- Do not hard-code prices; query product data.
- Payment status changes are webhook-driven.
- Frontend confirmation is only compensating polling.
- Entitlement delivery goes through fulfillment and billing services.
- Do not grant credits directly in webhook handlers.

## Configuration

Common environment variables:

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`
- `LEMONSQUEEZY_API_KEY`
- `LEMONSQUEEZY_STORE_ID`
- `LEMONSQUEEZY_WEBHOOK_SECRET`
- `WAFFO_MERCHANT_ID`
- `WAFFO_PRIVATE_KEY`
- `WAFFO_STORE_ID` (optional; enforces `event.storeId` matching on webhooks)
- `WAFFO_ENVIRONMENT` (optional; `test` or `prod`, defaults to `prod` in production and `test` otherwise)
- `WAFFO_WEBHOOK_PUBLIC_KEY` (optional PEM override for local `pancake listen` CLI sessions; defaults to the built-in Waffo platform public key for `WAFFO_ENVIRONMENT`)
- `NOWPAYMENTS_API_KEY`
- `NOWPAYMENTS_IPN_SECRET`

Update `src/env.js`, `.env.example`, and provider registration when adding payment configuration.

Module modes:

- `STRIPE_MODE=auto|off|on` controls Stripe provider registration, webhook handling, and Stripe-owned workers.
- `LEMONSQUEEZY_MODE=auto|off|on` controls LemonSqueezy provider registration and webhook handling.
- `WAFFO_MODE=auto|off|on` controls Waffo provider registration, checkout/confirmation, subscription cancellation, and `/api/webhooks/waffo` webhook handling.
- `NOWPAYMENTS_MODE=auto|off|on` controls NowPayments provider registration, webhook handling, and NowPayments-owned workers.
- `PAYMENT_RECONCILIATION_MODE=auto|off|on` controls payment reconciliation reports. `auto` currently requires Stripe or NowPayments plus Lark.

## Workers

Payment-owned workers are registered from `src/workers/integrations/payment.ts`.

| Worker                      | Owner                                                  | Enablement                                                                           |
| --------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `order-compensation`        | Stripe / NowPayments payment compensation              | Stripe or NowPayments is enabled                                                     |
| `subscription-compensation` | Stripe subscription compensation                       | Stripe is enabled                                                                    |
| `payment-reconciliation`    | Payment reconciliation with Lark notification delivery | Stripe or NowPayments and Lark are enabled, unless `PAYMENT_RECONCILIATION_MODE=off` |

`payment-reconciliation` is not a standalone Lark integration. Lark is only the delivery channel for the payment reconciliation feature.

Payment workers are exposed as module `WorkerContribution` entries; `src/workers/start.ts` collects them from the module catalog.

## Webhooks And Idempotency

- Verify webhook signatures before processing.
- Store or check provider event IDs where applicable.
- Make entitlement delivery idempotent.
- Worker compensation should retry safely and never double-grant credits.

## Testing

Admin payment diagnostics are exposed from the `/dashboard` module status panel:

- A configured Stripe module turns green and opens a test dialog for checkout creation, payment confirmation polling, order/payment listing, balance checks, subscription status, and saved-card checks.
- A configured LemonSqueezy module turns green and opens the same payment test dialog for LemonSqueezy checkout creation and shared payment record checks. Local tests can use `LEMONSQUEEZY_TEST_VARIANT_ID` and `LEMONSQUEEZY_TEST_SUBSCRIPTION_VARIANT_ID` when product metadata does not contain LemonSqueezy variant IDs.
- A configured Waffo module turns green and opens the same payment test dialog for Waffo hosted checkout creation, active GraphQL payment confirmation polling, and shared payment record checks. Attach Waffo product IDs (`PROD_xxx`) via product metadata (`waffoProductId` or `waffo.productId`), or set `WAFFO_TEST_PRODUCT_ID` and `WAFFO_TEST_SUBSCRIPTION_PRODUCT_ID` for non-production local tests. Point your Waffo HTTP webhook at `/api/webhooks/waffo`.

For payment changes, test:

- Checkout creation.
- Webhook signature rejection.
- Successful entitlement delivery.
- Duplicate webhook behavior.
- Refund, renewal, or subscription state transitions when touched.
