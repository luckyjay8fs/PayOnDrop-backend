import { Router } from "express";
import { getBackendEnv } from "../config/env.js";
import { createSupabaseClient } from "../lib/supabase.js";

export const healthRouter = Router();

healthRouter.get("/", async (_req, res) => {
  const { isSupabaseConfigured } = getBackendEnv();
  if (!isSupabaseConfigured) {
    res.status(500).json({ ok: false, db: "unconfigured" });
    return;
  }

  try {
    const supabase = createSupabaseClient();
    const { error } = await supabase.from("orders").select("id").limit(1);
    if (error) {
      res.status(500).json({ ok: false, db: "error", error: error.message });
      return;
    }
    res.json({ ok: true, db: "connected", service: "payondrop-backend" });
  } catch (err) {
    res.status(500).json({
      ok: false,
      db: "error",
      error: err instanceof Error ? err.message : "Database check failed.",
    });
  }
});
