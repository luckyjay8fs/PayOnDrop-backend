import crypto from "node:crypto";

export const MAX_PIN_ATTEMPTS = 3;

/**
 * Computes the SHA-256 hex digest of a 4-digit release PIN,
 * matching pgcrypto's `encode(digest(pin, 'sha256'), 'hex')`.
 */
export function hashPin(pin: string): string {
  return crypto.createHash("sha256").update(pin.trim()).digest("hex");
}

/**
 * Constant-time comparison between a plaintext 4-digit PIN and a stored SHA-256 hex hash.
 */
export function verifyPinHash(pin: string, expectedHash: string | null | undefined): boolean {
  if (!expectedHash) return false;
  const candidate = hashPin(pin);
  if (candidate.length !== expectedHash.length) return false;
  return crypto.timingSafeEqual(
    Buffer.from(candidate, "hex"),
    Buffer.from(expectedHash, "hex")
  );
}
