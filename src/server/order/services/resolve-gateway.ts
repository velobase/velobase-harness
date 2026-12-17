/**
 * Payment gateway resolution logic.
 *
 * Priority order:
 * 1. Explicit gateway input from checkout call (always wins)
 * 2. FORCE_PAYMENT_GATEWAY env var (for testing)
 * 3. Primary enabled gateway (STRIPE by default, or an enabled optional provider when Stripe is off)
 */

import { MODULES } from "@/config/modules";
import { env } from "@/server/shared/env";
import type { PaymentGateway } from "../providers/types";

export interface ResolveGatewayParams {
  userId: string;
  productId: string;
  gatewayInput?: PaymentGateway;
  requestHeaders?: Headers;
  clientIp?: string;
}

export async function resolvePaymentGateway(
  params: ResolveGatewayParams,
): Promise<PaymentGateway> {
  if (params.gatewayInput) return params.gatewayInput;

  const forced = env.FORCE_PAYMENT_GATEWAY as PaymentGateway | undefined;
  if (forced) return forced;

  if (MODULES.integrations.payment.stripe.enabled) return "STRIPE";
  if (MODULES.integrations.payment.waffo.enabled) return "WAFFO";
  if (MODULES.integrations.payment.lemonsqueezy.enabled) return "LEMONSQUEEZY";
  if (MODULES.integrations.payment.nowpayments.enabled) return "NOWPAYMENTS";

  return "STRIPE";
}
