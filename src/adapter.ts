import { extractCard, extractFiles, NetworkError, ValidationError } from "@chat-adapter/shared";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChannelInfo,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FileUpload,
  FormattedContent,
  Logger,
  RawMessage,
  StreamChunk,
  StreamOptions,
  ThreadInfo,
  UserInfo,
  WebhookOptions,
} from "chat";
import { ConsoleLogger, LockError, Message, NotImplementedError } from "chat";

import { ViberApiClient } from "./lib/api-client.js";
import { DEFAULT_DOWNLOAD_HOSTS, downloadAttachment } from "./lib/download.js";
import { ViberFormatConverter } from "./lib/format-converter.js";
import type { ViberCarouselItem } from "./lib/keyboard.js";
import { buildCarousel, cardToKeyboard } from "./lib/keyboard.js";
import {
  assertKeyboard,
  assertOutboundMessage,
  classifyUpload,
  contactMessage,
  fileMessage,
  locationMessage,
  pictureMessage,
  richMediaMessage,
  stickerMessage,
  textMessage,
  urlMessage,
  VIBER_LIMITS,
  videoMessage,
} from "./lib/messages.js";
import {
  ADAPTER_NAME,
  channelIdFromThreadId,
  decodeChannelId,
  decodeThreadId,
  encodeThreadId,
} from "./lib/thread-id.js";
import { extractMessageToken, SIGNATURE_HEADER, verifyWebhookSignature } from "./lib/webhook.js";
import type {
  ViberAccountInfo,
  ViberAdapterConfig,
  ViberApiEnvelope,
  ViberBroadcastFailure,
  ViberChannelConfig,
  ViberInboundMessage,
  ViberKeyboard,
  ViberOnlineStatus,
  ViberOutboundMessage,
  ViberRawMessage,
  ViberRichMedia,
  ViberSendOptions,
  ViberSendResult,
  ViberSubscribableEvent,
  ViberThreadId,
  ViberUser,
  ViberUserDetails,
  ViberWebhookEvent,
} from "./types.js";

/**
 * How long a message is remembered as handled: past Viber's retry schedule,
 * which runs about an hour and a half.
 */
const DEDUPE_TTL_MS = 2 * 60 * 60 * 1000;

/** Largest attachment `fetchData()` buffers unless configured otherwise: 50 MiB. */
const DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

/**
 * The earliest epoch-millisecond value accepted as a real event time
 * (2010-01-01). Anything smaller is a seconds value, a zero, or garbage.
 */
const MIN_PLAUSIBLE_TIMESTAMP_MS = 1_262_304_000_000;

/** Inbound message types that carry a downloadable file. */
const ATTACHMENT_KINDS: Readonly<Record<string, Attachment["type"]>> = {
  picture: "image",
  sticker: "image",
  video: "video",
  file: "file",
};

function idOf(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/**
 * Where to cut text that is too long for one message: at a paragraph break,
 * a line break or a space in the last fifth of the window, else at the
 * limit, moved back one place if it would split a surrogate pair.
 */
function splitPoint(text: string, start: number): number {
  const limit = start + VIBER_LIMITS.textLength;
  if (limit >= text.length) {
    return text.length;
  }
  const earliest = start + Math.floor(VIBER_LIMITS.textLength * 0.8);
  for (const boundary of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(boundary, limit - boundary.length);
    if (at >= earliest) {
      return at + boundary.length;
    }
  }
  const before = text.charCodeAt(limit - 1);
  const after = text.charCodeAt(limit);
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsPair ? limit - 1 : limit;
}

/**
 * A delivery that failed for a reason a retry would resolve.
 *
 * Viber redelivers anything not answered 200, ten times over about an hour
 * and a half, and discards what is answered 200. So the two answers are
 * irreversible in opposite directions, and only failures a replay can fix
 * are worth a 503.
 */
class TransientWebhookError extends Error {
  constructor(
    message: string,
    readonly context: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TransientWebhookError";
  }
}

/**
 * Chat SDK adapter for the Viber Bot API.
 *
 * One-to-one conversations go through the Bot API in both directions.
 * Viber Channels can be posted into through the Channels Post API; nothing
 * comes back from them. Everything the platform cannot do throws rather
 * than failing quietly.
 */
export class ViberAdapter implements Adapter<ViberThreadId, ViberRawMessage> {
  readonly name = ADAPTER_NAME;
  readonly userName: string;
  readonly botUserId: string;

  /** Viber has no history API, so the SDK keeps its own for this platform. */
  readonly persistThreadHistory = true;

  private chat: ChatInstance | null = null;
  private logger: Logger;

  private readonly config: ViberAdapterConfig;
  private readonly accountId: string;
  private readonly api: ViberApiClient;
  private readonly converter = new ViberFormatConverter();
  private readonly fetchImpl: typeof fetch;
  private readonly maxDownloadBytes: number;
  private readonly allowedDownloadHosts: readonly string[];
  private readonly useKeyboards: boolean;
  private readonly channels: ReadonlyMap<string, ViberChannelConfig>;

  constructor(config: ViberAdapterConfig & { fetchImpl?: typeof fetch }) {
    // An empty token is the dangerous case: `createHmac` accepts it, so
    // every forged webhook would verify against a key anyone could guess.
    if (!config.authToken) {
      throw new ValidationError(ADAPTER_NAME, "Viber authToken is required.");
    }
    const userName = config.userName ?? "viber-bot";
    if (!userName.trim() || userName.length > VIBER_LIMITS.senderNameLength) {
      throw new ValidationError(
        ADAPTER_NAME,
        `Viber userName is the sender name on every message and must be 1 to ${VIBER_LIMITS.senderNameLength} characters; got ${userName.length}.`,
      );
    }

    // Stored in every thread ID, so there is no safe default: a host that
    // went live on one and set the real value later would orphan every
    // thread it had stored.
    const accountId = typeof config.accountId === "string" ? config.accountId.trim() : "";
    if (!accountId) {
      throw new ValidationError(
        ADAPTER_NAME,
        "Viber accountId is required. Use the bot's pa: ID from getAccountInfo(), or any stable name, and never change it.",
      );
    }

    const channels = new Map<string, ViberChannelConfig>();
    for (const [key, channel] of Object.entries(config.channels ?? {})) {
      if (!key || !channel?.authToken) {
        throw new ValidationError(ADAPTER_NAME, `Viber channel "${key}" needs an authToken.`);
      }
      channels.set(key, {
        authToken: channel.authToken,
        ...(channel.senderId ? { senderId: channel.senderId } : {}),
      });
    }

    // Copied so a caller mutating their config later cannot change which
    // token this adapter trusts.
    this.config = { ...config };
    this.channels = channels;
    this.accountId = accountId;
    this.userName = userName;
    this.botUserId = this.accountId;
    this.logger = config.logger ?? new ConsoleLogger();
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.useKeyboards = config.useKeyboards ?? true;
    this.maxDownloadBytes =
      config.maxDownloadBytes !== undefined &&
      Number.isSafeInteger(config.maxDownloadBytes) &&
      config.maxDownloadBytes > 0
        ? config.maxDownloadBytes
        : DEFAULT_MAX_DOWNLOAD_BYTES;
    this.allowedDownloadHosts = Array.isArray(config.allowedDownloadHosts)
      ? [...config.allowedDownloadHosts]
      : DEFAULT_DOWNLOAD_HOSTS;

    this.api = new ViberApiClient({
      authToken: config.authToken,
      baseUrl: config.apiBaseUrl,
      fetchImpl: config.fetchImpl,
      maxRateLimitRetries: config.maxRateLimitRetries,
      rateLimitRetryDelayMs: config.rateLimitRetryDelayMs,
      sleepImpl: config.sleepImpl,
    });
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.logger = chat.getLogger(ADAPTER_NAME);
  }

  // -------------------------------------------------------------------------
  // Thread IDs
  // -------------------------------------------------------------------------

  encodeThreadId(data: ViberThreadId): string {
    return encodeThreadId(data);
  }

  decodeThreadId(threadId: string): ViberThreadId {
    return decodeThreadId(threadId);
  }

  channelIdFromThreadId(threadId: string): string {
    return channelIdFromThreadId(threadId);
  }

  /** A conversation with a user is a DM; a Viber Channel is not. */
  isDM(threadId: string): boolean {
    return this.decodeThreadId(threadId).type === "user";
  }

  /**
   * The thread for a user. Viber only lets a bot message a user who has
   * subscribed to it, which a user does by writing to it first.
   */
  async openDM(userId: string): Promise<string> {
    return this.userThreadId(userId);
  }

  /**
   * The thread for a configured Viber Channel, for posting into it.
   *
   * Named for Viber's Channels, which are not Chat SDK channels: every
   * conversation, a Viber Channel included, is its own Chat SDK channel.
   */
  viberChannelThreadId(channelKey: string): string {
    if (!this.channels.has(channelKey)) {
      throw new ValidationError(ADAPTER_NAME, `No Viber channel "${channelKey}" is configured.`);
    }
    return this.encodeThreadId({ accountId: this.accountId, type: "channel", id: channelKey });
  }

  private userThreadId(userId: string): string {
    return this.encodeThreadId({ accountId: this.accountId, type: "user", id: userId });
  }

  /** Decode a thread and insist it belongs to this bot account. */
  private targetOf(threadId: string): ViberThreadId {
    const target = this.decodeThreadId(threadId);
    if (target.accountId !== this.accountId) {
      throw new ValidationError(
        ADAPTER_NAME,
        `This adapter is connected to a different Viber account than ${threadId}.`,
      );
    }
    return target;
  }

  // -------------------------------------------------------------------------
  // Webhooks
  // -------------------------------------------------------------------------

  /**
   * Handle a webhook delivery.
   *
   * Viber redelivers anything not answered 200, so a delivery is answered
   * 200 unless a replay could actually succeed where this attempt failed:
   * then it is answered 503.
   */
  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    // Read the raw bytes first: the HMAC covers exactly what was sent.
    const rawBody = await request.text();

    const verification = verifyWebhookSignature({
      header: request.headers.get(SIGNATURE_HEADER),
      rawBody,
      authToken: this.config.authToken,
    });
    if (!verification.valid) {
      this.logger.warn("Rejected Viber webhook", { reason: verification.reason });
      return new Response("Invalid signature", { status: 401 });
    }

    let event: ViberWebhookEvent;
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("not an object");
      }
      event = parsed as ViberWebhookEvent;
    } catch (error) {
      // Signed, so it is Viber's, but unreadable: a replay would be the same.
      this.logger.error("Could not parse a Viber webhook body", { error });
      return new Response("OK", { status: 200 });
    }
    // The parsed token is a rounded double; take the exact digits instead,
    // and fall back to the rounded one rather than lose the token entirely.
    const parsedToken: unknown = event.message_token;
    event.message_token =
      extractMessageToken(rawBody) ??
      (typeof parsedToken === "number" || typeof parsedToken === "string"
        ? String(parsedToken)
        : undefined);

    try {
      await this.processEvent(event, options);
    } catch (error) {
      if (error instanceof TransientWebhookError) {
        this.logger.error(`${error.message} Asking Viber to redeliver.`, error.context);
        return new Response("Retry later", { status: 503 });
      }
      this.logger.error("Failed to process Viber webhook", { error, event: event.event });
    }
    return new Response("OK", { status: 200 });
  }

  private async processEvent(event: ViberWebhookEvent, options?: WebhookOptions): Promise<void> {
    switch (event.event) {
      case "webhook":
        // Sent once by set_webhook to check the URL answers.
        this.logger.debug("Answered Viber's webhook check");
        return;
      case "message":
        await this.dispatchMessage(event, options);
        return;
      case "subscribed":
      case "conversation_started":
        await this.dispatchUserEvent(event);
        return;
      case "unsubscribed":
        await this.dispatchUnsubscribed(event);
        return;
      case "delivered":
      case "seen":
      case "failed":
        await this.dispatchDeliveryStatus(event, event.event as "delivered" | "seen" | "failed");
        return;
      default:
        this.logger.debug("Ignoring Viber event", { event: event.event });
    }
  }

  private async dispatchMessage(event: ViberWebhookEvent, options?: WebhookOptions): Promise<void> {
    const messageId = idOf(event.message_token);
    const userId = idOf(event.sender?.id);
    // All three are documented as always present, so an absence means the
    // payload shape changed — worth more than a debug line.
    if (!messageId || !userId || !event.message) {
      this.logger.warn("Ignoring a Viber message with no token, sender or content", {
        messageId,
        userId,
      });
      return;
    }

    // Self-healing: the route was bound before initialize() finished, and a
    // redelivery moments later would find it ready.
    if (!this.chat) {
      throw new TransientWebhookError(
        "Viber adapter received a message before initialize() was called.",
        { messageId },
      );
    }

    // Parsed before anything is recorded: a payload that cannot be parsed
    // would fail the same way on every redelivery, so it is not one to keep.
    const message = this.parseMessage(event);

    // Deduplication is the adapter's, in the host's state store so every
    // instance shares it, and lasts past Viber's whole retry schedule. Chat
    // SDK's own is turned off for these calls: it writes its key before the
    // handler runs and keeps it ten minutes, so it would swallow the early
    // redeliveries a 503 asks for and let the late ones run the handler
    // again.
    const key = `viber:dedupe:${this.accountId}:${messageId}`;
    let first: boolean;
    try {
      first = await this.chat.getState().setIfNotExists(key, true, DEDUPE_TTL_MS);
    } catch (error) {
      // Nothing has happened yet, so a redelivery is a clean first attempt.
      throw new TransientWebhookError("Could not record a Viber message as seen.", {
        messageId,
        error,
      });
    }
    if (!first) {
      this.logger.debug("Ignoring duplicate Viber message", { messageId });
      return;
    }

    try {
      await this.chat.processMessage(this, message.threadId, message, {
        ...options,
        deduplicate: false,
      });
    } catch (error) {
      // The host's "drop" concurrency strategy refused it: a choice, not a
      // failure.
      if (error instanceof LockError) {
        this.logger.warn("A Viber message was dropped by the host's concurrency strategy", {
          messageId,
        });
        return;
      }
      // Not redelivered. The handler may have replied before it failed, and
      // a replay would reply again, as often as Viber retries.
      this.logger.error("The host failed to handle a Viber message; it will not be redelivered", {
        messageId,
        error,
      });
    }
  }

  /**
   * An event's time, or the receipt time with a warning. The warning is the
   * point: a substituted time is invisible downstream, so a renamed or
   * re-typed field would otherwise date every message wrong.
   */
  private eventTime(event: ViberWebhookEvent): Date {
    const ms = Number(event.timestamp);
    if (Number.isFinite(ms) && ms >= MIN_PLAUSIBLE_TIMESTAMP_MS) {
      return new Date(ms);
    }
    this.logger.warn("Viber sent an unusable timestamp; using the time it arrived", {
      event: event.event,
      timestamp: event.timestamp,
    });
    return new Date();
  }

  /** Run a host callback; its failure is logged, never retried. */
  private async runCallback(name: string, run: () => void | Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.error(`The ${name} handler failed`, { error });
    }
  }

  /** `subscribed` and `conversation_started`, which both describe a user. */
  private async dispatchUserEvent(event: ViberWebhookEvent): Promise<void> {
    const user = event.user;
    const userId = idOf(user?.id);
    if (!user || !userId) {
      this.logger.warn("Ignoring a Viber event that names no user", { event: event.event });
      return;
    }
    const base = {
      threadId: this.userThreadId(userId),
      user: { ...user, id: userId },
      timestamp: this.eventTime(event),
      raw: event,
    };

    if (event.event === "subscribed") {
      const handler = this.config.onSubscribed;
      if (handler) {
        await this.runCallback("onSubscribed", () => handler(base));
      }
      return;
    }

    const handler = this.config.onConversationStarted;
    if (!handler) {
      this.logger.debug("A Viber conversation started but no onConversationStarted is configured");
      return;
    }
    await this.runCallback("onConversationStarted", () =>
      handler({
        ...base,
        subscribed: event.subscribed === true,
        ...(typeof event.context === "string" && event.context ? { context: event.context } : {}),
      }),
    );
  }

  private async dispatchUnsubscribed(event: ViberWebhookEvent): Promise<void> {
    const userId = idOf(event.user_id);
    const handler = this.config.onUnsubscribed;
    if (!handler) {
      return;
    }
    if (!userId) {
      // The host would go on messaging someone who left.
      this.logger.warn("Ignoring a Viber unsubscribe that names no user");
      return;
    }
    await this.runCallback("onUnsubscribed", () =>
      handler({
        threadId: this.userThreadId(userId),
        userId,
        timestamp: this.eventTime(event),
        raw: event,
      }),
    );
  }

  private async dispatchDeliveryStatus(
    event: ViberWebhookEvent,
    status: "delivered" | "seen" | "failed",
  ): Promise<void> {
    const handler = this.config.onDeliveryStatus;
    const userId = idOf(event.user_id);
    const messageId = idOf(event.message_token);
    if (!handler) {
      // The send reported success; this is the only sign it never arrived.
      if (status === "failed") {
        this.logger.warn("A Viber message failed to reach the user", {
          messageId,
          userId,
          description: event.desc,
        });
      }
      return;
    }
    if (!userId || !messageId) {
      this.logger.warn("Ignoring a Viber delivery report with no user or message", { status });
      return;
    }
    await this.runCallback("onDeliveryStatus", () =>
      handler({
        threadId: this.userThreadId(userId),
        userId,
        messageId,
        status,
        ...(status === "failed" && event.desc ? { description: event.desc } : {}),
        timestamp: this.eventTime(event),
        raw: event,
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Parsing
  // -------------------------------------------------------------------------

  /**
   * Turn a raw message into a Chat SDK message.
   *
   * A webhook event parsed by `handleWebhook` carries its exact message
   * token. One parsed elsewhere with `JSON.parse` has a token already
   * rounded. A send result names no receiver, so its message has an empty
   * `threadId`; the host has the thread it sent to.
   */
  parseMessage(raw: ViberRawMessage): Message<ViberRawMessage> {
    if ("event" in raw) {
      return this.parseWebhookMessage(raw);
    }
    return new Message<ViberRawMessage>({
      id: idOf(raw.message_token),
      threadId: "",
      text: "",
      formatted: this.converter.toAst(""),
      raw,
      author: {
        userId: this.accountId,
        userName: this.userName,
        fullName: this.userName,
        isBot: true,
        isMe: true,
      },
      metadata: { dateSent: new Date(), edited: false },
      attachments: [],
    });
  }

  private parseWebhookMessage(event: ViberWebhookEvent): Message<ViberRawMessage> {
    const sender = event.sender as ViberUser | undefined;
    const userId = idOf(sender?.id);
    if (!userId) {
      throw new ValidationError(ADAPTER_NAME, "A Viber message event names no sender.");
    }
    const content: ViberInboundMessage = event.message ?? { type: "" };
    const text = this.describe(content);
    const name = typeof sender?.name === "string" ? sender.name : "";
    const attachments = this.inboundAttachments(content);
    if (!text && attachments.length === 0) {
      // Delivered as an empty message; the warning is how a changed payload
      // shape, or a type added later, gets noticed.
      this.logger.warn("A Viber message had nothing readable in it", {
        messageId: idOf(event.message_token),
        type: content.type,
        fields: Object.keys(content),
      });
    }

    return new Message<ViberRawMessage>({
      id: idOf(event.message_token),
      threadId: this.userThreadId(userId),
      text,
      formatted: this.converter.toAst(text),
      raw: event,
      author: {
        userId,
        userName: name || userId,
        fullName: name,
        isBot: false,
        isMe: false,
      },
      metadata: { dateSent: this.eventTime(event), edited: false },
      attachments,
    });
  }

  /**
   * The text of an inbound message.
   *
   * A link, a location or a contact has nothing to download, so it would
   * otherwise arrive as an empty message: its content is rendered as text.
   */
  private describe(content: ViberInboundMessage): string {
    if (typeof content.text === "string" && content.text) {
      return content.text;
    }
    switch (content.type) {
      case "url":
        return content.media ?? "";
      case "location":
        return content.location
          ? `[location: ${content.location.lat}, ${content.location.lon}]`
          : "";
      case "contact": {
        const parts = [content.contact?.name, content.contact?.phone_number].filter(Boolean);
        return parts.length > 0 ? `[contact: ${parts.join(", ")}]` : "";
      }
      default:
        return "";
    }
  }

  private inboundAttachments(content: ViberInboundMessage): Attachment[] {
    const kind = Object.hasOwn(ATTACHMENT_KINDS, String(content.type))
      ? ATTACHMENT_KINDS[String(content.type)]
      : undefined;
    const url = content.media;
    if (!kind || typeof url !== "string" || !url) {
      return [];
    }
    const size = Number(content.file_size);
    return [
      {
        type: kind,
        url,
        name: content.file_name,
        size: Number.isFinite(size) && size > 0 ? size : undefined,
        // Picture, video and file links expire an hour after the event.
        fetchData: () => this.download(url),
      },
    ];
  }

  /** Restore `fetchData` on an attachment that went through serialization. */
  rehydrateAttachment(attachment: Attachment): Attachment {
    const url = attachment.url;
    if (!url || attachment.fetchData) {
      return attachment;
    }
    return { ...attachment, fetchData: () => this.download(url) };
  }

  private download(url: string): Promise<Buffer> {
    return downloadAttachment(
      url,
      this.fetchImpl,
      this.maxDownloadBytes,
      this.allowedDownloadHosts,
    );
  }

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------

  /**
   * Send a message.
   *
   * Text, a card, or one attachment. A card's buttons go out as a Viber
   * keyboard, with the rest of the card as the message; a card a keyboard
   * cannot express is flattened to text. Text over 7,000 characters is
   * refused rather than split; `stream()` splits. An attachment given as
   * bytes needs `uploadMedia`, because Viber fetches media from a URL: a
   * picture may carry text as its caption, a video or a file may not.
   */
  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<ViberRawMessage>> {
    const target = this.targetOf(threadId);
    const files = extractFiles(message);
    if (files.length > 0) {
      return this.postFile(threadId, target, message, files);
    }

    const card = extractCard(message);
    // A channel post cannot carry a keyboard.
    if (card && this.useKeyboards && target.type === "user") {
      const split = cardToKeyboard(card);
      if (split) {
        return this.send(threadId, target, textMessage(split.text), { keyboard: split.keyboard });
      }
    }
    return this.send(threadId, target, textMessage(this.converter.renderPostable(message)));
  }

  private async postFile(
    threadId: string,
    target: ViberThreadId,
    message: AdapterPostableMessage,
    files: FileUpload[],
  ): Promise<RawMessage<ViberRawMessage>> {
    if (files.length > 1) {
      throw new ValidationError(
        ADAPTER_NAME,
        `Viber sends one attachment per message; got ${files.length}. Send them as separate messages.`,
      );
    }
    const upload = this.config.uploadMedia;
    if (!upload) {
      throw new ValidationError(
        ADAPTER_NAME,
        "Viber fetches media from a URL and has no upload endpoint. Configure uploadMedia to host the bytes, or use sendPicture(), sendVideo() or sendFile() with a URL.",
      );
    }

    const file = files[0] as FileUpload;
    const data = Buffer.isBuffer(file.data)
      ? file.data
      : file.data instanceof ArrayBuffer
        ? Buffer.from(file.data)
        : typeof Blob !== "undefined" && file.data instanceof Blob
          ? Buffer.from(await file.data.arrayBuffer())
          : null;
    if (!data) {
      throw new ValidationError(ADAPTER_NAME, `Could not read the attachment "${file.filename}".`);
    }

    // Everything Viber would refuse that can be known now is checked before
    // the host is asked to store the bytes: the kind, size and name here, the
    // caption below.
    const channel = target.type === "channel";
    const media = classifyUpload(data, file.filename, file.mimeType, { channel });
    const caption = this.converter.renderPostable(message);
    if (media.kind !== "picture" && caption.trim()) {
      throw new ValidationError(
        ADAPTER_NAME,
        `Viber cannot attach text to a ${media.kind}. Send the text as its own message.`,
      );
    }
    if (caption.length > VIBER_LIMITS.pictureCaptionLength) {
      throw new ValidationError(
        ADAPTER_NAME,
        `The caption is ${caption.length} characters; Viber allows at most ${VIBER_LIMITS.pictureCaptionLength}.`,
      );
    }
    if (channel) {
      this.channelOf(target);
    }

    const url = await upload(media);
    try {
      const outbound =
        media.kind === "picture"
          ? pictureMessage(url, caption, { channel })
          : media.kind === "video"
            ? videoMessage(url, data.length, { channel })
            : fileMessage(url, media.filename, data.length);
      return await this.send(threadId, target, outbound);
    } catch (error) {
      // The bytes are stored by now. Naming the URL lets the host remove or
      // reuse them.
      const detail = `Stored the attachment at ${url}, then sending it failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
      throw error instanceof ValidationError
        ? new ValidationError(ADAPTER_NAME, detail)
        : new NetworkError(ADAPTER_NAME, detail, error instanceof Error ? error : undefined);
    }
  }

  /**
   * Send a streamed reply.
   *
   * Viber cannot edit a message, so a reply cannot grow in place. The
   * stream is read to its end and then sent; without this the SDK would
   * post a first fragment and fail to edit it. Text over 7,000 characters
   * goes out as several messages, cut at a paragraph, line or word break
   * near the limit where there is one, otherwise at the limit. The first is
   * the one returned.
   *
   * If a later piece fails, the error says which pieces were already
   * delivered, so a retry does not repeat them.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    _options?: StreamOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    const target = this.targetOf(threadId);
    const parts: string[] = [];
    for await (const chunk of textStream) {
      if (typeof chunk === "string") {
        parts.push(chunk);
      } else if (chunk.type === "markdown_text") {
        parts.push(chunk.text);
      }
    }

    const text = this.converter.renderPostable({ markdown: parts.join("") }).trim();
    if (!text) {
      throw new ValidationError(ADAPTER_NAME, "Cannot send an empty message to Viber.");
    }

    const pieces: string[] = [];
    for (let start = 0; start < text.length;) {
      const end = splitPoint(text, start);
      const piece = text.slice(start, end).trim();
      start = end;
      if (piece) {
        pieces.push(piece);
      }
    }

    const sent: Array<RawMessage<ViberRawMessage>> = [];
    for (const piece of pieces) {
      try {
        // Sequential by definition: the pieces must arrive in order.
        // oxlint-disable-next-line no-await-in-loop
        sent.push(await this.send(threadId, target, textMessage(piece)));
      } catch (error) {
        if (sent.length === 0) {
          throw error;
        }
        const ids = sent.map((message) => message.id).join(", ");
        throw new NetworkError(
          ADAPTER_NAME,
          `Sent ${sent.length} of ${pieces.length} parts of a streamed reply (message IDs ${ids}) before failing; do not resend those.`,
          error instanceof Error ? error : undefined,
        );
      }
    }
    return sent[0] as RawMessage<ViberRawMessage>;
  }

  /**
   * Send a picture from a URL ending in `.jpeg`, `.jpg`, `.png` or `.gif`
   * (JPEG only in a channel), with an optional caption of up to 768
   * characters. For an animated GIF use {@link sendUrl}.
   */
  async sendPicture(
    threadId: string,
    picture: { url: string; caption?: string; thumbnail?: string },
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    const target = this.targetOf(threadId);
    return this.send(
      threadId,
      target,
      pictureMessage(picture?.url, picture?.caption, {
        thumbnail: picture?.thumbnail,
        channel: target.type === "channel",
      }),
      options,
    );
  }

  /** Send an MP4 video from a URL. Viber needs its size in bytes. */
  async sendVideo(
    threadId: string,
    video: { url: string; size: number; duration?: number; thumbnail?: string },
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    const target = this.targetOf(threadId);
    return this.send(
      threadId,
      target,
      videoMessage(video?.url, video?.size, {
        duration: video?.duration,
        thumbnail: video?.thumbnail,
        channel: target.type === "channel",
      }),
      options,
    );
  }

  /** Send a file from a URL. Viber needs its name and its size in bytes. */
  async sendFile(
    threadId: string,
    file: { url: string; fileName: string; size: number },
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.send(
      threadId,
      this.targetOf(threadId),
      fileMessage(file?.url, file?.fileName, file?.size),
      options,
    );
  }

  /**
   * Send a link, which Viber previews. Also how an animated GIF is sent. A
   * caption of up to 120 characters is shown only in a channel post.
   */
  async sendUrl(
    threadId: string,
    link: { url: string; caption?: string },
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.send(
      threadId,
      this.targetOf(threadId),
      urlMessage(link?.url, link?.caption),
      options,
    );
  }

  /**
   * Send a sticker by its Viber sticker ID. IDs are listed at
   * developers.viber.com/docs/tools/sticker-ids, and a sticker a user sent
   * carries its own, read with `getStickerId()`.
   */
  async sendSticker(
    threadId: string,
    stickerId: number | string,
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.send(threadId, this.targetOf(threadId), stickerMessage(stickerId), options);
  }

  async sendLocation(
    threadId: string,
    location: { lat: number; lon: number },
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.send(
      threadId,
      this.targetOf(threadId),
      locationMessage(location?.lat, location?.lon),
      options,
    );
  }

  async sendContact(
    threadId: string,
    contact: { name: string; phoneNumber: string },
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.send(
      threadId,
      this.targetOf(threadId),
      contactMessage(contact?.name, contact?.phoneNumber),
      options,
    );
  }

  /** Send text with a keyboard of your own under it. One-to-one only. */
  async sendKeyboard(
    threadId: string,
    text: string,
    keyboard: ViberKeyboard,
    options?: Omit<ViberSendOptions, "keyboard">,
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.send(threadId, this.targetOf(threadId), textMessage(text), {
      ...options,
      keyboard,
    });
  }

  /**
   * Send a rich media message: Viber's structured layout of pictures, text
   * and buttons, which several cards side by side make a carousel. This is
   * the Bot API's template format; there is no pre-approved template to
   * name. One-to-one only.
   */
  async sendRichMedia(
    threadId: string,
    richMedia: Omit<ViberRichMedia, "Type"> & { Type?: "rich_media" },
    options?: ViberSendOptions & { altText?: string },
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.send(
      threadId,
      this.targetOf(threadId),
      richMediaMessage(richMedia, {
        altText: options?.altText,
        minApiVersion: options?.minApiVersion,
      }),
      options,
    );
  }

  /**
   * Send up to six simple cards as a carousel, laid out for you: an
   * optional picture, a title, optional text and up to three buttons each.
   * For full control of the layout use {@link sendRichMedia}.
   */
  async sendCarousel(
    threadId: string,
    items: ViberCarouselItem[],
    options?: ViberSendOptions & { altText?: string },
  ): Promise<RawMessage<ViberRawMessage>> {
    return this.sendRichMedia(threadId, buildCarousel(items), {
      // Shown by a client too old to draw the carousel.
      altText: items.map((item) => item?.title).join("\n"),
      ...options,
    });
  }

  /**
   * Send one message to up to 300 subscribed users in a single request.
   *
   * Returns the receivers Viber could not reach, which is not an error: a
   * broadcast to a list with one unsubscribed user still reaches the rest.
   * A message built by hand is checked as the builders would check it.
   */
  async broadcast(
    userIds: string[],
    message: string | ViberOutboundMessage,
    options?: ViberSendOptions,
  ): Promise<{ messageId: string; failed: ViberBroadcastFailure[] }> {
    const receivers = Array.isArray(userIds)
      ? [...new Set(userIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
      : [];
    if (receivers.length === 0) {
      throw new ValidationError(ADAPTER_NAME, "A broadcast needs at least one user ID.");
    }
    if (receivers.length > VIBER_LIMITS.broadcastReceivers) {
      throw new ValidationError(
        ADAPTER_NAME,
        `A broadcast reaches at most ${VIBER_LIMITS.broadcastReceivers} users per request; got ${receivers.length}.`,
      );
    }
    const outbound =
      typeof message === "string" ? textMessage(message) : assertOutboundMessage(message);
    const response = await this.api.request<
      ViberApiEnvelope & { failed_list?: ViberBroadcastFailure[] }
    >("broadcast_message", {
      broadcast_list: receivers,
      ...this.envelopeFields(outbound, options),
    });

    const messageId = idOf(response.message_token);
    if (!messageId) {
      throw new NetworkError(
        ADAPTER_NAME,
        "Viber accepted the broadcast but returned no message_token, so delivery is unconfirmed.",
      );
    }
    const failedList: unknown = response.failed_list;
    if (failedList !== undefined && !Array.isArray(failedList)) {
      throw new NetworkError(
        ADAPTER_NAME,
        "Viber returned a broadcast failed_list that is not a list.",
      );
    }
    // Absent when every receiver was reached.
    return { messageId, failed: (failedList as ViberBroadcastFailure[] | undefined) ?? [] };
  }

  /** The fields a one-to-one send and a broadcast share. */
  private envelopeFields(
    message: ViberOutboundMessage,
    options?: ViberSendOptions,
  ): Record<string, unknown> {
    const tracking = options?.trackingData;
    if (tracking !== undefined && tracking.length > VIBER_LIMITS.trackingDataLength) {
      throw new ValidationError(
        ADAPTER_NAME,
        `trackingData is ${tracking.length} characters; Viber allows at most ${VIBER_LIMITS.trackingDataLength}.`,
      );
    }
    const minApiVersion =
      options?.minApiVersion ??
      (message.type === "rich_media" ? message.min_api_version : undefined);
    return {
      sender: {
        name: this.userName,
        ...(this.config.senderAvatar ? { avatar: this.config.senderAvatar } : {}),
      },
      ...(tracking !== undefined ? { tracking_data: tracking } : {}),
      ...message,
      ...(minApiVersion !== undefined ? { min_api_version: minApiVersion } : {}),
      ...(options?.keyboard ? { keyboard: assertKeyboard(options.keyboard) } : {}),
    };
  }

  /** A configured Viber Channel, ready to post into. */
  private channelOf(target: ViberThreadId): ViberChannelConfig & { senderId: string } {
    const channel = this.channels.get(target.id);
    if (!channel) {
      throw new ValidationError(ADAPTER_NAME, `No Viber channel "${target.id}" is configured.`);
    }
    if (!channel.senderId) {
      throw new ValidationError(
        ADAPTER_NAME,
        `Viber channel "${target.id}" has no senderId. Set it to the super admin's ID, which getViberChannelInfo() lists among the members.`,
      );
    }
    return { ...channel, senderId: channel.senderId };
  }

  private async send(
    threadId: string,
    target: ViberThreadId,
    message: ViberOutboundMessage,
    options?: ViberSendOptions,
  ): Promise<RawMessage<ViberRawMessage>> {
    let response: ViberApiEnvelope;
    if (target.type === "channel") {
      const channel = this.channelOf(target);
      if (message.type === "rich_media" || options?.keyboard) {
        throw new NotImplementedError(
          "Viber channels accept neither rich media nor keyboards",
          ADAPTER_NAME,
        );
      }
      // Refused rather than dropped: the post would otherwise go out without
      // what the caller asked for, and nothing would say so.
      if (options?.trackingData !== undefined || options?.minApiVersion !== undefined) {
        throw new ValidationError(
          ADAPTER_NAME,
          "Viber channel posts take neither trackingData nor minApiVersion.",
        );
      }
      response = await this.api.requestAsChannel("post", channel.authToken, {
        from: channel.senderId,
        ...message,
      });
    } else {
      response = await this.api.request("send_message", {
        receiver: target.id,
        ...this.envelopeFields(message, options),
      });
    }

    const messageId = idOf(response.message_token);
    if (!messageId) {
      // Success with no token means delivery is unconfirmed, and the host
      // has nothing to correlate a later delivery report with.
      throw new NetworkError(
        ADAPTER_NAME,
        "Viber accepted the send but returned no message_token, so delivery is unconfirmed.",
      );
    }
    const raw: ViberSendResult = { ...response, message_type: message.type };
    return { id: messageId, raw, threadId };
  }

  /** Viber has no typing indicator, so this does nothing. */
  async startTyping(_threadId: string): Promise<void> {}

  // -------------------------------------------------------------------------
  // Account
  // -------------------------------------------------------------------------

  /**
   * Register the URL Viber delivers events to, and return the events it
   * will send. Viber calls the URL once, at once, to check that it answers,
   * so the route must already be live. `message`, `subscribed` and
   * `unsubscribed` are always sent; leave `eventTypes` out to receive
   * everything.
   */
  async setWebhook(
    url: string,
    options?: { eventTypes?: ViberSubscribableEvent[]; sendName?: boolean; sendPhoto?: boolean },
  ): Promise<string[]> {
    if (!/^https:\/\//i.test(String(url ?? ""))) {
      throw new ValidationError(ADAPTER_NAME, `A Viber webhook URL must be https; got "${url}".`);
    }
    const response = await this.api.request<ViberApiEnvelope & { event_types?: string[] }>(
      "set_webhook",
      {
        url,
        ...(options?.eventTypes ? { event_types: options.eventTypes } : {}),
        ...(options?.sendName !== undefined ? { send_name: options.sendName } : {}),
        ...(options?.sendPhoto !== undefined ? { send_photo: options.sendPhoto } : {}),
      },
    );
    if (!Array.isArray(response.event_types)) {
      // An empty list would read as "subscribed to nothing".
      throw new NetworkError(
        ADAPTER_NAME,
        "Viber registered the webhook but did not say which events it will send.",
      );
    }
    return response.event_types;
  }

  /** Stop deliveries. This also disables the bot's one-to-one chat button. */
  async removeWebhook(): Promise<void> {
    await this.api.request("set_webhook", { url: "" });
  }

  /** The bot account's profile. */
  async getAccountInfo(): Promise<ViberAccountInfo> {
    return this.api.request<ViberApiEnvelope & ViberAccountInfo>("get_account_info");
  }

  /**
   * A configured Viber Channel's profile. Its `members` include the super
   * admin, whose ID is the `senderId` a channel post needs — so a channel
   * can be configured with its token alone to look that up.
   */
  async getViberChannelInfo(channelKey: string): Promise<ViberAccountInfo> {
    const channel = this.channels.get(channelKey);
    if (!channel) {
      throw new ValidationError(ADAPTER_NAME, `No Viber channel "${channelKey}" is configured.`);
    }
    return this.api.requestAsChannel<ViberApiEnvelope & ViberAccountInfo>(
      "get_account_info",
      channel.authToken,
    );
  }

  /**
   * Look up a subscribed user.
   *
   * Viber allows this twice per user every twelve hours, so cache what it
   * returns. The sender's name and avatar already arrive with each message.
   */
  async getUser(userId: string): Promise<UserInfo | null> {
    const details = await this.getUserDetails(userId);
    return {
      userId: details.id ?? userId,
      userName: details.name || userId,
      fullName: details.name ?? "",
      isBot: false,
      avatarUrl: details.avatar,
    };
  }

  /** Everything Viber reports about a subscribed user. Twice per user per twelve hours. */
  async getUserDetails(userId: string): Promise<ViberUserDetails> {
    const id = String(userId ?? "").trim();
    if (!id) {
      throw new ValidationError(ADAPTER_NAME, "A user ID is required to look up a user.");
    }
    const response = await this.api.request<ViberApiEnvelope & { user?: ViberUserDetails }>(
      "get_user_details",
      { id },
    );
    if (!response.user || typeof response.user !== "object") {
      // Each lookup spends one of the user's two per twelve hours, so a
      // placeholder that looks like an answer would be cached as one.
      throw new NetworkError(ADAPTER_NAME, "Viber returned no user for get_user_details.");
    }
    return response.user;
  }

  /** Whether up to 100 subscribed users are online. */
  async getOnline(userIds: string[]): Promise<ViberOnlineStatus[]> {
    const ids = Array.isArray(userIds) ? userIds.map((id) => String(id ?? "").trim()) : [];
    if (ids.length === 0 || ids.some((id) => !id)) {
      throw new ValidationError(ADAPTER_NAME, "getOnline needs one or more non-empty user IDs.");
    }
    if (ids.length > VIBER_LIMITS.onlineIds) {
      throw new ValidationError(
        ADAPTER_NAME,
        `getOnline takes at most ${VIBER_LIMITS.onlineIds} user IDs; got ${ids.length}.`,
      );
    }
    const response = await this.api.request<ViberApiEnvelope & { users?: ViberOnlineStatus[] }>(
      "get_online",
      { ids },
    );
    if (!Array.isArray(response.users)) {
      throw new NetworkError(ADAPTER_NAME, "Viber returned no users for get_online.");
    }
    return response.users;
  }

  // -------------------------------------------------------------------------
  // Fetching
  // -------------------------------------------------------------------------

  /** Viber has no history API. The SDK's own history serves this instead. */
  async fetchMessages(
    threadId: string,
    _options?: FetchOptions,
  ): Promise<FetchResult<ViberRawMessage>> {
    this.targetOf(threadId);
    return { messages: [], nextCursor: undefined };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { type } = this.targetOf(threadId);
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      isDM: type === "user",
      metadata: {},
    };
  }

  /**
   * Describe a channel. A Viber Channel thread reports the Channel's own
   * profile; anything else reports the bot account's.
   */
  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const { accountId, thread } = decodeChannelId(channelId);
    if (accountId !== this.accountId) {
      throw new ValidationError(
        ADAPTER_NAME,
        `This adapter is connected to a different Viber account than ${channelId}.`,
      );
    }
    const info =
      thread?.type === "channel"
        ? await this.getViberChannelInfo(thread.id)
        : await this.getAccountInfo();
    return {
      id: channelId,
      name: info.name,
      isDM: thread?.type === "user",
      metadata: {
        accountId: info.id ?? info.Id,
        uri: info.uri,
        icon: info.icon,
        subscribers: info.subscribers_count,
      },
    };
  }

  renderFormatted(content: FormattedContent): string {
    return this.converter.fromAst(content);
  }

  // -------------------------------------------------------------------------
  // Unsupported by the platform
  //
  // Chat SDK requires these methods. They throw so a caller finds out
  // immediately, instead of believing a reaction or an edit was recorded.
  // -------------------------------------------------------------------------

  addReaction(_threadId: string, _messageId: string, _emoji: EmojiValue | string): Promise<void> {
    return Promise.reject(
      new NotImplementedError("Viber bots cannot react to messages", ADAPTER_NAME),
    );
  }

  removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string,
  ): Promise<void> {
    return Promise.reject(
      new NotImplementedError("Viber bots cannot react to messages", ADAPTER_NAME),
    );
  }

  editMessage(
    _threadId: string,
    _messageId: string,
    _message: AdapterPostableMessage,
  ): Promise<RawMessage<ViberRawMessage>> {
    return Promise.reject(
      new NotImplementedError("Viber does not support editing messages", ADAPTER_NAME),
    );
  }

  deleteMessage(_threadId: string, _messageId: string): Promise<void> {
    return Promise.reject(
      new NotImplementedError("Viber does not support deleting messages", ADAPTER_NAME),
    );
  }
}

/**
 * The ID of the sticker a user sent, for sending the same one back with
 * `sendSticker()`.
 */
export function getStickerId(raw: unknown): number | undefined {
  if (!raw || typeof raw !== "object" || !("event" in raw)) {
    return undefined;
  }
  const message = (raw as ViberWebhookEvent).message;
  const id = message?.type === "sticker" ? message.sticker_id : undefined;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * The `tracking_data` Viber echoed with a user's message: whatever the bot
 * attached to the last message it sent that user.
 */
export function getTrackingData(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || !("event" in raw)) {
    return undefined;
  }
  const data = (raw as ViberWebhookEvent).message?.tracking_data;
  return typeof data === "string" && data ? data : undefined;
}

/**
 * Whether a user's message was sent silently: a tap on a keyboard button
 * marked `Silent`, which Viber does not show in the chat. A tap on a link
 * button from a card is one; its text is the URL. Hosts that do not want
 * such taps as conversation turns can skip them with this.
 */
export function isSilentTap(raw: unknown): boolean {
  return Boolean(
    raw && typeof raw === "object" && "event" in raw && (raw as ViberWebhookEvent).silent === true,
  );
}
