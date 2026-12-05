<div align="center">

<img src="assets/logo_512.png" width="128" alt="LocalChat logo">

# LocalChat

Chat with everyone on your Wi-Fi. One computer runs the app, everyone else joins from a browser.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Coprimal/LocalChat)](https://github.com/Coprimal/LocalChat/releases/latest)

</div>

## Features

- Groups, direct messages, replies, @mentions, reactions and pins.
- Markdown, files and images (pick, paste or drop), emoji.
- Search that tolerates typos, Vietnamese typed without accents too.
- No accounts, no cloud, no internet: everything stays on the host.

## Download

| System                | Download                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| macOS (Apple silicon) | [LocalChat-osx-arm64-Portable.zip](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-osx-arm64-Portable.zip) |
| macOS (Intel)         | [LocalChat-osx-x64-Portable.zip](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-osx-x64-Portable.zip)     |
| Windows (x64)         | [LocalChat-win-x64-Setup.exe](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-win-x64-Setup.exe)           |
| Linux (x64)           | [LocalChat-linux-x64.AppImage](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-linux-x64.AppImage)         |
| Linux (ARM64)         | [LocalChat-linux-arm64.AppImage](https://github.com/Coprimal/LocalChat/releases/latest/download/LocalChat-linux-arm64.AppImage)     |

- macOS 13.5+: unzip, move LocalChat to Applications, then open it.
- Windows: if SmartScreen warns, click More info › Run anyway, then allow the firewall prompt.
- Linux: `chmod +x` the AppImage and run it. GNOME may need the AppIndicator extension for the tray icon.

LocalChat runs in the menu bar or tray, starts at login and updates itself.

## Use

On any device on the same network, open `http://chat.local`, pick a name and chat. The tray menu shows the address and opens the chat and the admin page.

- Port 80 taken? LocalChat uses 8080 or another free port (`http://chat.local:8080`).
- `.local` not working (some Windows and Android devices)? Use the host's IP address, listed on the admin page.
- Admin page (host only, from the tray menu or `http://localhost/admin`): users, channels, messages, and where the data is kept, such as a folder iCloud Drive or Dropbox syncs. Direct messages are never shown.
- Data lives in `~/.localchat` (or the folder picked on the admin page). To start over, quit LocalChat and delete its `localchat.db` (with any `localchat.db-wal`/`-shm`), `files` and `avatars`; after a move, also delete `~/.localchat/location.json` and the old copy left there. Deleting all of `~/.localchat` also deletes the CA, so every device must trust the new one.
- HTTPS (for notifications and installing the chat as an app): `https://chat.local`, or `https://chat.local:8443` when the host runs Linux or its port 443 is taken (a host with ufw on must allow that port). Trust the LocalChat CA once per device from `/setup` on the http address (`http://chat.local/setup`). Before trusting it, check that the SHA-256 fingerprint the device shows for the downloaded certificate matches the one on the host's admin page (the number on the setup page alone proves nothing). The http address then moves to https by itself. HTTP keeps working, but anyone on the network can read it.
- Passwords are optional; don't reuse a real one.

Step-by-step guide for each device: [localchat.coprimal.dev/docs.html](https://localchat.coprimal.dev/docs.html).

## Development

Node 22.18+ and pnpm:

```sh
pnpm install
pnpm dev    # http://localhost:5173, other devices http://chat-dev.local:5173, admin at /admin
pnpm test
```

Dev data lives in `.localchat-dev/`. The desktop app, packaging and releases are in [CONTRIBUTING.md](CONTRIBUTING.md).

### Cargo build cache

The Rust tray app in `desktop/` builds into `/Volumes/Thi2TB/cargo-target/LocalChat` (gitignored `.cargo/config.toml`, copied from `.cargo/config.toml.example`). See [CONTRIBUTING.md](CONTRIBUTING.md#cargo-build-cache).

## License

MIT © [Coprimal](https://coprimal.dev)
