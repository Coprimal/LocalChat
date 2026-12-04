<div align="center">

<img src="assets/logo_512.png" width="128" alt="LocalChat logo">

# LocalChat

Chat with everyone on your Wi-Fi: one app hosts a chat server, everyone else joins from a browser.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Coprimal/LocalChat)](https://github.com/Coprimal/LocalChat/releases/latest)

</div>

## Features

- Groups and direct messages, in the browser, nothing to install for those who join.
- Markdown, with a Copy button on each message.
- Replies, @mentions, reactions, pins, edit and delete.
- Files and images: pick, paste or drop.
- Emoji picker and typing indicators.
- Full-text search that tolerates typos, including Vietnamese typed without accents.
- Everything stays on the host machine.

## Download

Install LocalChat on the host machine:

| System                | Download                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| macOS (Apple silicon) | [LocalChat-osx-arm64-Portable.zip](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-osx-arm64-Portable.zip) |
| macOS (Intel)         | [LocalChat-osx-x64-Portable.zip](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-osx-x64-Portable.zip)     |
| Windows (x64)         | [LocalChat-win-x64-Setup.exe](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-win-x64-Setup.exe)           |
| Linux (x64)           | [LocalChat-linux-x64.AppImage](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-linux-x64.AppImage)         |
| Linux (ARM64)         | [LocalChat-linux-arm64.AppImage](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-linux-arm64.AppImage)     |

- macOS: unzip it and drag LocalChat to Applications before the first launch.
- Windows: if SmartScreen warns, click More info › Run anyway, then allow the firewall prompt so other devices can connect.
- Linux: `chmod +x` the AppImage, then run it. On GNOME, the tray icon may need the AppIndicator extension.

LocalChat lives in the menu bar (macOS) or the tray, with no window. It updates itself and starts at login (turn that off with Start at login in its menu). Nobody else installs anything.

## Use

On any device on the same network, open `http://chat.local`, or the host's IP URL. Pick a name and chat.

The tray menu shows the address ("Running at http://chat.local"), opens the chat (Open chat) and the admin page (Admin), and can stop the server or check for updates. The IP URLs are listed on the admin page's overview.

| Who               | Open                                        |
| ----------------- | ------------------------------------------- |
| The host machine  | `http://localhost` (or `http://chat.local`) |
| Other devices     | `http://chat.local`, or `http://<host IP>`  |
| Admin (host only) | `http://localhost/admin`                    |

Port 80 is used when it is free; otherwise LocalChat takes 8080 (or any free port) and every address gets it, such as `http://chat.local:8080`. If another LocalChat already answers to `chat.local`, this one becomes `chat-2.local`.

## Admin page

On the host machine, click Admin in the tray menu, or open `http://localhost/admin` (add the port if the menu's address has one). It opens only there, at `localhost`, `127.0.0.1` or the machine's own IP address: other devices, and the host itself through a `*.local` name such as `http://chat.local`, are refused. The chat's menu links to it.

- Overview: counts, disk use, network URLs.
- Users: rename, remove a photo, sign out everywhere (names with a password), reset a name.
- Channels: create, rename and delete channels (everyone is in every channel). `#general` stays.
- Messages: read and delete messages in channels and groups. Direct messages are not shown.
- Storage: move the data to another folder, such as one that iCloud Drive, Google Drive, Dropbox or OneDrive syncs. LocalChat copies the data there, restarts on the same port, and remembers the folder in `location.json` inside `~/.localchat`.

## Data

Messages, users and uploads live in `~/.localchat`, or in the folder picked on the admin page. Delete it to start over.

In a synced folder, run only one LocalChat on it at a time, and keep the folder downloaded on the host. If the folder is missing at start (drive not mounted), LocalChat stops instead of starting empty.

## Notes

- For a local network only: no accounts in the cloud, no internet needed.
- Logging out keeps your name in this browser: pick it on the welcome screen to come back. Without a password, a name opens only in the browser it was made in; with one, from any browser, and always asks for it.
- Plain HTTP: anyone on the network can read the traffic. A password is optional; don't reuse a real one.
- `.local` names may not resolve on some Windows or Android devices: use the IP URL instead.

## Development

Requires Node 22.18+ and pnpm.

```sh
pnpm install
pnpm dev           # open http://localhost:5173: web/ hot-reloads, server/ restarts on save
pnpm test          # tests
pnpm build && pnpm start   # run the production build
```

In `pnpm dev`, everyone opens Vite's port 5173 (Vite passes the API and sockets to the server on port 3000; don't open 3000 itself):

| Who                      | Open                                                     |
| ------------------------ | -------------------------------------------------------- |
| The dev machine          | `http://localhost:5173`                                  |
| Other devices            | `http://chat-dev.local:5173`, or `http://<host IP>:5173` |
| Admin (dev machine only) | `http://localhost:5173/admin`                            |

The terminal prints these addresses. Dev data lives in `.localchat-dev/`, apart from `~/.localchat`. Release steps are in [CONTRIBUTING.md](CONTRIBUTING.md).

### Cargo build cache

The desktop tray app in `desktop/` (Rust) builds into `/Volumes/Thi2TB/cargo-target/LocalChat` through a gitignored `.cargo/config.toml` (copy `.cargo/config.toml.example`). Setup, the unplug behaviour and troubleshooting are in [CONTRIBUTING.md](CONTRIBUTING.md#cargo-build-cache).

## License

MIT © [Coprimal](https://coprimal.dev)
