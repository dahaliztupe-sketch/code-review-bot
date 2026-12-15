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
