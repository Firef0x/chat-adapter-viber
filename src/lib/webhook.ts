import crypto from "node:crypto";

export const SIGNATURE_HEADER = "x-viber-content-signature";

/** `HMAC-SHA256(key = auth token, message = raw body)`, as lowercase hex. */
export function computeSignature(rawBody: string, authToken: string): string {
  return crypto.createHmac("sha256", authToken).update(rawBody).digest("hex");
}

/** Build a header value. Used by tests and for local verification. */
export function signWebhookBody(rawBody: string, authToken: string): string {
  return computeSignature(rawBody, authToken);
}

export type VerificationResult = { valid: true } | { valid: false; reason: string };

export interface VerifyOptions {
  /** Raw `X-Viber-Content-Signature` header value. */
  header: string | null;
  /**
   * The **raw** request body.
   *
   * Must be the bytes as received: parsing the JSON and re-serializing it
   * does not round-trip — Viber's message tokens exceed what a JavaScript
   * number holds — so the recomputed digest would never match.
   */
  rawBody: string;
  /** The bot's authentication token, which is also the signing key. */
  authToken: string;
}

/**
 * Verify a webhook signature, failing closed.
 *
 * Viber's signature covers the body alone. It carries no timestamp, so
 * there is no replay window to check here; redeliveries are recognized by
 * their message token instead.
 */
export function verifyWebhookSignature(options: VerifyOptions): VerificationResult {
  const { header, rawBody, authToken } = options;

  if (!header) {
    return { valid: false, reason: "missing signature header" };
  }
  const provided = header.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) {
    return { valid: false, reason: "malformed signature header" };
  }

  const expected = computeSignature(rawBody, authToken);
  // Both are 64 hex characters by construction, so the lengths always match.
  if (!crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
    return { valid: false, reason: "signature mismatch" };
  }
  return { valid: true };
}

/**
 * Read `message_token` out of a raw body without losing precision.
 *
 * Viber sends it as a bare 64-bit integer, such as 4912661846655238145.
 * `JSON.parse` rounds that to the nearest double, so two different messages
 * can come out with the same token — and the token is what deduplicates
 * redeliveries and correlates delivery receipts.
 */
export function extractMessageToken(rawBody: string): string | undefined {
  const match = /"message_token"\s*:\s*"?(-?\d+)"?/.exec(rawBody);
  return match?.[1];
}
