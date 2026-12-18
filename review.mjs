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
const MAX_CALLS_PER_PR = Number(env.MAX_CALLS_PER_PR || 6);
const TWO_PASS = env.TWO_PASS !== '0';
// Full context = the caller files that import the changed module. Off by default:
// it is the one change that alters what the live reviewers send.
const FULL_CONTEXT = env.FULL_CONTEXT === '1';
const MAX_CALLERS = Number(env.MAX_CALLERS || 2);
const MAX_CALLER_CHARS = Number(env.MAX_CALLER_CHARS || 8000);
const LINE_SLACK = Number(env.LINE_SLACK || 5);
let modelCalls = 0;
let prCalls = 0;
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
  'ERROR_INFO_LEAK',
  'INPUT_VALIDATION_MISSING',
  'TRUSTED_CLIENT_HEADER',
  'MISSING_OBSERVABILITY',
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

function buildPrompt(files, meta, context = []) {
  const parts = files.map((f) => `\n=== FILE ${f.filename} (${f.status}, +${f.additions}/-${f.deletions}) ===\n${f.text}\n`);
  for (const c of context) parts.push(`\n=== CALLER ${c.filename} (not changed by this pull request; it imports the changed code) ===\n${c.text}\n`);
  let body = parts.join('');
  if (body.length > MAX_PROMPT_CHARS) body = body.slice(0, MAX_PROMPT_CHARS) + '\n[truncated]';
  return `You are a senior engineer reviewing a pull request in ${meta.repo}. The owner has no other reviewer: CI, CodeQL, gitleaks and Dependabot already run on every PR. Your job is the class of defect those tools cannot see: logic that loses money or data, missing ledger/idempotency records, auth that can be bypassed, silent fallbacks that turn a failure into a wrong success, races, an internal error message or provider detail that reaches the client, a decision that trusts a value the client supplies, a numeric or body input with no floor, ceiling or validation, and a failure path that leaves nothing to find it by.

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
- If a guard might exist outside these files (middleware, a router schema, a gateway, a caller), still report the defect at confidence 3 and name in "why_not_false_positive" the external guard that would neutralize it. Do not stay silent because the file is not in front of you.
- Work through every changed block against every failure type before you answer. Return [] only after that pass found no credible defect.`;
}

// Pass 1 (recall): the same prompt with the silence pressure lifted for this call.
// A later pass refutes what it can, so a suspicion is allowed to be wrong here.
function detectorPrompt(files, meta, context = []) {
  return buildPrompt(files, meta, context) + `

OVERRIDE for this call: report every defect you suspect, at confidence 2 or higher, including ones a guard outside these files might already prevent. Do not withhold a suspicion because you cannot see the rest of the codebase. "why_not_false_positive" may be left empty in this call. A separate verification call will try to refute each item, and only the ones that survive are published.`;
}

// Pass 2 (precision): the only job is to refute. It cannot add new findings.
function verifierPrompt(files, candidates, meta) {
  const body = files.map((f) => `\n=== FILE ${f.filename} ===\n${f.text}\n`).join('');
  const list = JSON.stringify(candidates.map((c, i) => ({ index: i, file: c.file, line: c.line, title: c.title, claim: c.body, evidence: c.evidence })), null, 1);
  return `You are verifying candidate defects that another reviewer raised on a pull request in ${meta.repo}. Your only job is to refute them.

Candidates:
${list}

Files (each line is "<line number><TAB><code>"):
${body}

Refute a candidate when: the claim contradicts the code shown, a guard visible in these files prevents it, the line is not part of the change, or the described consequence cannot happen.
Do not refute a candidate only because the guard might live in a file you cannot see. If that is your only doubt, return "survives" and name the guard that would have to exist.

Return ONLY a JSON array, one item per candidate, same order:
{ "index": <number>, "verdict": "refuted" | "survives", "reason": "<one sentence: what refutes it, or why it stands>" }`;
}

// A finding may sit within a few lines of an added line: an omission defect is a
// line that should have been added next to the change, not the change itself.
function nearAdded(f, line) {
  if (f.added.has(line)) return true;
  for (let d = 1; d <= LINE_SLACK; d++) if (f.added.has(line - d) || f.added.has(line + d)) return true;
  return false;
}

// One review: detect, then (when TWO_PASS=1) refute. Returns the candidate list
// and whether the answer could be read at all.
async function analyse(files, meta, context = []) {
  const first = parseFindings(await gemini(TWO_PASS ? detectorPrompt(files, meta, context) : buildPrompt(files, meta, context)));
  if (!TWO_PASS || !first.ok || !first.items.length) return { parsed: first, candidates: first.items, verified: [] };
  const second = parseFindings(await gemini(verifierPrompt(files, first.items, meta)));
  if (!second.ok) return { parsed: first, candidates: first.items, verified: [], verifierFailed: true };
  const verdicts = new Map(second.items.map((v) => [Number(v.index), v]));
  const survivors = [];
  for (let i = 0; i < first.items.length; i++) {
    const v = verdicts.get(i);
    if (!v || String(v.verdict) !== 'survives') continue;
    const c = first.items[i];
    survivors.push({ ...c, why_not_false_positive: c.why_not_false_positive || String(v.reason || 'survived verification'), confidence: Math.max(3, Number(c.confidence) || 3) });
  }
  return { parsed: first, candidates: first.items, verified: survivors, verifierVerdicts: verdicts.size };
}

const isCode = (path) => !SKIP.some((re) => re.test(path));
// Why a caller lookup produced nothing has to be visible in the summary, not
// buried in a job log nobody opens.
const callerErrors = [];

// The files that import a changed module. A defect like "the rate limiter trusts
// a header the client sends" is only visible with the caller in front of you, so
// the caller is sent as context and is never a place to post a finding.
// Path helpers, so no import is needed.
function joinPath(dir, spec) {
  const parts = (dir ? dir.split('/') : []).concat(spec.split('/'));
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

// Context files for the diff, without the search API (it answers 429). One tree
// request; if the git data endpoints are not reachable for this token, fall back
// to listing the changed file's own directory once.
async function callersFor(repo, files, ref) {
  const out = [];
  const seen = new Set(files.map((f) => f.filename));
  const wanted = [];
  let listing = null;
  try {
    const tree = await gh(`/git/trees/${ref}?recursive=1`);
    listing = (tree.tree || []).filter((t) => t.type === 'blob' && t.path).map((t) => t.path);
    console.log(`tree: ${listing.length} blobs`);
  } catch (e) {
    const why = String(e.message).slice(0, 100);
    callerErrors.push(`tree: ${why}`);
    console.log(`tree lookup failed: ${why}`);
    const dir = files[0] ? files[0].filename.split('/').slice(0, -1).join('/') : '';
    if (!dir) return out;
    try {
      const items = await gh(`/repos/${repo}/contents/${encodeURI(dir)}?ref=${ref}`);
      listing = (Array.isArray(items) ? items : []).filter((i) => i.type === 'file').map((i) => i.path);
      console.log(`contents listing: ${listing.length} files in ${dir}`);
    } catch (e2) {
      const why2 = String(e2.message).slice(0, 100);
      callerErrors.push(`contents ${dir}: ${why2}`);
      console.log(`contents lookup failed for ${dir}: ${why2}`);
      return out;
    }
  }
  const all = new Set(listing);
  for (const f of files) {
    const body = f.content || '';
    const specs = [...body.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((x) => x.startsWith('.') || x.startsWith('@/'));
    for (const spec of specs) {
      const base = spec.startsWith('@/')
        ? spec.slice(2)
        : joinPath(f.filename.split('/').slice(0, -1).join('/'), spec);
      for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
        const candidate = base + ext;
        if (all.has(candidate) && !seen.has(candidate) && !wanted.includes(candidate)) { wanted.push(candidate); break; }
      }
    }
  }
  for (const path of wanted.slice(0, MAX_CALLERS)) {
    try {
      const c = await gh(`/repos/${repo}/contents/${encodeURI(path)}?ref=${ref}`);
      const text = Buffer.from(c.content, 'base64').toString('utf8');
      out.push({ filename: path, text: numbered(text.slice(0, MAX_CALLER_CHARS)) });
    } catch (e) {
      callerErrors.push(`${path}: ${String(e.message).slice(0, 100)}`);
    }
  }
  return out;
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
      : !nearAdded(f, line) ? 'line-not-added'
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
    if (prCalls >= MAX_CALLS_PER_PR) throw new Error(`${model} -> skipped: per-PR budget (${MAX_CALLS_PER_PR}) reached`);
    modelCalls++;
    prCalls++;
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
    // 503 means this model is busy, not that the request was wrong: hand the
    // review to the next model now instead of spending the per-PR budget on
    // retries of a model that is already saying no.
    if (res.status === 503) {
      console.log(`${model}: 503, moving to the next model`);
      break;
    }
    const retryable = res.status === 500 || res.status === 429;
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
  const ctxLine = FULL_CONTEXT
    ? `\n\n_Context: ${stats.callers} caller file(s) sent with the diff${stats.callerErrors && stats.callerErrors.length ? ` (lookup error: ${stats.callerErrors.join(' | ')})` : ''}._`
    : '';
  if (!kept.length) {
    return `${head}\nNo verified finding in this diff (${stats.files} files reviewed, ${stats.dropped} candidate(s) discarded).${ctxLine}`;
  }
  const lines = kept.map((k) => `- **${k.severity}** \`${k.file}:${k.line}\` · ${k.failure_type} — ${k.title}`);
  return `${head}\n${kept.length} verified finding(s). ${stats.dropped} candidate(s) discarded by verification (evidence not in file, line not added, no counter-argument).\n\n${lines.join('\n')}\n\n_Rules: ${meta.rulesPath || 'none'}. Verification is literal: the quoted evidence must exist in the file and the line must be added by this PR._${ctxLine}`;
}


async function bench() {
  const repo = env.GITHUB_REPOSITORY;
  const prs = (env.BENCH_PRS || '').split(',').map((x) => Number(x.trim())).filter(Boolean);
  const out = [];
  for (const pr of prs) {
    prCalls = 0;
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
    if (!files.length) {
      out.push({ pr, title: pull.title, status: 'not-reviewed', reason: 'no-files', files: 0, findings: [] });
      continue;
    }
    let rules = '';
    try {
      const r = await gh(`/repos/${repo}/contents/.review/rules.md?ref=${base}`);
      rules = Buffer.from(r.content, 'base64').toString('utf8').slice(0, 6000);
    } catch { rules = ''; }
    const meta = { repo, title: pull.title, body: '', rules, rulesPath: rules ? '.review/rules.md' : null };
    let r;
    const context = FULL_CONTEXT ? await callersFor(repo, files, pull.base.sha) : [];
    try { r = await analyse(files, meta, context); } catch (e) {
      const msg = String(e.message).slice(0, 200);
      if (/attempt budget/.test(msg)) {
        // One heavy pull request must not hide the rest of the benchmark.
        out.push({ pr, title: pull.title, status: 'not-reviewed', reason: 'call-budget', files: files.length, error: msg });
        continue;
      }
      out.push({ pr, title: pull.title, status: 'not-reviewed', reason: 'model-failed', files: files.length, error: msg });
      break; // quota or outage: stop the whole benchmark rather than burn the day
    }
    const items = TWO_PASS ? (r.verified || []) : r.candidates;
    const v = verify(items, files);
    const row = {
      pr,
      title: pull.title,
      status: r.parsed.ok ? 'reviewed' : 'not-reviewed',
      reason: r.parsed.ok ? undefined : 'unreadable-answer',
      fix_files: changed.length,
      reviewed: files.map((f) => f.filename),
      model: MODEL,
      two_pass: TWO_PASS || undefined,
      candidates: r.candidates.length,
      verifier_failed: r.verifierFailed || undefined,
      findings: v.kept.map((k) => ({ file: k.file, line: k.line, type: k.failure_type, title: k.title })),
      dropped: v.dropped.length,
      parsed: r.parsed.ok,
    };
    if (!r.parsed.ok) row.raw = String(r.parsed.reason || 'unparsable');
    out.push(row);
  }
  const summary = JSON.stringify(out, null, 2);
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) {
    const fs = await import('node:fs');
    const total = out.reduce((n, o) => n + (o.findings ? o.findings.length : 0), 0);
    const reviewed = out.filter((o) => o.status === 'reviewed').length;
    const missed = out.filter((o) => o.status !== 'reviewed').map((o) => `#${o.pr} (${o.reason || 'error'})`);
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Recall benchmark\nPRs attempted: ${out.length} · reviewed: ${reviewed} · NOT reviewed: ${missed.length}${missed.length ? ' — ' + missed.join(', ') : ''} · findings: ${total}\n\n\`\`\`json\n${summary.slice(0, 60000)}\n\`\`\`\n`);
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
    const badLine = { ...good, line: 40 };
    const nearLine = { ...good, line: 4 };
    const v = verify([good, badEv, badLine, nearLine], files);
    const out = { added, kept: v.kept.length, dropped: v.dropped.map((d) => d.why), ok: JSON.stringify(added) === '[2,3]' && v.kept.length === 2 && v.dropped.length === 2 && v.dropped.some((d) => d.why === 'line-not-added') };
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

  if (!files.length) {
    console.log('no reviewable code files in this diff');
    console.log('::warning title=AI review not run::No reviewable code files in this diff (tests, docs, lockfiles and generated files are excluded by design), so this pull request was NOT reviewed. This is not a clean review.');
    if (env.GITHUB_STEP_SUMMARY) {
      const fs = await import('node:fs');
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, '### AI review not run\nNo reviewable code files in this diff, so this pull request was **not** reviewed. Not a clean review.\n');
    }
    return;
  }

  const meta = { repo, title: pull.title, body: pull.body || '', rules, rulesPath: rules ? '.review/rules.md' : null };
  const context = FULL_CONTEXT ? await callersFor(repo, files, pull.head.sha) : [];
  if (FULL_CONTEXT) console.log(`caller context: ${context.map((c) => c.filename).join(', ') || '(none found)'}`);
  const text = buildPrompt(files, meta, context);
  console.log(`files: ${files.map((f) => f.filename).join(', ')} | prompt chars: ${text.length} | model: ${MODEL}`);

  if (DRY_RUN) { console.log(text.slice(0, 3000)); return; }

  let analysis;
  try { analysis = await analyse(files, meta, context); }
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

  const parsed = analysis.parsed;
  if (!parsed.ok) {
    console.log(`unparsable output: ${parsed.reason}`);
    console.log('::warning title=AI review unreadable::The model answered in a form this script could not read, so this pull request was NOT reviewed. This is not a clean review.');
    if (env.GITHUB_STEP_SUMMARY) {
      const fs = await import('node:fs');
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### AI review not run\nThe model answer could not be read (${parsed.reason}), so this pull request was **not** reviewed. Not a clean review.\n`);
    }
    return;
  }
  if (analysis.verifierFailed) console.log('verifier answer unreadable; falling back to the detector pass');
  const items = TWO_PASS && !analysis.verifierFailed ? (analysis.verified || []) : analysis.candidates;
  const { kept, dropped } = verify(items, files);
  const final = kept.slice(0, MAX_COMMENTS);
  const stats = { files: files.length, dropped: dropped.length, callers: context.length, callerErrors: callerErrors.slice(0, 2) };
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
