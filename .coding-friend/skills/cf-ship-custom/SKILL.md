## Before

This is a **version bump + changelog + tag** operation for LocalChat (one version, in `package.json`). Run these steps BEFORE the standard cf-ship workflow.

**Args** (optional): `[patch|minor|major]`

How a release works: the release is built on this Mac, not on CI. After the release commit is on `origin/main`, `scripts/release/release.sh build` builds the desktop app for all five channels from HEAD (macOS here, signed and notarized; Linux in Docker; Windows in the Windows build VM through VMPal), and `scripts/release/release.sh publish` checks the packages, pushes the tag `v<version>` and creates the GitHub Release from the `## v<version>` section of `CHANGELOG.md`, with the desktop packages attached. A pushed tag starts no workflow. Nothing is published to npm.

### Step B1: Get the release context

**Run this ALWAYS, even when the working tree is clean.** A clean tree means the work is committed, not that there is nothing to release.

```bash
bash .coding-friend/skills/cf-ship-custom/scripts/bump-info.sh [level]
```

`State` is one of:

- `bump`: the file version equals the latest tag. Raise it (Step B2).
- `already-bumped`: the file version is ahead of the latest tag. No bump, only the changelog.
- `first-release`: no `v*` tag yet. Ship the file version as is (changelog + tag, no bump).

If the state is `bump` and there are no commits since the tag, there is nothing to release: say so and stop.

### Step B2: Bump the version (state `bump` only)

If the level is not in the args, decide it from the commits since the tag, without asking:

- **PATCH** (x.y.Z): fixes and improvements to existing behaviour, docs, UI polish. **Default; when in doubt, PATCH.**
- **MINOR** (x.Y.0): new capabilities are the main story (several new features a user can use).
- **MAJOR** (X.0.0): breaking change for users (data format that older versions can't read, a platform or OS version dropped).

```bash
bash .coding-friend/skills/cf-ship-custom/scripts/bump.sh <new_version>
```

### Step B3: Update CHANGELOG.md

Add a section at the top, right under `# Changelog`: `## v{version} ({today})`, date from `date +%Y-%m-%d`. Skip it when bump-info says the entry is already present (dedupe; only add what is missing).

- One short line per user-visible change, **net vs the previous release** (compare the last tag with HEAD): a thing added then removed within the version is not listed; a thing added then changed is listed once in its final form.
- Leave out internal-only commits (refactors, tests, CI, dev tooling) unless users notice them.
- Backticks for commands, flags and file names (`~/.localchat`, file names).
- Commit links: `([#abc1234](https://github.com/Coprimal/LocalChat/commit/abc1234))`.
- Never use guillemets « »; use straight double quotes.

### Step B4: Ship (verify, commit, push)

Proceed with the **standard cf-ship workflow**, with these specifics:

- **Verify** (all must pass before committing):

  ```bash
  pnpm typecheck && pnpm test
  ```

- **Commit:** stage only the release files by explicit path (`git add -- package.json CHANGELOG.md`), never `git add -A` / `git add .`. Message: `chore(release): v{version}`, one line, no body, no co-author line. Other uncommitted changes in the tree are not part of the release: leave them untouched and list them in the summary.
- **Branch:** on `main`, commit and push directly (no new branch, no PR). On another branch, push and stop: tags come only from `main` (Step B5 guard).
- **Push:** `origin` is `https://github.com/Coprimal/LocalChat.git`. Git has no stored HTTPS credentials here, so let `gh` (its active account) answer:

  ```bash
  git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin main
  ```

### Step B5: Build, tag and publish

**Guard: release only `origin/main`'s HEAD.** Stop (report, do not release) if any check fails:

```bash
git branch --show-current          # must be: main
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch origin main --quiet
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" && echo OK
test "v$(node -p "require('./package.json').version")" = "v{version}" && echo OK
```

Then build every channel. It takes a while (Linux x64 builds emulated); run it in the background and wait for it. `LOCALCHAT_WINDOWS_VM` is the VMPal name of the Windows VM (from the global VM list); the script starts the VM if it is off and shuts it down again afterwards. Docker must be running.

```bash
LOCALCHAT_WINDOWS_VM=<Windows VM name> scripts/release/release.sh build
```

If a channel fails, fix the cause, commit and push it, and run `scripts/release/release.sh build <channel>` for that channel; `publish` refuses channels built from another commit, so rebuild all of them after a new commit.

Then publish (it checks the files, the binaries' architectures and the macOS signature, notarization and Gatekeeper first, then pushes the tag and creates the release as a draft before publishing it):

```bash
scripts/release/release.sh publish
```

Publishing fires `.github/workflows/notify-site.yml`, which redeploys coprimal.dev (the tool's card there shows the latest release). Check that it started:

```bash
gh run list --repo Coprimal/LocalChat --workflow=notify-site.yml --limit 1
```

If `publish` stopped halfway (for example an upload failed), run it again: it keeps the pushed tag, uploads into the draft and publishes it. Never delete or move the tag.

Then clean the Windows VM (the VM's disk file does not shrink): start it if the build shut it down (`vmpal start <name> --wait --background`), run the command below and report the disk use it prints, then shut the VM down again if you started it.

```bash
LOCALCHAT_WINDOWS_VM=<Windows VM name> scripts/release/release.sh clean-windows
```

Last, delete this Mac's orphan builds, so old versions don't pile up. Only after the release is published (the script refuses otherwise): it keeps `dist-app/release/v{version}/` and deletes the rest of `dist-app/` (older versions, work copies, local `package:app` and update-test builds, the staged app, the SEA), sweeps the Mac's Cargo builds on the SSD (`cargo sweep --time 0`: debug, test, release, x86_64) and deletes `~/LocalChatQA/feed`. It keeps the installed app and its update cache, `dist/`, Docker images, the Docker channels' Cargo caches and the x64 Node. Report what it printed.

```bash
scripts/release/release.sh clean-local
```

### Step B6: Print the summary

```
Released LocalChat v{version}
  package.json  → {version}  (bumped from {old} | already bumped | first release)
  CHANGELOG.md  → ## v{version} ({date})
  commit        → chore(release): v{version}  ({hash}, pushed to main)
  release       → v{version}: 5 channels built locally, tag pushed, GitHub Release published ({url})
  coprimal.dev  → notify-site.yml run {started | missing}
  Windows VM    → build output deleted, disk {before} GB → {after} GB
  This Mac      → orphan builds deleted: dist-app {before} MB → {after} MB, Cargo {swept size}
  Not released  → {uncommitted files left untouched, or "none"}

Check: gh release view v{version} --repo Coprimal/LocalChat --json assets -q '.assets[].name'
```

**NO CONFIRMATIONS:** do not ask about the bump level, the commit, the push or the tag. Decide and run.

## Rules

- Tags on `origin` are the source of truth (bump-info.sh fetches them first).
- Never bump when the file version is already ahead of the latest tag, or for the first release.
- One version file only: root `package.json`. Do not touch `pnpm-lock.yaml` for a bump.
- Never force-create or move a tag. If `v{version}` already exists, stop and report.
- Tags are pushed only by `release.sh publish`; never `git push --tags` or `git push origin main --tags`.
- Never run `npm publish`, `npm login` or `npm version`: nothing is published to npm.
- Commits: author must be `Thi <me@dinhanhthi.com>` (the repo's local `user.email`). Check `git config user.email` before committing; if it is not `me@dinhanhthi.com`, stop and report.

## After

**NO CONFIRMATIONS:** do not ask for confirmation at any step.
