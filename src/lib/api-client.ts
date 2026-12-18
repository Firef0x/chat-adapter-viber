import {
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  ValidationError,
} from "@chat-adapter/shared";

import type { ViberApiEnvelope } from "../types.js";
import { VIBER_STATUS } from "../types.js";
import { ADAPTER_NAME } from "./thread-id.js";
import { extractMessageToken } from "./webhook.js";

export const VIBER_API_HOST = "https://chatapi.viber.com";

/** Viber refuses a request body larger than this. */
export const MAX_REQUEST_BYTES = 30 * 1024;

export interface ViberApiClientOptions {
  /** The bot's authentication token. */
  authToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** How many times to retry a throttled request. Defaults to 2; `0` disables retrying. */
  maxRateLimitRetries?: number;
  /** Delay before the first retry, in milliseconds, doubling each attempt. Defaults to 1000. */
  rateLimitRetryDelayMs?: number;
  /** Injectable delay, for tests. */
  sleepImpl?: (ms: number) => Promise<void>;
}

/** The account, token or plan is the problem; retrying cannot help. */
const PERMISSION_CODES: ReadonlySet<number> = new Set([
  VIBER_STATUS.ACCOUNT_BLOCKED,
  VIBER_STATUS.ACCOUNT_NOT_FOUND,
  VIBER_STATUS.ACCOUNT_SUSPENDED,
  VIBER_STATUS.WEBHOOK_NOT_SET,
  VIBER_STATUS.ACCOUNT_NOT_AUTHORIZED,
  VIBER_STATUS.ACCOUNT_NOT_INLINE,
  VIBER_STATUS.NO_PUBLIC_CHAT,
  VIBER_STATUS.CANNOT_SEND_BROADCAST,
  VIBER_STATUS.BROADCAST_NOT_ALLOWED,
  VIBER_STATUS.PAYMENT_UNSUPPORTED,
  // The monthly free allowance is spent, or a billable bot has no balance.
  VIBER_STATUS.FREE_MESSAGES_EXCEEDED,
  VIBER_STATUS.NO_BALANCE,
]);

/** This request, or this receiver, will be refused the same way every time. */
const VALIDATION_CODES: ReadonlySet<number> = new Set([
  VIBER_STATUS.INVALID_URL,
  VIBER_STATUS.BAD_DATA,
  VIBER_STATUS.MISSING_DATA,
  VIBER_STATUS.RECEIVER_NOT_REGISTERED,
  // The user never messaged the bot, or has unsubscribed.
  VIBER_STATUS.RECEIVER_NOT_SUBSCRIBED,
  VIBER_STATUS.RECEIVER_NO_SUITABLE_DEVICE,
  VIBER_STATUS.API_VERSION_NOT_SUPPORTED,
  VIBER_STATUS.INCOMPATIBLE_WITH_VERSION,
  VIBER_STATUS.INCHAT_REPLY_NOT_ALLOWED,
  VIBER_STATUS.UNSUPPORTED_COUNTRY,
]);

/**
 * Translate a Viber status into the adapter error taxonomy.
 *
 * Retryability is the distinction that matters to callers:
 * `AdapterRateLimitError` and `NetworkError` are worth retrying, and
 * everything else is not.
 */
export function mapViberError(status: number, message: string): Error {
  const detail = `${message || "error"} (status ${status})`;

  if (status === VIBER_STATUS.TOO_MANY_REQUESTS) {
    return new AdapterRateLimitError(ADAPTER_NAME);
  }
  if (status === VIBER_STATUS.INVALID_AUTH_TOKEN) {
    return new AuthenticationError(ADAPTER_NAME, detail);
  }
  if (PERMISSION_CODES.has(status)) {
    return new PermissionError(ADAPTER_NAME, detail);
  }
  if (VALIDATION_CODES.has(status)) {
    return new ValidationError(ADAPTER_NAME, detail);
  }
  // Deliberately retryable: Viber reports every unlisted failure as a
  // "general error", most often a transient fault. A spurious retry costs
  // one request; a spurious permanent failure discards a message.
  return new NetworkError(ADAPTER_NAME, `Unrecognized Viber error: ${detail}`);
}

/** A non-negative integer, falling back when the value is not a usable one. */
function clampCount(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value as number)) : fallback;
}

/**
 * Thin HTTP client for the Viber Bot and Channels APIs.
 *
 * It centralizes what is easy to get wrong: failures arrive as HTTP 200
 * with a non-zero `status`; the bot's token travels in a header but a
 * channel's travels in the body; and the message token is a 64-bit integer
 * that `JSON.parse` would silently round.
 */
export class ViberApiClient {
  private readonly authToken: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRateLimitRetries: number;
  private readonly rateLimitRetryDelayMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(options: ViberApiClientOptions) {
    if (!options.authToken) {
      throw new ValidationError(ADAPTER_NAME, "Viber authToken is required.");
    }
    this.authToken = options.authToken;
    this.baseUrl = (options.baseUrl ?? VIBER_API_HOST).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    // `??` lets NaN through, and `attempt >= NaN` is never true — an
    // unbounded retry loop — while a NaN delay fires at once.
    this.maxRateLimitRetries = clampCount(options.maxRateLimitRetries, 2);
    this.rateLimitRetryDelayMs = clampCount(options.rateLimitRetryDelayMs, 1000);
    this.sleepImpl =
      options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Call a bot endpoint, such as `"send_message"`, retrying only while
   * Viber reports throttling.
   */
  async request<TData extends ViberApiEnvelope = ViberApiEnvelope>(
    endpoint: string,
    body: Record<string, unknown> = {},
  ): Promise<TData> {
    return this.call<TData>(endpoint, body, { "X-Viber-Auth-Token": this.authToken });
  }

  /**
   * Call an endpoint as a Channel. The Channels API takes its token in the
   * body rather than a header.
   */
  async requestAsChannel<TData extends ViberApiEnvelope = ViberApiEnvelope>(
    endpoint: string,
    channelToken: string,
    body: Record<string, unknown> = {},
  ): Promise<TData> {
    return this.call<TData>(endpoint, { ...body, auth_token: channelToken }, {});
  }

  private async call<TData extends ViberApiEnvelope>(
    endpoint: string,
    body: Record<string, unknown>,
    authHeaders: Record<string, string>,
  ): Promise<TData> {
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
      throw new ValidationError(
        ADAPTER_NAME,
        `The request is ${Buffer.byteLength(payload)} bytes; Viber allows at most ${MAX_REQUEST_BYTES}.`,
      );
    }

    let delay = this.rateLimitRetryDelayMs;
    for (let attempt = 0; ; attempt++) {
      // Sequential by definition: a backoff exists to space attempts out.
      // oxlint-disable-next-line no-await-in-loop
      const envelope = await this.send<TData>(endpoint, payload, authHeaders);

      if (
        envelope.status !== VIBER_STATUS.TOO_MANY_REQUESTS ||
        attempt >= this.maxRateLimitRetries
      ) {
        if (envelope.status !== VIBER_STATUS.OK) {
          throw mapViberError(envelope.status, envelope.status_message);
        }
        return envelope;
      }

      // oxlint-disable-next-line no-await-in-loop
      await this.sleepImpl(delay);
      delay *= 2;
    }
  }

  private async send<TData extends ViberApiEnvelope>(
    endpoint: string,
    payload: string,
    authHeaders: Record<string, string>,
  ): Promise<TData> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/pa/${endpoint}`, {
        method: "POST",
        // The token must not follow a redirect to wherever it points.
        redirect: "error",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: payload,
      });
    } catch (error) {
      throw new NetworkError(
        ADAPTER_NAME,
        `${endpoint} failed`,
        error instanceof Error ? error : undefined,
      );
    }

    let text: string;
    let envelope: TData;
    try {
      text = await response.text();
      envelope = JSON.parse(text) as TData;
    } catch (error) {
      throw new NetworkError(
        ADAPTER_NAME,
        `Non-JSON response from ${endpoint} (HTTP ${response.status})`,
        error instanceof Error ? error : undefined,
      );
    }

    if (typeof envelope?.status !== "number") {
      throw new NetworkError(
        ADAPTER_NAME,
        `Unrecognized response from ${endpoint} (HTTP ${response.status})`,
      );
    }

    // Parsed as a number, the token has already lost its last digits.
    const token = extractMessageToken(text);
    if (token !== undefined) {
      envelope.message_token = token;
    }
    return envelope;
  }
}
