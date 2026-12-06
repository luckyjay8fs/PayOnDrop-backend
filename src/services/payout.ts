import crypto from "node:crypto";
import type { Order } from "../types/order.js";

export interface SplitPayoutResult {
  status: "queued_placeholder";
  provider: "intasend-b2c-placeholder";
  reference: string;
  shortCode: string;
  sellerPayoutKes: number;
  platformFeeKes: number;
  triggeredAt: string;
}

/**
 * Placeholder for automated M-Pesa B2C split disbursement upon delivery completion.
 * Releases `seller_payout_kes` to the seller and retains `payondrop_fee_kes` as platform fee.
 */
export async function triggerAutomatedSplitPayout(
  order: Order
): Promise<SplitPayoutResult> {
  const result: SplitPayoutResult = {
    status: "queued_placeholder",
    provider: "intasend-b2c-placeholder",
    reference: `PAYOUT-${order.short_code.toUpperCase()}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
    shortCode: order.short_code,
    sellerPayoutKes: order.seller_payout_kes,
    platformFeeKes: order.payondrop_fee_kes,
    triggeredAt: new Date().toISOString(),
  };

  console.log("[PayOnDrop Split Payout Placeholder]", JSON.stringify(result));
  return result;
}
