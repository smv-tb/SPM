# Contributing

Thanks for your interest in Smartvie PM. By contributing you agree that your work is released under the project's licence, the [AGPL-3.0](LICENSE).

## Setup

You need Node.js 22+, Yarn 4 (via Corepack) and PostgreSQL. See the README's *Getting started*.

## Before opening a pull request

```bash
yarn verify      # tsc, lint, unit tests
yarn test:db     # database rules and ledger services on a throwaway PostgreSQL (needs initdb/psql on PATH)
```

CI runs on pull requests only (`.github/workflows/ci.yml`): `check` (tsc, lint, unit tests, dependency audit), `db` (`yarn test:db`), `image` (builds the production image and scans it with Trivy; accept a finding only in `.trivyignore`, with a reason) and `secrets` (gitleaks). Draft pull requests are skipped. CI does not run the browser tests, so run those yourself before merging. `yarn hooks:install` makes `git push` run `yarn verify` first (skip once with `--no-verify`). Run `yarn test:db` whenever you touch a migration or anything under `src/lib/accounting/`. `yarn test:coverage` reports coverage for `src/lib` and `src/hermes`, and fails below the floor in `vitest.config.ts`; raise the floor as it improves.

Set `E2E_STRICT=1` when running `yarn test:e2e` to make missing credentials fail instead of skipping.

## Ground rules

- **Money is integer pence.** Use the helpers in `src/lib/money.ts`; never do float arithmetic on ledger amounts.
- **The ledger has one writer.** Only `src/lib/accounting/posting.ts` writes journals, and posted entries are immutable. Corrections are reversals.
- **Every API route authenticates and authorises.** A route test fails if one does not.
- **Schema changes go in migrations**, never in application code.
- **No private data.** Do not commit real names, emails, hosts, credentials or company details; use `example.com` and placeholders in docs, fixtures and tests.
- Keep changes focused, and add or update tests for behaviour you change.

## Reporting bugs and vulnerabilities

Bugs: open an issue with steps to reproduce. Security problems: follow [`SECURITY.md`](SECURITY.md) instead.

## Releasing

1. On the release branch, add an entry at the top of `RELEASES` in `src/lib/releases.ts` (plain-language highlights) and set the same version in `package.json` (a unit test requires the two to agree). Preview the GitHub notes with `yarn tsx scripts/release-notes.ts x.y.z`.
2. Once the pull request is merged, `yarn release x.y.z` on an up-to-date `main` tags `vx.y.z` (it bumps `package.json` and commits first if the branch didn't).
3. `git push origin main vx.y.z`. The tag runs `.github/workflows/release.yml`, which publishes the GitHub Release with those notes and the migrations added since the previous tag.
4. Take a backup, then deploy with `./deploy.sh`, which builds the image from source on the server.
   Run `./deploy.sh --dry-run` first to see which files it would copy and delete.

Signed-in users see a "What's new" notice once after the upgrade, and a "Refresh to update" prompt on pages left open across it.
