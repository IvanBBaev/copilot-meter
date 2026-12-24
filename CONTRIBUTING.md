# Contributing

Thanks for helping. Bug reports, fixes and small focused features are welcome. For anything large,
open an issue first so we can agree on the approach.

Security problems: please do not open a public issue; see [SECURITY.md](SECURITY.md).

## Setup

You need macOS, Windows or Linux and Node.js 22.13 or later (on the 23 line, 23.4 or later), for
`node:sqlite`. The automated tests run on all three systems, but by hand the project has been used only on
macOS, so results from Windows and Linux are especially welcome.

There is nothing to install for the tests: the project has no runtime dependencies and no build
step. `npm ci` installs the type-check tooling. Every npm script works without bash; `npm run check`
leaves the shell scripts out where there is none.

```bash
git clone https://github.com/IvanBBaev/copilot-meter.git
cd copilot-meter
npm test                           # node:test suite (test/*.test.js)
npm run check                      # syntax checks of every JS file and shell script
npm run typecheck                  # JSDoc type check (after npm ci)
```

Try your changes locally:

```bash
npm run package -- --install       # build a local .vsix into dist/ and install it into VS Code
npm run install-hook               # install the Copilot CLI hook from this checkout
```

`npm run package` runs `scripts/package.js`. `npm run install-hook` installs into your real
`~/.copilot`, or into `$COPILOT_HOME` when it is set.

## Style

- Everything in the repository is written in English: code, comments, docs, commit messages.
- Plain JavaScript (CommonJS) with `// @ts-check` and JSDoc types. No TypeScript build, no bundler.
- **No runtime dependencies.** SQLite is read through `node:sqlite` (read-only for the Copilot
  store); the bash hook uses `/usr/bin/sqlite3 -safe -readonly`. System dialogs and notifications
  use what each platform ships: `osascript` on macOS, PowerShell on Windows, `zenity` / `kdialog` /
  `notify-send` on Linux.
- The hook has two implementations that must behave the same: `hook/token-alert.js` (Node.js) and
  `hook/token-alert.sh` (bash), which on macOS and Linux starts the Node.js hook and stands in for
  it when its runtime is gone or fails. `test/hook.test.js` runs every case against both. On Windows
  `hook/token-alert.cmd` starts the Node.js hook.
- When you change the hook, raise `HOOK_VERSION` in both implementations (a test checks that they
  match). Users are then told to update their installed copy.
- The hook must never fail a `preToolUse` call by accident (a hook that exits non-zero denies the
  call) and must validate every value it reads from files or the payload. Tests run it only in a
  scratch `COPILOT_HOME` with stubbed dialog programs (`test/hook-helpers.js`); never test it against
  your real `~/.copilot`.
- Settings are defined once in `settings.js`. After changing one, run `npm run sync-settings` to
  regenerate the `contributes.configuration` block in `package.json`, and update the settings table
  in `README.md`.
- The lamp icon font is built with `python3 scripts/build-icons.py` (needs `fontTools`).
- `.gitattributes` keeps every text file LF on every platform, and `*.cmd` CRLF.
- Add or update tests for behaviour you change, and add a line under **Unreleased** in
  `CHANGELOG.md` for anything a user would notice.

## Pull requests

- One topic per pull request; describe what changes for the user and how you tested it.
- `npm test`, `npm run check` and `npm run typecheck` must pass.
- Do not include personal data (prompts, paths, session ids) in test fixtures or screenshots.

## Licence of contributions

Copilot Meter is licensed under **GPL-3.0-only**. By submitting a contribution you agree that it
is licensed under GPL-3.0-only as well, and that you have the right to submit it.

A [Developer Certificate of Origin](https://developercertificate.org/) sign-off is recommended:
commit with `git commit -s`, which adds a `Signed-off-by:` line with your name and e-mail.

## Releases (maintainer)

Bump `version` in `package.json`, move the **Unreleased** entries in `CHANGELOG.md` under the new
version, merge to `main` and push a `vX.Y.Z` tag. The release workflow, its one-time setup and how
to re-run or dry-run it are described in [RELEASING.md](RELEASING.md). Never move a tag that has
been pushed; release a new patch version instead.
