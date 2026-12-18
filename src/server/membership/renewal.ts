import type { StripePaidSubscriptionInvoice } from "@velobase/subscriptions-stripe";
import { jsonValueSchema, SubscriptionsError } from "@velobase/subscriptions";
import { db } from "@/server/db";
import { appEvents } from "@/server/events/bus";
import {
  subscriptionDeliveries,
  deliverSubscriptionEffect,
  prepareDeliveryCycle,
  recordFirstCreditAnchor,
} from "@/server/membership/delivery";
import {
  subscriptionProductSchema,
  savedPeriodContextSchema,
  creditEffect,
  addMonths,
} from "@/server/membership/fulfillment-plan";

export interface SubscriptionRenewalInput {
  gateway: string;
  gatewaySubscriptionId: string;
  invoiceId: string;
  periodStart: Date;
  periodEnd: Date;
  amountPaid: number;
  currency: string;
}

/** The complete example explicitly selects a credit consumer. The independent subscription
 * package records period delivery without importing this host's credits, stats or event bus. */
export async function fulfillSubscriptionRenewal(
  renewal: SubscriptionRenewalInput,
) {
  const subscription = await db.userSubscription.findFirst({
    where: {
      gateway: { equals: renewal.gateway, mode: "insensitive" },
      gatewaySubscriptionId: renewal.gatewaySubscriptionId,
      deletedAt: null,
    },
  });
  if (!subscription)
    throw new SubscriptionsError(
      "NOT_FOUND",
      "Invoice subscription is not enrolled yet",
    );
  const record = await subscriptionDeliveries.settle(
    {
      key: `sub_renewal_${subscription.id}_${renewal.invoiceId}`,
      userId: subscription.userId,
      subscriptionId: subscription.id,
    },
    async (tx) => {
      const current = await tx.userSubscription.findUniqueOrThrow({
        where: { id: subscription.id },
      });
      const product = subscriptionProductSchema.parse(current.planSnapshot);
      const plan = product.productSubscription.plan;
      const credits = plan.creditsPerPeriod ?? plan.creditsPerMonth ?? 0;
      const cycle = await prepareDeliveryCycle(tx, {
        subscriptionId: subscription.id,
        uniqueKey: `sub_renewal_${subscription.id}_${renewal.invoiceId}`,
        type: "REGULAR",
        startsAt: renewal.periodStart,
        expiresAt: renewal.periodEnd,
      });
      // Only superseded periods close. An old invoice cannot close a later paid period or clear cancellation.
      await tx.userSubscriptionCycle.updateMany({
        where: {
          subscriptionId: subscription.id,
          id: { not: cycle.id },
          status: "ACTIVE",
          deletedAt: null,
          startsAt: { lt: cycle.startsAt },
          OR: [{ expiresAt: { lte: cycle.startsAt } }, { type: "TRIAL" }],
        },
        data: { status: "CLOSED" },
      });
      return {
        cycleId: cycle.id,
        context: {
          kind: "renewal",
          startsAt: cycle.startsAt.toISOString(),
          expiresAt: cycle.expiresAt.toISOString(),
          cycleNumber: cycle.sequenceNumber,
          trial: false,
          hasCredits: credits > 0,
          amountCents: renewal.amountPaid,
          currency: renewal.currency,
          invoiceId: renewal.invoiceId,
          productSnapshot: jsonValueSchema.parse(current.planSnapshot),
        },
        effects:
          credits > 0
            ? [
                creditEffect({
                  userId: subscription.userId,
                  key: `subscription_renewal_${subscription.id}_${renewal.invoiceId}`,
                  amount: credits,
                  referenceId: subscription.id,
                  description: "Subscription Credits (renewal first month)",
                  startsAt: cycle.startsAt,
                  expiresAt: addMonths(cycle.startsAt, 1),
                }),
              ]
            : [],
      };
    },
    deliverSubscriptionEffect,
  );
  const period = savedPeriodContextSchema.parse(record.plan.context);
  if (period.hasCredits) {
    await recordFirstCreditAnchor(
      record.plan.cycleId,
      new Date(period.startsAt),
    );
    await db.userStats.updateMany({
      where: {
        userId: subscription.userId,
        hasUsedProTrial: true,
        proTrialConverted: false,
      },
      data: { proTrialConverted: true },
    });
  }
  await appEvents.emit("subscription:cycle-created", {
    userId: subscription.userId,
    subscriptionId: subscription.id,
    cycleId: record.plan.cycleId,
  });
  await appEvents.emit("subscription:renewed", {
    invoiceId: renewal.invoiceId,
    subscriptionId: subscription.id,
    userId: subscription.userId,
    cycleNumber: period.cycleNumber,
    amountCents: renewal.amountPaid,
    currency: renewal.currency,
    periodStart: new Date(period.startsAt),
    periodEnd: new Date(period.expiresAt),
  });
  return { subscription, period, record };
}

export async function fulfillStripeSubscriptionRenewal(
  invoice: StripePaidSubscriptionInvoice,
) {
  return fulfillSubscriptionRenewal({
    gateway: "STRIPE",
    gatewaySubscriptionId: invoice.gatewaySubscriptionId,
    invoiceId: invoice.invoiceId,
    periodStart: invoice.periodStart,
    periodEnd: invoice.periodEnd,
    amountPaid: invoice.amountPaid,
    currency: invoice.currency,
  });
}
