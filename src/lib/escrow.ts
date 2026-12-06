import type { EscrowBreakdown, FeePayer } from "../types/order.js";

export const PAYONDROP_FEE_RATE = 0.008;
export const PAYONDROP_FREE_THRESHOLD_KES = 1059;

export function calculatePlatformFee(orderAmountKes: number): number {
  if (orderAmountKes <= PAYONDROP_FREE_THRESHOLD_KES) {
    return 0;
  }
  // 0.8% for orders strictly over KES 1,059, rounded to nearest shilling
  return Math.round(orderAmountKes * PAYONDROP_FEE_RATE);
}

/**
 * Calculates the PayOnDrop platform fee (free up to KES 1,059; 0.8% above)
 * and splits it according to who pays: buyer, seller, or 50-50 split.
 */
export function calculateEscrowBreakdown(
  priceKes: number,
  deliveryFeeKes: number,
  feePayer: FeePayer
): EscrowBreakdown {
  const safePrice = Math.max(0, Math.round(priceKes));
  const safeDelivery = Math.max(0, Math.round(deliveryFeeKes));
  const subtotalKes = safePrice + safeDelivery;

  const payondropFeeKes = calculatePlatformFee(subtotalKes);

  let buyerFeeKes = 0;
  let sellerFeeKes = 0;

  if (feePayer === "buyer") {
    buyerFeeKes = payondropFeeKes;
  } else if (feePayer === "seller") {
    sellerFeeKes = payondropFeeKes;
  } else {
    buyerFeeKes = Math.ceil(payondropFeeKes / 2);
    sellerFeeKes = payondropFeeKes - buyerFeeKes;
  }

  return {
    subtotalKes,
    payondropFeeKes,
    buyerFeeKes,
    sellerFeeKes,
    buyerTotalKes: subtotalKes + buyerFeeKes,
    sellerPayoutKes: Math.max(0, subtotalKes - sellerFeeKes),
  };
}

/**
 * Normalizes Kenyan mobile numbers (07..., 01..., +2547..., 2547...) to 254XXXXXXXXX.
 * Returns null if the input cannot be normalized to a valid Kenyan mobile number.
 */
export function normalizeKenyanPhone(raw: string): string | null {
  const digits = raw.replace(/[\s\-()]/g, "").replace(/^\+/, "");

  let normalized = digits;
  if (/^0[71]\d{8}$/.test(digits)) {
    normalized = `254${digits.slice(1)}`;
  } else if (/^[71]\d{8}$/.test(digits)) {
    normalized = `254${digits}`;
  }

  if (!/^254[71]\d{8}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

const SHORT_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function generateShortCode(length = 5): string {
  let code = "";
  for (let i = 0; i < length; i += 1) {
    const idx = Math.floor(Math.random() * SHORT_CODE_ALPHABET.length);
    code += SHORT_CODE_ALPHABET[idx];
  }
  return code;
}
