# Contributing

Thanks for helping. Bug reports, fixes and small focused features are welcome. For anything large,
open an issue first so we can agree on the approach.

Security problems: please do not open a public issue; see [SECURITY.md](SECURITY.md).

## Setup

You need macOS, Node.js 18 or later, and the system `/usr/bin/sqlite3`. There is nothing to install:
the project has no runtime dependencies and no build step.

```bash
git clone https://github.com/IvanBBaev/copilot-meter.git
cd copilot-meter
npm test                           # node:test suite (test/*.test.js)
npm run check                      # syntax checks of the JS files and the hook script
```

Try your changes locally:

```bash
bash scripts/package.sh --install  # build a local .vsix into dist/ and install it into VS Code
npm run install-hook               # install the Copilot CLI hook from this checkout
```

## Style

- Everything in the repository is written in English: code, comments, docs, commit messages.
- Plain JavaScript (CommonJS) with `// @ts-check` and JSDoc types. No TypeScript build, no bundler.
- **No runtime dependencies.** SQLite is read through the system `sqlite3`; notifications go through
  `osascript`.
- The hook (`hook/token-alert.sh`) is bash for the macOS system bash. It must never fail a
  `preToolUse` call by accident (a failing hook denies the call) and must validate every value it
  reads from files or the environment.
- Settings are defined once in `settings.js`. After changing one, run `npm run sync-settings` to
  regenerate the `contributes.configuration` block in `package.json`, and update the settings table
  in `README.md`.
- The lamp icon font is built with `python3 scripts/build-icons.py` (needs `fontTools`).
- Add or update tests for behaviour you change, and add a line under **Unreleased** in
  `CHANGELOG.md` for anything a user would notice.

## Pull requests

- One topic per pull request; describe what changes for the user and how you tested it.
- `npm test` and `npm run check` must pass.
- Do not include personal data (prompts, paths, session ids) in test fixtures or screenshots.

## Licence of contributions

Copilot Spend Guard is licensed under **GPL-3.0-only**. By submitting a contribution you agree that it
is licensed under GPL-3.0-only as well, and that you have the right to submit it.

A [Developer Certificate of Origin](https://developercertificate.org/) sign-off is recommended:
commit with `git commit -s`, which adds a `Signed-off-by:` line with your name and e-mail.

## Releases (maintainer)

Bump `version` in `package.json`, move the **Unreleased** entries in `CHANGELOG.md` under the new
version, merge to `main` and push a `vX.Y.Z` tag. The release workflow, its one-time setup and how
to re-run or dry-run it are described in [RELEASING.md](RELEASING.md). Never move a tag that has
been pushed; release a new patch version instead.
