# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package
follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-18

First release.

### Added

- One-to-one conversations through the Viber Bot API: receive text,
  pictures, videos, files, stickers, links, locations and contacts; send
  text, pictures, videos, files, links, stickers, locations and contacts.
- Attachments as bytes through a host-supplied `uploadMedia`, since Viber
  fetches media by URL, with pictures and videos recognized by their bytes.
- Cards sent with their buttons as a Viber keyboard, and `sendKeyboard()`
  for a keyboard of your own.
- Rich media through `sendRichMedia()`, and `sendCarousel()`, which lays
  out up to six cards.
- `broadcast()` to up to 300 subscribed users, reporting who was missed.
- Posting into Viber Channels through the Channels Post API. Outbound only.
- Welcome messages through `onConversationStarted`, subscription changes
  through `onSubscribed` and `onUnsubscribed`, and delivered, seen and
  failed reports through `onDeliveryStatus`.
- Webhook verification by HMAC-SHA256 over the raw body, deduplication of
  redeliveries in Chat SDK's state store for longer than Viber's retry
  schedule, and a 503 answer only where a redelivery can recover.
- Message tokens kept as exact strings, read from the raw body, since they
  are 64-bit integers that `JSON.parse` rounds.
- Streamed replies, buffered until the stream ends because Viber cannot
  edit a message, and split near a break past 7,000 characters.
- Attachment downloads restricted to Viber's media host over HTTPS, without
  redirects, read as a stream up to `maxDownloadBytes`.
- Each conversation as its own Chat SDK channel.
- `setWebhook()`, `removeWebhook()`, `getAccountInfo()`, `getUser()`,
  `getUserDetails()` and `getOnline()`.
- Viber statuses mapped onto Chat SDK's error types by retryability, with a
  bounded backoff on throttling.

[Unreleased]: https://github.com/Firef0x/chat-adapter-viber/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Firef0x/chat-adapter-viber/releases/tag/v0.1.0
