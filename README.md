# chat-adapter-viber

[![npm version](https://img.shields.io/npm/v/chat-adapter-viber)](https://www.npmjs.com/package/chat-adapter-viber)

Viber Bot adapter for [Chat SDK](https://chat-sdk.dev/docs).

It connects a Chat SDK bot to Viber through the [Bot API](https://developers.viber.com/docs/api/rest-bot-api/): one-to-one conversations in both directions, pictures, videos, files, links and stickers, keyboards and rich media carousels, broadcasts, and posting into Viber Channels.

## Before you start

Three things about Viber shape what this adapter can do.

- **Bots are one-to-one.** The Bot API has no group chats. The nearest thing is a [Viber Channel](#channels), which the adapter can post into but never hears from.
- **There are no pre-approved templates.** Viber's structured message is [rich media](#rich-media-and-carousels): pictures, text and buttons laid out on a grid, sent as you compose it.
- **Media is sent by URL.** Viber fetches every picture, video and file from a public link and has no upload endpoint. See [Sending media](#sending-media).

Viber also charges for bots. At the time of writing, a bot created since February 2024 pays a monthly fee, and messages the bot starts outside a user's 24-hour session are billed per message. Check Viber's current commercial terms before you launch.

## Install

```bash
npm install chat chat-adapter-viber
```

## Usage

```ts
import { Chat } from "chat";
import { createViberAdapter } from "chat-adapter-viber";

const viber = createViberAdapter({
  accountId: "pa:5925429953898414209", // the bot's own ID; stored in thread IDs, never change it
  userName: "Acme Support", // the sender name on every message, 28 characters at most
});

const bot = new Chat({
  userName: "acme",
  adapters: { viber },
  state,
});

bot.onDirectMessage(async (thread, message) => {
  await thread.post(`You said: ${message.text}`);
});

// Next.js route handler
export async function POST(request: Request) {
  return bot.webhooks.viber(request);
}
```

Register the route once it is live. Viber calls it immediately to check that it answers:

```ts
await viber.setWebhook("https://example.com/api/webhooks/viber");
```

## Configuration

| Option | Env var | Description |
| --- | --- | --- |
| `authToken` | `VIBER_AUTH_TOKEN` | The bot's authentication token. Also the key that signs its webhooks. Required. |
| `accountId` | `VIBER_ACCOUNT_ID` | A name for this bot, stored in every thread ID. Required. The bot's `pa:` ID from `getAccountInfo()` is a good choice. **Never change it:** threads stored under the old value would be refused. |
| `userName` | `VIBER_BOT_NAME` | Sender name on every message, 1 to 28 characters. Default `"viber-bot"`. |
| `senderAvatar` | | Sender avatar URL, at most 100 KB. |
| `uploadMedia` | | Turns attachment bytes into a public URL. Needed to send attachments through `postMessage`. See [Sending media](#sending-media). |
| `channels` | | Viber Channels the adapter may post into. See [Channels](#channels). |
| `useKeyboards` | | Send a card's buttons as a keyboard. Default `true`. |
| `onSubscribed`, `onUnsubscribed` | | Called when a user subscribes or unsubscribes. |
| `onConversationStarted` | | Called when a user opens the chat. See [Welcome messages](#welcome-messages). |
| `onDeliveryStatus` | | Called with delivered, seen and failed reports. See [Delivery reports](#delivery-reports). |
| `maxDownloadBytes` | | Largest attachment `fetchData()` will buffer. Default 50 MiB. |
| `allowedDownloadHosts` | | Domains `fetchData()` may download from. Default `viber.com`. |
| `apiBaseUrl` | | Override the API host, for a proxy. |
| `maxRateLimitRetries`, `rateLimitRetryDelayMs` | | Throttling backoff. Defaults `2` and `1000`. |

## Who the bot can message

A bot can only message a user who has **subscribed**, which a user does by sending it a message. A send to anyone else fails with a `ValidationError` (Viber status 6). The one exception is the welcome message below. Viber exposes no phone numbers: a user is known only by an ID that is unique to your bot.

## Webhooks

Every delivery is verified before anything acts on it. The `X-Viber-Content-Signature` header is `HMAC-SHA256` of the raw body, keyed by the bot's token.

| Delivery | Response |
| --- | --- |
| Bad or missing signature | `401` |
| A message arrives before `initialize()`, or the state store cannot record it | `503`, so Viber sends it again |
| Anything else, including a handler that throws | `200` |

Viber redelivers whatever is not answered `200`, ten times over about an hour and a half, and never redelivers what is. So the adapter answers `503` only when nothing has happened yet and a replay can succeed.

A handler that throws is logged and answered `200`, and the message is **not** redelivered. The handler may already have replied before it failed, and a replay would reply again each time Viber retried. Retry inside the handler if a step needs it. A callback of yours, such as `onSubscribed`, that throws is logged the same way.

Each message is handled once. The adapter records its token in Chat SDK's state store for two hours, longer than Viber's retry schedule, so every instance of your app sees the record. Chat SDK's own deduplication is turned off for these messages, because it lasts only ten minutes.

**Message tokens are 64-bit integers.** `JSON.parse` rounds them, so two messages can end up with the same number. The adapter reads the token's digits from the raw body instead and exposes it as a string, in `message.id`, in `postMessage`'s `id`, and in delivery reports.

## Receiving

| Viber sends | The bot receives |
| --- | --- |
| Text | `message.text` |
| Picture, video, file | An attachment with `fetchData()`. A picture's caption is the text. |
| Sticker | An image attachment. `getStickerId(message.raw)` gives its ID. |
| Link | The URL as text |
| Location, contact | Text such as `[location: 50.76, 6.11]` |

**Attachment links expire after one hour.** Download what you need while handling the message. `fetchData()` only fetches from `viber.com` and its subdomains, over HTTPS, without following redirects, and stops at `maxDownloadBytes`. If Viber serves media from another host, set `allowedDownloadHosts`.

A tap on a keyboard button arrives as an ordinary message whose text is the button's `ActionBody`. `getTrackingData(message.raw)` returns the `trackingData` you attached to your last message to that user.

## Sending media

`postMessage` accepts one attachment as bytes if you configure `uploadMedia`, which stores the bytes and returns a public URL whose path ends in `.${extension}`:

```ts
createViberAdapter({
  uploadMedia: async ({ data, filename, mimeType, extension }) => {
    // `filename` already ends in `extension`.
    const key = `viber/${crypto.randomUUID()}-${filename}`;
    await bucket.put(key, data, { contentType: mimeType });
    return `https://cdn.example.com/${key}`;
  },
});

await thread.post({ markdown: "Today's menu", files: [{ data: jpegBuffer, filename: "menu.jpg" }] });
```

The adapter recognizes pictures and MP4 videos by their bytes, and names them for what they are: JPEG bytes called `photo.webp` are handed to `uploadMedia` as `photo.jpg`. An iPhone HEIC photo or a QuickTime movie is sent as a file, since Viber cannot show it as a picture or play it as a video. In a channel, which takes JPEG pictures only, a PNG or GIF is sent as a file too.

Everything Viber would refuse that can be known in advance is checked **before** `uploadMedia` is called: the size, an executable's or extensionless file name, and text attached to a video or a file. If the send fails after the upload, the error names the stored URL so you can remove it.

A picture may carry text as its caption (768 characters). A video or a file may not.

If you already have a URL, skip the upload:

```ts
await viber.sendPicture(threadId, { url: "https://cdn.example.com/a.jpg", caption: "Today's menu" });
await viber.sendVideo(threadId, { url: "https://cdn.example.com/v.mp4", size: 1_048_576, duration: 12 });
await viber.sendFile(threadId, { url: "https://cdn.example.com/r.pdf", fileName: "report.pdf", size: 20_480 });
await viber.sendUrl(threadId, { url: "https://example.com/animated.gif" }); // also how to send an animated GIF
await viber.sendSticker(threadId, 46105);
await viber.sendLocation(threadId, { lat: 37.7898, lon: -122.3942 });
await viber.sendContact(threadId, { name: "Support", phoneNumber: "+15551234567" });
```

| Kind | Limits |
| --- | --- |
| Picture | JPEG, PNG or static GIF. 1 MB. URL must end in the extension. |
| Video | MP4. 26 MB, 180 seconds. Size in bytes required. |
| File | 50 MB. Name with extension and size required. Executables refused. |
| Text | 7,000 characters |

Sticker IDs are listed at [developers.viber.com/docs/tools/sticker-ids](https://developers.viber.com/docs/tools/sticker-ids/).

## Cards and keyboards

A Chat SDK card's buttons go out as a Viber keyboard under the card's text:

```tsx
await thread.post(
  <Card title="Order #1042">
    <Text>Ship it today?</Text>
    <Actions>
      <Button id="ship" value="ship:1042">Ship</Button>
      <LinkButton url="https://shop.example.com/o/1042">Details</LinkButton>
    </Actions>
  </Card>,
);
```

A tap on **Ship** reaches the bot as a message with the text `ship:1042`: the button's `value`, or else its `id`. Viber has no separate event for taps, so they are not dispatched as Chat SDK actions.

A tap on **Details** opens the link and is kept out of the chat window, but Viber still sends the bot a message holding the URL. To keep such taps from becoming conversation turns, skip messages for which `isSilentTap(message.raw)` is true. A card a keyboard cannot express, such as one with a select, is sent as text with its options listed, so nothing is lost. Disabled buttons are left out.

For a keyboard of your own, including Viber's phone-sharing and location buttons:

```ts
await viber.sendKeyboard(threadId, "Share your number?", {
  Type: "keyboard",
  Buttons: [{ ActionType: "share-phone", ActionBody: "phone", Text: "Share my number" }],
});
```

## Rich media and carousels

Rich media is Viber's template format. `sendCarousel` lays out up to six cards for you:

```ts
await viber.sendCarousel(threadId, [
  {
    title: "Red sneakers",
    text: "Size 42, in stock",
    imageUrl: "https://cdn.example.com/red.jpg",
    buttons: [
      { label: "Buy", reply: "buy:red" },
      { label: "View", url: "https://shop.example.com/red" },
    ],
  },
  { title: "Blue sneakers", imageUrl: "https://cdn.example.com/blue.jpg" },
]);
```

Each card takes an optional picture, a title, optional text and up to three buttons, within seven rows. For full control of the grid, build the layout yourself and call `sendRichMedia(threadId, { ButtonsGroupColumns, ButtonsGroupRows, Buttons }, { altText })`. Rich media needs a reasonably recent Viber client; `altText` is what an older one shows.

## Broadcasts

```ts
const { failed } = await viber.broadcast(userIds, "We open at 9 tomorrow.");
```

One request reaches up to 300 subscribed users. `failed` lists the ones Viber could not reach, which is not an error.

## Channels

Viber's Channels Post API lets a channel's super admin post into it. Configure the channel's own token, from Channel info under "Developer Tools". To find the super admin's user ID, configure the token alone first and look it up:

```ts
const lookup = createViberAdapter({ channels: { news: { authToken: channelToken } } });
const { members } = await lookup.getViberChannelInfo("news");
const superAdminId = members?.find((m) => m.role === "superadmin")?.id;
```

Then configure both and post to the channel's thread:

```ts
const viber = createViberAdapter({
  channels: { news: { authToken: channelToken, senderId: superAdminId } },
});
await viber.postMessage(viber.viberChannelThreadId("news"), "New arrivals this week.");
```

The key, `news` here, is stored in the thread ID, so renaming it orphans the channel's threads.

Channels are **outbound only**. Viber delivers nothing posted in a channel to a webhook, so the bot cannot read or answer there. A channel post takes text, a JPEG picture, video, file, link, sticker, location or contact. It takes no keyboard and no rich media, so a card's buttons are listed as text. Passing `keyboard`, `trackingData` or `minApiVersion` to a channel send throws, rather than posting without them.

## Welcome messages

When a user opens the chat, before writing anything, Viber sends `conversation_started`. The bot may send **one** message within five minutes, even though the user is not subscribed yet. Viber documents it as an ordinary send, so send it from the callback:

```ts
createViberAdapter({
  onConversationStarted: async ({ threadId, user, context }) => {
    await viber.postMessage(threadId, `Hi ${user.name ?? "there"}! How can we help?`);
  },
});
```

`context` is the value of a deep link such as `viber://pa?chatURI=<uri>&context=promo-7`.

## Delivery reports

`onDeliveryStatus` receives `delivered`, `seen` and `failed` for messages the bot sent, with the same `messageId` that `postMessage` returned. `delivered` can arrive once for each device the user has.

## Streaming

Viber cannot edit a message, so a reply cannot grow as it is generated. `stream()` reads the stream to its end and then sends it. Text over 7,000 characters is sent as several messages, cut at a paragraph, line or word break near the limit where there is one, otherwise at the limit. If a later part fails, the error lists the message IDs already delivered, so a retry need not repeat them. `postMessage` does not split: it refuses text over 7,000 characters.

## Channels in Chat SDK terms

Each conversation is its own Chat SDK channel: `channelIdFromThreadId()` returns the thread ID, so anything the SDK keeps per channel is kept per conversation.

## Features

| Feature | Support |
| --- | --- |
| One-to-one text, both directions | Yes |
| Receive picture, video, file, sticker | Yes, as attachments with `fetchData()` |
| Receive link, location, contact | As text |
| Send picture, video, file | Yes, by URL, or as bytes with `uploadMedia` |
| Send link, sticker, location, contact | `sendUrl()`, `sendSticker()`, `sendLocation()`, `sendContact()` |
| Cards | Buttons as a keyboard, or flattened to text |
| Rich media, carousels | `sendRichMedia()`, `sendCarousel()` |
| Broadcast | `broadcast()`, 300 users per request |
| Viber Channels | Post only |
| Welcome message | `onConversationStarted` |
| Delivery and seen reports | `onDeliveryStatus` |
| Streaming | Buffered, then sent |
| User and account lookups | `getUser()`, `getUserDetails()`, `getOnline()`, `getAccountInfo()` |
| Message history | No Viber API. Chat SDK keeps its own. |
| Group chats | Not offered to bots |
| Reactions, edit, delete, typing indicator | Not offered to bots |

`getUserDetails()` is limited by Viber to two calls per user every twelve hours. The sender's name and avatar already arrive with each message.

## Errors

Viber reports failures as HTTP 200 with a non-zero `status`. The adapter maps them to Chat SDK's error types:

| Error | Statuses |
| --- | --- |
| `AdapterRateLimitError` | `12`, retried with backoff first |
| `AuthenticationError` | `2` |
| `PermissionError` | Account or plan: `7`, `8`, `9`, `10`, `15`, `17`, `18`, `19`, `20`, `22`, `23`, `24` |
| `ValidationError` | Request or receiver refused: `1`, `3`, `4`, `5`, `6`, `11`, `13`, `14`, `16`, `21` |
| `NetworkError` | Transport failures and unlisted statuses. These are worth retrying. |

## Not yet verified against a live account

This release is built from Viber's documentation and has not been run against a real bot. In particular:

- The signature is implemented as documented, but the sample digest in Viber's docs could not be reproduced without its exact request bytes.
- `viber.com` as the only media host is an assumption.
- Whether an inbound sticker always carries a `media` link is undocumented; without one it arrives with no attachment.

## Development

```bash
npm install
npm run verify   # lint, typecheck, test, build
```

## License

Apache-2.0
