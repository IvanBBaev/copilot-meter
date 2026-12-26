# Releasing

How a version of Copilot Meter gets to the VS Code Marketplace, Open VSX, npm and GitHub Releases.
Everything runs in [`.github/workflows/release.yml`](.github/workflows/release.yml); this file covers the
one-time setup, the release procedure, re-runs and dry runs.

This file lives at the repository root on purpose: `docs/` is deployed as the GitHub Pages site, and a
Markdown file there would be rendered as a public page of the landing site.

## How the workflow is built

| Job | Runs on | Permissions | Secret | What it does |
|---|---|---|---|---|
| `test` | macOS, Windows, Ubuntu | `contents: read` | none | `npm run check`, `npm test` on each platform |
| `build` | Ubuntu | `contents: read` | none | checks tag = `package.json` version and tag commit on `origin/main`, `npm run check`, packages the universal VSIX and the npm tarball, writes `SHA256SUMS`, uploads the `release-dist` artifact |
| `attest` | Ubuntu | `id-token`, `attestations: write` | none | signed SLSA build provenance for every file in `SHA256SUMS` |
| `marketplace` | Ubuntu, env `release` | `id-token: write` | `VSCE_PAT` (optional fallback) | `vsce publish --oidc --skip-duplicate` |
| `open-vsx` | Ubuntu, env `release` | `id-token: write` | `OVSX_PAT` (first publish only) | `ovsx publish --skip-duplicate`, trusted publishing when no token is set |
| `npm` | Ubuntu, env `release` | `id-token: write` | `NPM_TOKEN` (first publish only) | `npm publish` of the built tarball through trusted publishing (provenance is automatic); skipped when the version is already on npm |
| `github-release` | Ubuntu, env `release` | `contents: write` | none (`GITHUB_TOKEN`) | creates the release for the tag, or replaces the assets of an existing one |

- The four publish jobs run only on a tag and never on a dry run. Each waits for approval in the
  `release` environment, downloads the same `release-dist` artifact, checks `SHA256SUMS` and publishes
  those exact bytes. They are independent: a failure in one does not stop the others.
- No job checks out the repository except `test` and `build`, and neither of those holds a secret, a
  write permission or OIDC.
- Every action is pinned to a full commit SHA, and `@vscode/vsce` (4.1.1), `ovsx` (1.5.0) and `npm`
  (11.21.3) are pinned to exact versions installed with `--ignore-scripts`. Their transitive dependencies
  are not locked; a `tools/` folder with a committed lockfile would close that gap.
- Every publish step is idempotent: `--skip-duplicate` on the Marketplace and Open VSX, an `npm view`
  check on npm, `gh release view` then `upload --clobber` on GitHub.
- Runs for the same ref are serialised (`concurrency: release-<ref>`).

## Authentication (verified 2026-12-22)

| Registry | Method used | Why |
|---|---|---|
| VS Code Marketplace | Trusted publishing (OIDC), `vsce publish --oidc` | Global Azure DevOps PATs are retired on 2027-01-27; Marketplace trusted publishing for GitHub Actions exists since 2026-10-28 and needs `@vscode/vsce` >= 4.0.0 |
| Open VSX | Access token for the first version, then trusted publishing | Open VSX trusted publishing rejects registrations for extensions that do not exist yet |
| npm | Trusted publishing (OIDC) | Classic and automation tokens were revoked on 2025-12-09; granular write tokens expire after at most 90 days; trusted publishing needs npm >= 11.5.1 and Node >= 22.14.0 |

Sources:
[VS Code: Publishing Extensions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension),
[Trusted Publishing for the Visual Studio Marketplace (2026-10-28)](https://developer.microsoft.com/blog/trusted-publishing-visual-studio-marketplace/),
[Open VSX wiki: Trusted Publishing](https://github.com/eclipse/openvsx/wiki/Trusted-Publishing),
[Open VSX wiki: Publishing Extensions](https://github.com/eclipse/openvsx/wiki/Publishing-Extensions),
[npm Docs: Trusted publishing](https://docs.npmjs.com/trusted-publishers),
[npm classic tokens revoked (2025-11-05)](https://github.blog/changelog/2025-11-05-npm-classic-tokens-revoked-session-based-auth-and-cli-token-management-now-available/),
[Multiple trusted publishing configurations for npm (2026-09-03)](https://github.blog/changelog/2026-09-03-multiple-trusted-publishing-configurations-for-npm/),
[npm staged publishing supports creating new packages (2026-10-02)](https://github.blog/changelog/2026-10-02-npm-staged-publishing-now-supports-creating-new-packages/).

## One-time setup

### 1. GitHub: environment `release`

Settings -> Environments -> New environment -> `release`:

- **Required reviewers:** add yourself. Leave **Prevent self-review** off, otherwise a sole maintainer
  cannot approve their own release.
- **Deployment branches and tags:** "Selected branches and tags" -> add a **tag** rule `v*`. A run on a
  branch (a dry run) then cannot reach the environment or its secrets at all.
- **Environment secrets** (only these, only here, never as repository secrets):
  - `OVSX_PAT`: an Open VSX access token (open-vsx.org -> Settings -> Access Tokens), only until the first
    version is on Open VSX (step 4).
  - `VSCE_PAT`: do **not** create it unless Marketplace trusted publishing fails (step 3). It must be an
    Azure DevOps PAT with organisation "All accessible organizations" and scope Marketplace -> Manage, and
    that kind of PAT stops working on 2027-01-27.
- Delete any repository-level `VSCE_PAT` or `OVSX_PAT` secret left from the old workflow, and `NPM_TOKEN` once
  the first version is on npm (step 5)
  (Settings -> Secrets and variables -> Actions).

### 2. GitHub: rulesets

Settings -> Rules -> Rulesets:

- **Tags `v*`** (new tag ruleset, enforcement Active, target pattern `v*`): restrict creations, restrict
  updates, restrict deletions, block force pushes; bypass list: Repository admin. A release tag can then
  only be created by you and can never be moved or deleted (v0.4.0 was re-tagged four times).
- **Branch `main`** (new branch ruleset, target the default branch): restrict deletions, block force pushes,
  require a pull request before merging (0 approvals is fine for a single maintainer), and require the
  status checks of the CI workflow (`.github/workflows/ci.yml`). The workflow refuses to publish a tag whose
  commit is not on `origin/main`, so this is what makes "on main" mean "reviewed".

### 3. Visual Studio Marketplace: trusted publishing

[Publisher management](https://marketplace.visualstudio.com/manage) -> publisher `ivanbbaev` ->
Trusted Publishing -> Create:

| Field | Value |
|---|---|
| Policy name | `copilot-meter release` |
| Repository owner | `IvanBBaev` |
| Repository | `copilot-meter` |
| Workflow filename | `release.yml` |
| Environment | `release` |

The policy belongs to the publisher. The documentation does not say whether it also works for the very
first publish of an extension that does not exist yet. If the first `marketplace` job fails with an
authentication error, upload the VSIX file from the run's `release-dist` artifact by hand
(publisher management -> New extension -> Visual Studio Code), then re-run the job: `--skip-duplicate`
turns it green, and later releases go through OIDC. Use `VSCE_PAT` only as a last resort before
2027-01-27.

### 4. Open VSX: first version with a token, then trusted publishing

Prerequisites (already met for `ivanbbaev`): the namespace exists and the Eclipse Publisher Agreement is
signed.

1. First release: `OVSX_PAT` is set in the `release` environment; the `open-vsx` job publishes with it.
2. After that version is live: open-vsx.org -> Settings -> Trusted Publishers -> namespace `ivanbbaev` ->
   GitHub Actions, with owner `IvanBBaev`, repository `copilot-meter`, workflow `release.yml`,
   environment `release`.
3. Delete the `OVSX_PAT` environment secret and the token on open-vsx.org. When no token is set, the job
   runs `ovsx publish --trusted-publishing`. The extension must always keep at least one active version
   on Open VSX, or the token exchange fails.

### 5. npm: first version with a token or by hand, then trusted publishing

With an `NPM_TOKEN` secret (a granular token that may publish new packages and bypasses 2FA) the `npm` job
publishes the first version; delete the secret and the token afterwards and go on with point 3. Without it:

A trusted publisher can only be configured on a package that exists, so the very first version of
`copilot-meter` is published once from your machine, with the exact tarball the workflow built:

1. Run a dry run on `main` (see below), download its `release-dist` artifact and check it:
   `sha256sum --check SHA256SUMS` (`shasum -a 256 -c SHA256SUMS` on macOS).
2. Publish it after `npm login` (2FA): `npm publish copilot-meter-X.Y.Z.tgz --access public`. Push the tag
   for that version as usual; the `npm` job then sees the version on npm and skips.
3. **On the day of the next release, right before you approve its jobs**, add the trusted publisher on
   npmjs.com -> `copilot-meter` -> Settings -> Trusted publishing -> GitHub Actions: organization or user
   `IvanBBaev`, repository `copilot-meter`, workflow filename `release.yml`, environment `release`, and
   enable **direct publishing** for that configuration (configurations only allow `npm stage publish` by
   default; the workflow runs `npm publish`). A new configuration expires if it has no successful publish
   within 2 days, which is why it is created on release day and not earlier.
4. After that first trusted publish: Settings -> Publishing access -> "Require two-factor authentication
   and disallow tokens".

If you would rather have npm wait for a second, 2FA-backed approval, keep the configuration staging-only
and change the workflow's `npm publish` to `npm stage publish`; each version must then be approved on
npmjs.com or with `npm stage approve`, and the `npm view` skip check only sees approved versions.

### 6. Old tags

`v0.4.0` and `v0.5.0` stay GitHub-only. Their runs use the old workflow file stored at those tags, so do
not re-run them. The first registry release is a new version.

## Release procedure

1. On a branch: bump `version` in `package.json`, move the **Unreleased** entries in `CHANGELOG.md` under
   the new version with its date, update the compare links at the end of that file, open a pull request
   and merge it into `main`.
2. Run a dry run on `main` (below) and look at the VSIX file. This is optional later, but do it before the
   first release for Windows and Linux: `test` must pass on all three platforms. The texts say that by
   hand only macOS has been used so far (README, CHANGELOG, CONTRIBUTING, `docs/index.html`); update them only for
   what you have run.
3. Tag the merge commit on `main` and push the tag:

   ```bash
   git switch main && git pull --ff-only
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

4. Actions -> Release -> the run for the tag: `test`, `build` and `attest` run on their own, then the four
   publish jobs wait. Click **Review deployments**, tick `release` and approve; one approval covers all
   four jobs.
5. Check the results: the Marketplace item page, `npx ovsx get ivanbbaev.copilot-meter --metadata`,
   `npm view copilot-meter version`, the GitHub release with its VSIX file, the npm tarball and
   `SHA256SUMS`.

Users can verify a downloaded file with `sha256sum --check SHA256SUMS` and
`gh attestation verify <file> --repo IvanBBaev/copilot-meter`.

## Re-running after a failure

- **Preferred:** open the failed run and use **Re-run failed jobs**. It reuses the artifact the original
  `build` produced, so every registry gets the same bytes. Approve the environment again.
- Jobs that already succeeded are safe to run again: the Marketplace and Open VSX skip versions they have,
  the `npm` job skips a version that is on npm, and `github-release` replaces the assets of an existing
  release.
- If the run is too old to re-run (artifacts are kept 30 days): Actions -> Release -> Run workflow, choose
  the **tag** `vX.Y.Z` in "Use workflow from", untick **dry_run**. This rebuilds from the tag; registries
  that already have the version skip it, and the GitHub release assets are replaced by the new build.
- Never move or re-create a tag to fix a release; bump the version instead.

## Dry run

Actions -> Release -> Run workflow, pick a branch (normally `main`) or a tag, leave **dry_run** ticked.
`test` and `build` run, the `release-dist` artifact (VSIX file, npm tarball, `SHA256SUMS`) is uploaded,
and nothing is attested or published. For a VSIX on your own machine use `npm run package`
(`scripts/package.js`). On a branch, a version that has no tag yet and a commit that is not
on `main` are reported as warnings instead of errors, so a feature branch can be dry-run too. A run that is
not a dry run fails unless it was started from a tag.
