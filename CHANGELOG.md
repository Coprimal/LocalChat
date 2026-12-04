# Changelog

## v1.0.4 (2026-12-03)

- The admin page opens again only at `localhost`, `127.0.0.1` or the machine's own IP address, not at `http://chat.local/admin` as v1.0.3 allowed: another device on the network could answer for a `*.local` name. The chat's "Admin" link goes to `localhost`. ([#4d27da1](https://github.com/Coprimal/LocalChat/commit/4d27da1))
- `pnpm dev`: `/admin` no longer shows source code instead of the page. ([#2898d51](https://github.com/Coprimal/LocalChat/commit/2898d51))

## v1.0.3 (2026-12-03)

- The admin page now opens at the same host as the chat (`http://chat.local/admin`), so the signed-in users and data stay the same when you switch between them. ([#2898d51](https://github.com/Coprimal/LocalChat/commit/2898d51))

## v1.0.2 (2026-12-03)

- The default address is now `http://chat.local` (was `http://localchat.local`). Use `--name localchat` to keep the old one. A second instance becomes `chat-2.local`. ([#5af8ad6](https://github.com/Coprimal/LocalChat/commit/5af8ad6))

## v1.0.1 (2026-12-03)

- Maintenance release: the first one published from GitHub Actions with npm trusted publishing. No changes to the CLI.

## v1.0.0 (2026-12-03)

- Chat in groups and direct messages with everyone on the same network, from one `npx @coprimal/localchat` host.
- Markdown messages, with a Copy button on each message.
- Replies, @mentions, reactions, pins, and editing or deleting your own messages.
- File and image attachments (paste, drop or pick).
- Emoji picker that works offline.
- Typing indicators.
- Full-text search that tolerates typos, including Vietnamese typed without accents.
- Served as `http://localchat.local` over mDNS, with the IP URL and a QR code printed at start.
- Optional passwords per handle; `localchat reset-user <handle>` clears one.
