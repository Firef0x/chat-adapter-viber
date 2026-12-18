import { ValidationError } from "@chat-adapter/shared";

import type {
  ViberKeyboard,
  ViberMediaUpload,
  ViberOutboundMessage,
  ViberRichMedia,
} from "../types.js";
import { ADAPTER_NAME } from "./thread-id.js";

/** Viber's documented limits, checked before a request is spent. */
export const VIBER_LIMITS = {
  textLength: 7000,
  pictureCaptionLength: 768,
  /** The smaller of the two platform limits: 1 MB on iOS, 3 MB on Android. */
  pictureBytes: 1_000_000,
  videoBytes: 26_000_000,
  videoSeconds: 180,
  fileBytes: 50_000_000,
  fileNameLength: 256,
  urlLength: 2000,
  /** A channel post's URL caption. */
  urlCaptionLength: 120,
  contactNameLength: 28,
  contactPhoneLength: 18,
  senderNameLength: 28,
  trackingDataLength: 4096,
  broadcastReceivers: 300,
  onlineIds: 100,
} as const;

/** Extensions Viber refuses as files. */
const FORBIDDEN_FILE_EXTENSIONS: ReadonlySet<string> = new Set(
  (
    "action apk app bat bin cmd com command cpl csh exe gadget inf1 ins inx ipa isu job jse " +
    "ksh lnk msc msi msp mst osx out paf pif prg ps1 reg rgs run sct shb shs u3p vb vbe vbs " +
    "vbscript workflow ws wsf"
  ).split(" "),
);

function fail(message: string): never {
  throw new ValidationError(ADAPTER_NAME, message);
}

/** A public http(s) URL, or a validation error naming what it was for. */
export function assertHttpUrl(value: unknown, what: string, maxLength?: number): string {
  const url = typeof value === "string" ? value.trim() : "";
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    fail(`${what} must be an http or https URL; got "${String(value)}".`);
  }
  if (maxLength !== undefined && url.length > maxLength) {
    fail(`${what} is ${url.length} characters; Viber allows at most ${maxLength}.`);
  }
  return url;
}

/** The lowercased extension of a URL's path or of a filename, without the dot. */
export function extensionOf(value: string): string {
  let path = value;
  try {
    path = new URL(value).pathname;
  } catch {
    // Not a URL: treat it as a filename.
  }
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Text Viber will accept as a message body. */
export function textMessage(text: string): ViberOutboundMessage {
  if (typeof text !== "string" || !text.trim()) {
    fail("Cannot send an empty message to Viber.");
  }
  if (text.length > VIBER_LIMITS.textLength) {
    fail(
      `Message text is ${text.length} characters; Viber allows at most ${VIBER_LIMITS.textLength}.`,
    );
  }
  return { type: "text", text };
}

/**
 * A picture Viber fetches from a URL.
 *
 * Viber identifies the format by the URL's extension, and shows a URL
 * without one as a broken image — so that is checked here, where the
 * failure can still say why.
 */
export function pictureMessage(
  url: string,
  caption = "",
  options: { thumbnail?: string; channel?: boolean } = {},
): ViberOutboundMessage {
  const media = assertHttpUrl(url, "A picture URL");
  const extension = extensionOf(media);
  // A channel post takes JPEG only.
  const allowed = options.channel ? ["jpeg", "jpg"] : ["jpeg", "jpg", "png", "gif"];
  if (!allowed.includes(extension)) {
    fail(
      `A picture URL must end in ${allowed.map((e) => `.${e}`).join(", ")}; got "${media}". Send other images with sendUrl() or as a file.`,
    );
  }
  const text = caption ?? "";
  if (text.length > VIBER_LIMITS.pictureCaptionLength) {
    fail(
      `The caption is ${text.length} characters; Viber allows at most ${VIBER_LIMITS.pictureCaptionLength}.`,
    );
  }
  return {
    type: "picture",
    // Required by Viber even when empty.
    text,
    media,
    ...(options.thumbnail
      ? { thumbnail: assertHttpUrl(options.thumbnail, "A thumbnail URL") }
      : {}),
  };
}

/** A video Viber fetches from a URL. The size is required, in bytes. */
export function videoMessage(
  url: string,
  size: number,
  options: { duration?: number; thumbnail?: string; channel?: boolean } = {},
): ViberOutboundMessage {
  const media = assertHttpUrl(url, "A video URL");
  if (extensionOf(media) !== "mp4") {
    fail(`A video URL must end in .mp4; got "${media}".`);
  }
  // Channels take larger videos than one-to-one conversations do.
  const limit = options.channel ? VIBER_LIMITS.fileBytes : VIBER_LIMITS.videoBytes;
  assertSize(size, limit, "The video");
  const { duration } = options;
  if (duration !== undefined) {
    if (!Number.isFinite(duration) || duration <= 0 || duration > VIBER_LIMITS.videoSeconds) {
      fail(`A video's duration must be between 1 and ${VIBER_LIMITS.videoSeconds} seconds.`);
    }
  }
  return {
    type: "video",
    media,
    size: Math.trunc(size),
    ...(duration !== undefined ? { duration: Math.trunc(duration) } : {}),
    ...(options.thumbnail
      ? { thumbnail: assertHttpUrl(options.thumbnail, "A thumbnail URL") }
      : {}),
  };
}

/** A file Viber fetches from a URL. The name and the size in bytes are required. */
export function fileMessage(url: string, fileName: string, size: number): ViberOutboundMessage {
  const media = assertHttpUrl(url, "A file URL");
  const name = assertFileName(fileName);
  assertSize(size, VIBER_LIMITS.fileBytes, "The file");
  return { type: "file", media, size: Math.trunc(size), file_name: name };
}

function assertSize(size: number, limit: number, what: string): void {
  if (!Number.isFinite(size) || size <= 0) {
    fail(`${what}'s size in bytes is required.`);
  }
  if (size > limit) {
    fail(`${what} is ${size} bytes; Viber allows at most ${limit}.`);
  }
}

/** A link, which Viber previews. This is also how an animated GIF is sent. */
export function urlMessage(url: string, caption?: string): ViberOutboundMessage {
  const media = assertHttpUrl(url, "A URL", VIBER_LIMITS.urlLength);
  if (caption !== undefined && caption.length > VIBER_LIMITS.urlCaptionLength) {
    fail(
      `The caption is ${caption.length} characters; Viber allows at most ${VIBER_LIMITS.urlCaptionLength} on a link.`,
    );
  }
  return { type: "url", media, ...(caption ? { text: caption } : {}) };
}

/** A sticker, by its Viber sticker ID. */
export function stickerMessage(stickerId: number | string): ViberOutboundMessage {
  const id = typeof stickerId === "string" ? Number(stickerId.trim() || Number.NaN) : stickerId;
  if (!Number.isSafeInteger(id) || id <= 0) {
    fail(`A sticker ID must be a positive whole number; got "${String(stickerId)}".`);
  }
  return { type: "sticker", sticker_id: id };
}

export function locationMessage(lat: number, lon: number): ViberOutboundMessage {
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) {
    fail(`A location needs a latitude within ±90 and a longitude within ±180; got ${lat}, ${lon}.`);
  }
  return { type: "location", location: { lat, lon } };
}

export function contactMessage(name: string, phoneNumber: string): ViberOutboundMessage {
  const contactName = String(name ?? "").trim();
  const phone = String(phoneNumber ?? "").trim();
  if (!contactName || !phone) {
    fail("A contact needs a name and a phone number.");
  }
  if (contactName.length > VIBER_LIMITS.contactNameLength) {
    fail(`A contact name may be at most ${VIBER_LIMITS.contactNameLength} characters.`);
  }
  if (phone.length > VIBER_LIMITS.contactPhoneLength) {
    fail(`A contact phone number may be at most ${VIBER_LIMITS.contactPhoneLength} characters.`);
  }
  return { type: "contact", contact: { name: contactName, phone_number: phone } };
}

/**
 * A rich media message: one card, or several side by side as a carousel.
 *
 * `altText` is what a client too old to draw it shows instead.
 */
export function richMediaMessage(
  richMedia: Omit<ViberRichMedia, "Type"> & { Type?: "rich_media" },
  options: { altText?: string; minApiVersion?: number } = {},
): ViberOutboundMessage {
  const columns = richMedia.ButtonsGroupColumns ?? 6;
  const rows = richMedia.ButtonsGroupRows ?? 7;
  if (!Number.isInteger(columns) || columns < 1 || columns > 6) {
    fail(`ButtonsGroupColumns must be between 1 and 6; got ${columns}.`);
  }
  if (!Number.isInteger(rows) || rows < 1 || rows > 7) {
    fail(`ButtonsGroupRows must be between 1 and 7; got ${rows}.`);
  }
  const buttons = Array.isArray(richMedia.Buttons) ? richMedia.Buttons : [];
  if (buttons.length === 0) {
    fail("A rich media message needs at least one button.");
  }
  if (buttons.length > 6 * columns * rows) {
    fail(`A rich media message of ${columns}x${rows} holds at most ${6 * columns * rows} buttons.`);
  }
  for (const button of buttons) {
    if (button.ActionType === "location-picker" || button.ActionType === "share-phone") {
      fail(`Rich media does not support ${button.ActionType} buttons; use a keyboard.`);
    }
  }
  return {
    type: "rich_media",
    // Carousels need a client at API level 2; attributes such as Frame need
    // more, which the caller states.
    min_api_version: options.minApiVersion ?? 2,
    ...(options.altText ? { alt_text: options.altText } : {}),
    rich_media: { ...richMedia, Type: "rich_media", Buttons: buttons },
  };
}

/** Check a keyboard before it is attached to a message. */
export function assertKeyboard(keyboard: ViberKeyboard): ViberKeyboard {
  if (!keyboard || !Array.isArray(keyboard.Buttons) || keyboard.Buttons.length === 0) {
    fail("A keyboard needs at least one button.");
  }
  return { ...keyboard, Type: "keyboard" };
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  mp4: "video/mp4",
};

/**
 * MP4 brands Viber plays as video.
 *
 * Every ISO media file starts with an `ftyp` box: an iPhone HEIC photo, a
 * QuickTime `.mov` and an M4A recording do too. Sent as a video, those
 * arrive as something the recipient cannot play, while Viber reports
 * success. So the brand decides, not the box.
 */
const MP4_BRANDS: ReadonlySet<string> = new Set([
  "isom",
  "iso2",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "M4V ",
  "dash",
]);

function isMp4(data: Buffer): boolean {
  if (data.length < 12 || data.subarray(4, 8).toString("latin1") !== "ftyp") {
    return false;
  }
  return MP4_BRANDS.has(data.subarray(8, 12).toString("latin1"));
}

/**
 * Check a file's name the way Viber will: present, with an extension that
 * is not an executable's, and at most 256 characters.
 */
export function assertFileName(fileName: unknown): string {
  const name = typeof fileName === "string" ? fileName.trim() : "";
  if (!name) {
    fail("A file name is required to send a file.");
  }
  if (name.length > VIBER_LIMITS.fileNameLength) {
    fail(
      `The file name is ${name.length} characters; Viber allows at most ${VIBER_LIMITS.fileNameLength}.`,
    );
  }
  const extension = extensionOf(name);
  if (!extension) {
    fail(`The file name "${name}" needs an extension.`);
  }
  if (FORBIDDEN_FILE_EXTENSIONS.has(extension)) {
    fail(`Viber does not accept .${extension} files.`);
  }
  return name;
}

/**
 * Decide how bytes handed to `postMessage` must be sent, and check
 * everything Viber would refuse — before the host is asked to store them.
 *
 * Pictures and videos are recognized by their bytes, not their name: a WebP
 * named `photo.png` would be uploaded, sent as a picture, and shown by
 * Viber as a broken image. A channel takes only JPEG pictures, so another
 * picture is sent to one as a file; it also takes larger videos.
 */
export function classifyUpload(
  data: Buffer,
  filename: string,
  mimeType?: string,
  options: { channel?: boolean } = {},
): ViberMediaUpload {
  const name = typeof filename === "string" ? filename.trim() : "";
  if (data.length === 0) {
    fail(`"${name}" is empty.`);
  }
  const startsWith = (signature: number[]) =>
    data.length >= signature.length && signature.every((byte, i) => data[i] === byte);

  let kind: ViberMediaUpload["kind"] = "file";
  let type = mimeType?.toLowerCase() || "application/octet-stream";
  let extension = "";
  if (startsWith([0xff, 0xd8, 0xff])) {
    [kind, type, extension] = ["picture", "image/jpeg", "jpg"];
  } else if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    [kind, type, extension] = ["picture", "image/png", "png"];
  } else if (startsWith([0x47, 0x49, 0x46, 0x38])) {
    [kind, type, extension] = ["picture", "image/gif", "gif"];
  } else if (isMp4(data)) {
    [kind, type, extension] = ["video", "video/mp4", "mp4"];
  } else if (type === "application/octet-stream") {
    type = MIME_BY_EXTENSION[extensionOf(name)] ?? type;
  }

  if (kind === "picture" && options.channel && extension !== "jpg") {
    // Still deliverable, just not as a picture.
    kind = "file";
  }
  if (kind === "file") {
    // Checked now: a file Viber refuses for its name would otherwise be
    // stored by the host and then not sent.
    assertFileName(name);
    extension = extensionOf(name);
  }

  const limit =
    kind === "picture"
      ? VIBER_LIMITS.pictureBytes
      : kind === "video"
        ? options.channel
          ? VIBER_LIMITS.fileBytes
          : VIBER_LIMITS.videoBytes
        : VIBER_LIMITS.fileBytes;
  if (data.length > limit) {
    fail(`"${name}" is ${data.length} bytes; Viber allows at most ${limit} for a ${kind}.`);
  }
  // A picture or video is named for what its bytes are, so a host that keys
  // the stored object on the name produces a URL Viber can read: JPEG bytes
  // called photo.webp become photo.jpg.
  const base = name.slice(0, name.lastIndexOf(".") > 0 ? name.lastIndexOf(".") : name.length);
  const uploadName = kind === "file" ? name : `${base || kind}.${extension}`;
  return { data, filename: uploadName, mimeType: type, kind, extension };
}

/**
 * Re-check a message built by hand, as the builders would have.
 *
 * `ViberOutboundMessage` is a plain object type, so a caller can construct
 * one that skips every limit the builders enforce.
 */
export function assertOutboundMessage(message: ViberOutboundMessage): ViberOutboundMessage {
  switch (message?.type) {
    case "text":
      return textMessage(message.text);
    case "picture":
      return pictureMessage(message.media, message.text, { thumbnail: message.thumbnail });
    case "video":
      return videoMessage(message.media, message.size, {
        duration: message.duration,
        thumbnail: message.thumbnail,
      });
    case "file":
      return fileMessage(message.media, message.file_name, message.size);
    case "contact":
      return contactMessage(message.contact?.name, message.contact?.phone_number);
    case "location":
      return locationMessage(message.location?.lat, message.location?.lon);
    case "url":
      return urlMessage(message.media, message.text);
    case "sticker":
      return stickerMessage(message.sticker_id);
    case "rich_media":
      return richMediaMessage(message.rich_media, {
        altText: message.alt_text,
        minApiVersion: message.min_api_version,
      });
    default:
      return fail(`Unknown Viber message type: ${String((message as { type?: unknown })?.type)}.`);
  }
}
