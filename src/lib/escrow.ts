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

export const MIN_DELIVERY_WINDOW_HOURS = 2;
export const MAX_DELIVERY_WINDOW_HOURS = 336; // 2 weeks
export const DEFAULT_DELIVERY_WINDOW_HOURS = 48;

export function clampDeliveryWindowHours(hours: number | null | undefined): number {
  const num = Math.round(Number(hours ?? DEFAULT_DELIVERY_WINDOW_HOURS));
  if (!Number.isFinite(num)) return DEFAULT_DELIVERY_WINDOW_HOURS;
  return Math.min(MAX_DELIVERY_WINDOW_HOURS, Math.max(MIN_DELIVERY_WINDOW_HOURS, num));
}

export function getGracePeriodHours(deliveryWindowHours: number | null | undefined): number {
  const h = clampDeliveryWindowHours(deliveryWindowHours);
  if (h <= 6) return 2;
  if (h < 24) return 6;
  if (h <= 168) return 12;
  return 24;
}

export function formatDeliveryDuration(hours: number | null | undefined): string {
  const h = clampDeliveryWindowHours(hours);
  if (h === 168) return "1 Week";
  if (h === 336) return "2 Weeks";
  if (h % 24 === 0 && h >= 24) {
    const days = h / 24;
    return `${days} ${days === 1 ? "Day" : "Days"}`;
  }
  return `${h} Hours`;
}
