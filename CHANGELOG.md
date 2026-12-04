# Changelog

## v1.1.0 (2026-12-04)

- LocalChat is now a desktop app: install it once and it sits in the menu bar or system tray, runs the server in the background, starts at login and shows its status and the chat address. Downloads for macOS (Apple silicon and Intel), Windows and Linux (x64 and arm64) are on the releases page. ([#f011924](https://github.com/Coprimal/LocalChat/commit/f011924), [#8efa013](https://github.com/Coprimal/LocalChat/commit/8efa013))
- The app updates itself from GitHub Releases: it checks at launch and every 6 hours, and installs when no chat tab is open. ([#f011924](https://github.com/Coprimal/LocalChat/commit/f011924))
- Uninstalling on Windows also removes the start-at-login entry. ([#8096837](https://github.com/Coprimal/LocalChat/commit/8096837))
- On Linux the app restarts correctly after an update. ([#0592ac4](https://github.com/Coprimal/LocalChat/commit/0592ac4))
- LocalChat is no longer published to npm, so `npx @coprimal/localchat` stops working: install the desktop app instead. ([#35aed07](https://github.com/Coprimal/LocalChat/commit/35aed07))

## v1.0.7 (2026-12-04)

- The file viewer colours code by language, in light and dark mode. Large files (over 512 KB) and plain text such as `.txt` and `.log` stay uncoloured. ([#8191bf9](https://github.com/Coprimal/LocalChat/commit/8191bf9))
- JSON files open as a collapsible tree (keys, strings, numbers and booleans in their own colours) with a Tree / Text switch for the indented text. Big numbers keep their exact digits. ([#8191bf9](https://github.com/Coprimal/LocalChat/commit/8191bf9))
- Code blocks in a message are wrapped by default; "Wrap lines" turns it off for one block. ([#9556d61](https://github.com/Coprimal/LocalChat/commit/9556d61))
- Pin can now be chosen as a hover quick action in Settings. ([#bcf2030](https://github.com/Coprimal/LocalChat/commit/bcf2030))
- The sidebar footer shows the LocalChat version. ([#2990d2f](https://github.com/Coprimal/LocalChat/commit/2990d2f))

## v1.0.6 (2026-12-04)

- The hover toolbar of a message now shows Copy and Wrap lines (the latter only on messages with a code block); React and Reply moved into the "..." menu. ([#a6dfac9](https://github.com/Coprimal/LocalChat/commit/a6dfac9))
- New Settings in the avatar menu: choose which of React, Reply, Copy and Wrap lines sit in the toolbar. The choice applies at once and is kept in this browser. ([#a6dfac9](https://github.com/Coprimal/LocalChat/commit/a6dfac9))

## v1.0.5 (2026-12-03)

- Messages are now chat bubbles, as in Messenger and Teams: yours on the right, everyone else's on the left, with the avatar outside the bubble and rounded corners that join within a run of messages. ([#4137eca](https://github.com/Coprimal/LocalChat/commit/4137eca))
- The hover toolbar sits beside the bubble, centred on its height: React, Reply (now a quote icon) and a "..." menu with Copy, Wrap lines, Pin, Edit and Delete. The reaction picker and the menu open downwards when there is no room above. ([#6fb4405](https://github.com/Coprimal/LocalChat/commit/6fb4405), [#ad5fed2](https://github.com/Coprimal/LocalChat/commit/ad5fed2))
- Code blocks in a message can be wrapped with "Wrap lines" instead of scrolling sideways. ([#cf9c918](https://github.com/Coprimal/LocalChat/commit/cf9c918))
- The README and the website now run `npx -y @coprimal/localchat@latest`, so the newest version always starts. ([#b37e230](https://github.com/Coprimal/LocalChat/commit/b37e230))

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
