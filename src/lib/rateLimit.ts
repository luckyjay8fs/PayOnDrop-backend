import type { NextFunction, Request, Response } from "express";

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_KEYS = 10_000;

function extractClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim().length > 0) {
    return forwarded.split(",")[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return forwarded[0].trim();
  }
  return req.ip || req.socket.remoteAddress || "unknown";
}

/**
 * Lightweight in-memory sliding-window IP rate limiter for Express endpoints.
 * Bounds memory to MAX_TRACKED_KEYS and returns standard 429 + Retry-After headers.
 */
export function createRateLimiter({
  windowMs,
  maxRequests,
  keyPrefix,
}: RateLimitOptions) {
  const buckets = new Map<string, BucketEntry>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();

    if (buckets.size >= MAX_TRACKED_KEYS) {
      for (const [key, entry] of buckets) {
        if (entry.resetAt <= now) {
          buckets.delete(key);
        }
      }
      if (buckets.size >= MAX_TRACKED_KEYS) {
        buckets.clear();
      }
    }

    const ip = extractClientIp(req);
    const shortCode =
      typeof req.body?.short_code === "string"
        ? `:${req.body.short_code.trim().toLowerCase()}`
        : "";
    const bucketKey = `${keyPrefix}:${ip}${shortCode}`;

    const existing = buckets.get(bucketKey);
    if (!existing || existing.resetAt <= now) {
      buckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    existing.count += 1;
    if (existing.count > maxRequests) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((existing.resetAt - now) / 1000)
      );
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        error: `Too many requests. Please wait ${retryAfterSec}s before trying again.`,
      });
      return;
    }

    next();
  };
}
