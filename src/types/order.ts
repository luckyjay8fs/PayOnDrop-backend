export type FeePayer = "buyer" | "seller" | "split";

export type OrderStatus =
  | "created"
  | "paid_held"
  | "dispatched"
  | "completed"
  | "rejected"
  | "disputed"
  | "refunded";

export interface Order {
  id: string;
  short_code: string;
  seller_id: string;
  item_name: string;
  price_kes: number;
  delivery_fee_kes: number;
  fee_payer: FeePayer;
  payondrop_fee_kes: number;
  buyer_total_kes: number;
  seller_payout_kes: number;
  status: OrderStatus;
  buyer_phone: string | null;
  rider_phone: string | null;
  release_pin?: string | null;
  pin_hash?: string | null;
  pin_attempts?: number;
  dispute_photo_url?: string | null;
  dispute_reason?: string | null;
  created_at: string;
  updated_at: string;
}

export interface EscrowBreakdown {
  subtotalKes: number;
  payondropFeeKes: number;
  buyerFeeKes: number;
  sellerFeeKes: number;
  buyerTotalKes: number;
  sellerPayoutKes: number;
}
