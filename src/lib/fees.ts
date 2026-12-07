/**
 * Server-side only Fee & Kopo Kopo Pass-Through Engine.
 */

export function calculatePlatformFee(itemPriceKes: number): number {
  if (itemPriceKes <= 499) {
    return 0;
  }
  // 0.8% pure profit on item price strictly over KES 499, rounded to nearest shilling
  return Math.round(itemPriceKes * 0.008);
}

/**
 * Exact Kopo Kopo Lipa na M-PESA collection rates:
 * - subtotal <= 500: 0
 * - subtotal < 36365: Math.ceil(subtotal * 0.0055) (0.55%)
 * - subtotal >= 36365: 200 (KES 200 flat cap)
 */
export function calculateKopoKopoCollectionFee(subtotalKes: number): number {
  if (subtotalKes <= 500) {
    return 0;
  }
  if (subtotalKes < 36365) {
    return Math.ceil(subtotalKes * 0.0055);
  }
  return 200;
}

export interface ServerOrderAmounts {
  itemPriceKes: number;
  deliveryFeeKes: number;
  subtotalKes: number;
  gatewayFeeKes: number;
  platformFeeKes: number;
  buyerTotalKes: number;
  sellerPayoutKes: number;
}

export function calculateServerOrderAmounts(
  itemPriceKes: number,
  deliveryFeeKes: number
): ServerOrderAmounts {
  const safeItemPrice = Math.max(0, Math.round(itemPriceKes));
  const safeDeliveryFee = Math.max(0, Math.round(deliveryFeeKes));
  const subtotalKes = safeItemPrice + safeDeliveryFee;
  const gatewayFeeKes = calculateKopoKopoCollectionFee(subtotalKes);
  const platformFeeKes = calculatePlatformFee(safeItemPrice);

  return {
    itemPriceKes: safeItemPrice,
    deliveryFeeKes: safeDeliveryFee,
    subtotalKes,
    gatewayFeeKes,
    platformFeeKes,
    buyerTotalKes: safeItemPrice + safeDeliveryFee + gatewayFeeKes,
    sellerPayoutKes: Math.max(0, subtotalKes - platformFeeKes),
  };
}
