import { NetworkError, ValidationError } from "@chat-adapter/shared";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_DOWNLOAD_HOSTS,
  downloadAttachment,
  validateAttachmentUrl,
} from "../../src/lib/download.js";

const URL_OK = "https://dl-media.viber.com/1/share/2/long/vibes/icon/image/0x0/a.jpg";

function streamOf(...sizes: number[]) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const size of sizes) {
        controller.enqueue(new Uint8Array(size).fill(7));
      }
      controller.close();
    },
    cancel,
  });
  return { body, cancel };
}

describe("validateAttachmentUrl", () => {
  it.each([
    "https://viber.com/a",
    "https://dl-media.viber.com/a.jpg",
    "https://media-direct.cdn.viber.com/a",
    "https://DL-MEDIA.VIBER.COM/a",
  ])("accepts the Viber media URL %s", (url) => {
    expect(validateAttachmentUrl(url).protocol).toBe("https:");
  });

  it("upgrades a plain-HTTP link to an allowed host, as some Viber sticker links are", () => {
    expect(validateAttachmentUrl("http://dl-media.viber.com/a.jpg").toString()).toBe(
      "https://dl-media.viber.com/a.jpg",
    );
  });

  it.each([
    ["an internal address", "https://169.254.169.254/latest/meta-data"],
    ["localhost", "http://localhost:8080/admin"],
    ["another site", "https://example.com/a.jpg"],
    // The allowed name must end the hostname at a label boundary.
    ["a lookalike suffix", "https://evilviber.com/a"],
    ["an allowed name as a prefix", "https://viber.com.evil.example/a"],
    ["credentials in the URL", "https://user:pass@viber.com/a"],
    ["an explicit port", "https://viber.com:8443/a"],
    ["a file URL", "file:///etc/passwd"],
    ["a data URL", "data:text/plain,hi"],
    ["something that is not a URL", "not a url"],
  ])("refuses %s", (_label, url) => {
    expect(() => validateAttachmentUrl(url)).toThrow(ValidationError);
  });

  it("uses the host's own list in place of the default", () => {
    expect(validateAttachmentUrl("https://media.example.net/a", ["example.net"]).hostname).toBe(
      "media.example.net",
    );
    // Replaced, not extended.
    expect(() => validateAttachmentUrl("https://viber.com/a", ["example.net"])).toThrow(
      ValidationError,
    );
    // A blank entry must not match every host by way of an empty suffix.
    expect(() => validateAttachmentUrl("https://example.com/a", ["", " ", "."])).toThrow(
      ValidationError,
    );
  });

  it("covers Viber's media domain by default", () => {
    expect(DEFAULT_DOWNLOAD_HOSTS).toEqual(["viber.com"]);
  });
});

describe("downloadAttachment", () => {
  it("returns the body and refuses to follow redirects", async () => {
    const { body } = streamOf(2, 3);
    const fetchImpl = vi.fn(async () => new Response(body));
    const bytes = await downloadAttachment(URL_OK, fetchImpl as never, 10);
    expect(bytes).toEqual(Buffer.alloc(5, 7));
    expect(fetchImpl).toHaveBeenCalledWith(URL_OK, { redirect: "error" });
  });

  it("does not fetch a URL it refuses", async () => {
    const fetchImpl = vi.fn();
    await expect(
      downloadAttachment("https://example.com/a", fetchImpl as never, 10),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a declared size over the cap without reading the body", async () => {
    const { body, cancel } = streamOf(1);
    const fetchImpl = vi.fn(
      async () => new Response(body, { headers: { "content-length": "11" } }),
    );
    await expect(downloadAttachment(URL_OK, fetchImpl as never, 10)).rejects.toThrow(
      /maxDownloadBytes/,
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("stops reading an undeclared body the moment it passes the cap", async () => {
    // Buffering the whole body first would hold all of it in memory before
    // its size was ever compared.
    let pulled = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(6));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const fetchImpl = vi.fn(async () => new Response(body));
    await expect(downloadAttachment(URL_OK, fetchImpl as never, 10)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pulled).toBe(2);
  });

  it("accepts a body of exactly the cap", async () => {
    const { body } = streamOf(10);
    const fetchImpl = vi.fn(async () => new Response(body));
    await expect(downloadAttachment(URL_OK, fetchImpl as never, 10)).resolves.toHaveLength(10);
  });

  it("reports a transport failure with its cause", async () => {
    const cause = new Error("socket hang up");
    const fetchImpl = vi.fn(async () => {
      throw cause;
    });
    const error = await downloadAttachment(URL_OK, fetchImpl as never, 10).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).originalError).toBe(cause);
  });

  it.each([403, 404, 410])(
    "treats HTTP %i as permanent, since Viber's media links expire after an hour",
    async (status) => {
      const cancel = vi.fn();
      const gone = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status }));
      const error = await downloadAttachment(URL_OK, gone as never, 10).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(String(error.message)).toMatch(new RegExp(`HTTP ${status}.*expire`));
      // The body is not left hanging.
      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

  it.each([500, 503, 408, 429])("treats HTTP %i as worth retrying", async (status) => {
    const failing = vi.fn(async () => new Response(null, { status }));
    await expect(downloadAttachment(URL_OK, failing as never, 10)).rejects.toBeInstanceOf(
      NetworkError,
    );
  });

  it("reports a missing body as a NetworkError", async () => {
    const empty = vi.fn(async () => ({ ok: true, status: 200, body: null }) as never);
    await expect(downloadAttachment(URL_OK, empty as never, 10)).rejects.toThrow(
      /no readable body/,
    );
  });

  it("reports a connection lost mid-body as a NetworkError with its cause", async () => {
    const cause = new TypeError("terminated");
    let sentOne = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sentOne) {
          sentOne = true;
          controller.enqueue(new Uint8Array(2));
        } else {
          controller.error(cause);
        }
      },
    });
    const fetchImpl = vi.fn(async () => new Response(body));
    const error = await downloadAttachment(URL_OK, fetchImpl as never, 10).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).originalError).toBe(cause);
  });
});
