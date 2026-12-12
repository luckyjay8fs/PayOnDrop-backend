export type FeePayer = "buyer" | "seller" | "split";
export type PaymentMethod = "mpesa" | "airtel_money" | "card";
export type PayoutChannel = "mpesa" | "airtel_money" | "card_bank";

export type OrderStatus =
  | "requested"
  | "link_sent"
  | "paid_held"
  | "dispatched"
  | "completed"
  | "rejected"
  | "replacement_pending"
  | "not_received"
  | "refunded"
  | "expired";

export interface Profile {
  id: string;
  full_name: string | null;
  shop_name: string | null;
  mpesa_phone: string | null;
  wallet_balance: number;
  role: "user" | "admin";
  created_at: string;
  updated_at: string;
}

export interface OrderItem {
  name: string;
  price: number;
  description?: string | null;
  images?: string[];
}

export interface Order {
  id: string;
  short_code: string;
  seller_id: string;
  buyer_id?: string | null;
  buyer_phone: string | null;
  buyer_email?: string | null;
  rider_phone: string | null;
  item_name: string;
  item_description?: string | null;
  item_images?: string[];
  order_items?: OrderItem[];
  item_price: number;
  delivery_fee: number;
  platform_fee: number;
  gateway_fee: number;
  fee_payer: FeePayer;
  pin_hash?: string | null;
  pin_attempts?: number;
  status: OrderStatus;
  kopo_kopo_ref?: string | null;
  payment_method?: PaymentMethod;
  payment_reference?: string | null;
  payment_currency?: string | null;
  payment_amount?: number | null;
  fx_rate?: number | null;
  rejection_reason?: string | null;
  delivery_window_hours?: number | null;
  grace_period_hours?: number | null;
  delivery_deadline_at?: string | null;
  grace_expires_at?: string | null;
  dispatched_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface WalletTransaction {
  id: string;
  user_id: string | null;
  order_id: string | null;
  type:
    | "escrow_release"
    | "delivery_compensation"
    | "refund"
    | "refund_to_original_method"
    | "withdrawal"
    | "platform_fee"
    | "admin_sweep";
  amount: number;
  status: "completed" | "pending";
  payout_channel?: PayoutChannel | null;
  payout_destination?: string | null;
  created_at: string;
}
