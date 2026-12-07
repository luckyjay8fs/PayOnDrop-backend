import {
  calculateKopoKopoCollectionFee,
  calculatePlatformFee,
} from "./fees.js";

export { calculateKopoKopoCollectionFee, calculatePlatformFee };

export function calculateEscrowBreakdown(
  itemPriceKes: number,
  deliveryFeeKes: number
) {
  const safePrice = Math.max(0, Math.round(itemPriceKes));
  const safeDelivery = Math.max(0, Math.round(deliveryFeeKes));
  const subtotalKes = safePrice + safeDelivery;
  const gatewayFeeKes = calculateKopoKopoCollectionFee(subtotalKes);
  const platformFeeKes = calculatePlatformFee(safePrice);

  return {
    subtotalKes,
    gatewayFeeKes,
    platformFeeKes,
    buyerTotalKes: safePrice + safeDelivery + gatewayFeeKes + platformFeeKes,
    sellerPayoutKes: subtotalKes,
  };
}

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

export function formatOrderNumber(shortCode: string): string {
  return `POD-${shortCode.trim().toUpperCase()}`;
}

export function generateShortCode(length = 6): string {
  let code = "";
  for (let i = 0; i < length; i += 1) {
    const idx = Math.floor(Math.random() * SHORT_CODE_ALPHABET.length);
    code += SHORT_CODE_ALPHABET[idx];
  }
  return code;
}
