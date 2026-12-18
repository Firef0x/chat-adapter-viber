import { NetworkError, ValidationError } from "@chat-adapter/shared";

import { ADAPTER_NAME } from "./thread-id.js";

/**
 * The domains `fetchData()` downloads from by default. Viber does not
 * document its media hosts; `viber.com` is where its media links have been
 * seen to point, so a host that finds otherwise should set
 * `allowedDownloadHosts`.
 *
 * A download URL comes from a webhook payload or from whatever the host
 * persisted, and `fetch` will go wherever it points — a metadata endpoint or
 * an internal service included. Only these domains and their subdomains are
 * fetched unless the host configures its own list.
 */
export const DEFAULT_DOWNLOAD_HOSTS: readonly string[] = ["viber.com"];

function isAllowedHost(hostname: string, allowed: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return allowed.some((entry) => {
    const domain = entry.trim().toLowerCase().replace(/^\.+/, "");
    return domain !== "" && (host === domain || host.endsWith(`.${domain}`));
  });
}

/**
 * Check a URL is one this adapter may download, and return it as HTTPS.
 *
 * A plain-HTTP link to an allowed host is upgraded rather than refused, so
 * the request cannot be read or redirected in transit.
 */
export function validateAttachmentUrl(
  value: string,
  allowedHosts: readonly string[] = DEFAULT_DOWNLOAD_HOSTS,
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError(ADAPTER_NAME, "Invalid Viber attachment URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ValidationError(
      ADAPTER_NAME,
      `Refusing to download a non-HTTP URL (${url.protocol}).`,
    );
  }
  if (url.username || url.password || url.port || !isAllowedHost(url.hostname, allowedHosts)) {
    throw new ValidationError(
      ADAPTER_NAME,
      `Refusing to download from ${url.host}, which is not a Viber media host. Set allowedDownloadHosts to permit it.`,
    );
  }
  url.protocol = "https:";
  return url;
}

/**
 * Download an attachment, reading no more than `maxBytes`.
 *
 * The body is read as a stream and abandoned the moment it passes the cap.
 * Buffering it whole first would let a response with no `Content-Length`
 * fill memory before its size was ever compared. Redirects are refused, or
 * an allowed host could forward the request somewhere that is not.
 */
export async function downloadAttachment(
  value: string,
  fetchImpl: typeof fetch,
  maxBytes: number,
  allowedHosts: readonly string[] = DEFAULT_DOWNLOAD_HOSTS,
): Promise<Buffer> {
  const url = validateAttachmentUrl(value, allowedHosts);

  let response: Response;
  try {
    response = await fetchImpl(url.toString(), { redirect: "error" });
  } catch (error) {
    throw new NetworkError(
      ADAPTER_NAME,
      "Downloading a Viber attachment failed",
      error instanceof Error ? error : undefined,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    const detail = `Downloading a Viber attachment failed with HTTP ${response.status}`;
    // A refusal is permanent: Viber's media links expire an hour after the
    // message, so retrying a 403 or 404 only delays learning that. A server
    // fault, a timeout or throttling may pass.
    const retryable = response.status >= 500 || response.status === 408 || response.status === 429;
    throw retryable
      ? new NetworkError(ADAPTER_NAME, detail)
      : new ValidationError(
          ADAPTER_NAME,
          `${detail}. Viber media links expire an hour after the message.`,
        );
  }

  const tooLarge = () =>
    new ValidationError(
      ADAPTER_NAME,
      `The Viber attachment is larger than the limit of ${maxBytes} bytes. Raise maxDownloadBytes to accept it.`,
    );

  const declared = Number(response.headers?.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new NetworkError(ADAPTER_NAME, "The Viber attachment response has no readable body");
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        // Sequential by definition: each chunk follows the last.
        // oxlint-disable-next-line no-await-in-loop
        next = await reader.read();
      } catch (error) {
        // A connection reset mid-body surfaces as a bare TypeError, outside
        // the adapter's error types.
        throw new NetworkError(
          ADAPTER_NAME,
          "Reading a Viber attachment failed",
          error instanceof Error ? error : undefined,
        );
      }
      if (next.done) {
        break;
      }
      size += next.value.byteLength;
      if (size > maxBytes) {
        // oxlint-disable-next-line no-await-in-loop
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}
