import { ValidationError } from "@chat-adapter/shared";

import type { ViberChannelId, ViberThreadId, ViberThreadType } from "../types.js";

export const ADAPTER_NAME = "viber";

const THREAD_TYPES: ReadonlySet<string> = new Set<ViberThreadType>(["user", "channel"]);

/**
 * Encode one segment.
 *
 * Viber user IDs are base64 and routinely contain `+`, `/` and `=`, and an
 * account ID looks like `pa:123`. Any of those would be mangled in transport
 * or change the segment count, so every segment is base64url-encoded.
 */
function encodeSegment(value: string, field: string): string {
  if (!value) {
    throw new ValidationError(ADAPTER_NAME, `${field} is required`);
  }
  return Buffer.from(value).toString("base64url");
}

/**
 * Encode a conversation as a Chat SDK thread ID:
 * `viber:<account>:user:<userId>` or `viber:<account>:channel:<channel>`,
 * with the account and the last segment base64url-encoded.
 */
export function encodeThreadId(data: ViberThreadId): string {
  if (!THREAD_TYPES.has(data.type)) {
    throw new ValidationError(ADAPTER_NAME, `Unknown Viber thread type: ${data.type}`);
  }
  const account = encodeSegment(data.accountId, "accountId");
  const id = encodeSegment(data.id, "id");
  return `${ADAPTER_NAME}:${account}:${data.type}:${id}`;
}

/** Decode a thread ID produced by {@link encodeThreadId}. */
export function decodeThreadId(threadId: string): ViberThreadId {
  const invalid = () => new ValidationError(ADAPTER_NAME, `Invalid Viber thread ID: ${threadId}`);
  const parts = String(threadId).split(":");
  const [prefix, account, type, encodedId] = parts;
  if (
    parts.length !== 4 ||
    prefix !== ADAPTER_NAME ||
    !account ||
    !encodedId ||
    !type ||
    !THREAD_TYPES.has(type)
  ) {
    throw invalid();
  }

  const decoded: ViberThreadId = {
    accountId: Buffer.from(account, "base64url").toString(),
    type: type as ViberThreadType,
    id: Buffer.from(encodedId, "base64url").toString(),
  };
  // Base64url decoding discards invalid characters, so a corrupted ID would
  // decode to a plausible but different conversation. Re-encoding and
  // comparing makes the encoding canonical.
  if (!decoded.accountId || !decoded.id || encodeThreadId(decoded) !== threadId) {
    throw invalid();
  }
  return decoded;
}

/**
 * Derive the channel ID from a thread ID.
 *
 * A Viber conversation has no threads inside it, so each one is its own Chat
 * SDK channel, named by its thread ID. Naming the bot account instead would
 * put every user of the bot in one channel, sharing whatever the SDK keeps
 * per channel between strangers.
 */
export function channelIdFromThreadId(threadId: string): string {
  return encodeThreadId(decodeThreadId(threadId));
}

/**
 * Encode a bot account as an account-level channel ID: `viber:<account>`.
 *
 * Not what {@link channelIdFromThreadId} returns. It names the account as a
 * whole, for `fetchChannelInfo`.
 */
export function encodeChannelId(accountId: string): string {
  return `${ADAPTER_NAME}:${encodeSegment(accountId, "accountId")}`;
}

/**
 * The bot account a channel ID belongs to. Accepts a conversation's channel
 * ID, which is its thread ID, and the account-level form.
 */
export function decodeChannelId(channelId: string): ViberChannelId {
  const invalid = () => new ValidationError(ADAPTER_NAME, `Invalid Viber channel ID: ${channelId}`);
  const parts = String(channelId).split(":");
  if (parts[0] !== ADAPTER_NAME) {
    throw invalid();
  }
  if (parts.length === 4) {
    try {
      const thread = decodeThreadId(channelId);
      return { accountId: thread.accountId, thread };
    } catch {
      throw invalid();
    }
  }
  const account = parts[1];
  if (parts.length !== 2 || !account) {
    throw invalid();
  }
  const accountId = Buffer.from(account, "base64url").toString();
  if (!accountId || encodeChannelId(accountId) !== channelId) {
    throw invalid();
  }
  return { accountId };
}
