import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import { getBackendEnv } from "../config/env.js";
import { convertKesToCurrency } from "../lib/currency.js";
import {
  calculateKopoKopoCollectionFee,
  formatOrderNumber,
  normalizeKenyanPhone,
} from "../lib/escrow.js";
import { hashPin } from "../lib/pin.js";
import { createSupabaseClient } from "../lib/supabase.js";
import { sendBuyerPinSms, sendSms } from "../services/sms.js";
import { resolveRegisteredUserEmail, sendEmail } from "../services/email.js";
import type { Order, PaymentMethod } from "../types/order.js";

interface StkPushBody {
  short_code?: string;
  buyer_phone?: string;
  payment_method?: PaymentMethod;
  payment_currency?: string;
  cardholder_name?: string;
  buyer_email?: string;
}

function resolvePaymentChannel(method: PaymentMethod): string {
  if (method === "airtel_money") return "Airtel Money";
  if (method === "card") return "Card";
  return "M-PESA STK Push";
}

export const paymentsRouter = Router();

async function handleKopoKopoStkPush(req: Request, res: Response) {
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
    const paymentMethod: PaymentMethod =
      body.payment_method === "airtel_money"
        ? "airtel_money"
        : body.payment_method === "card"
          ? "card"
          : "mpesa";

    if (!shortCode) {
      res.status(400).json({ error: "Missing order short_code." });
      return;
    }

    if (!normalizedPhone) {
      res.status(400).json({
        error:
          "Invalid M-Pesa phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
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
    if (
      typedOrder.status !== "link_sent" &&
      typedOrder.status !== "requested"
    ) {
      res
        .status(409)
        .json({ error: "This order has already been paid or closed." });
      return;
    }

    const checkoutTotalKes =
      Number(typedOrder.item_price) +
      Number(typedOrder.delivery_fee) +
      Number(typedOrder.gateway_fee) +
      Number(typedOrder.platform_fee);
    const quote =
      paymentMethod === "card"
        ? convertKesToCurrency(checkoutTotalKes, body.payment_currency)
        : { currency: "KES", amount: checkoutTotalKes, fxRate: 1 };

    if (paymentMethod === "card") {
      if (!body.cardholder_name?.trim() || !body.buyer_email?.trim()) {
        res.status(400).json({
          error: "Cardholder full name and email are required for card checkout.",
        });
        return;
      }
      // TODO: For live card acquiring, initialize Paystack / Flutterwave / Pesapal
      // hosted checkout and return { ok: true, checkout_url } before settling via webhook.
    }

    const useMock =
      env.useMockGateway ||
      !env.kopoKopoClientId ||
      !env.kopoKopoClientSecret ||
      !env.kopoKopoTillNumber;

    let kopoKopoRef: string;
    let gatewayPayload: Record<string, unknown>;
    let mode: "live" | "mock" = "mock";

    if (!useMock) {
      // Kopo Kopo K2 Connect V2 OAuth + Incoming Payment STK Push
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
        res.status(502).json({ error: "Kopo Kopo authentication failed." });
        return;
      }

      const stkRes = await fetch(
        `${env.kopoKopoBaseUrl}/api/v1/incoming_payments`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenData.access_token}`,
          },
          body: JSON.stringify({
            payment_channel: resolvePaymentChannel(paymentMethod),
            till_number: env.kopoKopoTillNumber,
            subscriber: {
              phone_number: `+${normalizedPhone}`,
            },
            amount: {
              currency: "KES",
              value: checkoutTotalKes,
            },
            metadata: {
              short_code: typedOrder.short_code,
              order_id: typedOrder.id,
              order_number: formatOrderNumber(typedOrder.short_code),
            },
          }),
        }
      );

      if (!stkRes.ok) {
        const errBody = await stkRes.text();
        res.status(502).json({
          error: `Kopo Kopo STK Push failed: ${errBody || stkRes.statusText}`,
        });
        return;
      }

      mode = "live";
      kopoKopoRef =
        stkRes.headers.get("location")?.split("/").pop() ??
        `K2-${typedOrder.short_code.toUpperCase()}`;
      gatewayPayload = {
        provider: "kopokopo-k2-v2",
        location: stkRes.headers.get("location"),
        reference: kopoKopoRef,
      };
    } else {
      kopoKopoRef = `K2MOCK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      gatewayPayload = {
        provider: "kopokopo-k2-v2-mock",
        reference: kopoKopoRef,
        amount_kes: checkoutTotalKes,
        phone_number: `+${normalizedPhone}`,
        status: "Success",
      };
    }

    // Generate random 4-digit Release PIN and hash it with Node crypto (sha256)
    const releasePin = crypto.randomInt(1000, 10000).toString();
    const pinHash = hashPin(releasePin);

    const { data: updatedOrder, error: rpcError } = await supabase.rpc(
      "pay_order",
      {
        p_short_code: typedOrder.short_code,
        p_buyer_phone: normalizedPhone,
        p_pin_hash: pinHash,
        p_kopo_kopo_ref: kopoKopoRef,
        p_gateway_fee: Number(typedOrder.gateway_fee),
        p_payment_method: paymentMethod,
        p_payment_reference: kopoKopoRef,
        p_payment_currency: quote.currency,
        p_payment_amount: quote.amount,
        p_fx_rate: quote.fxRate,
      }
    );

    if (rpcError || !updatedOrder) {
      res.status(500).json({
        error: rpcError?.message ?? "Failed to update escrow order.",
      });
      return;
    }

    const finalOrder = updatedOrder as Order;
    const buyerSms = await sendBuyerPinSms({
      buyerPhone: normalizedPhone,
      itemName: finalOrder.item_name,
      shortCode: finalOrder.short_code,
      releasePin,
    });

    // Notify seller: "Payment secured in escrow"
    const { data: sellerProfile } = await supabase
      .from("profiles")
      .select("mpesa_phone")
      .eq("id", finalOrder.seller_id)
      .maybeSingle();

    const sellerPhone =
      (sellerProfile as { mpesa_phone?: string | null } | null)?.mpesa_phone ??
      null;
    let sellerSmsResult = null;
    if (sellerPhone) {
      sellerSmsResult = await sendSms(
        sellerPhone,
        `PayOnDrop: Payment secured in escrow for Order #${finalOrder.short_code} (KES ${Number(finalOrder.item_price)}). You may now dispatch your order using your chosen delivery method.`
      );
    }

    if (useMock) {
      console.log(
        `[PayOnDrop Mock SMS -> Buyer +${normalizedPhone}] p/${finalOrder.short_code} Release PIN: ${releasePin}`
      );
      console.log(
        `[PayOnDrop Mock SMS -> Seller ${sellerPhone ?? "unknown"}] PayOnDrop: Payment secured in escrow for Order #${finalOrder.short_code} (KES ${Number(finalOrder.item_price)}). You may now dispatch your order using your chosen delivery method.`
      );
    }

    const orderNo = formatOrderNumber(finalOrder.short_code);
    const [sellerEmail, registeredBuyerEmail] = await Promise.all([
      resolveRegisteredUserEmail(finalOrder.seller_id),
      resolveRegisteredUserEmail(finalOrder.buyer_id),
    ]);
    const buyerEmail = body.buyer_email?.trim() || registeredBuyerEmail;

    if (buyerEmail && buyerEmail !== finalOrder.buyer_email) {
      await supabase
        .from("orders")
        .update({ buyer_email: buyerEmail })
        .eq("id", finalOrder.id);
      finalOrder.buyer_email = buyerEmail;
    }

    if (sellerEmail) {
      await sendEmail({
        to: sellerEmail,
        subject: `Payment Secured in Escrow — Order ${orderNo}`,
        text: `PayOnDrop: Payment of KES ${Number(finalOrder.item_price)} is secured in escrow for Order ${orderNo} (${finalOrder.item_name}). You may now dispatch the order using your chosen delivery method from your dashboard.`,
      });
    }

    if (buyerEmail) {
      await sendEmail({
        to: buyerEmail,
        subject: `Release PIN & Escrow Receipt — Order ${orderNo}`,
        text: `PayOnDrop: Funds for Order ${orderNo} (${finalOrder.item_name}) are held safely in escrow. Your 4-digit Release PIN is ${releasePin}. Share this PIN ONLY after receiving and inspecting your order.`,
      });
    }

    await supabase.rpc("log_order_event", {
      p_order_id: finalOrder.id,
      p_event_type: "pin_sent",
      p_metadata: { buyer_phone: normalizedPhone, sms: buyerSms },
    });

    await supabase.rpc("log_order_event", {
      p_order_id: finalOrder.id,
      p_event_type: "seller_notified_paid",
      p_metadata: {
        seller_phone: sellerPhone,
        payment_method: paymentMethod,
        payment_reference: kopoKopoRef,
        sms: sellerSmsResult,
      },
    });

    res.json({
      ok: true,
      mode,
      gateway: gatewayPayload,
      sms: buyerSms,
      ...(useMock ? { test_pin: releasePin } : {}),
      order: finalOrder,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error initiating Kopo Kopo STK Push.",
    });
  }
}

paymentsRouter.post("/kopokopo/stk-push", handleKopoKopoStkPush);
paymentsRouter.post("/stk-push", handleKopoKopoStkPush);

paymentsRouter.post(
  "/replacement-delivery",
  async (req: Request, res: Response) => {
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
      const paymentMethod: PaymentMethod =
        body.payment_method === "airtel_money"
          ? "airtel_money"
          : body.payment_method === "card"
            ? "card"
            : "mpesa";

      if (!shortCode) {
        res.status(400).json({ error: "Missing order short_code." });
        return;
      }
      if (!normalizedPhone) {
        res.status(400).json({
          error: "Invalid phone number. Use 2547XXXXXXXX or 07XXXXXXXX.",
        });
        return;
      }
      if (paymentMethod === "card") {
        if (!body.cardholder_name?.trim() || !body.buyer_email?.trim()) {
          res.status(400).json({
            error:
              "Cardholder full name and email are required for card checkout.",
          });
          return;
        }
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
      if (typedOrder.status !== "replacement_pending") {
        res.status(409).json({
          error: "This order is not awaiting a replacement delivery fee.",
        });
        return;
      }

      const deliveryFeeKes = Math.max(0, Number(typedOrder.delivery_fee));
      const extraGatewayFee = calculateKopoKopoCollectionFee(deliveryFeeKes);
      const totalReplacementCharge = deliveryFeeKes + extraGatewayFee;
      const replacementQuote =
        paymentMethod === "card"
          ? convertKesToCurrency(totalReplacementCharge, body.payment_currency)
          : { currency: "KES", amount: totalReplacementCharge, fxRate: 1 };

      const useMock =
        env.useMockGateway ||
        !env.kopoKopoClientId ||
        !env.kopoKopoClientSecret ||
        !env.kopoKopoTillNumber;

      let kopoKopoRef: string;
      const orderNo = formatOrderNumber(typedOrder.short_code);

      if (!useMock) {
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
          res.status(502).json({ error: "Kopo Kopo authentication failed." });
          return;
        }

        const stkRes = await fetch(
          `${env.kopoKopoBaseUrl}/api/v1/incoming_payments`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tokenData.access_token}`,
            },
            body: JSON.stringify({
              payment_channel: resolvePaymentChannel(paymentMethod),
              till_number: env.kopoKopoTillNumber,
              subscriber: { phone_number: `+${normalizedPhone}` },
              amount: { currency: "KES", value: totalReplacementCharge },
              metadata: {
                short_code: typedOrder.short_code,
                order_id: typedOrder.id,
                order_number: orderNo,
                type: "replacement_delivery",
              },
            }),
          }
        );

        if (!stkRes.ok) {
          const errBody = await stkRes.text();
          res.status(502).json({
            error: `Kopo Kopo payment failed: ${errBody || stkRes.statusText}`,
          });
          return;
        }

        kopoKopoRef =
          stkRes.headers.get("location")?.split("/").pop() ??
          `K2REP-${typedOrder.short_code.toUpperCase()}`;
      } else {
        kopoKopoRef = `K2REPMOCK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      }

      const releasePin = crypto.randomInt(1000, 10000).toString();
      const pinHash = hashPin(releasePin);

      const { data: updatedOrder, error: rpcError } = await supabase.rpc(
        "pay_replacement_delivery",
        {
          p_short_code: typedOrder.short_code,
          p_buyer_phone: normalizedPhone,
          p_pin_hash: pinHash,
          p_payment_method: paymentMethod,
          p_payment_reference: kopoKopoRef,
          p_gateway_fee: extraGatewayFee,
          p_payment_currency: replacementQuote.currency,
          p_payment_amount: replacementQuote.amount,
          p_fx_rate: replacementQuote.fxRate,
        }
      );

      if (rpcError || !updatedOrder) {
        res.status(500).json({
          error:
            rpcError?.message ?? "Failed to reactivate order for replacement.",
        });
        return;
      }

      const finalOrder = updatedOrder as Order;
      const buyerSms = await sendBuyerPinSms({
        buyerPhone: normalizedPhone,
        itemName: finalOrder.item_name,
        shortCode: finalOrder.short_code,
        releasePin,
      });

      const { data: sellerProfile } = await supabase
        .from("profiles")
        .select("mpesa_phone")
        .eq("id", finalOrder.seller_id)
        .maybeSingle();

      const sellerPhone =
        (sellerProfile as { mpesa_phone?: string | null } | null)?.mpesa_phone ??
        null;
      const sellerMsg = `PayOnDrop: Replacement delivery fee (KES ${deliveryFeeKes}) paid for Order ${orderNo}. You may now dispatch the replacement item from your dashboard.`;

      if (sellerPhone) {
        await sendSms(sellerPhone, sellerMsg);
      }

      const [sellerEmail, registeredBuyerEmail] = await Promise.all([
        resolveRegisteredUserEmail(finalOrder.seller_id),
        resolveRegisteredUserEmail(finalOrder.buyer_id),
      ]);
      const buyerEmail = body.buyer_email?.trim() || registeredBuyerEmail;

      if (sellerEmail) {
        await sendEmail({
          to: sellerEmail,
          subject: `Replacement Delivery Fee Paid — Order ${orderNo}`,
          text: sellerMsg,
        });
      }

      if (buyerEmail) {
        await sendEmail({
          to: buyerEmail,
          subject: `New Release PIN for Replacement — Order ${orderNo}`,
          text: `PayOnDrop: Replacement delivery fee received for Order ${orderNo}. Your new 4-digit Release PIN is ${releasePin}. Share this PIN ONLY after receiving and inspecting your replacement order.`,
        });
      }

      res.json({
        ok: true,
        mode: useMock ? "mock" : "live",
        ...(useMock ? { test_pin: releasePin } : {}),
        sms: buyerSms,
        order: finalOrder,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : "Unexpected error processing replacement delivery fee.",
      });
    }
  }
);
