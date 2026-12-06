import { Router, type NextFunction, type Request, type Response } from "express";
import { getBackendEnv } from "../config/env.js";
import { createSupabaseClient } from "../lib/supabase.js";
import { triggerAutomatedSplitPayout } from "../services/payout.js";
import type { Order } from "../types/order.js";

interface AdminRequest extends Request {
  accessToken?: string;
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

  if (!env.adminUserId) {
    res.status(403).json({ error: "ADMIN_USER_ID is not configured." });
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
  if (error || !data.user || data.user.id !== env.adminUserId) {
    res.status(403).json({ error: "Forbidden: admin access only." });
    return;
  }

  req.accessToken = token;
  next();
}

export const adminRouter = Router();
adminRouter.use(requireAdmin);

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
  "/payouts/:payoutId/retry",
  async (req: AdminRequest, res: Response) => {
    try {
      const { payoutId } = req.params;
      const supabase = createSupabaseClient(req.accessToken);

      const { data: retriedLog, error } = await supabase.rpc(
        "admin_retry_payout",
        {
          p_payout_id: payoutId,
        }
      );

      if (error || !retriedLog) {
        res.status(400).json({
          error: error?.message ?? "Failed to retry payout/webhook.",
        });
        return;
      }

      res.json({
        ok: true,
        payoutLog: retriedLog,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : "Unexpected error retrying payout.",
      });
    }
  }
);
