# LocalChat desktop app: how it works

This explains how the desktop app is built, updated, signed and released, and why it works that way. It holds no secret values: secrets are named here, with where they come from. Commands to build and test are in [CONTRIBUTING.md](../CONTRIBUTING.md) ("Desktop app", "Releasing").

## The pieces

- **Tray app** (`desktop/`, Rust): a windowless menu-bar/tray app. It starts the server, shows its state, opens the chat, turns start at login on and off, and installs updates. Crates: `tao` (event loop), `tray-icon` (menu), `auto-launch`, `single-instance`, `velopack`.
- **Server sidecar** (`localchat-server`): the same server as the npm CLI (`server/`), bundled into one Node 24 single executable application by `scripts/build-sea.mjs`. Nobody needs Node installed.
- **Web UI** (`dist/web`): the chat and admin pages the server serves, built by Vite.

On macOS they sit in `LocalChat.app/Contents/` (`MacOS/LocalChat`, `MacOS/localchat-server`, `Resources/web`). On Windows and Linux they sit side by side (`LocalChat[.exe]`, `localchat-server[.exe]`, `web/`).

### How the tray talks to the server

The tray starts the sidecar with `LOCALCHAT_APP=1` and `LOCALCHAT_WEB_DIR`. In that mode the server prints JSON lines on stdout: `{"event":"ready",...}` with its URLs, port and version, and `{"event":"clients","count":N}` when chat tabs join or leave. Closing its stdin is the signal to shut down cleanly. If it does not exit within 5 seconds, the tray kills it.

If the server dies, the tray restarts it after 1, 2, 4, 8, 16, then 30 seconds. After 5 starts that never reach `ready`, it stops trying and shows the reason it found on stderr (a red dot, "Error: ..."). The wait goes back to 1 second once the server has run for a minute.

### Menu and status dot

The tray icon carries a dot in its lower right corner: green Running, yellow Starting, grey Stopped, red Error. The menu shows the status ("Running at http://...", or "Move LocalChat to Applications" when macOS runs it from a translocated path), Open chat, Admin, Stop/Start server, Start at login, the version, the update item and Quit.

### Files it writes

- Config folder (`~/Library/Application Support/LocalChat` on macOS, `%APPDATA%\LocalChat` on Windows, `~/.config/LocalChat` on Linux):
  - `url`: the chat URL, so a second launch can open it.
  - `instance.lock`: the single-instance lock (on Windows a named object instead).
  - `autostart-initialized`: start at login was turned on once at the first run. After that the user's choice stands.
  - `update-attempted`: the last version the app tried to install by itself.
- Local data folder: `localchat-app.log`, which holds the server's output and the tray's own `[app]` / `[update]` lines.
- Chat data: `~/.localchat`, shared with the npm CLI. Run one or the other, never both at once.
- Start at login: an SMAppService login item on macOS (System Settings › General › Login Items), the HKCU Run value `LocalChat` on Windows (the uninstaller removes it through Velopack's uninstall hook), `~/.config/autostart/LocalChat.desktop` on Linux (it points at the AppImage file; delete it with the AppImage).

## Updates

The app uses [Velopack](https://velopack.io). Each release on GitHub (`Coprimal/LocalChat`) carries, per channel:

- `releases.<channel>.json`: the feed the app reads.
- `LocalChat-<version>-<channel>-full.nupkg`: the full package the updater installs.
- The first-install file: `LocalChat-win-x64-Setup.exe`, `LocalChat-osx-<arch>-Portable.zip`, or `LocalChat-linux-<arch>.AppImage`.

The channels are `osx-arm64`, `osx-x64`, `win-x64`, `linux-x64` and `linux-arm64`. The app reads the feed of its own channel from the 10 newest releases that are not prereleases.

When updates run:

- **Check and download:** at launch, then every 6 hours, in the background. The menu item shows "Checking…", "Downloading…", then "Restart to update to vX.Y.Z".
- **Install by itself** only when nobody can lose a chat. The server must have had no clients for 60 seconds, or have given up with an error. The folder holding the app must also be writable without a password. When both hold, the tray stops the server, Velopack swaps the files, and the app restarts on the same port.
- **Never by itself** while a chat tab is connected, or while the user has stopped the server. A stopped server stays stopped, because the restarted app would start it again. In those cases the update waits for the menu item or for Quit.
- **At Quit:** a downloaded update is installed after the app exits, with no restart, if the folder is writable.
- **At most once per version unattended.** If an unattended install fails (the old version comes back and finds the same package), `update-attempted` stops it from trying again by itself. The menu item still offers it.
- **Off** in a dev run (the app was not installed by Velopack) and in a translocated macOS app (run from Downloads or a disk image). Translocation also turns off start at login.

Trust: update packages are not signature-checked by Velopack. Anyone who can add files to a GitHub Release of `Coprimal/LocalChat` can ship code to every installed app, which is the same trust the npm package already places in npm publish rights. That is why the feed must be HTTPS (`LOCALCHAT_UPDATE_SOURCE` refuses `http://`), and why only the protected release workflow publishes releases (see below). Keep write access to the repo, and to its tags, to people you trust.

Names that must never change, or installed apps stop finding updates: packId `LocalChat`, bundle id `dev.coprimal.localchat`, the five channel names, the asset names above, and the sidecar name `localchat-server`. The `vpk` CLI version must equal the `velopack` crate pin in `desktop/Cargo.toml` (`=1.2.161`).

## Build

`scripts/package-app.mjs` does the whole build for the machine it runs on. A channel can only be built on its own OS and architecture. It has three modes:

- **No flag:** build, stage, pack. Used locally.
- **`--stage-only`:** runs `vite build` (the web UI), `build-sea.mjs` (the sidecar) and `cargo build --release` (the tray). Then it lays them out in `dist-app/stage/<channel>/` (`LocalChat.app` on macOS) and stops.
- **`--pack-only`:** runs only `vpk pack` on an existing stage. It needs neither pnpm nor cargo.

The output goes to `dist-app/releases/<channel>/`. `--version X.Y.Z` (or `X.Y.Z-pre`) overrides the `package.json` version, for update tests. Local builds are unsigned, unless you pass `--sign`.

`--sign` (macOS only) signs and notarizes on this Mac, the way the other Coprimal apps ship. It takes the "Developer ID Application" identity from the login keychain and notarizes with the notarytool profile `apple-notary`, or the profile named in `LOCALCHAT_NOTARY_PROFILE`. Use it to get a signed macOS build in a few minutes for VM tests, instead of waiting for CI. Releases still come from CI, which builds all five channels from one tag.

## Release pipeline (GitHub Actions)

Pushing a tag `vX.Y.Z` runs `.github/workflows/publish.yml`:

1. **`verify`** runs the typecheck and tests and checks that the tag is `v` + the `package.json` version. Nothing goes to npm.
2. **`desktop`** calls `.github/workflows/desktop.yml` with `release: true`. It has two jobs:
   - **`build`**, one native runner per channel (`macos-15`, `macos-15-intel`, `windows-latest`, `ubuntu-22.04`, `ubuntu-22.04-arm`).
     - It runs `pnpm install`, the tests and `cargo test`, then checks that the tag equals `v` + the `package.json` version.
     - It runs `package-app.mjs --stage-only` and the sidecar smoke test (`scripts/smoke-sea.mjs`).
     - Windows and Linux then pack (`--pack-only`) and upload `desktop-<channel>`.
     - macOS uploads the staged `LocalChat.app` as `stage-<channel>.tgz`; the tarball keeps the executable bits.
     - This job has **no secrets**.
   - **`sign-macos`** (macOS channels, after `build`) runs on a fresh runner with the `release-signing` environment.
     - It installs no dependencies: no `pnpm install`, no Rust.
     - It downloads the tarball outside the checkout and checks it holds only `<channel>/LocalChat.app`, with no symlinks.
     - It imports the signing keys and runs `package-app.mjs --pack-only`, so only `vpk` runs. Then it uploads `desktop-<channel>`.
3. **`release`** (after both) downloads every `desktop-*` artifact and fails on a duplicate file name. It creates the GitHub Release with the `CHANGELOG.md` section as notes and the desktop files attached, then redeploys coprimal.dev. It is the only job with write access (`contents: write`), and it runs no build code.

Why two macOS jobs: the build job runs third-party code (npm packages, their install scripts, Vite plugins, Rust build scripts and proc macros). If the keys were on that runner, a compromised dependency could copy them. The signing runner never runs that code, so a bad dependency can at worst taint one build, which shows up in review. It cannot steal the Developer ID for good.

A signed dry run without a release: `gh workflow run desktop.yml --ref main -f version=1.1.0-rc.1`. The artifacts are attached to the run. Add `-f channels=win-x64,linux-arm64` to build only some channels. A small `plan` job turns that into the build matrix, and `sign-macos` is skipped when no macOS channel is asked for. A release always builds all five.

Speed: in dry runs the build job caches Cargo (per channel, keyed on the rustc version and `desktop/Cargo.lock`) and the pnpm store. A release uses no cache and builds from scratch, so nothing a dependency left in a cache can reach a published package. The JS typecheck and tests run on `linux-x64` only, since `publish.yml` runs them again before a release. Notarization takes a few minutes, at Apple, wherever it runs.

## macOS signing and notarization

Only macOS is signed. Windows shows a SmartScreen warning ("More info › Run anyway") and Linux needs nothing.

`vpk pack` does the signing when the job exports these variables (vpk reads any option from `VPK_<OPTION>`):

- `VPK_SIGN_APP_IDENTITY`: the "Developer ID Application" identity, read from the imported certificate.
- `VPK_NOTARY_PROFILE`: the notarytool profile name.
- `VPK_KEYCHAIN`: the temporary keychain.

vpk signs the bundle with `--deep`, which also covers the nested `localchat-server`. It uses the hardened runtime and `desktop/macos/LocalChat.entitlements` (`allow-jit` and `allow-unsigned-executable-memory`, which Node's JIT needs), then submits the app to Apple's notary service.

On the runner, the "Import Developer ID certificate and notary key" step does the setup:

1. It creates a throwaway keychain in `$RUNNER_TEMP`, locked with `KEYCHAIN_PASSWORD`.
2. It imports the `.p12` into that keychain, with access for `codesign` only.
3. It stores a notarytool profile named `localchat-notary` from the App Store Connect API key, in the same keychain.
4. It deletes the decoded `.p12` and `.p8` files when the step ends.

The last step of the job deletes the keychain, even when the job fails. Nothing is left on the runner, and runners are thrown away anyway.

### The six secrets

They live in the GitHub environment `release-signing` of `Coprimal/LocalChat`, not in repository secrets.

The environment only allows the branch `main` and tags `v*`. GitHub refuses to start `sign-macos` from any other ref. `publish.yml` passes no secrets to `desktop.yml`; its `sign-macos` job reads them from the environment. `gh secret list -e release-signing -R Coprimal/LocalChat` lists the names and dates, never the values.

| Secret | What it is | Where it comes from |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | The "Developer ID Application: Anh-Thi Dinh (86H6CNLN4C)" certificate with its private key, as base64 of a `.p12` | Keychain Access › My Certificates › right-click the certificate › Export (`.p12`, with a password), then `base64 -i <file>.p12 \| gh secret set APPLE_CERTIFICATE -e release-signing -R Coprimal/LocalChat`. Delete the `.p12` afterwards. |
| `APPLE_CERTIFICATE_PASSWORD` | The password chosen at that export | You choose it. |
| `KEYCHAIN_PASSWORD` | Locks the throwaway keychain on the runner | Random. Can be replaced at any time: `openssl rand -base64 32 \| tr -d '\n' \| gh secret set KEYCHAIN_PASSWORD -e release-signing -R Coprimal/LocalChat`. |
| `APPLE_API_KEY` | The Key ID of an App Store Connect API key (10 characters) | App Store Connect › Users and Access › Integrations › Team Keys. |
| `APPLE_API_ISSUER` | The Issuer ID of the team (a UUID), the same for every key of the team | Same page, at the top. |
| `APPLE_API_KEY_P8` | That key's private key, as base64 of `AuthKey_<KeyID>.p8` | Downloaded once when the key was created (Apple never shows it again); kept in `~/.appstoreconnect/private_keys/`. `base64 -i ~/.appstoreconnect/private_keys/AuthKey_<KeyID>.p8 \| gh secret set APPLE_API_KEY_P8 -e release-signing -R Coprimal/LocalChat`. |

Notarization needs an API key with the Developer role or higher. To see which key LocalChat uses, open Team Keys in App Store Connect and look at "Last Used" after a release. The Key ID is also in the `APPLE_API_KEY` secret, but its value can't be read back from GitHub.

### Why an API key, not the `apple-notary` profile

The other Coprimal apps (Histq, SegDown, CmdTab, EchoDiar, FastMoji, Dblore) sign and notarize on this Mac with the notarytool profile `apple-notary`. It was made with `xcrun notarytool store-credentials apple-notary --apple-id <Apple ID> --team-id 86H6CNLN4C`, so it holds an Apple ID and an app-specific password, and it lives only in this Mac's login keychain.

LocalChat cannot use it:

- It notarizes on GitHub's runners, because Windows and Linux are built there anyway and the whole release runs from one tag.
- Moving `apple-notary` there would mean taking the app-specific password out of the keychain into a secret, and it unlocks more of the Apple ID than notarization.

An App Store Connect API key is what Apple recommends for CI. It can be revoked on its own without touching the Apple ID, and its role can be limited. The `localchat-notary` profile in the workflow is built from that key, on the runner, for one job only.

| | `apple-notary` (other apps) | `localchat-notary` (LocalChat CI) |
| --- | --- | --- |
| Holds | Apple ID + app-specific password | App Store Connect API key (`.p8` + Key ID + Issuer ID) |
| Lives in | This Mac's login keychain, permanently | A throwaway keychain on a GitHub runner, for one job |
| Used by | Local `build-and-notarize.sh` / `ship.sh`, and LocalChat's `package-app.mjs --sign` | `vpk pack` in `sign-macos` |
| Revoke | App-specific passwords at account.apple.com | Revoke the key in App Store Connect › Team Keys |

## Rotating or revoking

- **Developer ID certificate expires or is replaced:** export the new one as above and set `APPLE_CERTIFICATE` and `APPLE_CERTIFICATE_PASSWORD` again. Installed apps should keep updating: Velopack 1.2 does not require the new version to carry the same certificate, and macOS checks each version's own signature. Confirm with a dry run before the next tag.
- **API key leaked or replaced:**
  1. Create a new key (Developer role) in App Store Connect.
  2. Set `APPLE_API_KEY` and `APPLE_API_KEY_P8` again.
  3. Revoke the old key.
  4. `APPLE_API_ISSUER` stays the same.
- **Certificate private key leaked:** revoke the certificate at developer.apple.com (Certificates), make a new one and set the two secrets again. Gatekeeper may refuse apps signed with a revoked certificate, so ship a release signed with the new one soon after.
- **`KEYCHAIN_PASSWORD`:** replace it at any time. It protects nothing outside one job.

## When something fails

- **"A release needs every macOS signing secret":** a secret is missing from the `release-signing` environment, or was added as a repository secret instead. Check `gh secret list -e release-signing -R Coprimal/LocalChat`.
- **`sign-macos` does not start ("not allowed to deploy to release-signing"):** the run is not on `main` or a `v*` tag.
- **"No 'Developer ID Application' identity":** the `.p12` holds another certificate type, such as Apple Development.
- **Notarization fails:** the vpk log prints the notarytool submission id. On a Mac, `xcrun notarytool log <id> --keychain-profile apple-notary` shows Apple's reasons. Submissions belong to the team, so a profile of the same team should be able to read them; otherwise store a profile from the API key.
- **A tag but no GitHub Release:** a desktop job failed. Fix the cause, then re-run the failed jobs of that workflow run. Do not push the tag again.
- **An installed app does not update:** read `localchat-app.log` for `[update]` lines. Check that the release is not a prerelease and that it carries `releases.<channel>.json`. Remember the app never installs by itself while a chat tab is open or the server is stopped.
