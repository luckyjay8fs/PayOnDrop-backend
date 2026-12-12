import { Router, type Request, type Response } from "express";
import { getBackendEnv } from "../config/env.js";
import {
  clampDeliveryWindowHours,
  formatDeliveryDuration,
  formatOrderNumber,
  generateShortCode,
  getGracePeriodHours,
  normalizeKenyanPhone,
} from "../lib/escrow.js";
import { calculateServerOrderAmounts } from "../lib/fees.js";
import { MAX_PIN_ATTEMPTS, verifyPinHash } from "../lib/pin.js";
import { createRateLimiter } from "../lib/rateLimit.js";
import {
  createServiceRoleClient,
  createSupabaseClient,
} from "../lib/supabase.js";
import { triggerAutomatedSplitPayout } from "../services/payout.js";
import { sendRiderDispatchSms, sendSms } from "../services/sms.js";
import { resolveRegisteredUserEmail, sendEmail } from "../services/email.js";
import type { FeePayer, Order, OrderItem } from "../types/order.js";

export const ordersRouter = Router();

const verifyPinRateLimit = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 15,
  keyPrefix: "verify-pin",
});

const notReceivedRateLimit = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 10,
  keyPrefix: "not-received",
});

interface CreateOrderBody {
  item_name?: string;
  item_description?: string;
  item_images?: string[];
  items?: OrderItem[];
  item_price?: number;
  price_kes?: number;
  delivery_fee?: number;
  delivery_fee_kes?: number;
  fee_payer?: FeePayer;
  delivery_window_hours?: number;
  compliance_attested?: boolean;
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
    const deliveryFee = Number(
      body.delivery_fee ?? body.delivery_fee_kes ?? 0
    );
    const feePayer: FeePayer =
      body.fee_payer === "seller" || body.fee_payer === "split"
        ? body.fee_payer
        : "buyer";

    if (!Number.isFinite(deliveryFee) || deliveryFee < 0) {
      res.status(400).json({ error: "Delivery fee cannot be negative." });
      return;
    }

    let itemName = body.item_name?.trim() ?? "";
    let itemDescription = body.item_description?.trim() ?? null;
    let itemImages = Array.isArray(body.item_images)
      ? body.item_images.filter(
          (url): url is string => typeof url === "string" && url.trim().length > 0
        )
      : [];
    let itemPrice = Number(body.item_price ?? body.price_kes);
    let orderItems: OrderItem[] = [];

    if (Array.isArray(body.items) && body.items.length > 0) {
      const normalizedItems: OrderItem[] = [];
      for (const rawItem of body.items) {
        const name = rawItem?.name?.trim() ?? "";
        const price = Math.round(Number(rawItem?.price));
        if (!name) {
          res.status(400).json({ error: "Each item must have a name." });
          return;
        }
        if (!Number.isFinite(price) || price <= 0) {
          res.status(400).json({
            error: `Item "${name}" must have a price greater than KES 0.`,
          });
          return;
        }
        const images = Array.isArray(rawItem.images)
          ? rawItem.images.filter(
              (u): u is string => typeof u === "string" && u.trim().length > 0
            )
          : [];
        normalizedItems.push({
          name,
          price,
          description: rawItem.description?.trim() || null,
          images,
        });
      }

      orderItems = normalizedItems;
      itemPrice = normalizedItems.reduce((sum, it) => sum + it.price, 0);
      itemName =
        normalizedItems.length === 1
          ? normalizedItems[0].name
          : normalizedItems.length <= 3
            ? normalizedItems.map((it) => it.name).join(", ")
            : `${normalizedItems[0].name} + ${normalizedItems.length - 1} more`;
      if (!itemDescription) {
        itemDescription = `${normalizedItems.length} item${normalizedItems.length === 1 ? "" : "s"} bundled`;
      }
      if (itemImages.length === 0) {
        itemImages = normalizedItems.flatMap((it) => it.images ?? []);
      }
    } else {
      if (!itemName) {
        res.status(400).json({ error: "Item name is required." });
        return;
      }
      if (!Number.isFinite(itemPrice) || itemPrice <= 0) {
        res
          .status(400)
          .json({ error: "Item price must be greater than KES 0." });
        return;
      }
    }

    if (itemImages.length === 0) {
      res.status(400).json({
        error:
          "At least one clear photo of the item is required to create an escrow link.",
      });
      return;
    }

    // Strictly compute platform_fee (0.8% of grand items total) and gateway_fee on the server
    const amounts = calculateServerOrderAmounts(itemPrice, deliveryFee);
    const deliveryWindowHours = clampDeliveryWindowHours(
      body.delivery_window_hours
    );
    const gracePeriodHours = getGracePeriodHours(deliveryWindowHours);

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
          item_description: itemDescription,
          item_images: itemImages,
          order_items: orderItems,
          item_price: amounts.itemPriceKes,
          delivery_fee: amounts.deliveryFeeKes,
          platform_fee: amounts.platformFeeKes,
          gateway_fee: amounts.gatewayFeeKes,
          fee_payer: feePayer,
          delivery_window_hours: deliveryWindowHours,
          grace_period_hours: gracePeriodHours,
          status: "link_sent",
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

    await supabase.rpc("log_order_event", {
      p_order_id: insertedOrder.id,
      p_event_type: "order_created",
      p_metadata: {
        short_code: insertedOrder.short_code,
        order_number: formatOrderNumber(insertedOrder.short_code),
        photo_count: itemImages.length,
        compliance_attested: Boolean(body.compliance_attested),
      },
    });

    const shareUrl = `/p/${insertedOrder.short_code}`;
    const shareFullUrl = `${env.frontendUrl.replace(/\/$/, "")}${shareUrl}`;

    res.status(201).json({
      ok: true,
      platform_fee: amounts.platformFeeKes,
      gateway_fee: amounts.gatewayFeeKes,
      buyer_total_kes: amounts.buyerTotalKes,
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

    const { order_id, rider_phone, buyer_email } = (req.body ?? {}) as {
      order_id?: string;
      rider_phone?: string;
      buyer_email?: string;
    };
    const orderId = order_id?.trim();
    const normalizedRiderPhone = rider_phone
      ? normalizeKenyanPhone(rider_phone)
      : null;
    const trimmedBuyerEmail = buyer_email?.trim() || null;

    if (!orderId) {
      res.status(400).json({ error: "Missing order_id." });
      return;
    }

    if (!normalizedRiderPhone) {
      res.status(400).json({
        error:
          "Invalid delivery contact phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
      });
      return;
    }

    const dispatchedIso = new Date().toISOString();
    const supabase = createSupabaseClient(token);
    const { data: updatedOrder, error: updateError } = await supabase
      .from("orders")
      .update({
        rider_phone: normalizedRiderPhone,
        status: "dispatched",
        dispatched_at: dispatchedIso,
        ...(trimmedBuyerEmail ? { buyer_email: trimmedBuyerEmail } : {}),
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
      p_metadata: { rider_phone: normalizedRiderPhone, verify_url: verifyUrl },
    });

    const sms = await sendRiderDispatchSms({
      riderPhone: normalizedRiderPhone,
      itemName: typedOrder.item_name,
      shortCode: typedOrder.short_code,
      verifyUrl,
    });

    const orderNo = formatOrderNumber(typedOrder.short_code);
    const orderUrl = `${env.frontendUrl.replace(/\/$/, "")}/p/${typedOrder.short_code}`;
    const windowHours = clampDeliveryWindowHours(
      typedOrder.delivery_window_hours
    );
    const graceHours =
      typedOrder.grace_period_hours ?? getGracePeriodHours(windowHours);
    const windowLabel = formatDeliveryDuration(windowHours);
    const deadlineDelivery = new Date(
      new Date(typedOrder.dispatched_at ?? dispatchedIso).getTime() +
        windowHours * 60 * 60 * 1000
    ).toUTCString();

    const buyerEmail =
      typedOrder.buyer_email?.trim() ||
      (await resolveRegisteredUserEmail(typedOrder.buyer_id));

    if (typedOrder.buyer_phone) {
      await sendSms(
        typedOrder.buyer_phone,
        `PayOnDrop: Order ${orderNo} (${typedOrder.item_name}) has been dispatched! ${windowLabel} delivery window ends ${deadlineDelivery}. Track live timer or report non-delivery: ${orderUrl}`
      );
    }

    if (buyerEmail) {
      await sendEmail({
        to: buyerEmail,
        subject: `Order Dispatched — ${windowLabel} Delivery Window Started (${orderNo})`,
        text: `PayOnDrop: Your Order ${orderNo} (${typedOrder.item_name}) has been dispatched.\n\nEstimated Delivery Window (${windowLabel}) Deadline: ${deadlineDelivery}\nLive Countdown & Order Page: ${orderUrl}\n\nInspect your order upon arrival before sharing your 5-digit Release PIN. If your order has not arrived before the ${windowLabel} window ends, tap "Order Not Delivered" on your order page to start a ${graceHours}-hour seller grace period (which triggers an automatic refund if still undelivered).`,
      });
    }

    const serviceClient = createServiceRoleClient();
    await serviceClient.rpc("log_order_event", {
      p_order_id: typedOrder.id,
      p_event_type: "buyer_notified_dispatched",
      p_metadata: {
        order_number: orderNo,
        buyer_phone: typedOrder.buyer_phone,
        buyer_email: buyerEmail,
        delivery_window_hours: windowHours,
        grace_period_hours: graceHours,
        delivery_window_ends_at: deadlineDelivery,
      },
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

    const { short_code, rejection_reason, resolution_preference } = (req.body ??
      {}) as {
      short_code?: string;
      rejection_reason?: string;
      resolution_preference?: "refund_only" | "request_replacement";
    };
    const resolutionPreference =
      resolution_preference === "request_replacement"
        ? "request_replacement"
        : "refund_only";
    const shortCode = short_code?.trim();
    const reason = rejection_reason?.trim() ?? "";
    if (!shortCode) {
      res.status(400).json({ error: "Missing order short_code." });
      return;
    }

    if (reason.length < 3) {
      res.status(400).json({
        error: "Please provide a reason for rejecting this item before refunding.",
      });
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const supabase = createSupabaseClient(token || undefined);

    let buyerUserId: string | null = null;
    if (token) {
      const { data: userData } = await supabase.auth.getUser(token);
      buyerUserId = userData.user?.id ?? null;
    }

    if (resolutionPreference === "request_replacement") {
      const { data: replacementOrder, error: replaceError } = await supabase.rpc(
        "request_replacement_on_delivery",
        {
          p_short_code: shortCode,
          p_rejection_reason: reason,
        }
      );

      if (replaceError || !replacementOrder) {
        res.status(400).json({
          error:
            replaceError?.message ??
            "Failed to request replacement on delivery.",
        });
        return;
      }

      const finalOrder = replacementOrder as Order;
      const serviceClient = createServiceRoleClient();
      const { data: sellerProfile } = await serviceClient
        .from("profiles")
        .select("mpesa_phone")
        .eq("id", finalOrder.seller_id)
        .maybeSingle();

      const sellerPhone =
        (sellerProfile as { mpesa_phone?: string | null } | null)?.mpesa_phone ??
        null;
      const orderNo = formatOrderNumber(finalOrder.short_code);
      const sellerAlert = `PayOnDrop: Buyer rejected Order ${orderNo} on delivery (Reason: ${reason}) and requested a replacement item. Item Price stays held in escrow; buyer will pay a new Delivery Fee to reactivate ${orderNo} for dispatch.`;

      if (env.useMockGateway || !env.atApiKey) {
        console.log(
          `[PayOnDrop Mock SMS -> Seller ${sellerPhone ? `+${sellerPhone}` : finalOrder.seller_id}] ${sellerAlert}`
        );
      } else if (sellerPhone) {
        await sendSms(sellerPhone, sellerAlert);
      }

      await serviceClient.rpc("log_order_event", {
        p_order_id: finalOrder.id,
        p_event_type: "seller_notified_rejected",
        p_metadata: {
          order_number: orderNo,
          seller_phone: sellerPhone,
          resolution_preference: resolutionPreference,
        },
      });

      const [sellerEmail, buyerEmail] = await Promise.all([
        resolveRegisteredUserEmail(finalOrder.seller_id),
        resolveRegisteredUserEmail(finalOrder.buyer_id),
      ]);

      if (sellerEmail) {
        await sendEmail({
          to: sellerEmail,
          subject: `Replacement Requested — Order ${orderNo}`,
          text: sellerAlert,
        });
      }

      if (buyerEmail) {
        await sendEmail({
          to: buyerEmail,
          subject: `Replacement Delivery Fee Required — Order ${orderNo}`,
          text: `PayOnDrop: Your Item Price (KES ${Number(finalOrder.item_price)}) remains safely held in escrow for Order ${orderNo}. Open your order link and pay the new Delivery Fee to reactivate delivery for your replacement item.`,
        });
      }

      res.json({
        ok: true,
        resolution_preference: resolutionPreference,
        order: finalOrder,
      });
      return;
    }

    const { data: rejectedOrder, error } = await supabase.rpc(
      "reject_order_at_gate",
      {
        p_short_code: shortCode,
        p_buyer_user_id: buyerUserId,
        p_rejection_reason: reason,
      }
    );

    if (error || !rejectedOrder) {
      res.status(400).json({
        error: error?.message ?? "Failed to reject order at gate.",
      });
      return;
    }

    const finalOrder = rejectedOrder as Order;
    const refundAmount = Math.max(0, Number(finalOrder.item_price));
    const paymentMethod =
      finalOrder.payment_method === "card"
        ? "card"
        : finalOrder.payment_method === "airtel_money"
          ? "airtel_money"
          : "mpesa";
    const paymentReference =
      finalOrder.payment_reference ?? finalOrder.kopo_kopo_ref ?? null;
    const useMock =
      env.useMockGateway ||
      !env.kopoKopoClientId ||
      !env.kopoKopoClientSecret;

    let refundGatewayRef: string | null = null;
    const refundCurrency = finalOrder.payment_currency ?? "KES";
    const refundFxRate = Number(finalOrder.fx_rate ?? 1) || 1;
    const refundPaymentAmount =
      refundCurrency === "KES"
        ? refundAmount
        : Number((refundAmount * refundFxRate).toFixed(2));

    if (refundAmount > 0) {
      if (useMock) {
        refundGatewayRef = `K2REFUNDMOCK-${finalOrder.short_code.toUpperCase()}`;
        console.log(
          `[MOCK REFUND] Refunded ${refundCurrency} ${refundPaymentAmount} (KES ${refundAmount}) to original ${paymentMethod}`
        );
      } else {
        // Kopo Kopo Reversal / B2C outbound refund to original payment method
        const tokenRes = await fetch(`${env.kopoKopoBaseUrl}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: env.kopoKopoClientId,
            client_secret: env.kopoKopoClientSecret,
            grant_type: "client_credentials",
          }).toString(),
        });
        const tokenData = (await tokenRes.json()) as { access_token?: string };
        if (!tokenRes.ok || !tokenData.access_token) {
          res.status(502).json({
            error: "Kopo Kopo authentication failed while issuing refund.",
          });
          return;
        }

        if (
          (paymentMethod === "mpesa" || paymentMethod === "airtel_money") &&
          finalOrder.buyer_phone
        ) {
          const payRes = await fetch(`${env.kopoKopoBaseUrl}/api/v1/payments`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tokenData.access_token}`,
            },
            body: JSON.stringify({
              destination_type: "mobile_wallet",
              destination_reference: `+${finalOrder.buyer_phone}`,
              amount: { currency: "KES", value: refundAmount },
              metadata: {
                order_id: finalOrder.id,
                short_code: finalOrder.short_code,
                order_number: formatOrderNumber(finalOrder.short_code),
                payment_reference: paymentReference,
                refund_reason: reason,
              },
            }),
          });
          refundGatewayRef =
            payRes.headers.get("location")?.split("/").pop() ??
            paymentReference;
        } else {
          // TODO: Live Kopo Kopo Card Reversal API using paymentReference
          refundGatewayRef = paymentReference;
        }
      }

      const serviceSupabase = createSupabaseClient();
      await serviceSupabase.rpc("log_order_event", {
        p_order_id: finalOrder.id,
        p_event_type: "refund_to_original_method",
        p_metadata: {
          short_code: finalOrder.short_code,
          order_number: formatOrderNumber(finalOrder.short_code),
          payment_method: paymentMethod,
          payment_reference: paymentReference,
          buyer_phone: finalOrder.buyer_phone,
          refund_amount: refundAmount,
          refund_currency: refundCurrency,
          refund_payment_amount: refundPaymentAmount,
          fx_rate: refundFxRate,
          refund_gateway_ref: refundGatewayRef,
          resolution_preference: resolutionPreference,
        },
      });
    }

    // Immediately notify seller of rejection & return/replacement preference
    const serviceClient = createServiceRoleClient();
    const { data: sellerProfile } = await serviceClient
      .from("profiles")
      .select("mpesa_phone")
      .eq("id", finalOrder.seller_id)
      .maybeSingle();

    const sellerPhone =
      (sellerProfile as { mpesa_phone?: string | null } | null)?.mpesa_phone ??
      null;
    const orderNo = formatOrderNumber(finalOrder.short_code);
    const sellerAlert = `PayOnDrop: Buyer rejected Order ${orderNo} on delivery (Reason: ${reason}). Item Price refunded to buyer; Delivery Fee credited to your wallet. Buyer opted for a refund only; arrange return of the rejected order.`;

    if (env.useMockGateway || !env.atApiKey) {
      console.log(
        `[PayOnDrop Mock SMS -> Seller ${sellerPhone ? `+${sellerPhone}` : finalOrder.seller_id}] ${sellerAlert}`
      );
    } else if (sellerPhone) {
      await sendSms(sellerPhone, sellerAlert);
    }

    await serviceClient.rpc("log_order_event", {
      p_order_id: finalOrder.id,
      p_event_type: "seller_notified_rejected",
      p_metadata: {
        order_number: orderNo,
        seller_phone: sellerPhone,
        resolution_preference: resolutionPreference,
      },
    });

    const [sellerEmail, buyerEmail] = await Promise.all([
      resolveRegisteredUserEmail(finalOrder.seller_id),
      resolveRegisteredUserEmail(finalOrder.buyer_id),
    ]);

    if (sellerEmail) {
      await sendEmail({
        to: sellerEmail,
        subject: `Order Rejected on Delivery — Order ${orderNo}`,
        text: sellerAlert,
      });
    }

    if (buyerEmail) {
      await sendEmail({
        to: buyerEmail,
        subject: `Order Rejected & Refund Initiated — Order ${orderNo}`,
        text: `PayOnDrop: Order ${orderNo} (${finalOrder.item_name}) was marked as rejected on delivery. Your Item Price (KES ${refundAmount}) is being refunded to your original ${paymentMethod} payment method. Please return the rejected order to the delivery contact/seller.`,
      });
    }

    res.json({
      ok: true,
      refund_method: paymentMethod,
      refund_amount: refundAmount,
      refund_reference: refundGatewayRef,
      resolution_preference: resolutionPreference,
      order: finalOrder,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error ? err.message : "Unexpected error rejecting order.",
    });
  }
});

ordersRouter.post("/not-received", notReceivedRateLimit, async (req, res) => {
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
    const { data: updatedOrder, error } = await supabase.rpc(
      "report_order_not_received",
      { p_short_code: shortCode }
    );

    if (error || !updatedOrder) {
      res.status(400).json({
        error:
          error?.message ??
          "Order must be in dispatched state to report not received.",
      });
      return;
    }

    const typedOrder = updatedOrder as Order;
    const orderNo = formatOrderNumber(typedOrder.short_code);
    const orderUrl = `${env.frontendUrl.replace(/\/$/, "")}/p/${typedOrder.short_code}`;
    const graceHours =
      typedOrder.grace_period_hours ??
      getGracePeriodHours(typedOrder.delivery_window_hours);
    const graceDeadline = new Date(
      typedOrder.grace_expires_at
        ? new Date(typedOrder.grace_expires_at).getTime()
        : Date.now() + graceHours * 60 * 60 * 1000
    ).toUTCString();
    const sellerAlert = `PayOnDrop: Buyer reported Order ${orderNo} not delivered. Complete delivery within the ${graceHours}-hour grace period (before ${graceDeadline}) or the order will auto-refund.`;

    const serviceClient = createServiceRoleClient();
    const { data: sellerProfile } = await serviceClient
      .from("profiles")
      .select("mpesa_phone")
      .eq("id", typedOrder.seller_id)
      .maybeSingle();

    const sellerPhone =
      (sellerProfile as { mpesa_phone?: string | null } | null)?.mpesa_phone ??
      null;

    if (env.useMockGateway || !env.atApiKey) {
      console.log(
        `[PayOnDrop Mock SMS -> Seller ${sellerPhone ? `+${sellerPhone}` : typedOrder.seller_id}] ${sellerAlert}`
      );
    } else if (sellerPhone) {
      await sendSms(sellerPhone, sellerAlert);
    }

    if (typedOrder.buyer_phone) {
      await sendSms(
        typedOrder.buyer_phone,
        `PayOnDrop: ${graceHours}-hour grace period started for Order ${orderNo} (ends ${graceDeadline}). If still undelivered, you will receive an automatic refund. Track: ${orderUrl}`
      );
    }

    const [sellerEmail, registeredBuyerEmail] = await Promise.all([
      resolveRegisteredUserEmail(typedOrder.seller_id),
      resolveRegisteredUserEmail(typedOrder.buyer_id),
    ]);
    const buyerEmail = typedOrder.buyer_email?.trim() || registeredBuyerEmail;

    if (sellerEmail) {
      await sendEmail({
        to: sellerEmail,
        subject: `Action Required: Order ${orderNo} Not Delivered (${graceHours}h Grace)`,
        text: `${sellerAlert}\n\nOrder Link: ${orderUrl}`,
      });
    }

    if (buyerEmail) {
      await sendEmail({
        to: buyerEmail,
        subject: `${graceHours}-Hour Seller Grace Period Started — Order ${orderNo}`,
        text: `PayOnDrop: You reported Order ${orderNo} (${typedOrder.item_name}) as not delivered. Auto-release is paused and the seller has a ${graceHours}-hour grace period (ending ${graceDeadline}) to complete delivery.\n\nLive ${graceHours}h Countdown & Order Page: ${orderUrl}\n\nIf the seller does not complete delivery before the grace period expires, your Item Price + Delivery Fee will be refunded automatically to your original payment method.`,
      });
    }

    res.json({
      ok: true,
      order: typedOrder,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error reporting item not received.",
    });
  }
});

ordersRouter.post("/verify-pin", verifyPinRateLimit, async (req, res) => {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    const body = (req.body ?? {}) as {
      short_code?: string;
      rider_phone?: string;
      pin?: string;
    };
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
          "Invalid rider phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
      });
      return;
    }

    if (!/^\d{5}$/.test(pin)) {
      res.status(400).json({
        error: "Release PIN must be a 5-digit number.",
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

    if (
      typedOrder.status !== "dispatched" &&
      typedOrder.status !== "not_received"
    ) {
      res.status(409).json({
        error:
          "Order must be in dispatched or not_received state before verifying delivery PIN.",
      });
      return;
    }

    if (
      typedOrder.status === "not_received" &&
      typedOrder.grace_expires_at &&
      new Date(typedOrder.grace_expires_at).getTime() <= Date.now()
    ) {
      res.status(409).json({
        error:
          "The 12-hour grace period has expired. This order is queued for auto-refund.",
      });
      return;
    }

    if (
      typedOrder.rider_phone &&
      typedOrder.rider_phone !== normalizedRiderPhone
    ) {
      res.status(403).json({
        error:
          "Rider phone number does not match the assigned rider for this order.",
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
