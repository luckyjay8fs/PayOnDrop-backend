import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calculateEscrowBreakdown,
  calculatePlatformFee,
  normalizeKenyanPhone,
} from "./escrow.js";
import {
  calculatePlatformFee as calculateServerFee,
  calculateServerOrderAmounts,
} from "./fees.js";
import { hashPin, verifyPinHash } from "./pin.js";
import {
  buildBuyerPinMessage,
  buildRiderDispatchMessage,
} from "../services/sms.js";

describe("backend calculatePlatformFee & calculateEscrowBreakdown", () => {
  it("charges 0 fee for orders up to KES 1,059", () => {
    assert.equal(calculatePlatformFee(1059), 0);
    const result = calculateEscrowBreakdown(859, 200, "buyer");
    assert.equal(result.subtotalKes, 1059);
    assert.equal(result.payondropFeeKes, 0);
    assert.equal(result.buyerTotalKes, 1059);
    assert.equal(result.sellerPayoutKes, 1059);
  });

  it("charges 0.8% rounded to nearest shilling strictly over KES 1,059", () => {
    assert.equal(calculatePlatformFee(1060), 8);
    // 0.8% of 5100 = 40.8 -> 41
    const result = calculateEscrowBreakdown(5000, 100, "split");
    assert.equal(result.payondropFeeKes, 41);
    assert.equal(result.buyerFeeKes, 21);
    assert.equal(result.sellerFeeKes, 20);
  });

  it("computes server-only fees via lib/fees.ts", () => {
    assert.equal(calculateServerFee(1059), 0);
    assert.equal(calculateServerFee(1060), 8);
    const amounts = calculateServerOrderAmounts(2000, 500, "buyer");
    assert.equal(amounts.platformFeeKes, 20);
    assert.equal(amounts.buyerTotalKes, 2520);
    assert.equal(amounts.sellerPayoutKes, 2500);
  });
});

describe("backend normalizeKenyanPhone", () => {
  it("normalizes 07..., +2547..., and 2541... formats", () => {
    assert.equal(normalizeKenyanPhone("0712345678"), "254712345678");
    assert.equal(normalizeKenyanPhone("+254 712-345-678"), "254712345678");
    assert.equal(normalizeKenyanPhone("254112345678"), "254112345678");
  });

  it("returns null for invalid numbers", () => {
    assert.equal(normalizeKenyanPhone("12345"), null);
    assert.equal(normalizeKenyanPhone("254812345678"), null);
  });
});

describe("backend pin hashing", () => {
  it("hashes 4-digit PINs with SHA-256 and verifies in constant time", () => {
    const hash = hashPin("4829");
    assert.equal(hash.length, 64);
    assert.equal(verifyPinHash("4829", hash), true);
    assert.equal(verifyPinHash("0000", hash), false);
    assert.equal(verifyPinHash("4829", null), false);
  });
});

describe("backend SMS templates", () => {
  it("formats buyer Release PIN SMS with short code and PIN", () => {
    const msg = buildBuyerPinMessage({
      itemName: "Sneakers",
      shortCode: "8492a",
      releasePin: "4829",
    });
    assert.match(msg, /4829/);
    assert.match(msg, /p\/8492a/);
  });

  it("formats rider dispatch SMS with /verify/[short_code] link", () => {
    const msg = buildRiderDispatchMessage({
      itemName: "Sneakers",
      shortCode: "8492a",
      verifyUrl: "http://localhost:3000/verify/8492a",
    });
    assert.match(msg, /\/verify\/8492a/);
  });
});
