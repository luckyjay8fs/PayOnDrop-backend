import { Router, type Request, type Response } from "express";
import { getBackendEnv } from "../config/env.js";
import { generateShortCode, normalizeKenyanPhone } from "../lib/escrow.js";
import { calculateServerOrderAmounts } from "../lib/fees.js";
import { MAX_PIN_ATTEMPTS, verifyPinHash } from "../lib/pin.js";
import { createSupabaseClient } from "../lib/supabase.js";
import { triggerAutomatedSplitPayout } from "../services/payout.js";
import { sendRiderDispatchSms } from "../services/sms.js";
import type { FeePayer, Order } from "../types/order.js";

interface VerifyPinBody {
  short_code?: string;
  rider_phone?: string;
  pin?: string;
}

export const ordersRouter = Router();

interface CreateOrderBody {
  item_name?: string;
  item_price?: number;
  price_kes?: number;
  delivery_fee?: number;
  delivery_fee_kes?: number;
  fee_payer?: FeePayer;
}

async function handleCreateOrder(req: Request, res: Response) {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (!token) {
      res.status(401).json({ error: "Missing Authorization bearer token." });
      return;
    }

    const supabase = createSupabaseClient(token);
    const { data: userData, error: userError } = await supabase.auth.getUser(
      token
    );
    if (userError || !userData.user) {
      res.status(401).json({ error: "Invalid or expired seller session." });
      return;
    }

    const body = (req.body ?? {}) as CreateOrderBody;
    const itemName = body.item_name?.trim() ?? "";
    const priceKes = Number(body.item_price ?? body.price_kes);
    const deliveryFeeKes = Number(
      body.delivery_fee ?? body.delivery_fee_kes ?? 0
    );
    const feePayer = body.fee_payer;

    if (!itemName) {
      res.status(400).json({ error: "Item name is required." });
      return;
    }

    if (!Number.isFinite(priceKes) || priceKes <= 0) {
      res.status(400).json({ error: "Price must be greater than KES 0." });
      return;
    }

    if (!Number.isFinite(deliveryFeeKes) || deliveryFeeKes < 0) {
      res.status(400).json({ error: "Delivery fee cannot be negative." });
      return;
    }

    if (feePayer !== "buyer" && feePayer !== "seller" && feePayer !== "split") {
      res.status(400).json({ error: "Invalid fee_payer." });
      return;
    }

    // Strictly compute platform_fee and totals on the server; never trust client-submitted fees.
    const amounts = calculateServerOrderAmounts(
      priceKes,
      deliveryFeeKes,
      feePayer
    );

    let insertedOrder: Order | null = null;
    let lastError: string | null = null;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const shortCode = generateShortCode(6);
      const { data, error: insertError } = await supabase
        .from("orders")
        .insert({
          short_code: shortCode,
          seller_id: userData.user.id,
          item_name: itemName,
          price_kes: Math.round(priceKes),
          delivery_fee_kes: Math.round(deliveryFeeKes),
          fee_payer: feePayer,
          payondrop_fee_kes: amounts.platformFeeKes,
          buyer_total_kes: amounts.buyerTotalKes,
          seller_payout_kes: amounts.sellerPayoutKes,
          status: "created",
        })
        .select()
        .single();

      if (!insertError && data) {
        insertedOrder = data as Order;
        break;
      }

      if (insertError?.code !== "23505") {
        lastError = insertError?.message ?? "Failed to create escrow order.";
        break;
      }
      lastError = insertError.message;
    }

    if (!insertedOrder) {
      res.status(500).json({
        error: lastError ?? "Could not generate a unique escrow link.",
      });
      return;
    }

    const shareUrl = `/p/${insertedOrder.short_code}`;
    const shareFullUrl = `${env.frontendUrl.replace(/\/$/, "")}${shareUrl}`;

    res.status(201).json({
      ok: true,
      platform_fee: amounts.platformFeeKes,
      shareUrl,
      shareFullUrl,
      order: insertedOrder,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error ? err.message : "Unexpected error creating order.",
    });
  }
}

ordersRouter.post("/", handleCreateOrder);
ordersRouter.post("/create", handleCreateOrder);

ordersRouter.post("/dispatch", async (req, res) => {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (!token) {
      res.status(401).json({ error: "Missing Authorization bearer token." });
      return;
    }

    const { order_id, rider_phone } = (req.body ?? {}) as {
      order_id?: string;
      rider_phone?: string;
    };
    const orderId = order_id?.trim();
    const normalizedRiderPhone = rider_phone
      ? normalizeKenyanPhone(rider_phone)
      : null;

    if (!orderId) {
      res.status(400).json({ error: "Missing order_id." });
      return;
    }

    if (!normalizedRiderPhone) {
      res.status(400).json({
        error:
          "Invalid Kenyan rider phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
      });
      return;
    }

    const supabase = createSupabaseClient(token);
    const { data: updatedOrder, error: updateError } = await supabase
      .from("orders")
      .update({
        rider_phone: normalizedRiderPhone,
        status: "dispatched",
        dispatched_at: new Date().toISOString(),
      })
      .eq("id", orderId)
      .eq("status", "paid_held")
      .select()
      .single();

    if (updateError || !updatedOrder) {
      res.status(400).json({
        error:
          updateError?.message ??
          "Unable to dispatch order. Ensure it is in paid_held state.",
      });
      return;
    }

    const typedOrder = updatedOrder as Order;
    const verifyPath = `/verify/${typedOrder.short_code}`;
    const verifyUrl = `${env.frontendUrl.replace(/\/$/, "")}${verifyPath}`;

    await supabase.rpc("log_order_event", {
      p_order_id: typedOrder.id,
      p_event_type: "dispatched",
      p_actor_role: "seller",
      p_actor_phone: normalizedRiderPhone,
      p_metadata: { verify_url: verifyUrl },
    });

    const sms = await sendRiderDispatchSms({
      riderPhone: normalizedRiderPhone,
      itemName: typedOrder.item_name,
      shortCode: typedOrder.short_code,
      verifyUrl,
    });

    res.json({
      ok: true,
      verifyUrl: verifyPath,
      verifyFullUrl: verifyUrl,
      order: typedOrder,
      sms,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error dispatching rider.",
    });
  }
});

ordersRouter.post("/reject", async (req, res) => {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    const { short_code } = (req.body ?? {}) as { short_code?: string };
    const shortCode = short_code?.trim();
    if (!shortCode) {
      res.status(400).json({ error: "Missing order short_code." });
      return;
    }

    const supabase = createSupabaseClient();
    const { data: rejectedOrder, error } = await supabase.rpc(
      "reject_order_at_gate",
      {
        p_short_code: shortCode,
      }
    );

    if (error || !rejectedOrder) {
      res.status(400).json({
        error: error?.message ?? "Failed to reject order at gate.",
      });
      return;
    }

    res.json({
      ok: true,
      order: rejectedOrder as Order,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error ? err.message : "Unexpected error rejecting order.",
    });
  }
});

ordersRouter.post("/:shortCode/dispatch", async (req, res) => {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (!token) {
      res.status(401).json({ error: "Missing Authorization bearer token." });
      return;
    }

    const shortCode = req.params.shortCode?.trim();
    const { rider_phone } = (req.body ?? {}) as { rider_phone?: string };
    const normalizedRiderPhone = rider_phone
      ? normalizeKenyanPhone(rider_phone)
      : null;

    if (!shortCode) {
      res.status(400).json({ error: "Missing order short_code." });
      return;
    }

    if (!normalizedRiderPhone) {
      res.status(400).json({
        error:
          "Invalid Kenyan rider phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
      });
      return;
    }

    const supabase = createSupabaseClient(token);
    const { data: updatedOrder, error: updateError } = await supabase
      .from("orders")
      .update({
        rider_phone: normalizedRiderPhone,
        status: "dispatched",
      })
      .eq("short_code", shortCode)
      .eq("status", "paid_held")
      .select()
      .single();

    if (updateError || !updatedOrder) {
      res.status(400).json({
        error:
          updateError?.message ??
          "Unable to dispatch order. Ensure it is in paid_held state.",
      });
      return;
    }

    const typedOrder = updatedOrder as Order;
    const verifyUrl = `${env.frontendUrl.replace(/\/$/, "")}/verify/${typedOrder.short_code}`;

    await supabase.rpc("log_order_event", {
      p_order_id: typedOrder.id,
      p_event_type: "rider_dispatched",
      p_actor_role: "seller",
      p_actor_phone: normalizedRiderPhone,
      p_metadata: { verify_url: verifyUrl },
    });

    const sms = await sendRiderDispatchSms({
      riderPhone: normalizedRiderPhone,
      itemName: typedOrder.item_name,
      shortCode: typedOrder.short_code,
      verifyUrl,
    });

    await supabase.rpc("log_order_event", {
      p_order_id: typedOrder.id,
      p_event_type: sms.ok
        ? "rider_dispatch_sms_sent"
        : "rider_dispatch_sms_failed",
      p_actor_role: "system",
      p_actor_phone: normalizedRiderPhone,
      p_metadata: sms,
    });

    res.json({
      ok: true,
      order: typedOrder,
      sms,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error dispatching rider.",
    });
  }
});

ordersRouter.post("/verify-pin", async (req, res) => {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    const body = (req.body ?? {}) as VerifyPinBody;
    const shortCode = body.short_code?.trim();
    const normalizedRiderPhone = body.rider_phone
      ? normalizeKenyanPhone(body.rider_phone)
      : null;
    const pin = body.pin?.trim() ?? "";

    if (!shortCode) {
      res.status(400).json({ error: "Missing order short_code." });
      return;
    }

    if (!normalizedRiderPhone) {
      res.status(400).json({
        error:
          "Invalid Kenyan rider phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
      });
      return;
    }

    if (!/^\d{4}$/.test(pin)) {
      res.status(400).json({
        error: "Release PIN must be a 4-digit number.",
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

    if (typedOrder.status === "completed") {
      res.status(409).json({ error: "This order has already been completed." });
      return;
    }

    if (typedOrder.status !== "dispatched") {
      res.status(409).json({
        error: "Order must be in dispatched state before verifying delivery PIN.",
      });
      return;
    }

    if (
      typedOrder.rider_phone &&
      typedOrder.rider_phone !== normalizedRiderPhone
    ) {
      res.status(403).json({
        error: "Rider phone number does not match the assigned rider for this order.",
      });
      return;
    }

    const attempts = typedOrder.pin_attempts ?? 0;
    if (attempts >= MAX_PIN_ATTEMPTS) {
      res.status(429).json({
        error:
          "Maximum PIN attempts (3) exceeded. Please contact the seller or support.",
        attemptsRemaining: 0,
      });
      return;
    }

    const isMatch = verifyPinHash(pin, typedOrder.pin_hash);
    if (!isMatch) {
      const { data: newAttempts, error: attemptErr } = await supabase.rpc(
        "record_failed_pin_attempt",
        {
          p_short_code: typedOrder.short_code,
          p_rider_phone: normalizedRiderPhone,
        }
      );

      const updatedAttempts =
        typeof newAttempts === "number" ? newAttempts : attempts + 1;
      const attemptsRemaining = Math.max(0, MAX_PIN_ATTEMPTS - updatedAttempts);

      if (attemptErr) {
        res.status(500).json({ error: attemptErr.message });
        return;
      }

      res.status(attemptsRemaining === 0 ? 429 : 401).json({
        error:
          attemptsRemaining === 0
            ? "Incorrect PIN. Maximum 3 attempts reached — verification locked."
            : `Incorrect Release PIN. ${attemptsRemaining} attempt${attemptsRemaining === 1 ? "" : "s"} remaining.`,
        attemptsRemaining,
      });
      return;
    }

    const { data: completedOrder, error: completeError } = await supabase.rpc(
      "complete_order_with_pin",
      {
        p_short_code: typedOrder.short_code,
        p_rider_phone: normalizedRiderPhone,
      }
    );

    if (completeError || !completedOrder) {
      res.status(500).json({
        error: completeError?.message ?? "Failed to complete order.",
      });
      return;
    }

    const finalOrder = completedOrder as Order;
    const payout = await triggerAutomatedSplitPayout(finalOrder);

    await supabase.rpc("log_order_event", {
      p_order_id: finalOrder.id,
      p_event_type: "split_payout_triggered",
      p_actor_role: "system",
      p_actor_phone: normalizedRiderPhone,
      p_metadata: payout,
    });

    res.json({
      ok: true,
      order: finalOrder,
      payout,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error verifying rider PIN.",
    });
  }
});
