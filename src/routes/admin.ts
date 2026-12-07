import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { getBackendEnv } from "../config/env.js";
import {
  createServiceRoleClient,
  createSupabaseClient,
} from "../lib/supabase.js";
import { triggerAutomatedSplitPayout } from "../services/payout.js";
import type { Order } from "../types/order.js";

interface AdminRequest extends Request {
  accessToken?: string;
  adminUserId?: string;
}

async function requireAdmin(
  req: AdminRequest,
  res: Response,
  next: NextFunction
) {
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

  const supabase = createSupabaseClient();
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    res.status(401).json({ error: "Invalid or expired session." });
    return;
  }

  const serviceClient = createServiceRoleClient();
  const { data: profile, error: profileError } = await serviceClient
    .from("profiles")
    .select("role")
    .eq("id", data.user.id)
    .maybeSingle();

  const role = (profile as { role?: string } | null)?.role;
  if (profileError || role !== "admin") {
    res.status(403).json({ error: "Forbidden: admin role required." });
    return;
  }

  req.accessToken = token;
  req.adminUserId = data.user.id;
  next();
}

export const adminRouter = Router();
adminRouter.use(requireAdmin);

adminRouter.get("/summary", async (_req: AdminRequest, res: Response) => {
  try {
    const serviceClient = createServiceRoleClient();

    const [profilesRes, ordersRes, ledgerRes] = await Promise.all([
      serviceClient.from("profiles").select("wallet_balance"),
      serviceClient
        .from("orders")
        .select("item_price, delivery_fee, platform_fee, gateway_fee, status"),
      serviceClient
        .from("platform_ledger")
        .select("platform_revenue_balance")
        .eq("id", 1)
        .maybeSingle(),
    ]);

    const profiles =
      (profilesRes.data as Array<{ wallet_balance: number }> | null) ?? [];
    const orders =
      (ordersRes.data as Array<{
        item_price: number;
        delivery_fee: number;
        platform_fee: number;
        gateway_fee: number;
        status: string;
      }> | null) ?? [];

    const totalUserWalletBalance = profiles.reduce(
      (sum, p) => sum + Number(p.wallet_balance || 0),
      0
    );
    const completedOrders = orders.filter((o) => o.status === "completed");
    const totalVolumeKes = completedOrders.reduce(
      (sum, o) =>
        sum +
        Number(o.item_price) +
        Number(o.delivery_fee) +
        Number(o.gateway_fee) +
        Number(o.platform_fee),
      0
    );
    const totalPlatformFeesKes = completedOrders.reduce(
      (sum, o) => sum + Number(o.platform_fee),
      0
    );
    const totalGatewayFeesKes = completedOrders.reduce(
      (sum, o) => sum + Number(o.gateway_fee),
      0
    );
    const platformRevenueBalance = Number(
      (ledgerRes.data as { platform_revenue_balance?: number } | null)
        ?.platform_revenue_balance ?? 0
    );

    res.json({
      ok: true,
      usersCount: profiles.length,
      ordersCount: orders.length,
      completedCount: completedOrders.length,
      totalUserWalletBalance,
      platformRevenueBalance,
      totalVolumeKes,
      totalPlatformFeesKes,
      totalGatewayFeesKes,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error loading admin summary.",
    });
  }
});

adminRouter.post(
  "/orders/:orderId/resolve",
  async (req: AdminRequest, res: Response) => {
    try {
      const { orderId } = req.params;
      const { resolution } = (req.body ?? {}) as {
        resolution?: "release_seller" | "refund_buyer";
      };

      if (resolution !== "release_seller" && resolution !== "refund_buyer") {
        res.status(400).json({
          error: "Invalid resolution. Expected release_seller or refund_buyer.",
        });
        return;
      }

      const supabase = createSupabaseClient(req.accessToken);
      const { data: resolvedOrder, error } = await supabase.rpc(
        "admin_resolve_dispute",
        {
          p_order_id: orderId,
          p_resolution: resolution,
        }
      );

      if (error || !resolvedOrder) {
        res.status(400).json({
          error: error?.message ?? "Failed to resolve dispute.",
        });
        return;
      }

      const typedOrder = resolvedOrder as Order;
      const payout =
        resolution === "release_seller"
          ? await triggerAutomatedSplitPayout(typedOrder)
          : null;

      res.json({
        ok: true,
        order: typedOrder,
        payout,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : "Unexpected error resolving dispute.",
      });
    }
  }
);

adminRouter.post(
  "/sweep-profit",
  async (req: AdminRequest, res: Response) => {
    try {
      const env = getBackendEnv();
      const supabase = createSupabaseClient(req.accessToken);
      const serviceClient = createServiceRoleClient();

      const { data: ledgerRow, error: ledgerError } = await serviceClient
        .from("platform_ledger")
        .select("platform_revenue_balance")
        .eq("id", 1)
        .maybeSingle();

      const currentBalance = Number(
        (ledgerRow as { platform_revenue_balance?: number } | null)
          ?.platform_revenue_balance ?? 0
      );

      if (ledgerError || currentBalance <= 0) {
        res.status(400).json({
          error:
            ledgerError?.message ??
            "No platform revenue balance available to sweep.",
        });
        return;
      }

      const { data: profile } = await serviceClient
        .from("profiles")
        .select("mpesa_phone")
        .eq("id", req.adminUserId!)
        .maybeSingle();

      const adminPhone =
        (profile as { mpesa_phone?: string | null } | null)?.mpesa_phone ??
        null;

      const useMock =
        env.useMockGateway ||
        !env.kopoKopoClientId ||
        !env.kopoKopoClientSecret ||
        !adminPhone;

      let kopoKopoRef: string;
      if (!useMock && adminPhone) {
        // TODO: Kopo Kopo Settlement Transfer API hook for live keys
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
            destination_reference: `+${adminPhone}`,
            amount: { currency: "KES", value: currentBalance },
            metadata: {
              admin_user_id: req.adminUserId,
              type: "admin_sweep",
            },
          }),
        });

        if (!payRes.ok) {
          const errBody = await payRes.text();
          res.status(502).json({
            error: `Kopo Kopo sweep failed: ${errBody || payRes.statusText}`,
          });
          return;
        }

        kopoKopoRef =
          payRes.headers.get("location")?.split("/").pop() ??
          `K2SWEEP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      } else {
        kopoKopoRef = `K2SWEEPMOCK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        console.log(
          `[PayOnDrop Admin Sweep Mock] Swept KES ${currentBalance} (KES 0 transfer fee) -> ${adminPhone ?? "admin M-Pesa"} | Ref: ${kopoKopoRef}`
        );
      }

      const { data: sweptAmount, error: sweepError } = await supabase.rpc(
        "admin_sweep_platform_revenue",
        { p_amount: null }
      );

      if (sweepError || sweptAmount === null) {
        res.status(400).json({
          error:
            sweepError?.message ??
            "Failed to reset platform revenue balance.",
        });
        return;
      }

      const amountKes = Number(sweptAmount);

      res.json({
        ok: true,
        mode: useMock ? "mock" : "live",
        swept_amount_kes: amountKes,
        transfer_fee_kes: 0,
        mpesa_phone: adminPhone,
        kopo_kopo_ref: kopoKopoRef,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : "Unexpected error sweeping platform profit.",
      });
    }
  }
);
