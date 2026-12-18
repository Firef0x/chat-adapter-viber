import { ValidationError } from "@chat-adapter/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createViberAdapter, viber } from "../src/factory.js";

afterEach(() => vi.unstubAllEnvs());

describe("createViberAdapter", () => {
  it("builds from explicit config", () => {
    const adapter = createViberAdapter({ authToken: "t", accountId: "pa:1", userName: "Acme" });
    expect(adapter.botUserId).toBe("pa:1");
    expect(adapter.userName).toBe("Acme");
  });

  it("falls back to the environment, and prefers config over it", () => {
    vi.stubEnv("VIBER_AUTH_TOKEN", "env-token");
    vi.stubEnv("VIBER_ACCOUNT_ID", "env-account");
    vi.stubEnv("VIBER_BOT_NAME", "Env Bot");
    expect(createViberAdapter().botUserId).toBe("env-account");
    expect(createViberAdapter().userName).toBe("Env Bot");
    expect(createViberAdapter({ accountId: "mine" }).botUserId).toBe("mine");
  });

  it("uses the default sender name when the variable is empty", () => {
    vi.stubEnv("VIBER_AUTH_TOKEN", "env-token");
    vi.stubEnv("VIBER_ACCOUNT_ID", "env-account");
    vi.stubEnv("VIBER_BOT_NAME", "");
    expect(createViberAdapter().userName).toBe("viber-bot");
  });

  it("names the missing token and its variable", () => {
    vi.stubEnv("VIBER_AUTH_TOKEN", "");
    vi.stubEnv("VIBER_ACCOUNT_ID", "a");
    expect(() => createViberAdapter()).toThrow(ValidationError);
    expect(() => createViberAdapter()).toThrow(/VIBER_AUTH_TOKEN/);
  });

  it("names the missing account ID and its variable, rather than defaulting it", () => {
    vi.stubEnv("VIBER_AUTH_TOKEN", "t");
    vi.stubEnv("VIBER_ACCOUNT_ID", "");
    expect(() => createViberAdapter()).toThrow(ValidationError);
    expect(() => createViberAdapter()).toThrow(/VIBER_ACCOUNT_ID/);
  });

  it("exports viber as a shorthand", () => {
    expect(viber).toBe(createViberAdapter);
  });
});
