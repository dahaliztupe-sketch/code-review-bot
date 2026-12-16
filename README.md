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

1. On `pull_request` (opened / ready_for_review) or on demand, it reads the
   changed files of the PR at the head commit.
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

### Recall benchmark: the same fix commits, replayed

The fix commits above repair real defects. To ask "would this have caught them when
they were written?", the benchmark replays each one backwards: the file is fetched
at the fix's parent commit, and the lines the fix removed are presented as lines the
pull request added. Same prompt, same verification gate, nothing posted. Workflow:
`.github/workflows/ai-recall-bench.yml` (`BENCH_PRS` in the engine).

| Outcome | PRs | Result |
| --- | --- | --- |
| Reviewed, valid answer | 10 | 0 findings, 0 dropped: **recall 0/10** |
| No files fetched (`files: 0`) | 3 (#743, #735, #733) | written as `findings: []`, indistinguishable from a clean review |
| Answer was not valid JSON (`parsed: false`) | 1 (#742) | written as `findings: []` |
| Model-call budget reached (24 files) | 1 (#744) | no review |

Zero findings and zero dropped: the model itself returned `[]`. The gate never
discarded a candidate, so this zero belongs to the model, not to the gate.

What those 15 fixes repair: a provider error message reaching the client (#747,
#750, #744, #753), a rate limiter keyed on an address the client supplies (#746),
unbounded numeric query parameters (#739), an action decision returning its reason
instead of a code (#752, #751), one price row overwriting another (#741), a budget
snapshot resolving the wrong cap (#742), a delegation charged once instead of per
agent (#757), a Stripe failure leaking through the portal (#749), an ingest
spending a day of embedding quota before being bounded (#743), a delegation stream
readable by anyone with the id (#735), a PDF checked by its name instead of its
header bytes (#733).

Five of the fifteen runs produced no measurement at all, and three of those are
written down as a clean review. That is a measurement bug, and it is the first
thing to fix before any recall number here is trusted.

## Known limits

- **Private repositories have a shared, small Actions budget.** On GitHub Free the
  included compute is about $12/month for private repositories, shared with every
  other workflow in the repo. Running this on a private repository competes with
  its CI, and once the allowance is spent GitHub refuses to start the job at all.
  Public repositories are free and unlimited.
- **The free Gemini tier is small and busy.** `gemini-4-hydrogen` allows 20 requests
  per day and returns 503 under load. The run cap (`MAX_MODEL_CALLS`) exists so a
  retry storm cannot spend the day's quota on one pull request.
- **It reviews what it can see.** Files are capped, tests and docs are skipped, and
  a defect that only shows across files it did not read will be missed.
- **A skipped review is not a clean review.** The job stays green on purpose so it
  can never block a merge, so the step summary is the only place that says the diff
  was not checked. Read it.
