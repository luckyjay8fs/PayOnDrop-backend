export interface CurrencyOption {
  code: string;
  kesPerUnit: number;
  decimals: number;
}

export const SUPPORTED_CARD_CURRENCIES: CurrencyOption[] = [
  { code: "KES", kesPerUnit: 1, decimals: 0 },
  { code: "USD", kesPerUnit: 129, decimals: 2 },
  { code: "EUR", kesPerUnit: 138, decimals: 2 },
  { code: "GBP", kesPerUnit: 163, decimals: 2 },
  { code: "CAD", kesPerUnit: 92, decimals: 2 },
  { code: "AUD", kesPerUnit: 83, decimals: 2 },
  { code: "AED", kesPerUnit: 35.1, decimals: 2 },
  { code: "ZAR", kesPerUnit: 7.1, decimals: 2 },
  { code: "UGX", kesPerUnit: 0.035, decimals: 0 },
  { code: "TZS", kesPerUnit: 0.049, decimals: 0 },
  { code: "NGN", kesPerUnit: 0.082, decimals: 0 },
];

export function convertKesToCurrency(
  amountKes: number,
  currencyCode: string | null | undefined
): { currency: string; amount: number; fxRate: number } {
  const upper = (currencyCode ?? "KES").trim().toUpperCase();
  const opt =
    SUPPORTED_CARD_CURRENCIES.find((c) => c.code === upper) ??
    SUPPORTED_CARD_CURRENCIES[0];
  if (opt.code === "KES") {
    return { currency: "KES", amount: Math.round(amountKes), fxRate: 1 };
  }
  const factor = Math.pow(10, opt.decimals);
  const converted = Math.round((amountKes / opt.kesPerUnit) * factor) / factor;
  return {
    currency: opt.code,
    amount: converted,
    fxRate: opt.kesPerUnit,
  };
}
