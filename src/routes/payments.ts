import crypto from "node:crypto";
import { Router } from "express";
import { getBackendEnv } from "../config/env.js";
import { normalizeKenyanPhone } from "../lib/escrow.js";
import { hashPin } from "../lib/pin.js";
import { createSupabaseClient } from "../lib/supabase.js";
import { sendBuyerPinSms } from "../services/sms.js";
import type { Order } from "../types/order.js";

interface StkPushBody {
  short_code?: string;
  buyer_phone?: string;
}

export const paymentsRouter = Router();

paymentsRouter.post("/stk-push", async (req, res) => {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    const body = (req.body ?? {}) as StkPushBody;
    const shortCode = body.short_code?.trim();
    const normalizedPhone = body.buyer_phone
      ? normalizeKenyanPhone(body.buyer_phone)
      : null;

    if (!shortCode) {
      res.status(400).json({ error: "Missing order short_code." });
      return;
    }

    if (!normalizedPhone) {
      res.status(400).json({
        error:
          "Invalid Kenyan M-Pesa phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
      });
      return;
    }

    const supabase = createSupabaseClient();
    const { data: order, error: fetchError } = await supabase
      .from("orders")
      .select("*")
      .eq("short_code", shortCode)
      .maybeSingle();

    if (fetchError || !order) {
      res.status(404).json({ error: "Escrow order not found." });
      return;
    }

    const typedOrder = order as Order;
    if (typedOrder.status !== "created") {
      res
        .status(409)
        .json({ error: "This order has already been paid or closed." });
      return;
    }

    let intasendPayload: Record<string, unknown>;
    let mode: "live" | "sandbox" = "sandbox";

    const useMock =
      env.useMockGateway ||
      env.intasendMock ||
      !env.intasendSecretKey ||
      !env.intasendPublishableKey;

    if (!useMock) {
      // Live / IntaSend Sandbox API call: /api/v1/payment/mpesa-stk-push/
      const intasendRes = await fetch(
        `${env.intasendBaseUrl}/api/v1/payment/mpesa-stk-push/`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.intasendSecretKey}`,
          },
          body: JSON.stringify({
            public_key: env.intasendPublishableKey,
            amount: typedOrder.buyer_total_kes,
            currency: "KES",
            phone_number: normalizedPhone,
            api_ref: typedOrder.short_code,
            narrative: `PayOnDrop Escrow p/${typedOrder.short_code}`,
          }),
        }
      );

      const intasendData = (await intasendRes.json()) as Record<
        string,
        unknown
      >;
      if (!intasendRes.ok) {
        res.status(502).json({
          error:
            (intasendData.detail as string) ??
            "IntaSend M-Pesa STK Push failed.",
          intasend: intasendData,
        });
        return;
      }

      mode = "live";
      intasendPayload = intasendData;
    } else {
      // Clean mock/sandbox handler mirroring IntaSend /api/v1/payment/mpesa-stk-push/
      intasendPayload = {
        id: `mock_${crypto.randomUUID().slice(0, 8)}`,
        invoice: {
          invoice_id: `INV-${typedOrder.short_code.toUpperCase()}`,
          state: "COMPLETE",
          provider: "MPESA-STK",
          value: typedOrder.buyer_total_kes,
          currency: "KES",
          account: normalizedPhone,
          api_ref: typedOrder.short_code,
        },
        customer: {
          phone_number: normalizedPhone,
        },
        mode: "sandbox-mock",
      };
    }

    // Generate random 4-digit Release PIN and hash it with Node crypto (sha256)
    const releasePin = crypto.randomInt(1000, 10000).toString();
    const pinHash = hashPin(releasePin);

    // Transition order created -> paid_held and save pin_hash
    const { data: updatedOrder, error: rpcError } = await supabase.rpc(
      "pay_order",
      {
        p_short_code: typedOrder.short_code,
        p_buyer_phone: normalizedPhone,
        p_pin_hash: pinHash,
      }
    );

    if (rpcError || !updatedOrder) {
      res.status(500).json({
        error: rpcError?.message ?? "Failed to update escrow order.",
      });
      return;
    }

    const finalOrder = updatedOrder as Order;
    const sms = await sendBuyerPinSms({
      buyerPhone: normalizedPhone,
      itemName: finalOrder.item_name,
      shortCode: finalOrder.short_code,
      releasePin,
    });

    if (useMock) {
      console.log(
        `[PayOnDrop Mock SMS -> ${normalizedPhone}] Order p/${finalOrder.short_code} Release PIN: ${releasePin}`
      );
    }

    await supabase.rpc("log_order_event", {
      p_order_id: finalOrder.id,
      p_event_type: "pin_sent",
      p_actor_role: "system",
      p_actor_phone: normalizedPhone,
      p_metadata: sms,
    });

    res.json({
      ok: true,
      mode,
      intasend: intasendPayload,
      sms,
      ...(useMock ? { test_pin: releasePin } : {}),
      order: finalOrder,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error initiating M-Pesa STK Push.",
    });
  }
});
