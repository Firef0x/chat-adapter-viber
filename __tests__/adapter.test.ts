import { AuthenticationError, NetworkError, ValidationError } from "@chat-adapter/shared";
import type { Message } from "chat";
import { LockError, NotImplementedError } from "chat";
import { describe, expect, it, vi } from "vitest";

import { getStickerId, getTrackingData, isSilentTap, ViberAdapter } from "../src/adapter.js";
import { encodeChannelId } from "../src/lib/thread-id.js";
import { signWebhookBody } from "../src/lib/webhook.js";
import type { ViberAdapterConfig, ViberButton, ViberRawMessage } from "../src/types.js";

const TOKEN = "bot-token";
const ACCOUNT = "pa:5925429953898414209";
const USER_ID = "01234567890A=";
const MEDIA = "https://dl-media.viber.com/5/share/2/long/vibes/icon/image/0x0/a.jpg";
/** A real-sized token: as a JSON number it would round to ...8100. */
const BIG = "4912661846655238145";

/** A response whose body is literal text, so integer tokens are not rounded early. */
function reply(text: string, status = 200) {
  return { status, text: async () => text } as unknown as Response;
}
const sent = (token = BIG) => reply(`{"status":0,"status_message":"ok","message_token":${token}}`);

function build(
  fetchImpl: ReturnType<typeof vi.fn> = vi.fn(async () => sent()),
  config: Partial<ViberAdapterConfig> = {},
) {
  const adapter = new ViberAdapter({
    authToken: TOKEN,
    accountId: ACCOUNT,
    userName: "Acme",
    sleepImpl: async () => {},
    fetchImpl: fetchImpl as never,
    ...config,
  });
  const thread = adapter.encodeThreadId({ accountId: ACCOUNT, type: "user", id: USER_ID });
  return { adapter, fetchImpl, thread };
}

/**
 * A stand-in for Chat SDK: an in-memory state store, and a processMessage
 * that records what it was given — including the options, so a test can
 * see that the SDK's own deduplication was turned off.
 */
function attachChat(processMessage?: (...args: unknown[]) => unknown) {
  const processed: Array<{
    threadId: string;
    message: Message<ViberRawMessage>;
    options: Record<string, unknown> | undefined;
  }> = [];
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const store = new Map<string, { value: unknown; ttlMs?: number }>();
  const state = {
    unreachable: false,
    setIfNotExists: vi.fn(async (key: string, value: unknown, ttlMs?: number) => {
      if (state.unreachable) {
        throw new Error("state store unreachable");
      }
      if (store.has(key)) {
        return false;
      }
      store.set(key, { value, ttlMs });
      return true;
    }),
  };
  const chat = {
    getLogger: () => logger,
    getState: () => state,
    processMessage:
      processMessage ??
      ((
        _adapter: unknown,
        threadId: string,
        message: Message<ViberRawMessage>,
        options?: Record<string, unknown>,
      ) => {
        processed.push({ threadId, message, options });
      }),
  };
  return { chat, processed, logger, state, store };
}

async function initialized(
  fetchImpl?: ReturnType<typeof vi.fn>,
  config: Partial<ViberAdapterConfig> = {},
  processMessage?: (...args: unknown[]) => unknown,
) {
  const built = build(fetchImpl, config);
  const attached = attachChat(processMessage);
  await built.adapter.initialize(attached.chat as never);
  return { ...built, ...attached };
}

/** A raw body as Viber writes it, with the token as a bare integer. */
function body(fields: Record<string, unknown>, token: string | null = BIG) {
  const json = JSON.stringify({ timestamp: 1_700_000_000_000, ...fields });
  return token === null ? json : `${json.slice(0, -1)},"message_token":${token}}`;
}

function request(rawBody: string, options: { token?: string; header?: string | null } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const header =
    options.header === undefined
      ? signWebhookBody(rawBody, options.token ?? TOKEN)
      : options.header;
  if (header !== null) {
    headers["X-Viber-Content-Signature"] = header;
  }
  return new Request("https://example.com/webhooks/viber", {
    method: "POST",
    headers,
    body: rawBody,
  });
}

function messageBody(
  message: Record<string, unknown>,
  token = BIG,
  sender: Record<string, unknown> = {},
) {
  return body(
    {
      event: "message",
      sender: {
        id: USER_ID,
        name: "Ana",
        avatar: "https://a/v.jpg",
        language: "en",
        country: "UK",
        api_version: 8,
        ...sender,
      },
      message,
    },
    token,
  );
}

function sentBody(fetchImpl: ReturnType<typeof vi.fn>, index = -1) {
  const call = fetchImpl.mock.calls.at(index) as unknown as [string, RequestInit];
  return {
    url: call[0],
    init: call[1],
    // Loosely typed on purpose: each test asserts the shape it expects.
    // oxlint-disable-next-line typescript/no-explicit-any
    body: JSON.parse(call[1].body as string) as Record<string, any>,
  };
}

describe("ViberAdapter", () => {
  describe("identity", () => {
    it("describes itself and treats each conversation as its own channel", () => {
      const { adapter, thread } = build();
      expect(adapter.name).toBe("viber");
      expect(adapter.userName).toBe("Acme");
      expect(adapter.botUserId).toBe(ACCOUNT);
      expect(adapter.persistThreadHistory).toBe(true);
      expect(adapter.channelIdFromThreadId(thread)).toBe(thread);
      expect(adapter.isDM(thread)).toBe(true);
    });

    it("defaults the sender name", () => {
      expect(new ViberAdapter({ authToken: TOKEN, accountId: ACCOUNT }).userName).toBe("viber-bot");
    });

    it.each(["", "  ", undefined as never])(
      "requires an account ID, since it is stored in every thread ID (%j)",
      (accountId) => {
        // A default would orphan every stored thread the day a real value
        // was set.
        expect(() => new ViberAdapter({ authToken: TOKEN, accountId })).toThrow(/accountId/);
      },
    );

    it("opens a DM as the user's thread", async () => {
      const { adapter, thread } = build();
      await expect(adapter.openDM(USER_ID)).resolves.toBe(thread);
    });

    it.each([
      ["no token", { authToken: "" }],
      // The sender name goes on every message; Viber caps it at 28.
      ["a sender name over 28 characters", { userName: "x".repeat(29) }],
      ["a blank sender name", { userName: "  " }],
      ["a channel with no token", { channels: { news: { authToken: "", senderId: "s" } } }],
    ])("refuses %s", (_label, config) => {
      expect(() => new ViberAdapter({ authToken: TOKEN, accountId: ACCOUNT, ...config })).toThrow(
        ValidationError,
      );
    });

    it("describes a thread without a request, and refuses another account's", async () => {
      const { adapter, thread, fetchImpl } = build();
      await expect(adapter.fetchThread(thread)).resolves.toEqual({
        id: thread,
        channelId: thread,
        isDM: true,
        metadata: {},
      });
      const foreign = adapter.encodeThreadId({ accountId: "other", type: "user", id: USER_ID });
      await expect(adapter.fetchThread(foreign)).rejects.toThrow(/different Viber account/);
      await expect(adapter.postMessage(foreign, "hi")).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("webhook verification", () => {
    it("accepts a signed message and answers 200", async () => {
      const { adapter, processed } = await initialized();
      const response = await adapter.handleWebhook(
        request(messageBody({ type: "text", text: "hi" })),
      );
      expect(response.status).toBe(200);
      expect(processed).toHaveLength(1);
    });

    it.each([
      ["a forged signature", { token: "wrong" }],
      ["a missing signature", { header: null }],
      ["a malformed signature", { header: "nope" }],
    ])("rejects %s with 401 and dispatches nothing", async (_label, options) => {
      const { adapter, processed } = await initialized();
      const response = await adapter.handleWebhook(
        request(messageBody({ type: "text", text: "hi" }), options),
      );
      expect(response.status).toBe(401);
      expect(processed).toHaveLength(0);
    });

    it("answers Viber's webhook check with 200", async () => {
      const { adapter, processed } = await initialized();
      const response = await adapter.handleWebhook(request(body({ event: "webhook" })));
      expect(response.status).toBe(200);
      expect(processed).toHaveLength(0);
    });

    it.each(["not json", "null", "[1]", '"text"'])(
      "answers the signed but unreadable body %j with 200, since a replay would be the same",
      async (rawBody) => {
        const { adapter, processed, logger } = await initialized();
        const response = await adapter.handleWebhook(request(rawBody));
        expect(response.status).toBe(200);
        expect(processed).toHaveLength(0);
        expect(logger.error).toHaveBeenCalledWith("Could not parse a Viber webhook body", {
          error: expect.any(Error),
        });
      },
    );

    it("ignores an event it does not know", async () => {
      const { adapter, processed } = await initialized();
      const response = await adapter.handleWebhook(request(body({ event: "client_status" })));
      expect(response.status).toBe(200);
      expect(processed).toHaveLength(0);
    });
  });

  describe("inbound messages", () => {
    it("delivers a text message with its exact token and the sender's profile", async () => {
      const { adapter, processed, thread } = await initialized();
      await adapter.handleWebhook(request(messageBody({ type: "text", text: "hello" })));

      const { threadId, message } = processed[0]!;
      expect(threadId).toBe(thread);
      // Not the rounded double JSON.parse produced.
      expect(message.id).toBe(BIG);
      expect(message.text).toBe("hello");
      expect(message.author).toEqual({
        userId: USER_ID,
        userName: "Ana",
        fullName: "Ana",
        isBot: false,
        isMe: false,
      });
      expect(message.metadata.dateSent.getTime()).toBe(1_700_000_000_000);
      expect(message.attachments).toEqual([]);
    });

    it("tells apart two messages whose tokens round to the same number", async () => {
      // Both are 4912661846655238100 once parsed as doubles.
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(
        request(messageBody({ type: "text", text: "a" }, "4912661846655238145")),
      );
      await adapter.handleWebhook(
        request(messageBody({ type: "text", text: "b" }, "4912661846655238146")),
      );
      expect(processed.map((p) => p.message.id)).toEqual([
        "4912661846655238145",
        "4912661846655238146",
      ]);
    });

    it("drops a redelivery of a message it already dispatched", async () => {
      const { adapter, processed } = await initialized();
      const raw = messageBody({ type: "text", text: "hi" });
      await adapter.handleWebhook(request(raw));
      const again = await adapter.handleWebhook(request(raw));
      expect(again.status).toBe(200);
      expect(processed).toHaveLength(1);
    });

    it("falls back to the user ID when Viber withholds the name", async () => {
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(
        request(messageBody({ type: "text", text: "hi" }, BIG, { name: undefined })),
      );
      expect(processed[0]?.message.author).toMatchObject({ userName: USER_ID, fullName: "" });
    });

    it.each([
      ["picture", { type: "picture", text: "look", media: MEDIA }, "look", "image"],
      ["picture without a caption", { type: "picture", media: MEDIA }, "", "image"],
      ["video", { type: "video", media: MEDIA, duration: 3000 }, "", "video"],
      ["sticker", { type: "sticker", media: MEDIA, sticker_id: 46105 }, "", "image"],
    ])("exposes a %s as a downloadable attachment", async (_label, message, text, kind) => {
      const bytes = Buffer.from([1, 2, 3]);
      const fetchImpl = vi.fn(async () => new Response(bytes));
      const { adapter, processed } = await initialized(fetchImpl);
      await adapter.handleWebhook(request(messageBody(message)));

      const received = processed[0]!.message;
      expect(received.text).toBe(text);
      expect(received.attachments).toHaveLength(1);
      expect(received.attachments[0]).toMatchObject({ type: kind, url: MEDIA });
      await expect(received.attachments[0]?.fetchData?.()).resolves.toEqual(bytes);
      expect(fetchImpl).toHaveBeenCalledWith(MEDIA, { redirect: "error" });
    });

    it("carries a file's name and size", async () => {
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(
        request(messageBody({ type: "file", media: MEDIA, file_name: "r.pdf", file_size: 2048 })),
      );
      expect(processed[0]?.message.attachments[0]).toMatchObject({
        type: "file",
        name: "r.pdf",
        size: 2048,
      });
    });

    it.each([
      ["a link", { type: "url", media: "https://example.com/x" }, "https://example.com/x"],
      [
        "a location",
        { type: "location", location: { lat: 50.76891, lon: 6.11499 } },
        "[location: 50.76891, 6.11499]",
      ],
      [
        "a contact",
        { type: "contact", contact: { name: "Alex", phone_number: "+972511123123" } },
        "[contact: Alex, +972511123123]",
      ],
      [
        "a contact with only a number",
        { type: "contact", contact: { phone_number: "+1" } },
        "[contact: +1]",
      ],
      ["a type added later", { type: "poll" }, ""],
    ])("renders %s as text, since there is nothing to download", async (_label, message, text) => {
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(request(messageBody(message)));
      expect(processed[0]?.message.text).toBe(text);
      expect(processed[0]?.message.attachments).toEqual([]);
    });

    it("does not treat a prototype key as an attachment type", async () => {
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(request(messageBody({ type: "constructor", media: MEDIA })));
      expect(processed[0]?.message.attachments).toEqual([]);
    });

    it.each([
      ["no sender", body({ event: "message", message: { type: "text", text: "x" } })],
      ["no content", body({ event: "message", sender: { id: USER_ID } })],
      [
        "no token",
        body({ event: "message", sender: { id: USER_ID }, message: { type: "text" } }, null),
      ],
    ])("ignores a message with %s and says so", async (_label, raw) => {
      const { adapter, processed, logger } = await initialized();
      const response = await adapter.handleWebhook(request(raw));
      expect(response.status).toBe(200);
      expect(processed).toHaveLength(0);
      expect(logger.warn).toHaveBeenCalledWith(
        "Ignoring a Viber message with no token, sender or content",
        expect.anything(),
      );
    });

    it("refuses to download an attachment from a host that is not Viber's", async () => {
      const fetchImpl = vi.fn();
      const { adapter } = build(fetchImpl);
      const restored = adapter.rehydrateAttachment({
        type: "image",
        url: "http://169.254.169.254/latest/meta-data/",
      });
      await expect(restored.fetchData?.()).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("downloads from a host it was told to allow, and leaves a URL-less attachment alone", async () => {
      const fetchImpl = vi.fn(async () => new Response(Buffer.from([1])));
      const { adapter } = build(fetchImpl, { allowedDownloadHosts: ["media.example.net"] });
      const ours = adapter.rehydrateAttachment({
        type: "image",
        url: "https://media.example.net/a",
      });
      await expect(ours.fetchData?.()).resolves.toHaveLength(1);
      const viberHosted = adapter.rehydrateAttachment({ type: "image", url: MEDIA });
      await expect(viberHosted.fetchData?.()).rejects.toBeInstanceOf(ValidationError);
      const bare = { type: "file" as const, name: "a" };
      expect(adapter.rehydrateAttachment(bare)).toBe(bare);
    });

    it("stops a download at maxDownloadBytes", async () => {
      const fetchImpl = vi.fn(async () => new Response(new Uint8Array(11)));
      const { adapter } = build(fetchImpl, { maxDownloadBytes: 10 });
      const restored = adapter.rehydrateAttachment({ type: "file", url: MEDIA });
      await expect(restored.fetchData?.()).rejects.toThrow(/maxDownloadBytes/);
    });

    it("recovers a sticker's ID and echoed tracking data from the raw event", async () => {
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(
        request(
          messageBody({
            type: "sticker",
            media: MEDIA,
            sticker_id: 46105,
            tracking_data: "step-2",
          }),
        ),
      );
      const raw = processed[0]?.message.raw;
      expect(getStickerId(raw)).toBe(46105);
      expect(getTrackingData(raw)).toBe("step-2");
      expect(
        getStickerId({ event: "message", message: { type: "text", sticker_id: 5 } }),
      ).toBeUndefined();
      expect(getStickerId(null)).toBeUndefined();
      expect(getStickerId({ status: 0 })).toBeUndefined();
      expect(getTrackingData({ event: "message", message: { type: "text" } })).toBeUndefined();
      expect(getTrackingData("x")).toBeUndefined();
    });
  });

  describe("redelivery", () => {
    it("asks for a redelivery when a message arrives before initialize()", async () => {
      const { adapter } = build();
      const raw = messageBody({ type: "text", text: "early" });
      expect((await adapter.handleWebhook(request(raw))).status).toBe(503);

      // Nothing was recorded, so the replay is handled once it is ready.
      const { chat, processed } = attachChat();
      await adapter.initialize(chat as never);
      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect(processed).toHaveLength(1);
    });

    it("keeps its own record past Viber's retry schedule, and turns the SDK's off", async () => {
      // The SDK writes its key before the handler runs and keeps it ten
      // minutes, which would swallow early replays and let late ones run
      // the handler twice.
      const { adapter, processed, state } = await initialized();
      await adapter.handleWebhook(request(messageBody({ type: "text", text: "hi" })));

      expect(processed[0]?.options).toMatchObject({ deduplicate: false });
      expect(state.setIfNotExists).toHaveBeenCalledWith(
        `viber:dedupe:${ACCOUNT}:${BIG}`,
        true,
        2 * 60 * 60 * 1000,
      );
    });

    it("asks for a redelivery when the state store cannot record the message", async () => {
      const { adapter, processed, state } = await initialized();
      const raw = messageBody({ type: "text", text: "hi" });

      state.unreachable = true;
      expect((await adapter.handleWebhook(request(raw))).status).toBe(503);
      expect(processed).toHaveLength(0);

      // Nothing happened the first time, so the replay is a clean first try.
      state.unreachable = false;
      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect(processed).toHaveLength(1);
    });

    it("does not replay a message whose handler failed, since it may have replied already", async () => {
      const handler = vi.fn(async () => {
        throw new Error("model timed out");
      });
      const { adapter, logger } = await initialized(undefined, {}, handler);
      const raw = messageBody({ type: "text", text: "hi" });

      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        "The host failed to handle a Viber message; it will not be redelivered",
        { messageId: BIG, error: expect.any(Error) },
      );
    });

    it("answers 200 when the host's concurrency strategy drops the message", async () => {
      const calls = vi.fn(async () => {
        throw new LockError("busy");
      });
      const { adapter, logger } = await initialized(undefined, {}, calls);
      const raw = messageBody({ type: "text", text: "hi" });
      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "A Viber message was dropped by the host's concurrency strategy",
        { messageId: BIG },
      );
    });

    it("handles each of two simultaneous deliveries of one message once", async () => {
      let release: () => void = () => {};
      const handler = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
      const { adapter } = await initialized(undefined, {}, handler);
      const raw = messageBody({ type: "text", text: "hi" });

      const first = adapter.handleWebhook(request(raw));
      const second = await adapter.handleWebhook(request(raw));
      expect(second.status).toBe(200);
      release();
      expect((await first).status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("answers 200 for a message it cannot parse, since a replay would fail the same way", async () => {
      const { adapter, processed, logger } = await initialized();
      vi.spyOn(adapter, "parseMessage").mockImplementationOnce(() => {
        throw new Error("unexpected shape");
      });
      const raw = messageBody({ type: "text", text: "hi" });
      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect(logger.error).toHaveBeenCalledWith("Failed to process Viber webhook", {
        error: expect.any(Error),
        event: "message",
      });
      // Not recorded as seen: if the cause was ours and is fixed, a later
      // delivery is still handled.
      expect((await adapter.handleWebhook(request(raw))).status).toBe(200);
      expect(processed).toHaveLength(1);
    });
  });

  describe("account events", () => {
    const user = { id: USER_ID, name: "Ana", language: "en", country: "UK", api_version: 8 };

    it("reports a subscription", async () => {
      const onSubscribed = vi.fn();
      const { adapter, thread } = await initialized(undefined, { onSubscribed });
      await adapter.handleWebhook(request(body({ event: "subscribed", user })));
      expect(onSubscribed).toHaveBeenCalledWith({
        threadId: thread,
        user,
        timestamp: new Date(1_700_000_000_000),
        raw: expect.objectContaining({ event: "subscribed", message_token: BIG }),
      });
    });

    it("reports a conversation start with its deep-link context", async () => {
      const onConversationStarted = vi.fn();
      const { adapter, thread } = await initialized(undefined, { onConversationStarted });
      await adapter.handleWebhook(
        request(
          body({
            event: "conversation_started",
            type: "open",
            context: "promo-7",
            user,
            subscribed: false,
          }),
        ),
      );
      expect(onConversationStarted).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: thread, user, subscribed: false, context: "promo-7" }),
      );
    });

    it("lets the host send the one welcome message from that callback", async () => {
      const fetchImpl = vi.fn(async () => sent());
      let adapterRef: ViberAdapter | undefined;
      const { adapter } = await initialized(fetchImpl, {
        onConversationStarted: async (event) => {
          await adapterRef?.postMessage(event.threadId, "Welcome!");
        },
      });
      adapterRef = adapter;
      await adapter.handleWebhook(
        request(body({ event: "conversation_started", type: "open", user, subscribed: false })),
      );
      expect(sentBody(fetchImpl).body).toMatchObject({
        receiver: USER_ID,
        type: "text",
        text: "Welcome!",
      });
    });

    it("reports an unsubscription", async () => {
      const onUnsubscribed = vi.fn();
      const { adapter, thread } = await initialized(undefined, { onUnsubscribed });
      await adapter.handleWebhook(request(body({ event: "unsubscribed", user_id: USER_ID })));
      expect(onUnsubscribed).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: thread, userId: USER_ID }),
      );
    });

    it.each(["delivered", "seen"] as const)(
      "reports a %s receipt by exact message token",
      async (status) => {
        const onDeliveryStatus = vi.fn();
        const { adapter, thread } = await initialized(undefined, { onDeliveryStatus });
        await adapter.handleWebhook(request(body({ event: status, user_id: USER_ID })));
        expect(onDeliveryStatus).toHaveBeenCalledWith({
          threadId: thread,
          userId: USER_ID,
          // Matches the id postMessage returned for that send.
          messageId: BIG,
          status,
          timestamp: new Date(1_700_000_000_000),
          raw: expect.objectContaining({ event: status }),
        });
      },
    );

    it("reports a failure with Viber's description", async () => {
      const onDeliveryStatus = vi.fn();
      const { adapter } = await initialized(undefined, { onDeliveryStatus });
      await adapter.handleWebhook(
        request(body({ event: "failed", user_id: USER_ID, desc: "failure description" })),
      );
      expect(onDeliveryStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: "failed", description: "failure description" }),
      );
    });

    it("answers 200 and logs when a host callback throws", async () => {
      const { adapter, logger } = await initialized(undefined, {
        onSubscribed: () => {
          throw new Error("bug");
        },
      });
      const response = await adapter.handleWebhook(request(body({ event: "subscribed", user })));
      expect(response.status).toBe(200);
      expect(logger.error).toHaveBeenCalledWith("The onSubscribed handler failed", {
        error: expect.any(Error),
      });
    });

    it("answers 200 for events whose callback is not configured, or that name nobody", async () => {
      const onSubscribed = vi.fn();
      const { adapter } = await initialized(undefined, { onSubscribed });
      for (const fields of [
        { event: "delivered", user_id: USER_ID },
        { event: "unsubscribed", user_id: USER_ID },
        { event: "conversation_started", user },
        { event: "subscribed" },
      ]) {
        // oxlint-disable-next-line no-await-in-loop
        expect((await adapter.handleWebhook(request(body(fields)))).status).toBe(200);
      }
      expect(onSubscribed).not.toHaveBeenCalled();
    });

    it("substitutes the receipt time for an implausible timestamp", async () => {
      const onSubscribed = vi.fn();
      const { adapter } = await initialized(undefined, { onSubscribed });
      const before = Date.now();
      await adapter.handleWebhook(
        request(body({ event: "subscribed", user, timestamp: 1_700_000_000 })),
      );
      expect(onSubscribed.mock.calls[0]?.[0].timestamp.getTime()).toBeGreaterThanOrEqual(before);
    });
  });

  describe("sending text and cards", () => {
    it("sends text as the configured sender and returns the exact token", async () => {
      const { adapter, fetchImpl, thread } = build(undefined, {
        senderAvatar: "https://a/bot.jpg",
      });
      const result = await adapter.postMessage(thread, "hello");

      const { url, body: sentJson } = sentBody(fetchImpl);
      expect(url).toBe("https://chatapi.viber.com/pa/send_message");
      expect(sentJson).toEqual({
        receiver: USER_ID,
        sender: { name: "Acme", avatar: "https://a/bot.jpg" },
        type: "text",
        text: "hello",
      });
      expect(result.id).toBe(BIG);
      expect(result.threadId).toBe(thread);
      expect(result.raw).toMatchObject({ status: 0, message_type: "text", message_token: BIG });
    });

    it("flattens markdown, since the text is sent as written", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.postMessage(thread, { markdown: "**bold** and _soft_" });
      expect(sentBody(fetchImpl).body.text).toBe("bold and soft");
    });

    it.each(["", "   ", "x".repeat(7001)])("refuses the text %j before sending", async (text) => {
      const { adapter, fetchImpl, thread } = build();
      await expect(adapter.postMessage(thread, text)).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("fails a send that returns no message token", async () => {
      const { adapter, thread } = build(
        vi.fn(async () => reply('{"status":0,"status_message":"ok"}')),
      );
      await expect(adapter.postMessage(thread, "hi")).rejects.toBeInstanceOf(NetworkError);
    });

    const card = {
      type: "card",
      title: "Order #1",
      children: [
        { type: "text", content: "Ship it?" },
        {
          type: "actions",
          children: [
            { type: "button", id: "yes", label: "Yes", value: "ship:1" },
            { type: "link-button", label: "Details", url: "https://shop.example/o/1" },
          ],
        },
      ],
    };

    it("sends a card's buttons as a keyboard under its text", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.postMessage(thread, { card } as never);
      const { body: sentJson } = sentBody(fetchImpl);
      expect(sentJson.text).toBe("Order #1\nShip it?");
      expect(sentJson.keyboard.Type).toBe("keyboard");
      expect(
        (sentJson.keyboard.Buttons as ViberButton[]).map((b) => [
          b.ActionType,
          b.ActionBody,
          b.Text,
        ]),
      ).toEqual([
        ["reply", "ship:1", "Yes"],
        ["open-url", "https://shop.example/o/1", "Details"],
      ]);
    });

    it("lists the buttons as text when keyboards are turned off", async () => {
      const { adapter, fetchImpl, thread } = build(undefined, { useKeyboards: false });
      await adapter.postMessage(thread, { card } as never);
      const { body: sentJson } = sentBody(fetchImpl);
      expect(sentJson.keyboard).toBeUndefined();
      expect(sentJson.text).toContain("• Yes");
      expect(sentJson.text).toContain("• Details (https://shop.example/o/1)");
    });

    it("flattens a card a keyboard cannot express, losing nothing", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.postMessage(thread, {
        card: {
          type: "card",
          title: "Size?",
          children: [
            {
              type: "actions",
              children: [
                {
                  type: "select",
                  id: "s",
                  label: "Size",
                  options: [{ label: "Small", value: "s" }],
                },
              ],
            },
          ],
        },
      } as never);
      const { body: sentJson } = sentBody(fetchImpl);
      expect(sentJson.keyboard).toBeUndefined();
      expect(sentJson.text).toContain("Size:");
      expect(sentJson.text).toContain("• Small");
    });

    it("sends text with a keyboard of the caller's own", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.sendKeyboard(
        thread,
        "Share your number?",
        {
          Type: "keyboard",
          Buttons: [{ ActionType: "share-phone", ActionBody: "phone", Text: "Share" }],
        },
        { trackingData: "ask-phone", minApiVersion: 3 },
      );
      expect(sentBody(fetchImpl).body).toMatchObject({
        text: "Share your number?",
        tracking_data: "ask-phone",
        min_api_version: 3,
        keyboard: { Type: "keyboard", Buttons: [{ ActionType: "share-phone" }] },
      });
    });

    it("refuses tracking data over 4,096 characters", async () => {
      const { adapter, fetchImpl, thread } = build();
      await expect(
        adapter.sendUrl(thread, { url: "https://example.com" }, { trackingData: "x".repeat(4097) }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("sending media by URL", () => {
    it("sends a picture with a caption", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.sendPicture(thread, {
        url: "https://cdn.example/a.jpg",
        caption: "look",
        thumbnail: "https://cdn.example/t.jpg",
      });
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "picture",
        text: "look",
        media: "https://cdn.example/a.jpg",
        thumbnail: "https://cdn.example/t.jpg",
      });
    });

    it("sends a video, a file, a link, a sticker, a location and a contact", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.sendVideo(thread, { url: "https://c/v.mp4", size: 1000, duration: 9 });
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "video",
        media: "https://c/v.mp4",
        size: 1000,
        duration: 9,
      });
      await adapter.sendFile(thread, { url: "https://c/r.pdf", fileName: "r.pdf", size: 2048 });
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "file",
        file_name: "r.pdf",
        size: 2048,
      });
      await adapter.sendUrl(thread, { url: "https://example.com/a.gif" });
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "url",
        media: "https://example.com/a.gif",
      });
      await adapter.sendSticker(thread, 46105);
      expect(sentBody(fetchImpl).body).toMatchObject({ type: "sticker", sticker_id: 46105 });
      await adapter.sendLocation(thread, { lat: 37.7898, lon: -122.3942 });
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "location",
        location: { lat: 37.7898, lon: -122.3942 },
      });
      await adapter.sendContact(thread, { name: "Itamar", phoneNumber: "+972511123123" });
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "contact",
        contact: { name: "Itamar", phone_number: "+972511123123" },
      });
    });

    it.each([
      [
        "a picture with no extension",
        (a: ViberAdapter, t: string) => a.sendPicture(t, { url: "https://c/a" }),
      ],
      [
        "a video with no size",
        (a: ViberAdapter, t: string) => a.sendVideo(t, { url: "https://c/v.mp4" } as never),
      ],
      [
        "a file with no name",
        (a: ViberAdapter, t: string) => a.sendFile(t, { url: "https://c/r.pdf" } as never),
      ],
      [
        "a sticker with no ID",
        (a: ViberAdapter, t: string) => a.sendSticker(t, undefined as never),
      ],
      [
        "a location with no coordinates",
        (a: ViberAdapter, t: string) => a.sendLocation(t, undefined as never),
      ],
      [
        "a contact with no fields",
        (a: ViberAdapter, t: string) => a.sendContact(t, undefined as never),
      ],
    ])("refuses %s as a validation error, before sending", async (_label, run) => {
      const { adapter, fetchImpl, thread } = build();
      await expect(run(adapter, thread)).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("sending attachments as bytes", () => {
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const MP4 = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]),
      Buffer.from("ftypisom"),
      Buffer.alloc(8),
    ]);
    const file = (data: Buffer, filename: string, mimeType?: string) => ({
      data,
      filename,
      mimeType,
    });

    it("refuses bytes when no uploadMedia is configured, saying what to do instead", async () => {
      const { adapter, fetchImpl, thread } = build();
      await expect(
        adapter.postMessage(thread, { raw: "", files: [file(JPEG, "a.jpg")] } as never),
      ).rejects.toThrow(/uploadMedia/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("hosts a picture through uploadMedia and sends its URL with the caption", async () => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/a.jpg");
      const { adapter, fetchImpl, thread } = build(undefined, { uploadMedia });
      await adapter.postMessage(thread, {
        raw: "our menu",
        files: [file(JPEG, "menu.jpg")],
      } as never);

      expect(uploadMedia).toHaveBeenCalledWith({
        data: JPEG,
        filename: "menu.jpg",
        mimeType: "image/jpeg",
        kind: "picture",
        extension: "jpg",
      });
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "picture",
        text: "our menu",
        media: "https://cdn.example/up/a.jpg",
      });
    });

    it("sends a video with its byte count, and a document as a file", async () => {
      const uploadMedia = vi
        .fn()
        .mockResolvedValueOnce("https://cdn.example/up/v.mp4")
        .mockResolvedValueOnce("https://cdn.example/up/r.pdf");
      const { adapter, fetchImpl, thread } = build(undefined, { uploadMedia });

      await adapter.postMessage(thread, { raw: "", files: [file(MP4, "clip.mp4")] } as never);
      expect(sentBody(fetchImpl).body).toMatchObject({ type: "video", size: MP4.length });

      const pdf = Buffer.from("%PDF-1.7 ...");
      await adapter.postMessage(thread, {
        raw: "",
        files: [file(pdf, "r.pdf", "application/pdf")],
      } as never);
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "file",
        file_name: "r.pdf",
        size: pdf.length,
      });
    });

    it("accepts an ArrayBuffer and a Blob", async () => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/a.jpg");
      const { adapter, thread } = build(undefined, { uploadMedia });
      const arrayBuffer = JPEG.buffer.slice(JPEG.byteOffset, JPEG.byteOffset + JPEG.length);
      await adapter.postMessage(thread, {
        raw: "",
        files: [{ data: arrayBuffer, filename: "a.jpg" }],
      } as never);
      await adapter.postMessage(thread, {
        raw: "",
        files: [{ data: new Blob([JPEG]), filename: "a.jpg" }],
      } as never);
      expect(uploadMedia.mock.calls.map((c) => (c[0] as { kind: string }).kind)).toEqual([
        "picture",
        "picture",
      ]);
    });

    it.each([
      ["two attachments", { raw: "", files: [file(JPEG, "a.jpg"), file(JPEG, "b.jpg")] }],
      ["text with a video", { raw: "watch", files: [file(MP4, "v.mp4")] }],
      ["text with a file", { raw: "read", files: [file(Buffer.from("%PDF"), "r.pdf")] }],
      ["a caption over 768 characters", { raw: "x".repeat(769), files: [file(JPEG, "a.jpg")] }],
      ["an empty attachment", { raw: "", files: [file(Buffer.alloc(0), "a.jpg")] }],
      ["data it cannot read", { raw: "", files: [{ data: "nope", filename: "a.jpg" }] }],
    ])("refuses %s before anything is uploaded", async (_label, message) => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/a.jpg");
      const { adapter, fetchImpl, thread } = build(undefined, { uploadMedia });
      await expect(adapter.postMessage(thread, message as never)).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(uploadMedia).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("refuses a hosted URL Viber could not show, rather than sending a broken picture", async () => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/no-extension");
      const { adapter, fetchImpl, thread } = build(undefined, { uploadMedia });
      await expect(
        adapter.postMessage(thread, { raw: "", files: [file(JPEG, "a.jpg")] } as never),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("rich media and carousels", () => {
    it("sends a carousel laid out from simple items", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.sendCarousel(thread, [
        {
          title: "Red",
          imageUrl: "https://c/red.jpg",
          buttons: [{ label: "Buy", reply: "buy:red" }],
        },
        {
          title: "Blue",
          imageUrl: "https://c/blue.jpg",
          buttons: [{ label: "Buy", reply: "buy:blue" }],
        },
      ]);
      const { body: sentJson } = sentBody(fetchImpl);
      expect(sentJson.type).toBe("rich_media");
      expect(sentJson.min_api_version).toBe(2);
      // What a client too old to draw it shows.
      expect(sentJson.alt_text).toBe("Red\nBlue");
      expect(sentJson.rich_media).toMatchObject({
        Type: "rich_media",
        ButtonsGroupColumns: 6,
        ButtonsGroupRows: 5,
      });
      expect(sentJson.rich_media.Buttons).toHaveLength(6);
    });

    it("sends rich media of the caller's own, with a keyboard and a client level", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.sendRichMedia(
        thread,
        {
          ButtonsGroupColumns: 6,
          ButtonsGroupRows: 1,
          Buttons: [{ ActionType: "reply", ActionBody: "a", Text: "A" }],
        },
        {
          altText: "Pick A",
          minApiVersion: 7,
          keyboard: {
            Type: "keyboard",
            Buttons: [{ ActionType: "reply", ActionBody: "b", Text: "B" }],
          },
        },
      );
      expect(sentBody(fetchImpl).body).toMatchObject({
        type: "rich_media",
        min_api_version: 7,
        alt_text: "Pick A",
        keyboard: { Type: "keyboard" },
      });
    });

    it("refuses an invalid carousel before sending", async () => {
      const { adapter, fetchImpl, thread } = build();
      await expect(adapter.sendCarousel(thread, [])).rejects.toBeInstanceOf(ValidationError);
      await expect(adapter.sendRichMedia(thread, { Buttons: [] })).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("channels", () => {
    const channels = { news: { authToken: "channel-token", senderId: "admin-id" } };

    it("posts into a configured channel as its super admin, with the channel's token", async () => {
      const { adapter, fetchImpl } = build(undefined, { channels });
      const thread = adapter.viberChannelThreadId("news");
      expect(adapter.isDM(thread)).toBe(false);

      const result = await adapter.postMessage(thread, "Sale today");
      const { url, init, body: sentJson } = sentBody(fetchImpl);
      expect(url).toBe("https://chatapi.viber.com/pa/post");
      expect(sentJson).toEqual({
        from: "admin-id",
        type: "text",
        text: "Sale today",
        auth_token: "channel-token",
      });
      // The bot's own token is not sent along.
      expect(init.headers).toEqual({ "Content-Type": "application/json" });
      expect(result.id).toBe(BIG);
    });

    it("posts media into a channel", async () => {
      const { adapter, fetchImpl } = build(undefined, { channels });
      const thread = adapter.viberChannelThreadId("news");
      await adapter.sendPicture(thread, { url: "https://c/a.jpeg", caption: "new" });
      expect(sentBody(fetchImpl).body).toMatchObject({
        from: "admin-id",
        type: "picture",
        text: "new",
      });
      await adapter.sendSticker(thread, 46105);
      expect(sentBody(fetchImpl).body).toMatchObject({ type: "sticker", sticker_id: 46105 });
      // A channel takes JPEG pictures only.
      await expect(adapter.sendPicture(thread, { url: "https://c/a.png" })).rejects.toBeInstanceOf(
        ValidationError,
      );
    });

    it("lists a card's buttons as text, since a channel post has no keyboard", async () => {
      const { adapter, fetchImpl } = build(undefined, { channels });
      await adapter.postMessage(adapter.viberChannelThreadId("news"), {
        card: {
          type: "card",
          title: "Vote",
          children: [
            { type: "actions", children: [{ type: "button", id: "a", label: "Option A" }] },
          ],
        },
      } as never);
      const { body: sentJson } = sentBody(fetchImpl);
      expect(sentJson.keyboard).toBeUndefined();
      expect(sentJson.text).toBe("Vote\n• Option A");
    });

    it("refuses rich media and keyboards in a channel", async () => {
      const { adapter, fetchImpl } = build(undefined, { channels });
      const thread = adapter.viberChannelThreadId("news");
      await expect(adapter.sendCarousel(thread, [{ title: "T" }])).rejects.toBeInstanceOf(
        NotImplementedError,
      );
      await expect(
        adapter.sendKeyboard(thread, "x", { Type: "keyboard", Buttons: [{ Text: "A" }] }),
      ).rejects.toBeInstanceOf(NotImplementedError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("refuses a channel that is not configured", async () => {
      const { adapter, fetchImpl } = build(undefined, { channels });
      expect(() => adapter.viberChannelThreadId("other")).toThrow(ValidationError);
      const stray = adapter.encodeThreadId({ accountId: ACCOUNT, type: "channel", id: "other" });
      await expect(adapter.postMessage(stray, "hi")).rejects.toBeInstanceOf(ValidationError);
      await expect(adapter.getViberChannelInfo("other")).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("reads a channel's profile with the channel's token", async () => {
      const fetchImpl = vi.fn(async () =>
        reply(
          '{"status":0,"status_message":"ok","Id":"pa:9","name":"News","members":[{"id":"admin-id","role":"superadmin"}]}',
        ),
      );
      const { adapter } = build(fetchImpl, { channels });
      const info = await adapter.getViberChannelInfo("news");
      expect(info.members?.[0]).toEqual({ id: "admin-id", role: "superadmin" });
      expect(sentBody(fetchImpl).body).toEqual({ auth_token: "channel-token" });

      const described = await adapter.fetchChannelInfo(adapter.viberChannelThreadId("news"));
      expect(described).toMatchObject({
        name: "News",
        isDM: false,
        metadata: { accountId: "pa:9" },
      });
    });
  });

  describe("broadcast", () => {
    it("sends one message to many users and reports who it missed", async () => {
      const fetchImpl = vi.fn(async () =>
        reply(
          `{"status":0,"status_message":"ok","message_token":${BIG},"failed_list":[{"receiver":"u2","status":6,"status_message":"Not subscribed"}]}`,
        ),
      );
      const { adapter } = build(fetchImpl);
      const result = await adapter.broadcast(["u1", " u2 ", "u1", ""], "Hello all", {
        trackingData: "b1",
      });

      const { url, body: sentJson } = sentBody(fetchImpl);
      expect(url).toBe("https://chatapi.viber.com/pa/broadcast_message");
      // Trimmed, de-duplicated, blanks dropped.
      expect(sentJson.broadcast_list).toEqual(["u1", "u2"]);
      expect(sentJson).toMatchObject({
        sender: { name: "Acme" },
        type: "text",
        text: "Hello all",
        tracking_data: "b1",
      });
      expect(result).toEqual({
        messageId: BIG,
        failed: [{ receiver: "u2", status: 6, status_message: "Not subscribed" }],
      });
    });

    it("broadcasts a built message, and reports no failures when Viber lists none", async () => {
      const { adapter, fetchImpl } = build();
      const result = await adapter.broadcast(["u1"], { type: "sticker", sticker_id: 46105 });
      expect(sentBody(fetchImpl).body).toMatchObject({ type: "sticker", sticker_id: 46105 });
      expect(result.failed).toEqual([]);
    });

    it.each([
      ["no users", []],
      ["only blank users", ["", "  "]],
      ["more than 300 users", Array.from({ length: 301 }, (_, i) => `u${i}`)],
      ["something that is not a list", undefined as never],
    ])("refuses %s", async (_label, ids) => {
      const { adapter, fetchImpl } = build();
      await expect(adapter.broadcast(ids, "x")).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("accepts exactly 300 users", async () => {
      const { adapter } = build();
      await expect(
        adapter.broadcast(
          Array.from({ length: 300 }, (_, i) => `u${i}`),
          "x",
        ),
      ).resolves.toMatchObject({ messageId: BIG });
    });
  });

  describe("streaming", () => {
    async function* chunks(...values: unknown[]) {
      for (const value of values) {
        yield value as string;
      }
    }
    const texts = (fetchImpl: ReturnType<typeof vi.fn>) =>
      fetchImpl.mock.calls.map(
        (c) => JSON.parse((c as unknown as [string, RequestInit])[1].body as string).text as string,
      );

    it("reads the stream to its end and sends one message", async () => {
      // Viber cannot edit a message, so a reply cannot grow in place.
      const { adapter, fetchImpl, thread } = build();
      const result = await adapter.stream(
        thread,
        chunks("Hello", ", ", { type: "markdown_text", text: "**world**" }, { type: "task" }),
      );
      expect(texts(fetchImpl)).toEqual(["Hello, world"]);
      expect(result.id).toBe(BIG);
    });

    it("sends text over the limit as several messages, cut between words", async () => {
      let n = 0;
      const fetchImpl = vi.fn(async () => sent(String(++n)));
      const { adapter, thread } = build(fetchImpl);
      // Eight-digit words, nine characters with their space, so the 7,000th
      // position falls inside a word and a blind cut would split it.
      const text = Array.from({ length: 1500 }, (_, i) => String(i).padStart(8, "0")).join(" ");

      const result = await adapter.stream(thread, chunks(text));

      const pieces = texts(fetchImpl);
      expect(pieces).toHaveLength(2);
      for (const piece of pieces) {
        expect(piece.length).toBeLessThanOrEqual(7000);
        expect(piece).toMatch(/^\d{8}( \d{8})*$/);
      }
      expect(pieces.join(" ")).toBe(text);
      // The first piece is the one reported back.
      expect(result.id).toBe("1");
    });

    it("does not split an emoji when there is no boundary to cut at", async () => {
      const { adapter, fetchImpl, thread } = build();
      await adapter.stream(thread, chunks(`${"a".repeat(6999)}😀${"b".repeat(5)}`));
      expect(texts(fetchImpl)).toEqual(["a".repeat(6999), `😀${"b".repeat(5)}`]);
    });

    it("refuses an empty stream", async () => {
      const { adapter, fetchImpl, thread } = build();
      await expect(adapter.stream(thread, chunks(" ", "\n"))).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("account", () => {
    it("registers a webhook and returns the events Viber will send", async () => {
      const fetchImpl = vi.fn(async () =>
        reply('{"status":0,"status_message":"ok","event_types":["delivered","message"]}'),
      );
      const { adapter } = build(fetchImpl);
      const events = await adapter.setWebhook("https://example.com/hook", {
        eventTypes: ["delivered"],
        sendName: true,
        sendPhoto: false,
      });
      expect(events).toEqual(["delivered", "message"]);
      expect(sentBody(fetchImpl).body).toEqual({
        url: "https://example.com/hook",
        event_types: ["delivered"],
        send_name: true,
        send_photo: false,
      });
    });

    it("refuses a webhook that is not https, and removes one with an empty URL", async () => {
      const { adapter, fetchImpl } = build(
        vi.fn(async () => reply('{"status":0,"status_message":"ok"}')),
      );
      await expect(adapter.setWebhook("http://example.com/hook")).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      await adapter.removeWebhook();
      expect(sentBody(fetchImpl).body).toEqual({ url: "" });
    });

    it("describes the bot account, from a conversation's channel or the account's own", async () => {
      const fetchImpl = vi.fn(async () =>
        reply(
          '{"status":0,"status_message":"ok","id":"pa:1","name":"Acme","uri":"acme","icon":"https://a/i.jpg","subscribers_count":35}',
        ),
      );
      const { adapter, thread } = build(fetchImpl);
      await expect(adapter.fetchChannelInfo(thread)).resolves.toEqual({
        id: thread,
        name: "Acme",
        isDM: true,
        metadata: { accountId: "pa:1", uri: "acme", icon: "https://a/i.jpg", subscribers: 35 },
      });
      const account = encodeChannelId(ACCOUNT);
      await expect(adapter.fetchChannelInfo(account)).resolves.toMatchObject({
        id: account,
        isDM: false,
      });
      await expect(adapter.fetchChannelInfo(encodeChannelId("other"))).rejects.toThrow(
        /different Viber account/,
      );
    });

    it("looks up a user, and all of their details", async () => {
      const fetchImpl = vi.fn(async () =>
        reply(
          '{"status":0,"status_message":"ok","user":{"id":"01234567890A=","name":"John McClane","avatar":"https://a/j.jpg","language":"en","primary_device_os":"android 7.1"}}',
        ),
      );
      const { adapter } = build(fetchImpl);
      await expect(adapter.getUser(USER_ID)).resolves.toEqual({
        userId: USER_ID,
        userName: "John McClane",
        fullName: "John McClane",
        isBot: false,
        avatarUrl: "https://a/j.jpg",
      });
      expect(sentBody(fetchImpl).body).toEqual({ id: USER_ID });
      await expect(adapter.getUserDetails(USER_ID)).resolves.toMatchObject({
        primary_device_os: "android 7.1",
      });
      await expect(adapter.getUser(" ")).rejects.toBeInstanceOf(ValidationError);
    });

    it("checks who is online, up to 100 at a time", async () => {
      const fetchImpl = vi.fn(async () =>
        reply(
          '{"status":0,"status_message":"ok","users":[{"id":"u1","online_status":0,"online_status_message":"online"}]}',
        ),
      );
      const { adapter } = build(fetchImpl);
      await expect(adapter.getOnline(["u1"])).resolves.toEqual([
        { id: "u1", online_status: 0, online_status_message: "online" },
      ]);
      expect(sentBody(fetchImpl).body).toEqual({ ids: ["u1"] });
      await expect(adapter.getOnline([])).rejects.toBeInstanceOf(ValidationError);
      await expect(adapter.getOnline(["u1", " "])).rejects.toBeInstanceOf(ValidationError);
      await expect(adapter.getOnline(Array(101).fill("u"))).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe("found in review", () => {
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const file = (data: Buffer, filename: string) => ({ data, filename });
    const channels = { news: { authToken: "channel-token", senderId: "admin-id" } };

    it.each([
      ["an executable", "setup.exe"],
      ["a name with no extension", "README"],
      ["a name over 256 characters", `${"a".repeat(253)}.pdf`],
    ])("refuses %s before the host stores anything", async (_label, filename) => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/x");
      const { adapter, fetchImpl, thread } = build(undefined, { uploadMedia });
      await expect(
        adapter.postMessage(thread, {
          raw: "",
          files: [file(Buffer.from("MZ...."), filename)],
        } as never),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(uploadMedia).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("sends a PNG to a channel as a file, since a channel takes JPEG pictures only", async () => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/chart.png");
      const { adapter, fetchImpl } = build(undefined, { uploadMedia, channels });
      await adapter.postMessage(adapter.viberChannelThreadId("news"), {
        raw: "",
        files: [file(PNG, "chart.png")],
      } as never);
      expect(uploadMedia).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "file", extension: "png" }),
      );
      expect(sentBody(fetchImpl).body).toMatchObject({ type: "file", file_name: "chart.png" });
    });

    it("refuses an upload to a channel with no sender before storing it", async () => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/a.jpg");
      const { adapter } = build(undefined, { uploadMedia, channels: { news: { authToken: "t" } } });
      await expect(
        adapter.postMessage(adapter.viberChannelThreadId("news"), {
          raw: "",
          files: [file(JPEG, "a.jpg")],
        } as never),
      ).rejects.toThrow(/senderId/);
      expect(uploadMedia).not.toHaveBeenCalled();
    });

    it("names the stored URL when the send fails after the upload, keeping the error's kind", async () => {
      const uploadMedia = vi.fn(async () => "https://cdn.example/up/a.jpg");
      const notSubscribed = vi.fn(async () =>
        reply('{"status":6,"status_message":"notSubscribed"}'),
      );
      const { adapter, thread } = build(notSubscribed, { uploadMedia });
      const error = await adapter
        .postMessage(thread, { raw: "", files: [file(JPEG, "a.jpg")] } as never)
        .catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(String(error.message)).toContain("https://cdn.example/up/a.jpg");

      const offline = vi.fn(async () => {
        throw new Error("socket hang up");
      });
      const { adapter: other, thread: otherThread } = build(offline, { uploadMedia });
      const networkError = await other
        .postMessage(otherThread, { raw: "", files: [file(JPEG, "a.jpg")] } as never)
        .catch((e) => e);
      expect(networkError).toBeInstanceOf(NetworkError);
      expect(String(networkError.message)).toContain("https://cdn.example/up/a.jpg");
    });

    it("configures a channel with its token alone, to look up its super admin", async () => {
      const fetchImpl = vi.fn(async () =>
        reply(
          '{"status":0,"status_message":"ok","members":[{"id":"admin-id","role":"superadmin"}]}',
        ),
      );
      const { adapter } = build(fetchImpl, { channels: { news: { authToken: "channel-token" } } });
      await expect(adapter.getViberChannelInfo("news")).resolves.toMatchObject({
        members: [{ id: "admin-id", role: "superadmin" }],
      });
      // Posting still needs the sender.
      await expect(adapter.postMessage(adapter.viberChannelThreadId("news"), "hi")).rejects.toThrow(
        /senderId/,
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["trackingData", { trackingData: "x" }],
      ["minApiVersion", { minApiVersion: 3 }],
    ])("refuses %s on a channel post rather than dropping it", async (_label, options) => {
      const { adapter, fetchImpl } = build(undefined, { channels });
      await expect(
        adapter.sendUrl(
          adapter.viberChannelThreadId("news"),
          { url: "https://example.com" },
          options,
        ),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("re-checks a hand-built broadcast message as the builders would", async () => {
      const { adapter, fetchImpl } = build();
      await expect(adapter.broadcast(["u1"], { type: "text", text: "" })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(
        adapter.broadcast(["u1"], { type: "picture", text: "", media: "https://c/no-extension" }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      ["no token", '{"status":0,"status_message":"ok"}', NetworkError],
      [
        "a failed_list that is not a list",
        `{"status":0,"status_message":"ok","message_token":${BIG},"failed_list":"x"}`,
        NetworkError,
      ],
    ])("fails a broadcast whose response has %s", async (_label, text, kind) => {
      const { adapter } = build(vi.fn(async () => reply(text)));
      await expect(adapter.broadcast(["u1"], "hi")).rejects.toBeInstanceOf(kind);
    });

    it.each([
      ["getUserDetails with no user", (a: ViberAdapter) => a.getUserDetails(USER_ID)],
      ["getUser with no user", (a: ViberAdapter) => a.getUser(USER_ID)],
      ["getOnline with no users", (a: ViberAdapter) => a.getOnline(["u1"])],
      ["setWebhook with no event list", (a: ViberAdapter) => a.setWebhook("https://example.com/h")],
    ])("fails %s instead of returning a placeholder", async (_label, run) => {
      const { adapter } = build(vi.fn(async () => reply('{"status":0,"status_message":"ok"}')));
      await expect(run(adapter)).rejects.toBeInstanceOf(NetworkError);
    });

    it("says which parts of a long stream were delivered when a later part fails", async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(sent("111"))
        .mockResolvedValueOnce(reply('{"status":2,"status_message":"invalidAuthToken"}'));
      const { adapter, thread } = build(fetchImpl);
      async function* chunks() {
        yield `${"a ".repeat(4000)}`;
      }
      const error = await adapter.stream(thread, chunks()).catch((e) => e);
      expect(error).toBeInstanceOf(NetworkError);
      expect(String(error.message)).toContain("Sent 1 of 2 parts");
      expect(String(error.message)).toContain("111");
      expect((error as NetworkError).originalError).toBeInstanceOf(AuthenticationError);
    });

    it("passes the first part's failure through unchanged, since nothing was delivered", async () => {
      const { adapter, thread } = build(
        vi.fn(async () => reply('{"status":6,"status_message":"x"}')),
      );
      async function* chunks() {
        yield "hi";
      }
      await expect(adapter.stream(thread, chunks())).rejects.toBeInstanceOf(ValidationError);
    });

    it("takes the real token even when the user's text contains one", async () => {
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(
        request(messageBody({ type: "text", text: '"message_token":1' })),
      );
      await adapter.handleWebhook(request(messageBody({ type: "text", text: "other" }, "1")));
      expect(processed.map((p) => p.message.id)).toEqual([BIG, "1"]);
    });

    it("keeps a token it cannot read exactly, rather than dropping the message", async () => {
      const { adapter, processed } = await initialized();
      await adapter.handleWebhook(request(messageBody({ type: "text", text: "hi" }, '"t-9"')));
      expect(processed[0]?.message.id).toBe("t-9");
    });

    it("warns when a message has nothing readable in it", async () => {
      const { adapter, processed, logger } = await initialized();
      await adapter.handleWebhook(request(messageBody({ type: "picture" })));
      expect(processed).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledWith("A Viber message had nothing readable in it", {
        messageId: BIG,
        type: "picture",
        fields: ["type"],
      });
    });

    it("warns about an unsubscribe that names no user, when someone is listening", async () => {
      const { adapter, logger } = await initialized(undefined, { onUnsubscribed: vi.fn() });
      await adapter.handleWebhook(request(body({ event: "unsubscribed" })));
      expect(logger.warn).toHaveBeenCalledWith("Ignoring a Viber unsubscribe that names no user");
    });

    it("warns about a failed delivery when no handler is configured", async () => {
      const { adapter, logger } = await initialized();
      await adapter.handleWebhook(
        request(body({ event: "failed", user_id: USER_ID, desc: "bad" })),
      );
      expect(logger.warn).toHaveBeenCalledWith("A Viber message failed to reach the user", {
        messageId: BIG,
        userId: USER_ID,
        description: "bad",
      });
    });

    it("warns when it substitutes the arrival time for an unusable timestamp", async () => {
      const { adapter, logger } = await initialized();
      await adapter.handleWebhook(
        request(messageBody({ type: "text", text: "hi" }).replace("1700000000000", "1700000000")),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "Viber sent an unusable timestamp; using the time it arrived",
        { event: "message", timestamp: 1_700_000_000 },
      );
    });

    it("tells a silent tap from a typed message", () => {
      expect(isSilentTap({ event: "message", silent: true })).toBe(true);
      expect(isSilentTap({ event: "message" })).toBe(false);
      expect(isSilentTap({ event: "message", silent: "true" })).toBe(false);
      expect(isSilentTap({ status: 0, silent: true })).toBe(false);
      expect(isSilentTap(null)).toBe(false);
    });

    it("refuses a non-https webhook URL and registers a typed event list", async () => {
      const fetchImpl = vi.fn(async () =>
        reply('{"status":0,"status_message":"ok","event_types":["seen","message"]}'),
      );
      const { adapter } = build(fetchImpl);
      await expect(
        adapter.setWebhook("https://example.com/h", { eventTypes: ["seen"] }),
      ).resolves.toEqual(["seen", "message"]);
    });
  });

  describe("what Viber does not offer", () => {
    it("has no history, leaving it to the SDK's own", async () => {
      const { adapter, fetchImpl, thread } = build();
      await expect(adapter.fetchMessages(thread)).resolves.toEqual({
        messages: [],
        nextCursor: undefined,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("does nothing for a typing indicator", async () => {
      const { adapter, fetchImpl, thread } = build();
      await expect(adapter.startTyping(thread)).resolves.toBeUndefined();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("throws for reactions, edits and deletes rather than pretending", async () => {
      const { adapter, thread } = build();
      await expect(adapter.addReaction(thread, "1", "heart")).rejects.toBeInstanceOf(
        NotImplementedError,
      );
      await expect(adapter.removeReaction(thread, "1", "heart")).rejects.toBeInstanceOf(
        NotImplementedError,
      );
      await expect(adapter.editMessage(thread, "1", "x")).rejects.toBeInstanceOf(
        NotImplementedError,
      );
      await expect(adapter.deleteMessage(thread, "1")).rejects.toBeInstanceOf(NotImplementedError);
    });

    it("parses a send result as the bot's own message", () => {
      const { adapter } = build();
      const message = adapter.parseMessage({
        status: 0,
        status_message: "ok",
        message_token: BIG,
        type: "text",
      });
      expect(message.id).toBe(BIG);
      expect(message.author).toMatchObject({ isMe: true, isBot: true, userName: "Acme" });
    });

    it("renders formatted content as plain text", () => {
      const { adapter } = build();
      expect(
        adapter.renderFormatted({
          type: "root",
          children: [{ type: "paragraph", children: [{ type: "text", value: "hi" }] }],
        }),
      ).toBe("hi");
    });
  });
});
