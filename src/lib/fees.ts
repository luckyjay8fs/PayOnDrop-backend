import type { FeePayer } from "../types/order.js";

/**
 * Server-side only platform fee engine.
 * - Orders <= KES 1,059: KES 0
 * - Orders > KES 1,059: 0.8% rounded to the nearest shilling
 */
export function calculatePlatformFee(orderAmountKes: number): number {
  if (orderAmountKes <= 1059) {
    return 0;
  }
  // 0.8% for orders strictly over KES 1,059, rounded to nearest shilling
  return Math.round(orderAmountKes * 0.008);
}

export interface ServerOrderAmounts {
  subtotalKes: number;
  platformFeeKes: number;
  buyerFeeKes: number;
  sellerFeeKes: number;
  buyerTotalKes: number;
  sellerPayoutKes: number;
}

export function calculateServerOrderAmounts(
  priceKes: number,
  deliveryFeeKes: number,
  feePayer: FeePayer
): ServerOrderAmounts {
  const safePrice = Math.max(0, Math.round(priceKes));
  const safeDelivery = Math.max(0, Math.round(deliveryFeeKes));
  const subtotalKes = safePrice + safeDelivery;
  const platformFeeKes = calculatePlatformFee(subtotalKes);

  let buyerFeeKes = 0;
  let sellerFeeKes = 0;

  if (feePayer === "buyer") {
    buyerFeeKes = platformFeeKes;
  } else if (feePayer === "seller") {
    sellerFeeKes = platformFeeKes;
  } else {
    buyerFeeKes = Math.ceil(platformFeeKes / 2);
    sellerFeeKes = platformFeeKes - buyerFeeKes;
  }

  return {
    subtotalKes,
    platformFeeKes,
    buyerFeeKes,
    sellerFeeKes,
    buyerTotalKes: subtotalKes + buyerFeeKes,
    sellerPayoutKes: Math.max(0, subtotalKes - sellerFeeKes),
  };
}
