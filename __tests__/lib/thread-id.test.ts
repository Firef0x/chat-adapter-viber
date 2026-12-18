import { ValidationError } from "@chat-adapter/shared";
import { describe, expect, it } from "vitest";

import {
  channelIdFromThreadId,
  decodeChannelId,
  decodeThreadId,
  encodeChannelId,
  encodeThreadId,
} from "../../src/lib/thread-id.js";

describe("thread IDs", () => {
  it("round-trips a user whose ID has characters that break in transport", () => {
    const data = {
      accountId: "pa:5925429953898414209",
      type: "user" as const,
      id: "01234+/567890A==",
    };
    const threadId = encodeThreadId(data);
    // Pinned to a literal, so an encoding change on both sides cannot pass.
    expect(threadId).toBe("viber:cGE6NTkyNTQyOTk1Mzg5ODQxNDIwOQ:user:MDEyMzQrLzU2Nzg5MEE9PQ");
    expect(threadId.split(":")).toHaveLength(4);
    expect(decodeThreadId(threadId)).toEqual(data);
  });

  it("round-trips a channel", () => {
    const data = { accountId: "default", type: "channel" as const, id: "news" };
    expect(decodeThreadId(encodeThreadId(data))).toEqual(data);
  });

  it.each([
    ["an empty account", { accountId: "", type: "user" as const, id: "1" }],
    ["an empty ID", { accountId: "a", type: "user" as const, id: "" }],
    ["an unknown type", { accountId: "a", type: "group" as never, id: "1" }],
  ])("refuses to encode %s", (_label, data) => {
    expect(() => encodeThreadId(data)).toThrow(ValidationError);
  });

  it.each([
    "viber:YQ:user",
    "viber:YQ:user:MQ:extra",
    "tiktok:YQ:user:MQ",
    "viber:YQ:group:MQ",
    "viber::user:MQ",
    "viber:YQ:user:",
    // Base64url decoding discards junk, so this would alias another thread.
    "viber:YQ:user:MQ$$$",
    "",
  ])("rejects the malformed thread ID %j", (threadId) => {
    expect(() => decodeThreadId(threadId)).toThrow(ValidationError);
  });

  it("makes each conversation its own channel", () => {
    const a = encodeThreadId({ accountId: "bot", type: "user", id: "u1" });
    const b = encodeThreadId({ accountId: "bot", type: "user", id: "u2" });
    expect(channelIdFromThreadId(a)).toBe(a);
    expect(channelIdFromThreadId(b)).not.toBe(channelIdFromThreadId(a));
    expect(() => channelIdFromThreadId("viber:YQ:user:MQ$$$")).toThrow(ValidationError);
  });

  it("reads the account out of either form of channel ID", () => {
    const thread = { accountId: "pa:1", type: "user" as const, id: "u1" };
    expect(decodeChannelId(encodeThreadId(thread))).toEqual({ accountId: "pa:1", thread });
    expect(decodeChannelId(encodeChannelId("pa:1"))).toEqual({ accountId: "pa:1" });
  });

  it.each(["viber", "viber:", "viber:YQ$$", "slack:YQ", "viber:YQ:user:MQ$$", "viber:YQ:x"])(
    "rejects the malformed channel ID %j",
    (channelId) => {
      expect(() => decodeChannelId(channelId)).toThrow(ValidationError);
    },
  );
});
