import { ValidationError } from "@chat-adapter/shared";
import { describe, expect, it } from "vitest";

import {
  assertKeyboard,
  assertOutboundMessage,
  classifyUpload,
  contactMessage,
  extensionOf,
  fileMessage,
  locationMessage,
  pictureMessage,
  richMediaMessage,
  stickerMessage,
  textMessage,
  urlMessage,
  videoMessage,
} from "../../src/lib/messages.js";

const invalid = (run: () => unknown) => expect(run).toThrow(ValidationError);

describe("text", () => {
  it("accepts text up to 7,000 characters", () => {
    expect(textMessage("hi")).toEqual({ type: "text", text: "hi" });
    expect(textMessage("x".repeat(7000))).toMatchObject({ type: "text" });
  });

  it.each(["", "   ", "x".repeat(7001), undefined as never])("refuses %j", (text) => {
    invalid(() => textMessage(text));
  });
});

describe("pictures", () => {
  it("builds a picture, with the caption Viber requires even when empty", () => {
    expect(pictureMessage("https://cdn.example/a.jpg")).toEqual({
      type: "picture",
      text: "",
      media: "https://cdn.example/a.jpg",
    });
    expect(
      pictureMessage("https://cdn.example/a.PNG?sig=1", "look", { thumbnail: "https://c/t.jpg" }),
    ).toEqual({
      type: "picture",
      text: "look",
      media: "https://cdn.example/a.PNG?sig=1",
      thumbnail: "https://c/t.jpg",
    });
  });

  it.each([
    ["no extension", "https://cdn.example/a"],
    // The extension is read from the path, not the query string.
    ["an extension only in the query", "https://cdn.example/a?file=x.jpg"],
    ["a format Viber does not draw", "https://cdn.example/a.webp"],
    ["not a URL", "a.jpg"],
    ["a non-web URL", "file:///a.jpg"],
  ])("refuses a URL with %s", (_label, url) => {
    invalid(() => pictureMessage(url));
  });

  it("refuses a caption over 768 characters, and accepts exactly 768", () => {
    expect(pictureMessage("https://c/a.jpg", "x".repeat(768))).toMatchObject({ type: "picture" });
    invalid(() => pictureMessage("https://c/a.jpg", "x".repeat(769)));
  });

  it("takes JPEG only in a channel", () => {
    expect(pictureMessage("https://c/a.jpeg", "", { channel: true })).toMatchObject({
      type: "picture",
    });
    invalid(() => pictureMessage("https://c/a.png", "", { channel: true }));
  });
});

describe("videos", () => {
  it("builds a video with its size, truncating fractions", () => {
    expect(videoMessage("https://c/v.mp4", 1000.9, { duration: 12.7 })).toEqual({
      type: "video",
      media: "https://c/v.mp4",
      size: 1000,
      duration: 12,
    });
  });

  it.each([
    ["a non-mp4 URL", () => videoMessage("https://c/v.mov", 10)],
    ["no size", () => videoMessage("https://c/v.mp4", undefined as never)],
    ["a zero size", () => videoMessage("https://c/v.mp4", 0)],
    ["a size over 26 MB", () => videoMessage("https://c/v.mp4", 26_000_001)],
    ["a duration over 180 s", () => videoMessage("https://c/v.mp4", 10, { duration: 181 })],
    ["a negative duration", () => videoMessage("https://c/v.mp4", 10, { duration: -1 })],
  ])("refuses %s", (_label, run) => {
    invalid(run);
  });

  it("allows a larger video in a channel", () => {
    expect(videoMessage("https://c/v.mp4", 40_000_000, { channel: true })).toMatchObject({
      size: 40_000_000,
    });
  });
});

describe("files", () => {
  it("builds a file", () => {
    expect(fileMessage("https://c/r.pdf", " report.pdf ", 2048)).toEqual({
      type: "file",
      media: "https://c/r.pdf",
      size: 2048,
      file_name: "report.pdf",
    });
  });

  it.each([
    ["no name", () => fileMessage("https://c/r.pdf", "", 10)],
    ["a name with no extension", () => fileMessage("https://c/r", "report", 10)],
    ["a forbidden extension", () => fileMessage("https://c/r.exe", "setup.EXE", 10)],
    ["another forbidden extension", () => fileMessage("https://c/r.apk", "app.apk", 10)],
    [
      "a name over 256 characters",
      () => fileMessage("https://c/r.pdf", `${"a".repeat(253)}.pdf`, 10),
    ],
    ["a size over 50 MB", () => fileMessage("https://c/r.pdf", "r.pdf", 50_000_001)],
    ["no size", () => fileMessage("https://c/r.pdf", "r.pdf", Number.NaN)],
  ])("refuses %s", (_label, run) => {
    invalid(run);
  });
});

describe("links, stickers, locations, contacts", () => {
  it("builds a link, and refuses one over 2,000 characters", () => {
    expect(urlMessage("https://example.com/a.gif")).toEqual({
      type: "url",
      media: "https://example.com/a.gif",
    });
    invalid(() => urlMessage(`https://example.com/${"a".repeat(2000)}`));
    invalid(() => urlMessage("javascript:alert(1)"));
  });

  it("builds a sticker from a number or digits", () => {
    expect(stickerMessage(46105)).toEqual({ type: "sticker", sticker_id: 46105 });
    expect(stickerMessage(" 46105 ")).toEqual({ type: "sticker", sticker_id: 46105 });
  });

  it.each([0, -1, 1.5, Number.NaN, "", "  ", "abc", undefined as never])(
    "refuses the sticker ID %j",
    (id) => {
      invalid(() => stickerMessage(id));
    },
  );

  it("builds a location within range", () => {
    expect(locationMessage(-90, 180)).toEqual({
      type: "location",
      location: { lat: -90, lon: 180 },
    });
    invalid(() => locationMessage(90.1, 0));
    invalid(() => locationMessage(0, -180.1));
    invalid(() => locationMessage(Number.NaN, 0));
  });

  it("builds a contact within Viber's lengths", () => {
    expect(contactMessage(" Ana ", " +972511123123 ")).toEqual({
      type: "contact",
      contact: { name: "Ana", phone_number: "+972511123123" },
    });
    invalid(() => contactMessage("", "+1"));
    invalid(() => contactMessage("Ana", ""));
    invalid(() => contactMessage("a".repeat(29), "+1"));
    invalid(() => contactMessage("Ana", "1".repeat(19)));
  });
});

describe("rich media", () => {
  const button = { Columns: 6, Rows: 1, ActionType: "reply" as const, ActionBody: "a", Text: "A" };

  it("builds a message with the type Viber wants and a minimum client level", () => {
    expect(richMediaMessage({ Buttons: [button] }, { altText: "fallback" })).toEqual({
      type: "rich_media",
      min_api_version: 2,
      alt_text: "fallback",
      rich_media: { Type: "rich_media", Buttons: [button] },
    });
    expect(richMediaMessage({ Buttons: [button] }, { minApiVersion: 7 })).toMatchObject({
      min_api_version: 7,
    });
  });

  it.each([
    ["no buttons", { Buttons: [] }],
    ["too many columns", { ButtonsGroupColumns: 7, Buttons: [button] }],
    ["too many rows", { ButtonsGroupRows: 8, Buttons: [button] }],
    ["fractional rows", { ButtonsGroupRows: 2.5, Buttons: [button] }],
    [
      "more buttons than six cards hold",
      {
        ButtonsGroupColumns: 1,
        ButtonsGroupRows: 1,
        Buttons: Array.from({ length: 7 }, () => button),
      },
    ],
    ["a share-phone button", { Buttons: [{ ...button, ActionType: "share-phone" as const }] }],
    [
      "a location-picker button",
      { Buttons: [{ ...button, ActionType: "location-picker" as const }] },
    ],
  ])("refuses %s", (_label, richMedia) => {
    invalid(() => richMediaMessage(richMedia));
  });
});

describe("keyboards", () => {
  it("stamps the type and refuses an empty keyboard", () => {
    expect(assertKeyboard({ Buttons: [{ Text: "A" }] } as never)).toMatchObject({
      Type: "keyboard",
    });
    invalid(() => assertKeyboard({ Type: "keyboard", Buttons: [] }));
    invalid(() => assertKeyboard(undefined as never));
  });
});

describe("classifyUpload", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  const gif = Buffer.from("GIF89a....");
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from("ftypisom"),
    Buffer.alloc(8),
  ]);

  it.each([
    ["a JPEG", jpeg, "picture", "image/jpeg"],
    ["a PNG", png, "picture", "image/png"],
    ["a GIF", gif, "picture", "image/gif"],
    ["an MP4", mp4, "video", "video/mp4"],
  ])("recognizes %s by its bytes, whatever it is called", (_label, data, kind, mimeType) => {
    expect(classifyUpload(data, "misnamed.txt", "text/plain")).toMatchObject({ kind, mimeType });
  });

  it("sends anything else as a file, so a mislabelled image is not shown broken", () => {
    const webp = Buffer.from("RIFF....WEBP");
    expect(classifyUpload(webp, "photo.png", "image/png")).toMatchObject({
      kind: "file",
      mimeType: "image/png",
    });
    expect(classifyUpload(Buffer.from("%PDF-1.7"), "r.pdf")).toMatchObject({
      kind: "file",
      mimeType: "application/octet-stream",
      filename: "r.pdf",
    });
  });

  it("names a picture or video for what its bytes are, so the hosted URL is one Viber can read", () => {
    expect(classifyUpload(jpeg, "  ")).toMatchObject({ filename: "picture.jpg", extension: "jpg" });
    // JPEG bytes under a WebP name would otherwise be stored as .webp, which
    // Viber refuses as a picture URL.
    expect(classifyUpload(jpeg, "photo.webp")).toMatchObject({
      filename: "photo.jpg",
      extension: "jpg",
    });
    expect(classifyUpload(png, "a.b.c")).toMatchObject({ filename: "a.b.png", extension: "png" });
    expect(classifyUpload(mp4, "clip")).toMatchObject({ filename: "clip.mp4", extension: "mp4" });
  });

  it.each([
    ["an iPhone HEIC photo", "heic"],
    ["an HEIF image", "mif1"],
    ["a QuickTime movie", "qt  "],
    ["an M4A recording", "M4A "],
  ])("sends %s as a file, not as a video nobody can play", (_label, brand) => {
    const iso = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]),
      Buffer.from(`ftyp${brand}`),
      Buffer.alloc(8),
    ]);
    expect(classifyUpload(iso, "IMG_0001.heic", "image/heic")).toMatchObject({
      kind: "file",
      mimeType: "image/heic",
      filename: "IMG_0001.heic",
    });
  });

  it.each(["isom", "mp42", "avc1", "M4V "])("recognizes the MP4 brand %j as video", (brand) => {
    const iso = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18]),
      Buffer.from(`ftyp${brand}`),
      Buffer.alloc(8),
    ]);
    expect(classifyUpload(iso, "v.mp4").kind).toBe("video");
  });

  it.each([
    ["an executable", "setup.exe"],
    ["a name with no extension", "README"],
    ["no name", "  "],
    ["a name over 256 characters", `${"a".repeat(253)}.pdf`],
  ])("refuses a file with %s before it is stored anywhere", (_label, name) => {
    invalid(() => classifyUpload(Buffer.from("MZ...."), name));
  });

  it("sends a non-JPEG picture to a channel as a file, since a channel takes JPEG only", () => {
    expect(classifyUpload(png, "chart.png", undefined, { channel: true })).toMatchObject({
      kind: "file",
      filename: "chart.png",
      extension: "png",
    });
    expect(classifyUpload(jpeg, "a.jpg", undefined, { channel: true }).kind).toBe("picture");
  });

  it("allows a larger video in a channel", () => {
    const big = Buffer.concat([mp4, Buffer.alloc(30_000_000)]);
    invalid(() => classifyUpload(big, "v.mp4"));
    expect(classifyUpload(big, "v.mp4", undefined, { channel: true }).kind).toBe("video");
  });

  it("refuses empty or oversized data before anything is uploaded", () => {
    invalid(() => classifyUpload(Buffer.alloc(0), "a.jpg"));
    invalid(() => classifyUpload(Buffer.concat([jpeg, Buffer.alloc(1_000_000)]), "a.jpg"));
    expect(
      classifyUpload(Buffer.concat([jpeg, Buffer.alloc(1_000_000 - jpeg.length)]), "a.jpg").kind,
    ).toBe("picture");
  });
});

describe("assertOutboundMessage", () => {
  it("passes a valid hand-built message through", () => {
    expect(assertOutboundMessage({ type: "text", text: "hi" })).toEqual({
      type: "text",
      text: "hi",
    });
    expect(assertOutboundMessage({ type: "sticker", sticker_id: 5 })).toEqual({
      type: "sticker",
      sticker_id: 5,
    });
    expect(assertOutboundMessage({ type: "location", location: { lat: 1, lon: 2 } })).toEqual({
      type: "location",
      location: { lat: 1, lon: 2 },
    });
  });

  it.each([
    ["empty text", { type: "text", text: "" }],
    ["a picture URL with no extension", { type: "picture", text: "", media: "https://c/a" }],
    ["a video with no size", { type: "video", media: "https://c/v.mp4" }],
    [
      "a file with an executable's name",
      { type: "file", media: "https://c/x", size: 1, file_name: "x.exe" },
    ],
    ["a contact with no number", { type: "contact", contact: { name: "A" } }],
    ["a location out of range", { type: "location", location: { lat: 91, lon: 0 } }],
    ["a non-web link", { type: "url", media: "javascript:1" }],
    ["a sticker with no ID", { type: "sticker" }],
    [
      "rich media with no buttons",
      { type: "rich_media", rich_media: { Buttons: [] }, min_api_version: 2 },
    ],
    ["an unknown type", { type: "poll" }],
    ["nothing at all", undefined],
  ])("refuses %s, as the builders would", (_label, message) => {
    invalid(() => assertOutboundMessage(message as never));
  });
});

describe("extensionOf", () => {
  it.each([
    ["https://c/a/b.JPG?x=1.png#f", "jpg"],
    ["report.final.pdf", "pdf"],
    ["https://c/a.b/c", ""],
    [".hidden", ""],
    ["noext", ""],
  ])("%s -> %j", (value, expected) => {
    expect(extensionOf(value)).toBe(expected);
  });
});
