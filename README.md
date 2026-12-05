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
- Data lives in `~/.localchat` (or the folder picked on the admin page). Delete it to start over.
- Plain HTTP: anyone on the network can read the traffic. Passwords are optional; don't reuse a real one.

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
