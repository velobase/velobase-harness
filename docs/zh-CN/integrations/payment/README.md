# 支付集成

支付覆盖 products、orders、subscriptions、credits、payment webhooks 和 entitlement delivery。

支持的 providers：

- Stripe：银行卡支付和订阅。
- LemonSqueezy：可选托管 Checkout 支付和订阅。
- [Waffo Pancake](https://waffo.ai/)：可选全球商户代理（Merchant of Record）托管 Checkout 支付与订阅，适合暂未注册海外公司实体的独立开发者直接收款（[费率说明](https://docs.waffo.ai/mor/fees)）。
- NowPayments：可选加密货币支付。

## 本地积分计费

积分账本使用 [`velobase/velobase`](https://github.com/velobase/velobase) 的 `@velobase/billing` 引擎，在应用进程内执行并写入现有 `DATABASE_URL` 的 `velobase_billing` schema，不需要外部计费服务或 API Key。支付渠道仍负责收款。

部署前运行 `pnpm db:migrate`；本地使用 `db:push` 时另运行 `pnpm billing:migrate`，`pnpm dev:local` 会自动执行。`BILLING_TENANT_ID` 和 `BILLING_PROJECT_ID` 默认均为 `default`，开始记账后应保持稳定。Worker 每分钟处理到期预留及中断扣费的恢复，即使关闭新积分操作仍继续处理已有结算。

积分仅接受安全整数，实际结算不能超出预留；此次变更不导入或删除外部账本的余额与流水。详见 [账本适配器](../../../../packages/credits-velobase/README.md)。

## 规则

- 通过 `@/server/order/services/stripe/client` 的 `getStripe()` 获取 Stripe。
- 前端代码不要直接调用 payment SDK。
- 不要硬编码价格；查询 product data。
- 支付状态变化以 webhook 为准。
- 前端确认只作为补偿轮询。
- 权益发放走 fulfillment 和 billing services。
- 不要在 webhook handlers 中直接发放 credits。

## 配置

常见环境变量：

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`
- `LEMONSQUEEZY_API_KEY`
- `LEMONSQUEEZY_STORE_ID`
- `LEMONSQUEEZY_WEBHOOK_SECRET`
- `WAFFO_MERCHANT_ID`
- `WAFFO_PRIVATE_KEY`
- `WAFFO_STORE_ID`（可选；配置后在 webhook 中强制校验 `event.storeId`）
- `WAFFO_ENVIRONMENT`（可选；`test` 或 `prod`，默认生产为 `prod`，其余环境为 `test`）
- `WAFFO_WEBHOOK_PUBLIC_KEY`（可选；用于本地 `pancake listen` CLI 会话的 PEM 公钥覆盖，不填则使用 SDK 内置对应环境的 Waffo 平台公钥）
- `NOWPAYMENTS_API_KEY`
- `NOWPAYMENTS_IPN_SECRET`

新增支付配置时，同步更新 `src/env.js`、`.env.example` 和 provider registration。

模块模式：

- `STRIPE_MODE=auto|off|on` 控制 Stripe provider 注册、webhook 处理和 Stripe 归属 workers。
- `LEMONSQUEEZY_MODE=auto|off|on` 控制 LemonSqueezy provider 注册和 webhook 处理。
- `WAFFO_MODE=auto|off|on` 控制 Waffo provider 注册、Checkout/主动确认、订阅取消以及 `/api/webhooks/waffo` webhook 处理。
- `NOWPAYMENTS_MODE=auto|off|on` 控制 NowPayments provider 注册、webhook 处理和 NowPayments 归属 workers。
- `PAYMENT_RECONCILIATION_MODE=auto|off|on` 控制支付对账报表；`auto` 当前要求 Stripe 或 NowPayments 之一启用，并且 Lark 启用。

## Workers

Payment 归属的 worker 从 `src/workers/integrations/payment.ts` 注册。

| Worker                      | 归属                          | 启用条件                                                                       |
| --------------------------- | ----------------------------- | ------------------------------------------------------------------------------ |
| `order-compensation`        | Stripe / NowPayments 支付补偿 | Stripe 或 NowPayments 启用                                                     |
| `subscription-compensation` | Stripe 订阅补偿               | Stripe 启用                                                                    |
| `payment-reconciliation`    | Payment 对账 + Lark 通知投递  | Stripe 或 NowPayments 启用且 Lark 启用，除非 `PAYMENT_RECONCILIATION_MODE=off` |

`payment-reconciliation` 不是独立的 Lark 集成。Lark 只是支付对账功能的通知渠道。

支付 workers 通过模块 `WorkerContribution` 暴露，`src/workers/start.ts` 从模块 catalog 收集。

## Webhooks 与幂等

- 处理前验证 webhook signatures。
- 适用时存储或检查 provider event IDs。
- 权益发放必须幂等。
- Worker compensation 要可安全重试，不能重复发放 credits。

## 测试

管理员支付诊断入口位于 `/dashboard` 的模块状态面板：

- Stripe 模块配置就绪后会变绿，点击后打开测试弹窗，覆盖 checkout creation、payment confirmation polling、order/payment listing、balance checks、subscription status 和 saved-card checks。
- LemonSqueezy 模块配置就绪后会变绿，点击后打开同一套支付测试弹窗，可创建 LemonSqueezy Checkout 并查询共享支付记录。若产品 metadata 没有 LemonSqueezy variant ID，本地测试可使用 `LEMONSQUEEZY_TEST_VARIANT_ID` 和 `LEMONSQUEEZY_TEST_SUBSCRIPTION_VARIANT_ID` 作为兜底。
- Waffo 模块配置就绪后会变绿，点击后打开同一套支付测试弹窗，可创建 Waffo 托管 Checkout、轮询 GraphQL 支付确认状态并查询共享支付记录。在产品 metadata 中配置 `waffoProductId` 或 `waffo.productId`（`PROD_xxx`），非生产本地测试可使用 `WAFFO_TEST_PRODUCT_ID` 和 `WAFFO_TEST_SUBSCRIPTION_PRODUCT_ID` 作为兜底；Waffo HTTP webhook 地址为 `/api/webhooks/waffo`。

支付变更需测试：

- Checkout creation。
- Webhook signature rejection。
- Successful entitlement delivery。
- Duplicate webhook behavior。
- 涉及 refund、renewal 或 subscription state transitions 时覆盖对应场景。
