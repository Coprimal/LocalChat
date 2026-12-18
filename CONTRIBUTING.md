# Contributing to LocalChat

Needs Node 22.18 or later and pnpm (the version in `packageManager` of `package.json`).

## Development

```sh
pnpm install       # install dependencies
pnpm dev           # dev mode: open http://localhost:5173 (web/ hot-reloads, server/ restarts on save)
pnpm dev:server    # only the dev server on port 3000 (serves the last build of the web UI in dist/web)
pnpm build         # build the web UI into dist/web and the CLI into dist/cli.js
pnpm start         # run the built CLI (node dist/cli.js)
pnpm test          # run the tests
pnpm typecheck     # type-check server and web
```

Dev mode keeps its data in `.localchat-dev/` (delete it to start fresh) and announces `chat-dev.local`, so it never touches `~/.localchat`. Other devices on the network open `http://chat-dev.local:5173` or `http://<your IP>:5173` (the terminal prints them).

`pnpm dev` has no HTTPS: people open Vite over HTTP. `pnpm dev:server`, `pnpm start` and the desktop app serve HTTPS beside HTTP, on the port of the last run (saved in `tls/port`), else 443, else 8443, else any free port; `--https-port <n>` asks for one port and nothing else (`0`: any free port). The CA (`ca.crt`, `ca.key`) lives in `tls/` of the `--data` folder (`~/.localchat/tls` by default, `.localchat-dev/tls` for `pnpm dev:server`) and stays there when the admin page moves the data. A damaged CA turns HTTPS off with a warning and is never replaced by itself: delete `tls/` to create a new one, which every device must then trust again. The tests and `pnpm smoke:sea` start the server with `--https-port 0`.

## Cargo build cache

The desktop tray app (`desktop/`, Rust) builds on an external SSD to free space on the internal disk. A repo-root `.cargo/config.toml` (gitignored, one per machine) sends every Cargo build there: `cargo build`, `cargo test`, `cargo clippy`, rust-analyzer and the release build:

```sh
cp .cargo/config.toml.example .cargo/config.toml   # set the volume path if it differs
mkdir -p /Volumes/Thi2TB/cargo-target/LocalChat
```

Cargo reads config files from the current directory upward, so this `target-dir` applies whether you run from the repo root (`--manifest-path desktop/Cargo.toml`) or from `desktop/`. Check it:

```sh
cargo metadata --no-deps --format-version 1 --manifest-path desktop/Cargo.toml | jq -r .target_directory
```

An environment `CARGO_TARGET_DIR` still overrides it. Without the config file (CI, other machines), Cargo builds into `desktop/target/`, which is gitignored.

Unplug and replug: macOS mounts the volume at `/Volumes/Thi2TB` again. The path and Cargo's fingerprints stay valid, so the next build reuses the cache. While the SSD is out, builds fail: `/Volumes` is root-owned, so Cargo cannot create the path. Nothing falls back to the internal disk. Plug the SSD in and rerun.

- **The SSD mounts as `Thi2TB 1`:** another volume with the same name is mounted. Eject that one (`diskutil list`, `diskutil unmount`), then remount the SSD so it gets `/Volumes/Thi2TB` back.
- **The volume was renamed:** update `target-dir` in `.cargo/config.toml`.
- **Free space:** run `cargo sweep` in `desktop/`. It follows the same config. You can also delete `/Volumes/Thi2TB/cargo-target/LocalChat`. `cargo clean` only clears this repo's SSD directory.
- **Spotlight** indexes the SSD. If the SSD holds only caches, `sudo mdutil -i off /Volumes/Thi2TB` stops that (optional).

`node_modules` stays on the internal disk. pnpm hardlinks it from its store, so a copy on another volume would take more space, not less.

## Desktop app

The desktop app is a windowless Rust tray app (`desktop/`) that runs the server as a sidecar: `localchat-server`, a Node single executable application built from `server/`. Velopack installs it and updates it from GitHub Releases. How it all works (updates, the release pipeline, signing, the secrets and how to rotate them) is in [desktop/README.md](desktop/README.md).

Prerequisites:

- Node 24 (the sidecar bundles the Node that builds it). With nvm, prefix the commands below with `PATH="$(ls -d ~/.nvm/versions/node/v24.*/bin | sort -V | tail -1):$PATH"`; your default Node stays as it is.
- Rust (stable), with the Cargo build cache set up as above.
- .NET SDK 8 or later and `vpk` at the version of the `velopack` crate in `desktop/Cargo.toml`: `dotnet tool install -g vpk --version 1.2.161`. `scripts/package-app.mjs` sets `DOTNET_ROLL_FORWARD=Major`, so `vpk` also runs on a newer .NET than the one it targets.
- Linux only: `sudo apt install libgtk-3-dev libayatana-appindicator3-dev libxdo-dev`.

```sh
pnpm build && pnpm build:sea      # dist-app/sea/localchat-server, prints its version
pnpm smoke:sea dist-app/sea/localchat-server dist/web   # starts it in app mode, loads / and /admin, stops it
pnpm package:app                  # dist-app/releases/<channel>/ for this machine
pnpm package:app --version 1.0.90 # same, with another version (update tests)
pnpm package:app --sign           # macOS: signed and notarized here (keychain identity, apple-notary profile)
cargo test --manifest-path desktop/Cargo.toml
```

`pnpm package:app` builds the web UI, the sidecar and the tray (release), stages them (`dist-app/stage/<channel>/`, a `LocalChat.app` on macOS) and runs `vpk pack`. The output in `dist-app/releases/<channel>/` is the installer (Windows `Setup.exe`), the portable zip (macOS) or AppImage (Linux), the `-full.nupkg` and `releases.<channel>.json`. macOS gets no `.pkg` and no DMG. Local builds are unsigned unless you pass `--sign` (macOS); the CI fallback signs and notarizes through `vpk`'s `VPK_*` environment variables. `dist-app/` is gitignored.

Run the tray from source against a built sidecar (it logs to `~/Library/Application Support/LocalChat/localchat-app.log` on macOS, the local data folder on other systems):

```sh
LOCALCHAT_SIDECAR=$PWD/dist-app/sea/localchat-server LOCALCHAT_WEB_DIR=$PWD/dist/web \
  cargo run --manifest-path desktop/Cargo.toml
```

A dev run uses `~/.localchat` and ports 80/8080 like the installed app, so quit the installed LocalChat first. Updates are off in a dev run (the app is not installed by Velopack), and so is start at login.

Environment overrides:

- `LOCALCHAT_SIDECAR`: the server binary (default: next to the tray executable).
- `LOCALCHAT_WEB_DIR`: the web UI folder (default: `Contents/Resources/web` on macOS, `web/` next to the executable elsewhere). The server also reads it.
- `LOCALCHAT_UPDATE_SOURCE`: where updates come from, an `https://` URL or a local folder (plain `http://` turns updates off) holding `releases.<channel>.json` and the `.nupkg` (default: the GitHub Releases of `Coprimal/LocalChat`).

Names that must never change, or installed apps stop updating: packId `LocalChat`, bundle id `dev.coprimal.localchat`, channels `osx-arm64`, `osx-x64`, `win-x64`, `linux-x64`, `linux-arm64`, the sidecar name `localchat-server`.

How it updates: the tray checks at launch and every 6 hours and downloads in the background. A downloaded update is applied by itself once the server has had no clients for 60 seconds (or gave up with an error) and the install folder is writable; otherwise the menu offers "Restart to update to vX.Y.Z", and so does an "Update" button on chat and admin pages at localhost, and Quit applies it when the install folder is writable. A server stopped from the menu stays stopped: the update waits for the menu item or Quit. An update the app already tried to apply by itself (`update-attempted` in its config folder) is only offered in the menu after that.

### Testing in a macOS VM

Build on this Mac, never in the VM. Copy `dist-app/releases/osx-arm64/LocalChat-osx-arm64-Portable.zip` into the VM's `~/Downloads`, unzip it with `ditto -x -k`, `xattr -cr` the app and move it to `/Applications`. Check: the tray icon (no Dock icon), the status dot and menu, Open chat, Start at login (a "Login Item Added" notice), the Local Network prompt, and that Quit leaves no `localchat-server`.

Update rehearsal: package two versions (`--version 1.0.90`, `--version 1.0.91`), install 1.0.90, and put the 1.0.91 `releases.osx-arm64.json` and `.nupkg` in a test folder outside `~/Downloads`, `~/Documents` and `~/Desktop` (the app would need a privacy permission to read those), such as `~/LocalChatQA/feed`. Then start it with `open -a /Applications/LocalChat.app --env LOCALCHAT_UPDATE_SOURCE=$HOME/LocalChatQA/feed`:

- Nobody connected: it restarts as 1.0.91 within about 75 seconds (`defaults read /Applications/LocalChat.app/Contents/Info CFBundleShortVersionString`).
- A chat tab joined: no update by itself; the menu shows "Restart to update to v1.0.91", and clicking it or Quit applies it.
- A chat tab joined at `http://localhost`: its sidebar shows "Update"; Update now restarts the app as 1.0.91 and the tab reloads on its own.
- Install folder not writable (`chmod a-w` on the folder holding the app): only the menu item applies it, Quit does not.

Before each run delete `~/Library/Application Support/LocalChat/update-attempted` and `~/Library/Caches/velopack`. Afterwards delete the app, the zips, the feed, `~/.localchat`, `~/Library/Application Support/LocalChat`, `~/Library/Caches/velopack` and `~/Library/Logs/velopack_LocalChat.log`.

## Releasing

Releases are built on the maintainer's Mac by `scripts/release/release.sh`, not on CI: a pushed tag starts no workflow. Installed apps update from the GitHub Release's files. Nothing is published to npm: the desktop app is the only distribution.

1. **Version:** bump `version` in `package.json`, add a `## vX.Y.Z (YYYY-MM-DD)` section at the top of `CHANGELOG.md`, commit (`chore(release): vX.Y.Z`) and push `main`. With Claude Code and Coding Friend, `/cf-ship [patch|minor|major]` does the whole release (`.coding-friend/skills/cf-ship-custom/`).
2. **Build:** `LOCALCHAT_WINDOWS_VM=<VMPal name of the Windows VM> scripts/release/release.sh build` builds the five channels from HEAD into `dist-app/release/vX.Y.Z/<channel>/`; `release.sh build <channel>...` rebuilds some. The tree must be clean: every channel builds from `git archive HEAD`.
3. **Publish:** `scripts/release/release.sh publish` checks the packages (all five built from HEAD and unchanged since, the binaries' architectures, the macOS signature, notarization and Gatekeeper; `release.sh check` runs only these checks), pushes the tag `vX.Y.Z`, creates the GitHub Release as a draft with the `CHANGELOG.md` section and the files, then publishes it. If it fails halfway, run it again: it goes on where it stopped. Publishing starts `notify-site.yml`, which redeploys coprimal.dev.
4. **Check:** `gh release view vX.Y.Z --json assets -q '.assets[].name'` lists, for each channel, its installer or portable zip or AppImage, its `-full.nupkg` and its `releases.<channel>.json`.
5. **Clean the Windows VM:** with the VM running, `LOCALCHAT_WINDOWS_VM=<name> scripts/release/release.sh clean-windows` deletes its build output (`target`, `node_modules`, `dist*`; the package caches stay) and prints its disk use before and after.
6. **Clean this Mac:** `scripts/release/release.sh clean-local` (only once the release is published) keeps `dist-app/release/vX.Y.Z/` and deletes the rest of `dist-app/` (older versions, work copies, local and update-test builds), sweeps the Mac's Cargo builds (`cargo sweep --time 0`) and deletes `~/LocalChatQA/feed`. The installed app, `dist/`, Docker images and the Docker channels' Cargo caches stay.

Where each channel builds, and what it needs once:

- `osx-arm64`: this Mac, signed and notarized (`package-app.mjs --sign`: the keychain's "Developer ID Application" identity and the notarytool profile `apple-notary`, or `LOCALCHAT_NOTARY_PROFILE`).
- `osx-x64`: this Mac, with an x64 Node (downloaded once to `~/.local/share/localchat-release/`, run through Rosetta) and Cargo cross-building `x86_64-apple-darwin`; signed and notarized the same way.
- `linux-arm64`, `linux-x64`: Docker (`scripts/release/linux.Dockerfile`, Ubuntu 22.04, so the AppImage runs on glibc 2.35 and newer); `linux-x64` runs emulated. Their Cargo and pnpm caches live under the Cargo target dir (`docker-<channel>/`).
- `win-x64`: a Windows 11 ARM64 VMPal VM, through `vmpal exec`. The script mirrors HEAD through `~/Downloads` (the VM's `Z:\Downloads`) and runs `scripts/release/build-windows.ps1` there: an x64 Node (emulated) and Cargo cross-building `x86_64-pc-windows-msvc`. Its build output and caches stay in `C:\Build\LocalChat`. The VM needs, once: Node `v24.23.0` x64 in `C:\Tools\node-v24.23.0-win-x64`, rustup in `C:\Rust` (host `aarch64-pc-windows-msvc`, target `x86_64-pc-windows-msvc`), Visual Studio 2022 Build Tools (VC tools x64 and ARM64, Windows 11 SDK) and the .NET SDK. The script starts the VM if it is off and shuts it down afterwards.

`.github/workflows/publish.yml` is the old CI release, kept as a fallback: `gh workflow run publish.yml --ref vX.Y.Z` on an existing tag builds on GitHub's runners (signing with the `release-signing` secrets below) and replaces that tag's release.

### Desktop app signing

Local releases sign with this Mac's keychain identity and notarize with its `apple-notary` profile. The secrets below are only for the CI fallback. The why and the details (what each secret is, the trust boundary, rotation) are in [desktop/README.md](desktop/README.md#macos-signing-and-notarization).

The CI signing secrets live in a GitHub environment, so a workflow run from any branch other than `main` (or a `v*` tag) cannot reach them. Create it once: Settings → Environments → New environment `release-signing` → Deployment branches and tags → "Selected branches and tags" → add the branch `main` and the tag pattern `v*`. If other people can push to the repo, also protect `v*` tags (Settings → Rules → Rulesets, target tags `v*`, restrict creation), or anyone who can push a tag can reach the secrets. These are its six secrets:

- `APPLE_CERTIFICATE`: the "Developer ID Application: Anh-Thi Dinh" certificate with its private key, exported from Keychain Access as `.p12`, then `base64 -i cert.p12 | pbcopy`.
- `APPLE_CERTIFICATE_PASSWORD`: the password chosen at that export.
- `KEYCHAIN_PASSWORD`: any random string; it locks the throwaway keychain on the runner.
- `APPLE_API_ISSUER`, `APPLE_API_KEY`: the Issuer ID and Key ID of an App Store Connect API key (Users and Access → Integrations → App Store Connect API, role Developer).
- `APPLE_API_KEY_P8`: that key's `AuthKey_<id>.p8`, as `base64 -i AuthKey_<id>.p8 | pbcopy`.

Windows and Linux packages are unsigned. A CI dry run from `main`, without a tag or a release: `gh workflow run desktop.yml -f version=1.1.0-rc.1`, then download the `desktop-<channel>` artifacts from the run.

The packId `LocalChat`, the bundle id `dev.coprimal.localchat`, the channel names (`osx-arm64`, `osx-x64`, `win-x64`, `linux-x64`, `linux-arm64`) and the asset names `releases.<channel>.json` are permanent: installed apps look for exactly these. `vpk` (`VPK_VERSION` in `scripts/release/release.sh`, and the `vpk` install steps in `desktop.yml`) must stay the same version as the `velopack` crate in `desktop/Cargo.toml`.
