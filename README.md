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

| PR | Repo | Model that answered | Files | Findings |
| --- | --- | --- | --- | --- |
| #683 | Kalmeron-Two | gemini-4-hydrogen | 1 | 0 |
| #687 | Kalmeron-Two | gemini-4-hydrogen | 1 | 0 |
| #685 | Kalmeron-Two | gemini-4-hydrogen | 5 | 0 |
| #65 | wanas-store-template | gemini-flash-lite-latest | 1 | 0 |
| #71 | WANASBRAND | gemini-flash-lite-latest | 4 | 0 |
| #688 (fixture, planted bugs) | Kalmeron-Two | gemini-4-hydrogen | 1 | 2, both real |

What this says, plainly:

- **The mechanism works.** On a draft pull request carrying two deliberate money-path
  defects (a credit deduction with no ledger entry, and a failed wallet read that
  falls back to a free balance), it posted both as inline comments on the right
  lines, typed against the repository's own rules, with zero false candidates.
- **It found nothing on six real pull requests.** Every one of those was a *fix*
  commit: the defect had already been repaired before the bot saw the diff. That is
  the correct answer for those diffs, and it is also not evidence of recall.
- **gemini-flash-lite-latest returned zero findings on two real pull requests.**
  Recorded because anyone reusing this should know the cheap model is quiet.
- **No precision figure yet.** Precision needs findings, and there are none from a
  real pull request so far. What is proven is the verification gate (a quoted line
  that is not in the file, or a line the PR did not add, is discarded) and the
  absence of noise on clean diffs.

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
