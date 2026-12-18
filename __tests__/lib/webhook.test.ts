import crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  computeSignature,
  extractMessageToken,
  signWebhookBody,
  verifyWebhookSignature,
} from "../../src/lib/webhook.js";

const TOKEN = "4453b6ac12345678-e02c5f12174805f9-daec9cbb5448c51f";
const BODY =
  '{"event":"delivered","timestamp":1457764197627,"message_token":4912661846655238145,"user_id":"01234567890A="}';

describe("webhook signatures", () => {
  it("is HMAC-SHA256 of the raw body keyed by the auth token, in hex", () => {
    const independent = crypto.createHmac("sha256", TOKEN).update(BODY).digest("hex");
    expect(computeSignature(BODY, TOKEN)).toBe(independent);
    expect(signWebhookBody(BODY, TOKEN)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("accepts a genuine signature, in either letter case", () => {
    const header = signWebhookBody(BODY, TOKEN);
    expect(verifyWebhookSignature({ header, rawBody: BODY, authToken: TOKEN })).toEqual({
      valid: true,
    });
    expect(
      verifyWebhookSignature({
        header: ` ${header.toUpperCase()} `,
        rawBody: BODY,
        authToken: TOKEN,
      }),
    ).toEqual({ valid: true });
  });

  it.each([
    ["a missing header", null, "missing signature header"],
    ["an empty header", "", "missing signature header"],
    ["a header that is not a digest", "sha256=abc", "malformed signature header"],
    ["a digest of the wrong length", "ab".repeat(31), "malformed signature header"],
  ])("rejects %s", (_label, header, reason) => {
    expect(verifyWebhookSignature({ header, rawBody: BODY, authToken: TOKEN })).toEqual({
      valid: false,
      reason,
    });
  });

  it.each([
    ["a different token", { authToken: "other" }],
    ["a tampered body", { rawBody: `${BODY} ` }],
    // Re-serialized after parsing, the token's last digits have changed.
    ["a re-serialized body", { rawBody: JSON.stringify(JSON.parse(BODY)) }],
  ])("rejects a signature made for %s", (_label, overrides) => {
    const header = signWebhookBody(BODY, TOKEN);
    expect(
      verifyWebhookSignature({ header, rawBody: BODY, authToken: TOKEN, ...overrides }),
    ).toEqual({ valid: false, reason: "signature mismatch" });
  });
});

describe("extractMessageToken", () => {
  it("keeps every digit of a token JSON.parse would round", () => {
    // The premise: the parsed number is not the token Viber sent.
    expect(String(JSON.parse(BODY).message_token)).not.toBe("4912661846655238145");
    expect(extractMessageToken(BODY)).toBe("4912661846655238145");
  });

  it.each([
    ['{"message_token": 5}', "5"],
    ['{"a":1,"message_token"\n:\n 77 }', "77"],
    ['{"message_token":"123"}', "123"],
    ['{"message_token":-9}', "-9"],
  ])("reads %s", (body, expected) => {
    expect(extractMessageToken(body)).toBe(expected);
  });

  it("returns undefined when there is none", () => {
    expect(extractMessageToken('{"event":"webhook"}')).toBeUndefined();
    expect(extractMessageToken('{"message_token":null}')).toBeUndefined();
  });
});
