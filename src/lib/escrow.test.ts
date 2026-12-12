import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calculateEscrowBreakdown,
  calculatePlatformFee,
  normalizeKenyanPhone,
} from "./escrow.js";
import {
  calculateKopoKopoCollectionFee,
  calculatePlatformFee as calculateServerFee,
  calculateServerOrderAmounts,
} from "./fees.js";
import { hashPin, verifyPinHash } from "./pin.js";
import {
  buildBuyerPinMessage,
  buildRiderDispatchMessage,
} from "../services/sms.js";

describe("backend calculatePlatformFee & calculateEscrowBreakdown", () => {
  it("charges 0 platform fee for item price <= KES 499", () => {
    assert.equal(calculatePlatformFee(499), 0);
    const result = calculateEscrowBreakdown(400, 100);
    assert.equal(result.subtotalKes, 500);
    assert.equal(result.gatewayFeeKes, 0);
    assert.equal(result.platformFeeKes, 0);
    assert.equal(result.buyerTotalKes, 500);
    assert.equal(result.sellerPayoutKes, 500);
  });

  it("computes Kopo Kopo 0.55% pass-through + buyer-paid 0.8% platform fee", () => {
    const result = calculateEscrowBreakdown(5000, 100);
    assert.equal(result.platformFeeKes, 40);
    assert.equal(result.gatewayFeeKes, 29);
    assert.equal(result.buyerTotalKes, 5169);
    assert.equal(result.sellerPayoutKes, 5100);
  });

  it("computes server-only Kopo Kopo pass-through & buyer-paid 0.8% platform fees via lib/fees.ts", () => {
    assert.equal(calculateServerFee(499), 0);
    assert.equal(calculateServerFee(500), 4);
    assert.equal(calculateServerFee(5000), 40);

    assert.equal(calculateKopoKopoCollectionFee(500), 0);
    assert.equal(calculateKopoKopoCollectionFee(501), 3);
    assert.equal(calculateKopoKopoCollectionFee(10000), 55);
    assert.equal(calculateKopoKopoCollectionFee(36365), 200);
    assert.equal(calculateKopoKopoCollectionFee(100000), 200);

    const amounts = calculateServerOrderAmounts(2000, 500);
    assert.equal(amounts.platformFeeKes, 16); // 0.8% of 2000
    assert.equal(amounts.gatewayFeeKes, 14); // ceil(2500 * 0.0055)
    assert.equal(amounts.buyerTotalKes, 2530); // 2000 + 500 + 14 + 16
    assert.equal(amounts.sellerPayoutKes, 2500); // 2000 + 500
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
  it("hashes 5-digit PINs with SHA-256 and verifies in constant time", () => {
    const hash = hashPin("48219");
    assert.equal(hash.length, 64);
    assert.equal(verifyPinHash("48219", hash), true);
    assert.equal(verifyPinHash("00000", hash), false);
    assert.equal(verifyPinHash("48219", null), false);
  });
});

describe("backend SMS templates", () => {
  it("formats buyer Release PIN SMS with short code and PIN", () => {
    const msg = buildBuyerPinMessage({
      itemName: "Sneakers",
      shortCode: "8492a",
      releasePin: "48219",
    });
    assert.match(msg, /48219/);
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
