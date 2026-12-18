import type { Logger } from "chat";

// ---------------------------------------------------------------------------
// Thread IDs
// ---------------------------------------------------------------------------

/**
 * Who a thread talks to: a user in a one-to-one conversation with the bot,
 * or a Viber Channel the adapter can post into.
 *
 * Viber's Bot API has no group chats. A Channel is the nearest thing it
 * offers, and it is outbound only: nothing posted in a Channel is delivered
 * to a webhook.
 */
export type ViberThreadType = "user" | "channel";

export interface ViberThreadId {
  /** The bot account, as configured in {@link ViberAdapterConfig.accountId}. */
  accountId: string;
  type: ViberThreadType;
  /**
   * The user's Viber ID, or the key of a configured channel. A channel's key
   * is stored in its thread ID, so renaming the key orphans its threads.
   */
  id: string;
}

/** What a channel ID names: a conversation, or the bot account as a whole. */
export interface ViberChannelId {
  accountId: string;
  /** Absent on the account-level form from `encodeChannelId()`. */
  thread?: ViberThreadId;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** A Viber Channel the adapter may post into. */
export interface ViberChannelConfig {
  /** The channel's own token, from Channel info under "Developer Tools". */
  authToken: string;
  /**
   * The Viber user ID to post as. Must be the channel's super admin, whom
   * `getViberChannelInfo()` lists among the channel's `members`. Readers see
   * the channel's name. Optional so the channel can be configured to look
   * that up; posting without it throws.
   */
  senderId?: string;
}

/** What `uploadMedia` receives. */
export interface ViberMediaUpload {
  data: Buffer;
  filename: string;
  mimeType: string;
  kind: "picture" | "video" | "file";
  /**
   * The extension the returned URL's path must end in, such as `"jpg"` or
   * `"mp4"`. Viber identifies the format by it and shows a URL without it
   * as broken, so a URL that lacks it is refused.
   */
  extension: string;
}

export interface ViberAdapterConfig {
  /** The bot's authentication token. Also the key that signs its webhooks. */
  authToken: string;
  /**
   * A name for this bot account, stored in every thread ID. The bot's own
   * `pa:…` ID from `getAccountInfo()` is a good choice; any stable string
   * works.
   *
   * **Never change it.** Thread IDs stored under the old value would no
   * longer belong to this adapter, and every send to them would be refused.
   */
  accountId: string;
  /**
   * The sender name shown on messages, at most 28 characters. Defaults to
   * `"viber-bot"`.
   */
  userName?: string;
  /** Sender avatar URL: at most 100 KB, 720x720 recommended. */
  senderAvatar?: string;
  /**
   * Turn binary media into a public URL.
   *
   * Viber has no upload endpoint: every picture, video and file is sent as
   * a URL Viber fetches. Without this, `postMessage` refuses an attachment
   * given as bytes; the URL-based methods (`sendPicture` and the rest) work
   * either way. The URL must end in the file's extension.
   */
  uploadMedia?: (media: ViberMediaUpload) => string | Promise<string>;
  /** Channels the adapter may post into, by a key of your choosing. */
  channels?: Record<string, ViberChannelConfig>;
  /**
   * Send a card's buttons as a Viber keyboard. Defaults to `true`. When
   * `false`, buttons are listed as text.
   */
  useKeyboards?: boolean;
  /** Called when a user subscribes to the bot. */
  onSubscribed?: (event: ViberUserEvent) => void | Promise<void>;
  /** Called when a user unsubscribes. No further messages can be sent to them. */
  onUnsubscribed?: (event: ViberUnsubscribedEvent) => void | Promise<void>;
  /**
   * Called when a user opens the conversation, before they have written.
   *
   * The bot may send **one** welcome message in reply, within five minutes,
   * even though the user is not subscribed yet: call `postMessage` with the
   * event's `threadId`.
   */
  onConversationStarted?: (event: ViberConversationStartedEvent) => void | Promise<void>;
  /**
   * Called with delivery, seen and failure reports for messages the bot
   * sent. `delivered` can arrive once per device the user has.
   */
  onDeliveryStatus?: (event: ViberDeliveryStatusEvent) => void | Promise<void>;
  /**
   * Largest attachment `fetchData()` will buffer, in bytes. Defaults to
   * 50 MiB, also when the value is not a positive whole number.
   */
  maxDownloadBytes?: number;
  /**
   * Domains `fetchData()` may download from, subdomains included. Defaults
   * to `viber.com`. An attachment URL comes from a webhook or from what the
   * host persisted, so an unrestricted download would fetch whatever it
   * named. Replaces the default list.
   */
  allowedDownloadHosts?: string[];
  logger?: Logger;
  /** Defaults to `https://chatapi.viber.com`. */
  apiBaseUrl?: string;
  /** How many times to retry a throttled request. Defaults to 2. */
  maxRateLimitRetries?: number;
  /** Delay before the first throttling retry, in milliseconds. Defaults to 1000. */
  rateLimitRetryDelayMs?: number;
  /** Injectable delay, for tests. */
  sleepImpl?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Host events
// ---------------------------------------------------------------------------

export interface ViberUserEvent {
  threadId: string;
  user: ViberUser;
  timestamp: Date;
  raw: ViberWebhookEvent;
}

export interface ViberUnsubscribedEvent {
  threadId: string;
  userId: string;
  timestamp: Date;
  raw: ViberWebhookEvent;
}

export interface ViberConversationStartedEvent extends ViberUserEvent {
  /** Whether the user is already subscribed. */
  subscribed: boolean;
  /** The `context` parameter of the deep link that opened the chat, if any. */
  context?: string;
}

/** The events `setWebhook` can subscribe to beyond the ones Viber always sends. */
export type ViberSubscribableEvent =
  | "delivered"
  | "seen"
  | "failed"
  | "subscribed"
  | "unsubscribed"
  | "conversation_started"
  | "message";

export interface ViberDeliveryStatusEvent {
  threadId: string;
  userId: string;
  /** The message's token, as `postMessage` returned it in `id`. */
  messageId: string;
  status: "delivered" | "seen" | "failed";
  /** Viber's description, for `failed`. */
  description?: string;
  timestamp: Date;
  raw: ViberWebhookEvent;
}

// ---------------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------------

/** Every API response. A failure arrives as HTTP 200 with a non-zero `status`. */
export interface ViberApiEnvelope {
  status: number;
  status_message: string;
  /** A 64-bit integer on the wire; kept as a string so it is not rounded. */
  message_token?: string;
  chat_hostname?: string;
  billing_status?: number;
}

/** Status codes this adapter treats specially. */
export const VIBER_STATUS = {
  OK: 0,
  INVALID_URL: 1,
  INVALID_AUTH_TOKEN: 2,
  BAD_DATA: 3,
  MISSING_DATA: 4,
  RECEIVER_NOT_REGISTERED: 5,
  RECEIVER_NOT_SUBSCRIBED: 6,
  ACCOUNT_BLOCKED: 7,
  ACCOUNT_NOT_FOUND: 8,
  ACCOUNT_SUSPENDED: 9,
  WEBHOOK_NOT_SET: 10,
  RECEIVER_NO_SUITABLE_DEVICE: 11,
  TOO_MANY_REQUESTS: 12,
  API_VERSION_NOT_SUPPORTED: 13,
  INCOMPATIBLE_WITH_VERSION: 14,
  ACCOUNT_NOT_AUTHORIZED: 15,
  INCHAT_REPLY_NOT_ALLOWED: 16,
  ACCOUNT_NOT_INLINE: 17,
  NO_PUBLIC_CHAT: 18,
  CANNOT_SEND_BROADCAST: 19,
  BROADCAST_NOT_ALLOWED: 20,
  UNSUPPORTED_COUNTRY: 21,
  PAYMENT_UNSUPPORTED: 22,
  FREE_MESSAGES_EXCEEDED: 23,
  NO_BALANCE: 24,
} as const;

export type ViberStatusCode = (typeof VIBER_STATUS)[keyof typeof VIBER_STATUS];

export interface ViberUser {
  id: string;
  name?: string;
  avatar?: string;
  /** ISO 3166-1 alpha-2. */
  country?: string;
  /** ISO 639-1. */
  language?: string;
  api_version?: number;
}

export interface ViberUserDetails extends ViberUser {
  primary_device_os?: string;
  viber_version?: string;
  mcc?: number;
  mnc?: number;
  device_type?: string;
}

/** One entry of `get_online`. */
export interface ViberOnlineStatus {
  id: string;
  /** 0 online, 1 offline, 2 undisclosed, 3 try later, 4 unavailable. */
  online_status: 0 | 1 | 2 | 3 | 4;
  online_status_message?: string;
  /** Epoch milliseconds, when offline. */
  last_online?: number;
}

/** `get_account_info`. */
export interface ViberAccountInfo {
  id?: string;
  /** Channels report the ID under this spelling. */
  Id?: string;
  name?: string;
  uri?: string;
  icon?: string;
  background?: string;
  category?: string;
  subcategory?: string;
  country?: string;
  webhook?: string;
  event_types?: string[];
  subscribers_count?: number;
  members?: Array<{ id: string; name?: string; avatar?: string; role?: string }>;
}

// ---------------------------------------------------------------------------
// Keyboards and rich media
// ---------------------------------------------------------------------------

export type ViberActionType = "reply" | "open-url" | "location-picker" | "share-phone" | "none";

/** One button of a keyboard or a rich media message. */
export interface ViberButton {
  /** 1 to 6. */
  Columns?: number;
  /** 1 to 2 on a keyboard, 1 to 7 in rich media. */
  Rows?: number;
  BgColor?: string;
  Silent?: boolean;
  BgMediaType?: "picture" | "gif";
  BgMedia?: string;
  BgMediaScaleType?: "crop" | "fill" | "fit";
  ImageScaleType?: "crop" | "fill" | "fit";
  BgLoop?: boolean;
  ActionType?: ViberActionType;
  /** Sent back as the user's message for `reply`; the URL for `open-url`. */
  ActionBody?: string;
  Image?: string;
  /** May use `<b>`, `<i>`, `<u>`, `<br>`, `<s>` and `<font>`. */
  Text?: string;
  TextVAlign?: "top" | "middle" | "bottom";
  TextHAlign?: "left" | "center" | "right";
  TextPaddings?: [number, number, number, number];
  TextOpacity?: number;
  TextSize?: "small" | "regular" | "large";
  OpenURLType?: "internal" | "external";
  OpenURLMediaType?: "not-media" | "video" | "gif" | "picture";
  TextBgGradientColor?: string;
  TextShouldFit?: boolean;
  InternalBrowser?: Record<string, unknown>;
  Map?: { Latitude: string; Longitude: string };
  Frame?: { BorderWidth?: number; BorderColor?: string; CornerRadius?: number };
  MediaPlayer?: Record<string, unknown>;
}

export interface ViberKeyboard {
  /** Always `"keyboard"`; set for you when omitted. */
  Type?: "keyboard";
  Buttons: ViberButton[];
  BgColor?: string;
  DefaultHeight?: boolean;
  CustomDefaultHeight?: number;
  HeightScale?: number;
  ButtonsGroupColumns?: number;
  ButtonsGroupRows?: number;
  InputFieldState?: "regular" | "hidden";
  FavoritesMetadata?: Record<string, unknown>;
}

export interface ViberRichMedia {
  Type: "rich_media";
  /** 1 to 6. Defaults to 6. */
  ButtonsGroupColumns?: number;
  /** 1 to 7. Defaults to 7. */
  ButtonsGroupRows?: number;
  BgColor?: string;
  Buttons: ViberButton[];
}

// ---------------------------------------------------------------------------
// Outbound messages
// ---------------------------------------------------------------------------

/** The type-specific part of a `send_message`, `broadcast_message` or `post` body. */
export type ViberOutboundMessage =
  | { type: "text"; text: string }
  | { type: "picture"; text: string; media: string; thumbnail?: string }
  | { type: "video"; media: string; size: number; duration?: number; thumbnail?: string }
  | { type: "file"; media: string; size: number; file_name: string }
  | { type: "contact"; contact: { name: string; phone_number: string } }
  | { type: "location"; location: { lat: number; lon: number } }
  | { type: "url"; media: string; text?: string }
  | { type: "sticker"; sticker_id: number }
  | { type: "rich_media"; rich_media: ViberRichMedia; alt_text?: string; min_api_version: number };

/**
 * Options a one-to-one send accepts. A Viber Channel takes none of them,
 * and a channel send given any throws.
 */
export interface ViberSendOptions {
  /** A keyboard shown under the message. */
  keyboard?: ViberKeyboard;
  /** Up to 4096 characters, returned with the user's next message. */
  trackingData?: string;
  /** The lowest client API level that can show the message. */
  minApiVersion?: number;
}

/** What a send returns as `raw`. */
export interface ViberSendResult extends ViberApiEnvelope {
  /**
   * The type of the message sent, since Viber's response does not repeat
   * it. Named apart from a webhook event's `type`, which means something
   * else, so the two members of {@link ViberRawMessage} cannot be confused.
   */
  message_type: ViberOutboundMessage["type"];
}

/** One receiver a broadcast did not reach. */
export interface ViberBroadcastFailure {
  receiver: string;
  status: number;
  status_message: string;
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

export type ViberWebhookEventName =
  | "webhook"
  | "message"
  | "subscribed"
  | "unsubscribed"
  | "conversation_started"
  | "delivered"
  | "seen"
  | "failed";

export type ViberInboundMessageType =
  | "text"
  | "picture"
  | "video"
  | "file"
  | "sticker"
  | "contact"
  | "url"
  | "location";

/** The `message` of an inbound `message` event. */
export interface ViberInboundMessage {
  /** A type Viber adds later arrives as itself. */
  type: ViberInboundMessageType | (string & {});
  text?: string;
  /** Picture, video and file URLs expire after one hour. */
  media?: string;
  thumbnail?: string;
  location?: { lat: number; lon: number };
  contact?: { name?: string; phone_number?: string; avatar?: string };
  /** Echoed from the last message the bot sent this user. */
  tracking_data?: string;
  file_name?: string;
  /** Bytes. */
  file_size?: number;
  /** Milliseconds, for video. */
  duration?: number;
  sticker_id?: number;
}

/** A webhook delivery. */
export interface ViberWebhookEvent {
  /** An event Viber adds later arrives as itself, and is ignored. */
  event: ViberWebhookEventName | (string & {});
  /** Epoch milliseconds. */
  timestamp: number;
  /**
   * The message token, as a string. On the wire it is a 64-bit integer,
   * which `JSON.parse` rounds; `handleWebhook` replaces the rounded number
   * with the exact digits. A body parsed some other way and handed to
   * `parseMessage` keeps whatever precision that parse left.
   */
  message_token?: string;
  /** Set on `message`. */
  sender?: ViberUser;
  message?: ViberInboundMessage;
  /** Set on `subscribed` and `conversation_started`. */
  user?: ViberUser;
  /** Set on `unsubscribed`, `delivered`, `seen` and `failed`. */
  user_id?: string;
  /** Set on `conversation_started`. */
  type?: string;
  context?: string;
  subscribed?: boolean;
  /** Set on `failed`. */
  desc?: string;
  silent?: boolean;
}

/**
 * What `parseMessage` accepts: an inbound event, or the result of a send.
 * Tell them apart with `"event" in raw`.
 */
export type ViberRawMessage = ViberWebhookEvent | ViberSendResult;
