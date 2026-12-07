import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import { getBackendEnv } from "../config/env.js";
import { normalizeKenyanPhone } from "../lib/escrow.js";
import { createSupabaseClient } from "../lib/supabase.js";
import type { Profile, WalletTransaction } from "../types/order.js";

const MIN_WITHDRAWAL_KES = 100;
const KOPOKOPO_OUTBOUND_FEE_KES = 50;

export const walletRouter = Router();

walletRouter.post("/withdraw", async (req: Request, res: Response) => {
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
      res.status(401).json({ error: "Invalid or expired user session." });
      return;
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", userData.user.id)
      .maybeSingle();

    if (profileError || !profile) {
      res.status(404).json({ error: "User profile not found." });
      return;
    }

    const typedProfile = profile as Profile;
    const body = (req.body ?? {}) as {
      amount?: number;
      mpesa_phone?: string;
      sweep_platform_revenue?: boolean;
    };

    const targetPhone = body.mpesa_phone
      ? normalizeKenyanPhone(body.mpesa_phone)
      : typedProfile.mpesa_phone;

    if (!targetPhone) {
      res.status(400).json({
        error:
          "Valid M-Pesa phone number (2547...) is required for withdrawal.",
      });
      return;
    }

    const isAdminSweep =
      Boolean(body.sweep_platform_revenue) && typedProfile.role === "admin";
    const requestedAmount =
      body.amount !== undefined ? Math.round(Number(body.amount)) : undefined;

    let grossAmountKes = 0;
    let transferFeeKes = 0;
    let netPayoutKes = 0;
    let txRecord: WalletTransaction | null = null;

    if (isAdminSweep) {
      const { data: sweptAmount, error: sweepError } = await supabase.rpc(
        "admin_sweep_platform_revenue",
        {
          p_amount: requestedAmount ?? null,
        }
      );

      if (sweepError || sweptAmount === null) {
        res.status(400).json({
          error: sweepError?.message ?? "Failed to sweep platform revenue.",
        });
        return;
      }

      grossAmountKes = Number(sweptAmount);
      transferFeeKes = 0; // Admin sweeps with KES 0 transfer fee
      netPayoutKes = grossAmountKes;
    } else {
      if (
        requestedAmount === undefined ||
        !Number.isFinite(requestedAmount) ||
        requestedAmount < MIN_WITHDRAWAL_KES
      ) {
        res.status(400).json({
          error: `Minimum withdrawal amount is KES ${MIN_WITHDRAWAL_KES}.`,
        });
        return;
      }

      const { data: tx, error: withdrawError } = await supabase.rpc(
        "request_wallet_withdrawal",
        {
          p_amount: requestedAmount,
        }
      );

      if (withdrawError || !tx) {
        res.status(400).json({
          error: withdrawError?.message ?? "Withdrawal failed.",
        });
        return;
      }

      txRecord = tx as WalletTransaction;
      grossAmountKes = requestedAmount;
      transferFeeKes = KOPOKOPO_OUTBOUND_FEE_KES;
      netPayoutKes = Math.max(0, grossAmountKes - transferFeeKes);
    }

    const useMock =
      env.useMockGateway ||
      !env.kopoKopoClientId ||
      !env.kopoKopoClientSecret;

    let kopoKopoPayoutRef: string;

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

      const payRes = await fetch(`${env.kopoKopoBaseUrl}/api/v1/payments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenData.access_token}`,
        },
        body: JSON.stringify({
          destination_type: "mobile_wallet",
          destination_reference: `+${targetPhone}`,
          amount: {
            currency: "KES",
            value: netPayoutKes,
          },
          metadata: {
            user_id: userData.user.id,
            is_admin_sweep: isAdminSweep,
          },
        }),
      });

      if (!payRes.ok) {
        const errBody = await payRes.text();
        res.status(502).json({
          error: `Kopo Kopo outbound transfer failed: ${errBody || payRes.statusText}`,
        });
        return;
      }

      kopoKopoPayoutRef =
        payRes.headers.get("location")?.split("/").pop() ??
        `K2PAY-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    } else {
      kopoKopoPayoutRef = `K2PAYMOCK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      console.log(
        `[PayOnDrop Kopo Kopo Mock Outbound] To +${targetPhone} | Gross: KES ${grossAmountKes} | Fee: KES ${transferFeeKes} | Net: KES ${netPayoutKes}`
      );
    }

    res.json({
      ok: true,
      mode: useMock ? "mock" : "live",
      is_admin_sweep: isAdminSweep,
      gross_amount_kes: grossAmountKes,
      transfer_fee_kes: transferFeeKes,
      net_payout_kes: netPayoutKes,
      mpesa_phone: targetPhone,
      kopo_kopo_ref: kopoKopoPayoutRef,
      transaction: txRecord,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error processing withdrawal.",
    });
  }
});
