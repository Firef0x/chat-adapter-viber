import { ValidationError } from "@chat-adapter/shared";

import { ViberAdapter } from "./adapter.js";
import { ADAPTER_NAME } from "./lib/thread-id.js";
import type { ViberAdapterConfig } from "./types.js";

/**
 * Create a Viber adapter, falling back to environment variables:
 * `VIBER_AUTH_TOKEN` and `VIBER_ACCOUNT_ID`, and optionally
 * `VIBER_BOT_NAME`.
 */
export function createViberAdapter(
  config?: Partial<ViberAdapterConfig> & { fetchImpl?: typeof fetch },
): ViberAdapter {
  const authToken = config?.authToken ?? process.env.VIBER_AUTH_TOKEN;
  if (!authToken) {
    throw new ValidationError(
      ADAPTER_NAME,
      "Viber authToken is required. Pass it in config or set VIBER_AUTH_TOKEN.",
    );
  }
  const accountId = config?.accountId ?? process.env.VIBER_ACCOUNT_ID;
  if (!accountId) {
    throw new ValidationError(
      ADAPTER_NAME,
      "Viber accountId is required. Pass it in config or set VIBER_ACCOUNT_ID; use the bot's pa: ID, and never change it.",
    );
  }
  return new ViberAdapter({
    ...config,
    authToken,
    accountId,
    userName: config?.userName ?? (process.env.VIBER_BOT_NAME || undefined),
  });
}

/** Shorthand for {@link createViberAdapter}. */
export const viber = createViberAdapter;
