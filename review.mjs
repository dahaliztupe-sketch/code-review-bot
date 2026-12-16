#!/usr/bin/env node
// AI PR reviewer: reads the changed files of a pull request, asks Gemini for
// defects, keeps only findings it can verify against the code, posts one review.
// No dependencies. Node 22+.
//
// Design notes (why it looks like this):
// - Full changed files are sent, not just hunks: billing/auth bugs live in the
//   control flow around the change, not in the changed line.
// - One model, one batched request per PR. Fewer calls, no routing, no RPM spikes.
// - A finding is kept only if its evidence line exists verbatim in the file, its
//   line is an added line inside the diff, and it names a failure type from a
//   closed list. The model's own confidence score is advisory only.
// - Silence is the default: no findings -> no comment.
//
// Env:
//   GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER   provided by Actions
//   GEMINI_API_KEY                               repo secret
//   GEMINI_MODEL        default gemini-4-hydrogen (override with a repo variable)
//   MAX_FILES           default 5
//   MAX_COMMENTS        default 5
//   DRY_RUN=1           build the prompt and print it, call nothing
//   SELFTEST=1          run the local checks and exit

const env = process.env;
const API = 'https://api.github.com';
// The list from the env comes first; these are appended as a last resort and were
// read from the key's own ListModels output, not from memory. Unknown ids just 404
// and the next one is tried.
const ENV_MODELS = (env.GEMINI_MODELS || env.GEMINI_MODEL || '').split(',').map((m) => m.trim()).filter(Boolean);
const FALLBACK_MODELS = ['gemini-4-hydrogen', 'gemini-flash-lite-latest', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'];
const MODELS = [...new Set([...ENV_MODELS, ...FALLBACK_MODELS])];
const MAX_MODEL_CALLS = Number(env.MAX_MODEL_CALLS || 8);
let modelCalls = 0;
let MODEL = MODELS[0];
const MAX_FILES = Number(env.MAX_FILES || 5);
const MAX_COMMENTS = Number(env.MAX_COMMENTS || 5);
const MAX_FILE_CHARS = Number(env.MAX_FILE_CHARS || 45000);
const MAX_PROMPT_CHARS = Number(env.MAX_PROMPT_CHARS || 140000);
const DRY_RUN = env.DRY_RUN === '1';

const FAILURE_TYPES = [
  'MISSING_LEDGER_ENTRY',
  'NO_IDEMPOTENCY',
  'AUTH_BYPASS',
  'RACE_CONDITION',
  'SILENT_FALLBACK',
  'MONEY_PATH_BUG',
  'DATA_LOSS',
  'SECRET_EXPOSURE',
  'OTHER_LOGIC',
];

const SKIP = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb)$/,
  /\.(min\.js|min\.css|map|snap|lock|svg|png|jpe?g|gif|webp|ico|pdf|woff2?|ttf)$/i,
  /(^|\/)(dist|build|\.next|out|coverage|node_modules|public)\//,
  /(^|\/)(docs?|__tests__|tests?|e2e)\//,
  /\.(test|spec|stories)\.[tj]sx?$/,
  /\.(md|mdx|json|ya?ml|toml)$/,
];

const HOT = [
  [/billing|credit|wallet|ledger|refund|charge|payment|invoice|price|plan|subscription|coupon/i, 100],
  [/auth|session|permission|role|admin|middleware|token/i, 80],
  [/webhook|checkout|cron|server-action/i, 60],
  [/firestore|prisma|migration|schema|database|route\.[tj]s$/i, 40],
];

const rank = (f) => Math.max(0, ...HOT.filter(([re]) => re.test(f.filename)).map(([, w]) => w));

// New-side line numbers that the GitHub review API accepts inline comments on:
// added lines ('+') and, optionally, context lines. We keep added lines only.
export function addedLines(patch) {
  const added = new Set();
  let newLine = 0;
  for (const raw of String(patch || '').split('\n')) {
    const h = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { newLine = Number(h[1]); continue; }
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    if (raw.startsWith('+')) { added.add(newLine); newLine++; }
    else if (raw.startsWith('-')) { /* old side */ }
    else if (raw.startsWith('\\')) { /* no newline marker */ }
    else { newLine++; }
  }
  return added;
}


// Old-side line numbers of the lines a patch removes. In a fix commit those are
// the buggy lines, so reviewing the pre-fix file with this set as "added" asks
// the same question the reviewer would have asked when the bug was introduced.
export function removedLines(patch) {
  const removed = new Set();
  let oldLine = 0;
  for (const raw of String(patch || '').split('\n')) {
    const h = raw.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
    if (h) { oldLine = Number(h[1]); continue; }
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    if (raw.startsWith('-')) { removed.add(oldLine); oldLine++; }
    else if (raw.startsWith('+')) { /* new side */ }
    else if (raw.startsWith('\\')) { /* marker */ }
    else { oldLine++; }
  }
  return removed;
}

export function numbered(content) {
  return String(content).split('\n').map((l, i) => `${i + 1}\t${l}`).join('\n');
}

function buildPrompt(files, meta) {
  const parts = files.map((f) => `\n=== FILE ${f.filename} (${f.status}, +${f.additions}/-${f.deletions}) ===\n${f.text}\n`);
  let body = parts.join('');
  if (body.length > MAX_PROMPT_CHARS) body = body.slice(0, MAX_PROMPT_CHARS) + '\n[truncated]';
  return `You are a senior engineer reviewing a pull request in ${meta.repo}. The owner has no other reviewer: CI, CodeQL, gitleaks and Dependabot already run on every PR. Your job is the class of defect those tools cannot see: logic that loses money or data, missing ledger/idempotency records, auth that can be bypassed, silent fallbacks that turn a failure into a wrong success, races.

Repository rules (written from real incidents; a finding that matches one is high value):
${meta.rules || '(none yet)'}

Pull request: ${meta.title}
${meta.body ? 'Description: ' + String(meta.body).slice(0, 700) : ''}

Changed files follow. Each line is "<line number><TAB><code>". Use those numbers exactly.

${body}

Return ONLY a JSON array (no prose, no markdown fence). Each item:
{
 "file": "<path exactly as in === FILE ... ===>",
 "line": <line number from the listing>,
 "severity": "critical" | "warning",
 "failure_type": one of ${JSON.stringify(FAILURE_TYPES)},
 "title": "<one short line>",
 "body": "<2-3 sentences: what breaks, and in which situation>",
 "evidence": "<the exact code text of one line, copied character for character from the listing, without the line number>",
 "why_not_false_positive": "<the strongest argument that this is NOT a bug, and why it does not apply here>",
 "confidence": <1-5>,
 "suggestion": "<optional short fix, or empty string>"
}

Hard rules:
- Report only defects introduced or exposed by this pull request. Not style, naming, formatting, missing tests, missing docs, "consider", or anything a linter or CodeQL would flag.
- "line" must be a line this pull request adds. If the defect is elsewhere, do not report it.
- "evidence" is checked by a script against the file text; if it does not match exactly, the finding is discarded.
- If the defect is only possible because of something you cannot see in these files, do not report it.
- Most pull requests have no defect of this class. Returning [] is the correct answer most of the time.`;
}

async function gh(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'code-review-bot',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub ${init.method || 'GET'} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

export function parseFindings(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a === -1 || b < a) return { ok: false, items: [], reason: 'no-array' };
  const slice = s.slice(a, b + 1);
  try { return { ok: true, items: JSON.parse(slice), reason: null }; }
  catch (e) {
    try { return { ok: true, items: JSON.parse(slice.replace(/,\s*([\]}])/g, '$1')), reason: 'repaired' }; }
    catch { return { ok: false, items: [], reason: 'bad-json' }; }
  }
}

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Deterministic gate. Nothing here trusts the model's own score.
export function verify(items, files) {
  const byPath = new Map(files.map((f) => [f.filename, f]));
  const kept = [];
  const dropped = [];
  for (const it of Array.isArray(items) ? items : []) {
    const f = byPath.get(String(it.file || '').trim());
    const line = Number(it.line);
    const ev = norm(it.evidence);
    const why = !f ? 'file-not-changed'
      : !f.added.has(line) ? 'line-not-added'
      : !ev ? 'no-evidence'
      : !norm(f.content).includes(ev) ? 'evidence-not-in-file'
      : !FAILURE_TYPES.includes(String(it.failure_type)) ? 'failure-type'
      : !norm(it.why_not_false_positive) ? 'no-counter-argument'
      : !['critical', 'warning'].includes(String(it.severity)) ? 'severity'
      : !(Number(it.confidence) >= 3) ? 'confidence'
      : !it.title || !it.body ? 'empty' : null;
    if (why) { dropped.push({ why, title: it.title }); continue; }
    kept.push({
      file: f.filename,
      line,
      severity: String(it.severity),
      failure_type: String(it.failure_type),
      title: String(it.title).slice(0, 120),
      body: String(it.body).slice(0, 1200),
      evidence: String(it.evidence).trim().slice(0, 200),
      suggestion: String(it.suggestion || '').slice(0, 600),
      confidence: Number(it.confidence),
    });
  }
  const seen = new Set();
  const out = kept
    .sort((x, y) => (x.severity === y.severity ? y.confidence - x.confidence : x.severity === 'critical' ? -1 : 1))
    .filter((k) => { const key = `${k.file}:${k.line}`; if (seen.has(key)) return false; seen.add(key); return true; });
  return { kept: out, dropped };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callModel(model, text) {
  const payload = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text }] }],
    generationConfig: { temperature: 0.15, maxOutputTokens: 4096, responseMimeType: 'application/json' },
  });
  // 503 = overloaded, 429 = quota/rate. Worth one more try; a quota error is not
  // worth four. A hung request must not stall the job.
  const delays = [5000, 15000];
  let last = '';
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    // A hard ceiling on requests per run: the free tier is small and a retry storm
    // spends the whole day's quota in one PR.
    if (modelCalls >= MAX_MODEL_CALLS) throw new Error(`${model} -> skipped: attempt budget (${MAX_MODEL_CALLS}) reached`);
    modelCalls++;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 90000);
    let res;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: payload,
        signal: ctl.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      last = `request failed: ${String(e.message || e).slice(0, 120)}`;
      if (attempt === delays.length) break;
      console.log(`${model}: request error on attempt ${attempt + 1}; retrying`);
      await sleep(delays[attempt]);
      continue;
    }
    clearTimeout(timer);
    const body = await res.text();
    if (res.ok) {
      const j = JSON.parse(body);
      return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    }
    last = `${res.status} ${body.slice(0, 160)}`;
    const retryable = res.status === 503 || res.status === 500 || res.status === 429;
    if (!retryable) break;
    if (res.status === 429 && attempt >= 1) break;
    if (attempt === delays.length) break;
    console.log(`${model}: ${res.status} on attempt ${attempt + 1}; retrying in ${delays[attempt] / 1000}s`);
    await sleep(delays[attempt]);
  }
  throw new Error(`${model} -> ${last}`);
}

// Try each configured model in order and keep the first answer. The model that
// answered is logged and named in the review, so a silent switch is impossible.
async function gemini(text) {
  const errors = [];
  for (const model of MODELS) {
    try {
      const out = await callModel(model, text);
      MODEL = model;
      if (errors.length) console.log(`used ${model} after ${errors.length} failed model(s)`);
      return out;
    } catch (e) {
      errors.push(String(e.message).slice(0, 200));
      console.log(`model failed: ${String(e.message).slice(0, 200)}`);
    }
  }
  // Nothing answered. Ask the API which models this key can actually use, so the
  // log says what to set instead of leaving a guess.
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=50', {
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY },
    });
    const j = await r.json();
    const names = (j.models || []).map((m) => String(m.name || '').replace('models/', '')).filter(Boolean);
    console.log(`available models for this key: ${names.join(', ') || '(none listed)'}`);
  } catch (e) {
    console.log(`could not list models: ${String(e.message).slice(0, 120)}`);
  }
  throw new Error(errors.join(' | '));
}

function reviewBody(kept, meta, stats) {
  const head = `### AI review · ${MODEL}`;
  if (!kept.length) {
    return `${head}\nNo verified finding in this diff (${stats.files} files reviewed, ${stats.dropped} candidate(s) discarded).`;
  }
  const lines = kept.map((k) => `- **${k.severity}** \`${k.file}:${k.line}\` · ${k.failure_type} — ${k.title}`);
  return `${head}\n${kept.length} verified finding(s). ${stats.dropped} candidate(s) discarded by verification (evidence not in file, line not added, no counter-argument).\n\n${lines.join('\n')}\n\n_Rules: ${meta.rulesPath || 'none'}. Verification is literal: the quoted evidence must exist in the file and the line must be added by this PR._`;
}


async function bench() {
  const repo = env.GITHUB_REPOSITORY;
  const prs = (env.BENCH_PRS || '').split(',').map((x) => Number(x.trim())).filter(Boolean);
  const out = [];
  for (const pr of prs) {
    let pull, changed;
    try {
      pull = await gh(`/repos/${repo}/pulls/${pr}`);
      changed = await gh(`/repos/${repo}/pulls/${pr}/files?per_page=100`);
    } catch (e) {
      out.push({ pr, error: String(e.message).slice(0, 120) });
      continue;
    }
    const base = pull.base.sha;
    const files = [];
    for (const f of changed) {
      if (!f.patch || !f.filename || SKIP.some((re) => re.test(f.filename))) continue;
      const removed = removedLines(f.patch);
      if (!removed.size) continue;
      try {
        const c = await gh(`/repos/${repo}/contents/${encodeURI(f.filename)}?ref=${base}`);
        const content = Buffer.from(c.content, 'base64').toString('utf8').slice(0, MAX_FILE_CHARS);
        files.push({ filename: f.filename, status: 'modified', additions: removed.size, deletions: 0, content, added: removed, text: numbered(content) });
      } catch { /* file gone at base */ }
    }
    if (!files.length) { out.push({ pr, title: pull.title, files: 0, findings: [] }); continue; }
    let rules = '';
    try {
      const r = await gh(`/repos/${repo}/contents/.review/rules.md?ref=${base}`);
      rules = Buffer.from(r.content, 'base64').toString('utf8').slice(0, 6000);
    } catch { rules = ''; }
    const meta = { repo, title: pull.title, body: '', rules, rulesPath: rules ? '.review/rules.md' : null };
    const text = buildPrompt(files, meta);
    let raw;
    try { raw = await gemini(text); } catch (e) {
      out.push({ pr, title: pull.title, files: files.length, error: String(e.message).slice(0, 200) });
      break; // quota or outage: stop the whole benchmark rather than burn the day
    }
    const parsed = parseFindings(raw);
    const v = verify(parsed.items, files);
    out.push({
      pr,
      title: pull.title,
      fix_files: changed.length,
      reviewed: files.map((f) => f.filename),
      model: MODEL,
      findings: v.kept.map((k) => ({ file: k.file, line: k.line, type: k.failure_type, title: k.title })),
      dropped: v.dropped.length,
      parsed: parsed.ok,
    });
  }
  const summary = JSON.stringify(out, null, 2);
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) {
    const fs = await import('node:fs');
    const total = out.reduce((n, o) => n + (o.findings ? o.findings.length : 0), 0);
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Recall benchmark\nPRs: ${out.length}, findings: ${total}\n\n\`\`\`json\n${summary.slice(0, 60000)}\n\`\`\`\n`);
  }
}

async function main() {
  if (env.BENCH_PRS) return bench();
  if (env.SELFTEST === '1') {
    const patch = '@@ -1,3 +1,4 @@\n ctx\n-old\n+new one\n+new two\n ctx2';
    const added = [...addedLines(patch)].sort((a, b) => a - b);
    const files = [{ filename: 'a.ts', content: 'x\nnew one\nnew two\ny', added: new Set(added) }];
    const good = { file: 'a.ts', line: 3, severity: 'critical', failure_type: 'MONEY_PATH_BUG', title: 't', body: 'b', evidence: 'new two', why_not_false_positive: 'w', confidence: 4 };
    const badEv = { ...good, evidence: 'not there' };
    const badLine = { ...good, line: 1 };
    const v = verify([good, badEv, badLine], files);
    const out = { added, kept: v.kept.length, dropped: v.dropped.map((d) => d.why), ok: JSON.stringify(added) === '[2,3]' && v.kept.length === 1 };
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exit(1);
    return;
  }

  const repo = env.GITHUB_REPOSITORY;
  const pr = env.PR_NUMBER;
  if (!repo || !pr) throw new Error('GITHUB_REPOSITORY and PR_NUMBER are required');

  const pull = await gh(`/repos/${repo}/pulls/${pr}`);
  const changed = await gh(`/repos/${repo}/pulls/${pr}/files?per_page=100`);

  let rules = '';
  try {
    const r = await gh(`/repos/${repo}/contents/.review/rules.md?ref=${pull.head.sha}`);
    rules = Buffer.from(r.content, 'base64').toString('utf8').slice(0, 6000);
  } catch { rules = ''; }

  const candidates = changed
    .filter((f) => f.patch && f.additions > 0 && !SKIP.some((re) => re.test(f.filename)))
    .sort((a, b) => rank(b) - rank(a) || b.additions - a.additions)
    .slice(0, MAX_FILES);

  const files = [];
  for (const f of candidates) {
    try {
      const c = await gh(`/repos/${repo}/contents/${encodeURI(f.filename)}?ref=${pull.head.sha}`);
      const content = Buffer.from(c.content, 'base64').toString('utf8').slice(0, MAX_FILE_CHARS);
      files.push({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, content, added: addedLines(f.patch), text: numbered(content) });
    } catch (e) {
      console.log(`skip ${f.filename}: ${String(e.message).slice(0, 120)}`);
    }
  }

  if (!files.length) { console.log('no reviewable code files in this diff'); return; }

  const meta = { repo, title: pull.title, body: pull.body || '', rules, rulesPath: rules ? '.review/rules.md' : null };
  const text = buildPrompt(files, meta);
  console.log(`files: ${files.map((f) => f.filename).join(', ')} | prompt chars: ${text.length} | model: ${MODEL}`);

  if (DRY_RUN) { console.log(text.slice(0, 3000)); return; }

  let raw;
  try { raw = await gemini(text); }
  catch (e) {
    // A review that could not run is not a defect in the pull request. The job
    // must stay green so a red check never blocks a merge; the log and the step
    // summary say plainly that this PR was not reviewed and why.
    const why = String(e.message).slice(0, 250);
    console.log(`review skipped: the model call failed (${why})`);
    console.log('::warning title=AI review skipped::The model call failed, so this pull request was NOT reviewed. Nothing about the diff was checked. See the log for the model errors.');
    if (env.GITHUB_STEP_SUMMARY) {
      const fs = await import('node:fs');
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### AI review skipped\nThe model call failed, so this pull request was **not** reviewed.\n\n\`${why}\`\n`);
    }
    return;
  }

  const parsed = parseFindings(raw);
  if (!parsed.ok) console.log(`unparsable output: ${parsed.reason}`);
  const { kept, dropped } = verify(parsed.items, files);
  const final = kept.slice(0, MAX_COMMENTS);
  const stats = { files: files.length, dropped: dropped.length };
  const body = reviewBody(final, meta, stats);
  console.log(body);

  if (env.GITHUB_STEP_SUMMARY) {
    const fs = await import('node:fs');
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, body + '\n');
  }

  // Silence by default: a clean PR gets no comment at all.
  if (!final.length) { console.log('no verified findings; posting nothing'); return; }

  const comments = final.map((k) => ({
    path: k.file,
    line: k.line,
    side: 'RIGHT',
    body: `**${k.severity === 'critical' ? '🔴 critical' : '🟡 warning'}** · \`${k.failure_type}\` — ${k.title}\n\n${k.body}\n\n> ${k.evidence}\n\n_confidence ${k.confidence}/5_${k.suggestion ? `\n\n\`\`\`suggestion\n${k.suggestion}\n\`\`\`` : ''}`,
  }));
  try {
    await gh(`/repos/${repo}/pulls/${pr}/reviews`, { method: 'POST', body: JSON.stringify({ body, event: 'COMMENT', comments }) });
    console.log('posted inline review');
  } catch (e) {
    console.log(`inline review failed (${String(e.message).slice(0, 200)}); posting summary only`);
    await gh(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
  }
}

main().catch((e) => {
  // Exit non-zero only for a defect in this script or its wiring, and even then
  // the workflow marks the step continue-on-error so the PR is never blocked.
  console.error(String(e.stack || e));
  console.log('::error title=AI review crashed::The reviewer itself failed; this pull request was not reviewed.');
  process.exit(1);
});
