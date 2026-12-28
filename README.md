# VeriMailX Email Verification — GitHub Action

Verify a list of email addresses with [VeriMailX](https://www.verimailx.com) from a
workflow, write the per-address results to a CSV, and optionally fail the build
when the list contains addresses that will bounce.

- Uses the bulk endpoint's **fast mode**: up to 100 addresses are verified and
  answered in a single request (usually a few seconds). Longer lists go in
  chunks of 100, four at a time; a chunk that takes longer than the 30-second
  server wait falls back to polling its job, so big or slow lists still finish.
- **Masks the API key** with `core.setSecret` before anything else runs, so it can
  never surface in a log line.
- Writes a **job summary table** to `$GITHUB_STEP_SUMMARY`.
- Treats `unresolved` as "retry later", never as a failure.

## Quick start

```yaml
- uses: verimailx-official/verify-emails-action@v1
  with:
    api-key: ${{ secrets.VERIMAILX_API_KEY }}
    emails: |
      ada@example.com
      alan@example.com
```

Create a key at <https://www.verimailx.com/dashboard/api-keys> (keys start with
`vk_`) and store it as an **encrypted repository or organization secret**. Never
put it in the workflow file.

## Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `api-key` | **yes** | — | VeriMailX API key (`vk_…`). Pass from a secret. |
| `emails` | one of | `''` | Newline-separated addresses. Blank lines and `#` comments are ignored. |
| `file` | one of | `''` | Path to a `.csv` or `.txt` file in the workspace. |
| `column` | no | auto | For a CSV, the header name or zero-based index of the email column. Auto-detects the first header matching `/e-?mail/i`, else column 0. |
| `fail-on` | no | `invalid` | `invalid`, `invalid,risky`, or `none`. Any comma-separated subset of `valid`/`invalid`/`risky`/`unresolved` works. |
| `timeout-minutes` | no | `30` | How long to wait for the job. Clamped to 1–360. |
| `output-file` | no | `verimailx-results.csv` | Where to write the results CSV. Empty string = do not write one. |
| `poll-interval-seconds` | no | `10` | Seconds between status polls. Clamped to 5–120. |

`emails` and `file` are mutually exclusive; exactly one is required.

## Outputs

| Output | Description |
|---|---|
| `job-id` | The VeriMailX bulk job id; a comma-separated list when the input had more than 100 addresses (one job per chunk). |
| `results-path` | Path of the written CSV, or empty. |
| `total` | Addresses submitted. |
| `valid` / `invalid` / `risky` / `unresolved` | Per-verdict counts. |
| `failed-count` | How many addresses matched `fail-on`. |

## What the verdicts mean

| Verdict | Meaning | Should it fail a build? |
|---|---|---|
| `valid` | The mailbox exists and accepts mail. | No |
| `invalid` | The mailbox or domain does not exist. Sending will bounce. | Yes — this is the default |
| `risky` | Deliverable but uncertain: a catch-all domain, a role address such as `info@`, or a disposable provider. | Your call — add it with `fail-on: invalid,risky` |
| `unresolved` | The receiving server gave no definite answer (timeout or temporary throttling). | **No.** Retry later. It is not a deliverability verdict. |

Catch-all domains are **scored, not confirmed**: the receiving server accepts
every address, so a `valid` on such a domain is an evidence-based judgement
rather than a guarantee. No email-verification service, VeriMailX included, can
promise 100% accuracy.

A clean run therefore still warrants a look at the `unresolved` count before you
treat the list as fully checked.

## Use cases

### 1. Verify a signup or contact list committed to the repo

```yaml
name: Verify contact list
on:
  pull_request:
    paths: ['data/contacts.csv']

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: verimailx-official/verify-emails-action@v1
        with:
          api-key: ${{ secrets.VERIMAILX_API_KEY }}
          file: data/contacts.csv
          column: email
          fail-on: invalid
```

### 2. Gate a PR that changes a mailing list

Fails the PR only if the **newly added** addresses are undeliverable, so an old
entry that has since gone stale does not block unrelated work.

```yaml
name: Verify new mailing-list entries
on:
  pull_request:
    paths: ['mailing-list.txt']

jobs:
  verify-added:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0

      - name: Collect addresses added in this PR
        id: added
        run: |
          git diff "origin/${{ github.base_ref }}"...HEAD -- mailing-list.txt \
            | grep -E '^\+[^+]' | sed 's/^+//' > added.txt || true
          echo "count=$(wc -l < added.txt | tr -d ' ')" >> "$GITHUB_OUTPUT"

      - uses: verimailx-official/verify-emails-action@v1
        if: steps.added.outputs.count != '0'
        with:
          api-key: ${{ secrets.VERIMAILX_API_KEY }}
          file: added.txt
          fail-on: invalid,risky
```

### 3. Nightly list hygiene

Reports rather than fails, uploads the CSV, and opens an issue when the share of
undeliverable addresses crosses a threshold.

```yaml
name: Nightly list hygiene
on:
  schedule: [{cron: '17 3 * * *'}]
  workflow_dispatch:

permissions:
  contents: read
  issues: write

jobs:
  hygiene:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5

      - id: verify
        uses: verimailx-official/verify-emails-action@v1
        with:
          api-key: ${{ secrets.VERIMAILX_API_KEY }}
          file: data/subscribers.csv
          fail-on: none              # report only; never break the schedule
          timeout-minutes: 120
          output-file: reports/verimailx-${{ github.run_id }}.csv

      - uses: actions/upload-artifact@v4
        with:
          name: verimailx-results
          path: reports/

      - name: Open an issue when hygiene degrades
        if: fromJSON(steps.verify.outputs.invalid) > 50
        uses: actions/github-script@v7
        with:
          script: |
            await github.rest.issues.create({
              owner: context.repo.owner,
              repo: context.repo.repo,
              title: `List hygiene: ${{ steps.verify.outputs.invalid }} undeliverable addresses`,
              body: [
                '`${{ steps.verify.outputs.invalid }}` of `${{ steps.verify.outputs.total }}` addresses are undeliverable.',
                '`${{ steps.verify.outputs.risky }}` risky, `${{ steps.verify.outputs.unresolved }}` unresolved (retry those).',
                'Job `${{ steps.verify.outputs.job-id }}`. Results are attached to the workflow run.'
              ].join('\n\n')
            })
```

Ready-to-copy versions of all three are in [`examples/`](examples/).

## Limits and costs

- **1 credit per address.** The whole list is charged at submission; credits for
  a job that fails server-side are refunded automatically.
- **Addresses per request:** the action sends at most 100 per request (one job
  per chunk), so the free plan's 100-per-request limit no longer caps the list
  size; credits and daily limits still apply.
- Duplicates are removed case-insensitively before submission, so a list with
  repeats is not charged twice.
- Lines that are not email addresses are skipped with a warning rather than
  submitted, so a stray header row does not burn credit.
- The results `download_url` is signed and **valid for one hour**. If the action
  times out, the job keeps running server-side; the results stay in the VeriMailX
  dashboard.

## Security

- The key is passed only in the `X-API-Key` request header — never in a URL, a
  log line, or an error message. `test/client.test.js` and `test/run.test.js`
  assert this, including a test that scans every log line, output, summary and
  request URL for the key.
- The signed CSV download URL carries its own authentication, so the API key is
  deliberately **not** attached to it.
- `file` and `output-file` are resolved inside `GITHUB_WORKSPACE`; a path that
  escapes it is refused.
- `dist/` is a committed build artifact, as GitHub Actions requires. Rebuild it
  with `npm run build` and commit the result in the same PR as any `src/` change.

## Development

```bash
npm install
npm test          # node:test, HTTP fully mocked — no network, no credits
npm run build     # bundles src/ into dist/index.js with @vercel/ncc
npm run all       # test + build
```

The action is an ES module because `@actions/core` v3 is ESM-only. `npm run build`
runs `scripts/fix-esm-bundle.mjs` afterwards, which injects a `createRequire`
shim — ncc's ESM output still contains a few literal `require()` calls that would
otherwise throw `ReferenceError: require is not defined in ES module scope` at
startup. Re-check that shim whenever ncc or `@actions/core` is upgraded.

All I/O is injected into `run()` (`src/run.js`), so the tests exercise the real
control flow — key check, submit, poll, download, count, fail — against a stub
`fetch` and an in-memory filesystem.

### Test results

```
$ npm test
ℹ tests 62
ℹ pass 62
ℹ fail 0

$ npm run build
ncc: Compiling file index.js into ESM
495kB  dist/index.js
fix-esm-bundle: shim injected
```

The bundled `dist/index.js` was additionally smoke-tested against a local mock of
the VeriMailX API with real `INPUT_*`, `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY`
wiring: `::add-mask::` is emitted first, all eight outputs are written, the CSV
lands in the workspace, the summary table renders, the step exits 1 when
`fail-on` matches and 0 when it does not, and a bad key fails before any address
is submitted.

## Publishing to GitHub Marketplace

GitHub's requirements, and where each is satisfied:

| Requirement | Status |
|---|---|
| **One action per repository**, with `action.yml` at the repository root | The dedicated repository is `verimailx-official/verify-emails-action`; `action.yml` is at its root. The Marketplace will not accept an action nested in a subdirectory. |
| `action.yml` has `name`, `description`, `author`, `branding.icon`, `branding.color` | `icon: mail`, `color: blue` — both from the allowed Feather/colour sets |
| Unique `name` across the Marketplace | `VeriMailX Email Verification` — check availability at publish time |
| `README.md` describing inputs, outputs and usage | This file |
| A **release with a tag** (`v1.0.0`) | See below |
| `dist/` committed | Yes — `npm run build` output is checked in |
| Two-factor authentication on the publishing account | Account setting |
| Accept the GitHub Marketplace Developer Agreement | Shown during the publish flow |

### Steps

1. Use `verimailx-official/verify-emails-action` as the Action repository and keep
   these package files at its root. The repository must be public for Marketplace
   publication; make that change only for the owner-approved launch.
2. `npm install && npm run all`, then commit **including `dist/`**.
3. `LICENSE` is included with the MIT terms declared in `package.json`.
4. Tag and release:
   ```bash
   git tag -a v1.0.0 -m "VeriMailX Email Verification v1.0.0"
   git tag v1 v1.0.0
   git push origin v1.0.0 v1
   ```
5. Create the GitHub Release for `v1.0.0`. On the release page, tick
   **"Publish this Action to the GitHub Marketplace"**, accept the developer
   agreement, and pick the categories (**Utilities**, **Code quality**).
6. Verify the listing renders the branding icon and the README.

Keep the `v1` tag current for backwards-compatible releases so `@v1` consumers
get fixes. Follow the repository's release and tag settings when updating it,
especially if immutable releases are enabled. Cut `v2` only for a breaking
change.

### Suggested listing copy

> **VeriMailX Email Verification** — Check whether the addresses in your repo can
> actually receive mail. Verifies syntax, DNS, MX and the receiving mail server,
> flags catch-all, role and disposable mailboxes, writes a results CSV and a job
> summary, and can fail the build on undeliverable addresses. No mail is ever
> sent. Bring your own VeriMailX API key.

## Test plan

Run before every release.

**Automated** — `npm test` (62 tests, no network):

| Area | Covered |
|---|---|
| CSV parsing | quoted fields, embedded commas and newlines, doubled quotes, CRLF, trailing row with no newline, header detection, explicit column by name and index, out-of-range and unknown column |
| Input parsing | all three `fail-on` settings plus subsets, case and spacing, `none`+other rejected, `vk_` prefix enforced without echoing the key, numeric clamping, address screening, case-insensitive dedupe |
| Client | fast mode: `wait` sent (capped at 30) only for ≤100 addresses, 200 returns the finished job; key in header and never in the URL, non-billable `GET /account` check, 401 mapping, 400 with plan `limit`, 402/429/500 messages, job-id URL encoding, signed-URL download without the key, expired link, network error |
| End to end | fast mode in one call (no polling, no CSV fetch without `output-file`), 250 addresses in 3 chunks with one chunk falling back to polling and a merged CSV, happy path with polling, all `fail-on` modes, `unresolved` warning, CSV input with dedupe, malformed-line warning, both/neither input errors, workspace escape, invalid key spends no credits, failed job, timeout, CSV-download fallback to the job summary, **key-leak scan across every log, output, URL and summary** |

**Live testing requires owner approval.** Keep the approved total at three
addresses across all live test runs. The API key check uses `GET /account` and
does not spend credits. Each submitted address uses one credit.

Use one controlled address for the Action smoke test and retain the remaining
two credits for owner-approved reviewer verification. Do not use a list larger
than the remaining approved credit count. A misspelled key can be checked
without consuming credits because the action fails during `GET /account`.

## Support

- Issues with this action: the repository's issue tracker.
- API or account questions: <support@verimailx.com>
- API reference: <https://www.verimailx.com/documentation>
