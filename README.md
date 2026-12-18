# code-review-bot

A Gemini-powered reviewer for pull requests. It runs as a GitHub Action on the
repositories I actually ship, not on a demo repository.

## The problem it solves

Every PR in my repos goes through CI, CodeQL, gitleaks, OSV and Dependabot. None
of those catch the class of bug that actually cost me money: a charge written
without a ledger entry, a plan lookup that falls back to "free" when the read
fails, a checkout webhook that is not idempotent, a cancellation that races
itself. There is no other reviewer on these repos. This bot is that reviewer.

## What it does

1. On demand (and on `pull_request` in repositories with Actions allowance), it
   reads the changed files of the PR at the head commit.
2. It picks up to 5 files, ranked by risk (billing, auth, webhook, DB first) and
   skips lockfiles, generated code, tests and docs.
3. It sends the **full text** of those files, line-numbered, to Gemini with the
   repository's own `.review/rules.md`, and asks for findings that match a closed
   list of failure types.
4. It keeps a finding only if it survives three deterministic checks: the quoted
   evidence line exists verbatim in the file, the reported line is a line this PR
   adds, and the finding names a failure type plus the strongest argument that it
   might be a false positive.
5. It posts one review with inline comments. If nothing survives, it posts
   nothing at all.

Silence is the default. A reviewer that comments on every PR gets ignored.

## Why an Action and not a GitHub App

An App needs a webhook endpoint, a server and uptime. This runs on GitHub's
runners, uses the token Actions already provides, and costs nothing on public
repositories. The App is only worth building if this ever becomes something other
people install.

## Setup

Repository secrets: `GEMINI_API_KEY`.
Repository variables (optional): `GEMINI_MODEL` (default `gemini-4-hydrogen`),
`MAX_FILES`, `MAX_COMMENTS`.

```yaml
name: ai-review
on:
  pull_request:
    types: [opened, ready_for_review]
  workflow_dispatch:
    inputs:
      pr_number:
        required: true
concurrency:
  group: ai-review-${{ github.event.pull_request.number || inputs.pr_number }}
  cancel-in-progress: true
jobs:
  review:
    if: github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          repository: dahaliztupe-sketch/code-review-bot
          path: bot
      - run: node bot/review.mjs
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          GITHUB_REPOSITORY: ${{ github.repository }}
          PR_NUMBER: ${{ github.event.pull_request.number || inputs.pr_number }}
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GEMINI_MODEL: ${{ vars.GEMINI_MODEL || 'gemini-4-hydrogen' }}
```

On a private repository, keep `workflow_dispatch` only and drop the `pull_request`
trigger: the shared allowance means an automatic review can spend the repo's CI
budget and, once it is gone, the job never starts.

## Rules, not prompts

`.review/rules.md` in each repository is written from that repository's own
incidents. A rule names the failure, the situation it happened in, and the shape
of the bad code. Generic advice ("watch out for races") makes a model invent
races; a rule with a real example makes it find the real one.

## Self test

```
SELFTEST=1 node review.mjs
```

Checks the diff line mapping and the verification gate without any network call.

## What we measured (15–16 December 2026)

Real numbers from running this on the repositories it is meant to review. No
projections.

### Does it post at all?

Two draft pull requests carried deliberate money-path defects. Both were reviewed
and both got inline comments on the right lines, with no false candidates:

| Fixture PR | Model | Posted |
| --- | --- | --- |
| #688 — credit deduction with no ledger entry, plus a failed wallet read falling back to a free balance | gemini-4-hydrogen | 2 inline comments, both real |
| #756 — the same wallet charged twice | gemini-4-hydrogen | 2 inline comments, both real |

**Fixtures are proof that the posting path works. They are not precision
samples** and they are excluded from every number below.

### Real pull requests

| PR | Repo | Model that answered | Files | Findings |
| --- | --- | --- | --- | --- |
| #683 | Kalmeron-Two | gemini-4-hydrogen | 1 | 0 |
| #687 | Kalmeron-Two | gemini-4-hydrogen | 1 | 0 |
| #685 | Kalmeron-Two | gemini-4-hydrogen | 5 | 0 |
| #65 | wanas-store-template | gemini-flash-lite-latest | 1 | 0 |
| #71 | WANASBRAND | gemini-flash-lite-latest | 4 | 0 |

### Read the zeroes correctly

- **Some pull requests are never reviewed at all.** Tests, docs, lockfiles,
  generated files and binaries are excluded by design, so a PR that only touches
  those gets no review and no comment. A zero there is not a review result. Two
  real PRs in this period were exactly that case (#754 a test file, #755 a README).
- **Every other real PR above is a fix commit.** The defect had already been
  repaired before the bot saw the diff, so zero is the correct answer for that
  diff. Correct, and not evidence of recall.
- **gemini-flash-lite-latest returned zero findings on two real pull requests.**
  Recorded because anyone reusing this should know the cheap model is quiet.
- **No precision figure yet.** Precision needs findings from a real pull request,
  and there are none so far. What is proven is the verification gate (a quoted
  line that is not in the file, or a line the PR did not add, is discarded), the
  absence of noise on clean diffs, and that a real finding does reach the PR.

### Recall benchmark: the same 15 fix commits, two prompts

The fix commits above repair real defects. To ask "would this have caught them
when they were written?", each one is replayed backwards: the files are taken at
the fix's parent commit, and the lines the fix removed are shown as lines the pull
request added. The model is given the whole file before the fix, the whole file
after it, the unified diff and the caller files, then asked for findings in the
engine's JSON shape. Nothing is posted.

Two rounds on the same data, same model (Gemini Hydrogen in a browser session),
same files. The only difference is the prompt: the old one (single pass, "returning
[] is the correct answer most of the time") and the new one (detect, then a second
call whose only job is to refute; wider failure types; a finding may sit within 5
lines of the change).

| PR | The defect the fix repaired | Old prompt | New prompt |
| --- | --- | --- | --- |
| 735 | a delegation stream readable by anyone who knows the trace id | `[]` | **2 findings, both on the real defect** (AUTH_BYPASS, critical) |
| 746 | the rate limiter keyed on an address the client supplies | `[]` | **1 finding, the real defect** (TRUSTED_CLIENT_HEADER) |
| 757 | a delegation charged once instead of per agent | `[]` | 1 finding on a different issue (a refund anomaly still settles the turn) |
| 751 | an unbounded action request that answers with the provider's message | `[]` | 1 false positive (`JSON.stringify` cannot throw on `JSON.parse` output) |
| 753, 749, 752, 750, 747, 743, 742, 741, 739, 733 | a provider message reaching the client, unbounded query parameters, a wrong price cap | `[]` | `[]` |
| 744 | a 500 that answers the exception's message | `[]` | `[]` |

On all 15 pull requests: the old prompt found **0**, the new one found **2**
of the real defects, plus one finding on a different real issue and one false
positive. Recall went from 0% to 13% (2 of 15); precision cost one false positive.

The larger finding was in the measurement, not the prompt. Given only the changed
file at its base revision, this bot's own benchmark harness reported `files: 0` on
three pull requests (#743, #735, #733) and recorded them as `findings: []`, which
is indistinguishable from a clean review. Given the whole file and its callers, the
same model on the same pull request (#735) reports the real defect. The zero was a
harness artifact, not model silence. Every run now records `reviewed` versus
`not-reviewed` with the reason, so a failed run can never read as a clean one.

- **Context files are off.** The reviewer can send the modules a changed file
  imports, but the two ways to find them are both closed to an Actions token on
  this repository: the code-search endpoint answers `429`, and `/git/trees` answers
  `404` (the same request succeeds without a token). `FULL_CONTEXT` therefore stays
  off, and the reviewer sends the changed files only.

## Known limits

- **Private repositories have a shared, small Actions budget.** On GitHub Free the
  included compute is about $12/month for private repositories, shared with every
  other workflow in the repo. Running this on a private repository competes with
  its CI, and once the allowance is spent GitHub refuses to start the job at all.
  Public repositories are free and unlimited.
- **This workflow has never posted a review on a private repo with an exhausted
  Actions allowance.** Check the last runs before trusting it.
- **The free Gemini tier is small and busy.** `gemini-4-hydrogen` allows 20 requests
  per day and returns 503 under load. The run cap (`MAX_MODEL_CALLS`) exists so a
  retry storm cannot spend the day's quota on one pull request.
- **It reviews what it can see.** Files are capped, tests and docs are skipped, and
  a defect that only shows across files it did not read will be missed.
- **A skipped review is not a clean review.** The job stays green on purpose so it
  can never block a merge, so the step summary is the only place that says the diff
  was not checked. Read it.
