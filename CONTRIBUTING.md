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

`pnpm check:package` checks what `npm publish` would upload (run `pnpm build` first).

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

## Releasing

Pushing a tag `vX.Y.Z` runs `.github/workflows/publish.yml`: it publishes to npm with OIDC trusted publishing (no npm token stored anywhere) and `--provenance`, then creates the GitHub Release from `CHANGELOG.md`. npm only lets you add a trusted publisher to a package that already exists, so the first version goes out by hand.

1. **Log in:** `npm login`, then `npm whoami`.
2. **First publish (once):** `pnpm install && npm publish --access public`. `prepublishOnly` builds and runs `scripts/check-package.mjs` first. The package is `@coprimal/localchat` (npm refuses `localchat` as too similar to `local-chat`), so it needs the npm org `coprimal`. With a passkey instead of an OTP, publish from a real terminal with npm 11 or later (`npx -y npm@11 publish --access public`): it prints a browser link and waits, while npm 10 only fails with `EOTP`.
3. **Trusted publisher (once):** npmjs.com → package `@coprimal/localchat` → Settings → Trusted Publisher → GitHub Actions: Organization or user `Coprimal`, Repository `LocalChat`, Workflow filename `publish.yml`, Environment empty → Save. Then, on the same page, Publishing access → "Require two-factor authentication and disallow tokens".
4. **Every next release:** bump `version` in `package.json`, add a `## vX.Y.Z (YYYY-MM-DD)` section at the top of `CHANGELOG.md`, commit (`chore(release): vX.Y.Z`), then `git tag vX.Y.Z && git push origin main vX.Y.Z`. The workflow fails if the tag is not `v` + the `package.json` version. With Claude Code and Coding Friend, `/cf-ship [patch|minor|major]` does this step for you (`.coding-friend/skills/cf-ship-custom/`).
5. **Check:** `npm view @coprimal/localchat version` shows the new version, `npx @coprimal/localchat@latest --help` works, and the npm page shows the provenance badge.

The npm trusted publisher must keep pointing to `Coprimal/LocalChat` and `publish.yml`. If the repo or the workflow file is renamed, update it on npmjs.com, or `npm publish --provenance` fails.
