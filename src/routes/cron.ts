import { Router, type Request, type Response } from "express";
import { getBackendEnv } from "../config/env.js";
import { createSupabaseClient } from "../lib/supabase.js";
import { triggerAutomatedSplitPayout } from "../services/payout.js";
import type { Order } from "../types/order.js";

export const cronRouter = Router();

async function handleAutoRelease(req: Request, res: Response) {
  try {
    const env = getBackendEnv();
    if (!env.isSupabaseConfigured) {
      res.status(500).json({ error: "Supabase is not configured." });
      return;
    }

    if (env.cronSecret) {
      const authHeader = req.headers.authorization ?? "";
      if (authHeader !== `Bearer ${env.cronSecret}`) {
        res.status(401).json({ error: "Unauthorized cron invocation." });
        return;
      }
    }

    const supabase = createSupabaseClient();
    const { data: releasedOrders, error } = await supabase.rpc(
      "auto_release_stale_orders",
      {
        p_hours: env.autoReleaseHours,
      }
    );

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    const orders = (releasedOrders as Order[] | null) ?? [];
    const results = [];

    for (const order of orders) {
      const payout = await triggerAutomatedSplitPayout(order);
      await supabase.rpc("log_order_event", {
        p_order_id: order.id,
        p_event_type: "auto_release_payout_triggered",
        p_actor_role: "system",
        p_actor_phone: order.rider_phone,
        p_metadata: payout,
      });
      results.push({
        orderId: order.id,
        shortCode: order.short_code,
        payout,
      });
    }

    res.json({
      ok: true,
      hoursThreshold: env.autoReleaseHours,
      releasedCount: orders.length,
      results,
    });
  } catch (err) {
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "Unexpected error running auto-release cron.",
    });
  }
}

cronRouter.get("/auto-release", handleAutoRelease);
cronRouter.post("/auto-release", handleAutoRelease);
