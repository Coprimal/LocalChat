## Before

This is a **version bump + changelog + tag** operation for LocalChat (one npm package, `package.json`). Run these steps BEFORE the standard cf-ship workflow.

**Args** (optional): `[patch|minor|major]`

How a release works: a `v<version>` tag pushed to `origin` triggers `.github/workflows/publish.yml`, which runs typecheck + tests, checks that the tag equals `v` + `package.json` version, runs `npm publish --provenance` (OIDC trusted publishing, no token) and creates the GitHub Release from the `## v<version>` section of `CHANGELOG.md`.

### Step B1: Get the release context

**Run this ALWAYS, even when the working tree is clean.** A clean tree means the work is committed, not that there is nothing to release.

```bash
bash .coding-friend/skills/cf-ship-custom/scripts/bump-info.sh [level]
```

`State` is one of:

- `bump`: the file version equals the latest tag. Raise it (Step B3).
- `already-bumped`: the file version is ahead of the latest tag. No bump, only the changelog.
- `first-release`: no `v*` tag yet. Ship the file version as is (changelog + tag, no bump).

If the state is `bump` and there are no commits since the tag, there is nothing to release: say so and stop.

### Step B2: First publish guard

If `On npm` says `(not published)`, the npm package does not exist yet, so the workflow's trusted publishing cannot work and a tag would only produce a failed run. Do Steps B4 and B5 (changelog, commit, push) if needed, then **stop without tagging** and print the manual first-publish steps from `CONTRIBUTING.md` ("Releasing", steps 1 to 3):

```
npm login
pnpm build && npm publish --access public
npmjs.com → package → Settings → Trusted Publisher → GitHub Actions:
  Coprimal / LocalChat / publish.yml, then "Require 2FA and disallow tokens"
```

Tell the user to run `/cf-ship` again afterwards. That rerun sees the package on npm and tags the version published by hand (`first-release`, nothing to bump). `publish.yml` sees that version already on npm, skips `npm publish` and only creates the GitHub Release. Never run `npm login` or `npm publish` yourself.

### Step B3: Bump the version (state `bump` only)

If the level is not in the args, decide it from the commits since the tag, without asking:

- **PATCH** (x.y.Z): fixes and improvements to existing behaviour, docs, UI polish. **Default; when in doubt, PATCH.**
- **MINOR** (x.Y.0): new capabilities are the main story (several new features a user can use).
- **MAJOR** (X.0.0): breaking change for users (CLI flags removed or renamed, data format that older versions can't read, Node requirement raised).

```bash
bash .coding-friend/skills/cf-ship-custom/scripts/bump.sh <new_version>
```

### Step B4: Update CHANGELOG.md

Add a section at the top, right under `# Changelog`: `## v{version} ({today})`, date from `date +%Y-%m-%d`. Skip it when bump-info says the entry is already present (dedupe; only add what is missing).

- One short line per user-visible change, **net vs the previous release** (compare the last tag with HEAD): a thing added then removed within the version is not listed; a thing added then changed is listed once in its final form.
- Leave out internal-only commits (refactors, tests, CI, dev tooling) unless users notice them.
- Backticks for commands, flags and file names (`npx @coprimal/localchat`, `--port`, `~/.localchat`).
- Commit links: `([#abc1234](https://github.com/Coprimal/LocalChat/commit/abc1234))`.
- Never use guillemets « »; use straight double quotes.

### Step B5: Ship (verify, commit, push)

Proceed with the **standard cf-ship workflow**, with these specifics:

- **Verify** (all must pass before committing):

  ```bash
  pnpm typecheck && pnpm test && pnpm build && pnpm check:package
  ```

- **Commit:** stage only the release files by explicit path (`git add -- package.json CHANGELOG.md`), never `git add -A` / `git add .`. Message: `chore(release): v{version}`, one line, no body, no co-author line. Other uncommitted changes in the tree are not part of the release: leave them untouched and list them in the summary.
- **Branch:** on `main`, commit and push directly (no new branch, no PR). On another branch, push and stop: tags come only from `main` (Step B6 guard).
- **Push:** `origin` is `https://github.com/Coprimal/LocalChat.git`. Git has no stored HTTPS credentials here, so let `gh` (its active account) answer:

  ```bash
  git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin main
  ```

### Step B6: Tag and push the tag

**Guard: tag only `origin/main`'s HEAD.** Stop (report, do not tag) if any check fails:

```bash
git branch --show-current          # must be: main
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch origin main --quiet
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" && echo OK
test "v$(node -p "require('./package.json').version")" = "v{version}" && echo OK
```

Then:

```bash
git tag v{version}
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin v{version}
```

Verify the release started (a push that prints success is not proof):

```bash
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' ls-remote --tags origin | grep -F "refs/tags/v{version}"
gh run list --repo Coprimal/LocalChat --workflow=publish.yml --limit 3
```

If the tag is missing or no `publish.yml` run appeared, report it; do not re-push silently.

Then wait for that run and check that its last step started the coprimal.dev deploy (the tool's card there shows the latest release):

```bash
gh run watch <run id> --repo Coprimal/LocalChat --exit-status
gh run list --repo Coprimal/coprimal.dev --workflow=pages.yml --event workflow_dispatch --limit 1
```

If the run failed, or no coprimal.dev run started after it, report it (an empty `GH_TOKEN` in step "Redeploy coprimal.dev" means the org secret `COPRIMAL_SITE_DEPLOY_TOKEN` is missing).

### Step B7: Print the summary

```
Released LocalChat v{version}
  package.json  → {version}  (bumped from {old} | already bumped | first release)
  CHANGELOG.md  → ## v{version} ({date})
  commit        → chore(release): v{version}  ({hash}, pushed to main)
  tag           → v{version} pushed → publish.yml: npm publish --provenance + GitHub Release + coprimal.dev redeploy
  Not released  → {uncommitted files left untouched, or "none"}

Check: https://github.com/Coprimal/LocalChat/actions
Then:  npm view @coprimal/localchat version --prefer-online   ·   npx -y --prefer-online @coprimal/localchat@latest --help
```

`--prefer-online` matters right after a release: npm learns the new `latest` from the registry but reads the full package metadata from its local cache (`~/.npm/_cacache`), which still lists only the previous versions, and fails with `ETARGET` "No matching version found". Once the cache is refreshed the plain command works again.

**NO CONFIRMATIONS:** do not ask about the bump level, the commit, the push or the tag. Decide and run. The one stop is Step B2 (first publish is manual).

## Rules

- Tags on `origin` are the source of truth (bump-info.sh fetches them first).
- Never bump when the file version is already ahead of the latest tag, or for the first release.
- One version file only: root `package.json`. Do not touch `pnpm-lock.yaml` for a bump.
- Never force-create or move a tag. If `v{version}` already exists, stop and report.
- Push tags one at a time by name; never `git push --tags` or `git push origin main --tags`.
- Never run `npm publish`, `npm login` or `npm version`; publishing belongs to `publish.yml` (and the user's manual first publish).
- Commits: author must be `Thi <me@dinhanhthi.com>` (the repo's local `user.email`). Check `git config user.email` before committing; if it is not `me@dinhanhthi.com`, stop and report.

## After

**NO CONFIRMATIONS:** do not ask for confirmation at any step, except the first-publish stop in Step B2.
