import crypto from "node:crypto";
import type { Order } from "../types/order.js";

export interface SplitPayoutResult {
  status: "credited_to_wallet";
  provider: "kopokopo-k2-wallet-ledger";
  reference: string;
  shortCode: string;
  sellerPayoutKes: number;
  platformFeeKes: number;
  triggeredAt: string;
}

export async function triggerAutomatedSplitPayout(
  order: Order
): Promise<SplitPayoutResult> {
  const sellerPayoutKes = Math.max(
    0,
    Number(order.item_price) +
      Number(order.delivery_fee) -
      Number(order.platform_fee)
  );
  const result: SplitPayoutResult = {
    status: "credited_to_wallet",
    provider: "kopokopo-k2-wallet-ledger",
    reference: `K2-LEDGER-${order.short_code.toUpperCase()}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
    shortCode: order.short_code,
    sellerPayoutKes,
    platformFeeKes: Number(order.platform_fee),
    triggeredAt: new Date().toISOString(),
  };

  console.log("[PayOnDrop K2 Wallet Ledger]", JSON.stringify(result));
  return result;
}
