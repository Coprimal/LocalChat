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

Dev mode keeps its data in `.localchat-dev/` (delete it to start fresh) and announces `localchat-dev.local`, so it never touches `~/.localchat`. Other devices on the network open `http://localchat-dev.local:5173` or `http://<your IP>:5173` (the terminal prints them).

`pnpm check:package` checks what `npm publish` would upload (run `pnpm build` first).

## Releasing

Pushing a tag `vX.Y.Z` runs `.github/workflows/publish.yml`: it publishes to npm with OIDC trusted publishing (no npm token stored anywhere) and `--provenance`, then creates the GitHub Release from `CHANGELOG.md`. npm only lets you add a trusted publisher to a package that already exists, so the first version goes out by hand.

1. **Log in:** `npm login`, then `npm whoami`.
2. **First publish (once):** `pnpm install && npm publish --access public`. `prepublishOnly` builds and runs `scripts/check-package.mjs` first. The package is `@coprimal/localchat` (npm refuses `localchat` as too similar to `local-chat`), so it needs the npm org `coprimal`. With a passkey instead of an OTP, publish from a real terminal with npm 11 or later (`npx -y npm@11 publish --access public`): it prints a browser link and waits, while npm 10 only fails with `EOTP`.
3. **Trusted publisher (once):** npmjs.com → package `@coprimal/localchat` → Settings → Trusted Publisher → GitHub Actions: Organization or user `Coprimal`, Repository `LocalChat`, Workflow filename `publish.yml`, Environment empty → Save. Then, on the same page, Publishing access → "Require two-factor authentication and disallow tokens".
4. **Every next release:** bump `version` in `package.json`, add a `## vX.Y.Z (YYYY-MM-DD)` section at the top of `CHANGELOG.md`, commit (`chore(release): vX.Y.Z`), then `git tag vX.Y.Z && git push origin main vX.Y.Z`. The workflow fails if the tag is not `v` + the `package.json` version. With Claude Code and Coding Friend, `/cf-ship [patch|minor|major]` does this step for you (`.coding-friend/skills/cf-ship-custom/`).
5. **Check:** `npm view @coprimal/localchat version` shows the new version, `npx @coprimal/localchat@latest --help` works, and the npm page shows the provenance badge.

The npm trusted publisher must keep pointing to `Coprimal/LocalChat` and `publish.yml`. If the repo or the workflow file is renamed, update it on npmjs.com, or `npm publish --provenance` fails.
