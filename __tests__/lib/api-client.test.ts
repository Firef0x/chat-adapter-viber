import {
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  ValidationError,
} from "@chat-adapter/shared";
import { describe, expect, it, vi } from "vitest";

import { mapViberError, MAX_REQUEST_BYTES, ViberApiClient } from "../../src/lib/api-client.js";
import { VIBER_STATUS } from "../../src/types.js";

/** A response whose body is the given text, so integer tokens stay literal. */
function reply(text: string, status = 200) {
  return { status, text: async () => text } as unknown as Response;
}

const OK = '{"status":0,"status_message":"ok"}';

function client(fetchImpl: ReturnType<typeof vi.fn>, extra = {}) {
  const sleepImpl = vi.fn(async () => {});
  return {
    api: new ViberApiClient({
      authToken: "tok",
      fetchImpl: fetchImpl as never,
      sleepImpl,
      ...extra,
    }),
    sleepImpl,
  };
}

function call(fetchImpl: ReturnType<typeof vi.fn>, index = 0) {
  const [url, init] = fetchImpl.mock.calls[index] as unknown as [string, RequestInit];
  return { url, init, body: JSON.parse(init.body as string) as Record<string, unknown> };
}

describe("mapViberError", () => {
  // Every status, so a code added to VIBER_STATUS forces a decision here
  // instead of silently becoming retryable.
  const expected: Record<string, new (...args: never[]) => Error> = {
    OK: NetworkError,
    INVALID_URL: ValidationError,
    INVALID_AUTH_TOKEN: AuthenticationError,
    BAD_DATA: ValidationError,
    MISSING_DATA: ValidationError,
    RECEIVER_NOT_REGISTERED: ValidationError,
    RECEIVER_NOT_SUBSCRIBED: ValidationError,
    ACCOUNT_BLOCKED: PermissionError,
    ACCOUNT_NOT_FOUND: PermissionError,
    ACCOUNT_SUSPENDED: PermissionError,
    WEBHOOK_NOT_SET: PermissionError,
    RECEIVER_NO_SUITABLE_DEVICE: ValidationError,
    TOO_MANY_REQUESTS: AdapterRateLimitError,
    API_VERSION_NOT_SUPPORTED: ValidationError,
    INCOMPATIBLE_WITH_VERSION: ValidationError,
    ACCOUNT_NOT_AUTHORIZED: PermissionError,
    INCHAT_REPLY_NOT_ALLOWED: ValidationError,
    ACCOUNT_NOT_INLINE: PermissionError,
    NO_PUBLIC_CHAT: PermissionError,
    CANNOT_SEND_BROADCAST: PermissionError,
    BROADCAST_NOT_ALLOWED: PermissionError,
    UNSUPPORTED_COUNTRY: ValidationError,
    PAYMENT_UNSUPPORTED: PermissionError,
    FREE_MESSAGES_EXCEEDED: PermissionError,
    NO_BALANCE: PermissionError,
  };

  it("has a decision for every status Viber documents", () => {
    expect(Object.keys(expected).toSorted()).toEqual(Object.keys(VIBER_STATUS).toSorted());
  });

  it.each(Object.entries(VIBER_STATUS).filter(([name]) => name !== "OK"))(
    "maps %s (%i)",
    (name, status) => {
      expect(mapViberError(status, "x")).toBeInstanceOf(expected[name]!);
    },
  );

  it.each([99, -1])("treats the undocumented status %i as worth retrying", (status) => {
    expect(mapViberError(status, "x")).toBeInstanceOf(NetworkError);
  });

  it("keeps Viber's own words and the status", () => {
    expect(mapViberError(6, "notSubscribed").message).toContain("notSubscribed (status 6)");
  });
});

describe("ViberApiClient", () => {
  it("requires a token", () => {
    expect(() => new ViberApiClient({ authToken: "" })).toThrow(ValidationError);
  });

  it("posts JSON to the endpoint with the token in a header, refusing redirects", async () => {
    const fetchImpl = vi.fn(async () => reply(OK));
    const { api } = client(fetchImpl);
    await api.request("send_message", { receiver: "u" });

    const { url, init, body } = call(fetchImpl);
    expect(url).toBe("https://chatapi.viber.com/pa/send_message");
    expect(init.method).toBe("POST");
    // A followed redirect would carry the token along.
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "X-Viber-Auth-Token": "tok",
    });
    expect(body).toEqual({ receiver: "u" });
  });

  it("sends a channel's token in the body, and not the bot's in a header", async () => {
    const fetchImpl = vi.fn(async () => reply(OK));
    const { api } = client(fetchImpl);
    await api.requestAsChannel("post", "channel-token", { from: "admin", type: "text" });

    const { url, init, body } = call(fetchImpl);
    expect(url).toBe("https://chatapi.viber.com/pa/post");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(body).toEqual({ from: "admin", type: "text", auth_token: "channel-token" });
  });

  it("honours a custom host", async () => {
    const fetchImpl = vi.fn(async () => reply(OK));
    const { api } = client(fetchImpl, { baseUrl: "https://proxy.example/" });
    await api.request("get_account_info");
    expect(call(fetchImpl).url).toBe("https://proxy.example/pa/get_account_info");
  });

  it("keeps every digit of the message token", async () => {
    // As a JSON number this rounds to ...8100.
    const fetchImpl = vi.fn(async () =>
      reply('{"status":0,"status_message":"ok","message_token":4912661846655238145}'),
    );
    const { api } = client(fetchImpl);
    const result = await api.request("send_message");
    expect(result.message_token).toBe("4912661846655238145");
  });

  it("throws the mapped error for a failure reported as HTTP 200", async () => {
    const fetchImpl = vi.fn(async () => reply('{"status":6,"status_message":"notSubscribed"}'));
    const { api } = client(fetchImpl);
    await expect(api.request("send_message")).rejects.toBeInstanceOf(ValidationError);
  });

  it("retries while throttled, with a doubling delay, then succeeds", async () => {
    const throttled = '{"status":12,"status_message":"tooManyRequests"}';
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(reply(throttled))
      .mockResolvedValueOnce(reply(throttled))
      .mockResolvedValueOnce(reply(OK));
    const { api, sleepImpl } = client(fetchImpl);

    await expect(api.request("send_message")).resolves.toMatchObject({ status: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleepImpl.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
  });

  it("gives up after the configured retries", async () => {
    const fetchImpl = vi.fn(async () => reply('{"status":12,"status_message":"tooManyRequests"}'));
    const { api } = client(fetchImpl, { maxRateLimitRetries: 1 });
    await expect(api.request("send_message")).rejects.toBeInstanceOf(AdapterRateLimitError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    // NaN falls back to the default of two retries; a negative count means none.
    [Number.NaN, 3],
    [-3, 1],
  ])("does not loop forever when maxRateLimitRetries is %s", async (n, calls) => {
    const fetchImpl = vi.fn(async () => reply('{"status":12,"status_message":"tooManyRequests"}'));
    const { api } = client(fetchImpl, { maxRateLimitRetries: n });
    await expect(api.request("send_message")).rejects.toBeInstanceOf(AdapterRateLimitError);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it("refuses a request over 30 KB before sending it", async () => {
    const fetchImpl = vi.fn();
    const { api } = client(fetchImpl);
    await expect(
      api.request("send_message", { text: "x".repeat(MAX_REQUEST_BYTES) }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a transport failure with its cause", async () => {
    const cause = new Error("socket hang up");
    const fetchImpl = vi.fn(async () => {
      throw cause;
    });
    const { api } = client(fetchImpl);
    const error = await api.request("send_message").catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).originalError).toBe(cause);
  });

  it.each([
    ["a gateway's HTML", "<html>502</html>", /Non-JSON response/],
    ["JSON with no status", '{"ok":true}', /Unrecognized response/],
    ["JSON null", "null", /Unrecognized response/],
  ])("reports %s as a NetworkError", async (_label, text, pattern) => {
    const fetchImpl = vi.fn(async () => reply(text, 502));
    const { api } = client(fetchImpl);
    const error = await api.request("send_message").catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(String(error.message)).toMatch(pattern);
  });
});
