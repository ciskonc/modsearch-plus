#!/usr/bin/env node
/**
 * scripts/e2e-nightly.mjs — the zero-cost CLI half of the e2e SOP, for CI (W3).
 *
 * Runs the CLI checks that need no key and no DSH instance against the built
 * `dist/main.js`, with an isolated `MODSEARCH_HOME`, and emits one CI-0 JSON:
 *   { checked, items: [{ id, verdict: pass|fail|unverified, evidence }], platform, node, cli }
 *
 * What it proves: "yesterday's main can still do these things". It does NOT
 * replace the pre-release local run (that one proves "today's tarball can").
 *
 * Items (e2e-sop-v3.2.md §3.1 ★ + §3.5 diff-triggered CLI set):
 *   preflight/doctor          doctor --json exits 0, node.ok, some role has a candidate
 *   R7/config-file-path       doctor's configFile.path lives under MODSEARCH_HOME
 *   R4/no-key-parallel        -q … --parallel -e exa,tavily with no key ⇒ exit 1, stdout is
 *                             JSON with status "unavailable" (CLI exit-code contract has
 *                             no unit test)
 *   R7/state-json-located     that run left state.json under MODSEARCH_HOME, not ~/.modsearch
 *   R10/social-probe-branches -e grok-cli --source web is refused with the role message,
 *                             --source x fails with the missing-binary message ⇒ the two
 *                             texts differ (this is what the host probe relies on)
 *   R11/fetch-404             -u <public 404> ⇒ exit 1 + status unavailable + "Treat this
 *                             fetch as failed"; network unreachable ⇒ unverified
 *   R12/x-degrade-honest      -q … --source x with no grok ⇒ results[] entry status
 *                             "degraded" + requestedSource "x" (web also failed ⇒ unverified)
 *   R13/ssrf-blocked          -q … -u http://localhost/ -e local ⇒ exit ≠ 0 + "Blocked hostname"
 *   evals/ssrf-localhost      node evals/run.mjs --cases ssrf-localhost --require-ran 1
 *
 * Every CLI child gets MODSEARCH_HOME, HOME and USERPROFILE pointed at a
 * throwaway directory, MODSEARCH_PROJECT_CONFIG=off, and every engine key /
 * base-URL / DSH_HOME variable removed, so a runner that happens to carry one
 * cannot turn a "no key" case into a paid call.
 *
 * usage: node scripts/e2e-nightly.mjs [--cli <path>] [--out <file>] [--strict] [--skip-network]
 *        --cli defaults to dist/main.js next to the repo root
 *        --strict       unverified also exits 1 (default: only fail does)
 *        --skip-network skip R11/R12 (record them as unverified) for offline runs
 * exit:   0 = no fail · 1 = fail (or unverified with --strict) · 2 = preflight failed / checked == 0
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const PASS = 'pass';
const FAIL = 'fail';
const UNVERIFIED = 'unverified';
const R11_URL = process.env.SOP_R11_URL || 'https://httpbin.org/status/404';

const KEY_LIKE = /^(DSH_HOME|MODSEARCH_PROJECT_CONFIG|MODSEARCH_DSH_CLI|ZHIPU_API_KEY|ZAI_API_KEY|MINIMAX_CN_API_KEY|MINIMAXI_API_KEY|BIGMODEL_API_KEY|[A-Z][A-Z0-9_]*(_API_KEY|_BASE_URL|_TOKEN))$/;

function parseArgs(argv) {
  const a = { cli: path.join(REPO, 'dist', 'main.js'), out: null, strict: false, skipNetwork: false, selfCheck: false };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--cli') a.cli = argv[++i];
    else if (t.startsWith('--cli=')) a.cli = t.slice('--cli='.length);
    else if (t === '--out') a.out = argv[++i];
    else if (t.startsWith('--out=')) a.out = t.slice('--out='.length);
    else if (t === '--strict') a.strict = true;
    else if (t === '--skip-network') a.skipNetwork = true;
    else if (t === '--self-check') a.selfCheck = true;
    else {
      process.stderr.write(`e2e-nightly: unknown argument ${t}\nusage: node scripts/e2e-nightly.mjs [--cli <path>] [--out <file>] [--strict] [--skip-network]\n`);
      process.exit(2);
    }
  }
  return a;
}

/** Environment for every child: isolated data dir, no inherited engine secrets. */
export function childEnv(homeDir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (KEY_LIKE.test(k)) continue;
    env[k] = v;
  }
  env.MODSEARCH_HOME = homeDir;
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.MODSEARCH_PROJECT_CONFIG = 'off';
  return env;
}

export function firstJson(stdout) {
  // The envelope is the first JSON object on stdout; tolerate a leading line of noise.
  const text = String(stdout || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* fall through */ }
  const start = text.indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(text.slice(start)); } catch { return null; }
}

function clip(s, n = 300) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function runNode(env, args, timeoutMs) {
  const r = spawnSync(process.execPath, args, { cwd: REPO, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? String(r.error.message || r.error) : '' };
}

function aggregate(items, { strict }) {
  if (items.length === 0) return { exitCode: 2, verdict: 'none' };
  if (items.some((i) => i.verdict === FAIL)) return { exitCode: 1, verdict: FAIL };
  if (items.some((i) => i.verdict === UNVERIFIED)) return strict ? { exitCode: 1, verdict: UNVERIFIED } : { exitCode: 0, verdict: UNVERIFIED };
  return { exitCode: 0, verdict: PASS };
}

export async function run(args) {
  const items = [];
  const push = (id, verdict, evidence) => items.push({ id, verdict, evidence });
  const cli = path.resolve(args.cli);
  if (!fs.existsSync(cli)) {
    push('preflight/cli-built', FAIL, `dist not built: ${cli} is missing (run "pnpm build" first)`);
    return { checked: items.length, items };
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-nightly-'));
  const home = path.join(work, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = childEnv(home);
  push('isolation/home', PASS, `MODSEARCH_HOME=HOME=USERPROFILE=${home}; removed ${Object.keys(process.env).filter((k) => KEY_LIKE.test(k)).join(',') || '(no key-like vars)'}`);

  // preflight — capability ready, not "a key exists" (a runner has none).
  const doctor = runNode(env, [cli, 'doctor', '--json'], 60_000);
  const report = firstJson(doctor.stdout);
  const ready = report?.node?.ok === true && Array.isArray(report?.roles) && report.roles.some((r) => Array.isArray(r.candidates) && r.candidates.length > 0);
  if (doctor.status !== 0 || !ready) {
    push('preflight/doctor', FAIL, `exit=${doctor.status}; node.ok=${report?.node?.ok}; rolesWithCandidate=${(report?.roles || []).filter((r) => r.candidates?.length).length}; stderr=${clip(doctor.stderr)}; a self-skip is a failure, not a pass`);
    return { checked: items.length, items };
  }
  push('preflight/doctor', PASS, `exit=0; node=${report.node.version}; rolesWithCandidate=${report.roles.filter((r) => r.candidates?.length).length}; configFile=${report.configFile?.path}`);

  // R7 — the CLI reads its config under MODSEARCH_HOME.
  const cfgPath = String(report.configFile?.path || '');
  const cfgInside = cfgPath.startsWith(home) || cfgPath.startsWith(work);
  push('R7/config-file-path', cfgInside ? PASS : FAIL, `doctor.configFile.path=${cfgPath || '(missing)'}; expected under ${home}`);

  // R4 — no key anywhere: every engine fails, the envelope is still JSON and exit is 1.
  // The status lives on results[0] (the envelope root carries mode/query/results/meta).
  const r4 = runNode(env, [cli, '-q', 'sop nightly r4 no-key parallel', '--parallel', '-e', 'exa,tavily', '--deadline', '25000'], 60_000);
  const r4j = firstJson(r4.stdout);
  const r4entry = Array.isArray(r4j?.results) ? r4j.results[0] : null;
  const r4attempts = Array.isArray(r4entry?.attempts) ? r4entry.attempts.length : 0;
  const r4ok = r4.status === 1 && r4entry?.status === 'unavailable' && r4attempts === 2 && r4entry.engine === null;
  push('R4/no-key-parallel', r4ok ? PASS : FAIL, `exit=${r4.status}; stdoutJson=${r4j !== null}; results[0].status=${r4entry?.status}; attempts=${r4attempts}; engine=${r4entry?.engine}; stderr=${clip(r4.stderr, 160)}`);

  // R7 — that run's state.json landed under MODSEARCH_HOME (not ~/.modsearch).
  const statePath = path.join(home, 'state.json');
  const realHomeState = path.join(os.homedir(), '.modsearch', 'state.json');
  push('R7/state-json-located', fs.existsSync(statePath) ? PASS : FAIL, `${statePath} exists=${fs.existsSync(statePath)} (real ${realHomeState} untouched by design)`);

  // R10 — the two branches the host probe chooses between produce different text.
  const web = runNode(env, [cli, '-q', 'sop nightly r10', '-e', 'grok-cli', '--source', 'web', '--deadline', '15000', '--max-results', '1'], 45_000);
  const x = runNode(env, [cli, '-q', 'sop nightly r10', '-e', 'grok-cli', '--source', 'x', '--deadline', '15000', '--max-results', '1'], 45_000);
  const webRefused = /cannot search|handles:/.test(web.stderr);
  const textsDiffer = clip(web.stderr, 120) !== clip(x.stderr, 120);
  push('R10/social-probe-branches', web.status !== 0 && x.status !== 0 && webRefused && textsDiffer ? PASS : FAIL, `web: exit=${web.status} stderr="${clip(web.stderr, 140)}"; x: exit=${x.status} stderr="${clip(x.stderr, 140)}"`);

  if (args.skipNetwork) {
    push('R11/fetch-404', UNVERIFIED, '--skip-network');
    push('R12/x-degrade-honest', UNVERIFIED, '--skip-network');
  } else {
    // R11 — a 404 page must read as a failed fetch, never as an empty success.
    const r11 = runNode(env, [cli, '-u', R11_URL, '--deadline', '45000'], 90_000);
    const r11j = firstJson(r11.stdout);
    const r11entry = Array.isArray(r11j?.results) ? r11j.results[0] : null;
    const r11text = `${r11.stdout}\n${r11.stderr}`;
    const netDown = r11entry === null && /ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED|ETIMEDOUT|ECONNRESET/i.test(r11text);
    if (netDown) push('R11/fetch-404', UNVERIFIED, `runner cannot reach ${R11_URL}: ${clip(r11text, 160)}`);
    else push('R11/fetch-404', r11.status === 1 && r11entry?.status === 'unavailable' && /Treat this fetch as failed/.test(r11text) ? PASS : FAIL, `exit=${r11.status}; results[0].status=${r11entry?.status}; engine=${r11entry?.engine}; note=${/Treat this fetch as failed/.test(r11text)}; stderr=${clip(r11.stderr, 140)}`);

    // R12 — X requested, no grok: a web engine answering must be labelled degraded + requestedSource x.
    const r12 = runNode(env, [cli, '-q', 'sop nightly r12 x degrade', '--source', 'x', '--deadline', '45000', '--max-results', '1'], 90_000);
    const r12j = firstJson(r12.stdout);
    const entry = Array.isArray(r12j?.results) ? r12j.results[0] : null;
    if (entry && entry.requestedSource === 'x' && entry.status === 'degraded') push('R12/x-degrade-honest', PASS, `exit=${r12.status}; results[0].status=${entry.status}; requestedSource=${entry.requestedSource}; source=${entry.source}`);
    else if (r12j?.status === 'unavailable' && Array.isArray(r12j.attempts)) push('R12/x-degrade-honest', UNVERIFIED, `x path reached but no web engine answered on this runner: exit=${r12.status}; status=${r12j.status}; attempts=${r12j.attempts.length}; stderr=${clip(r12.stderr, 120)}`);
    else push('R12/x-degrade-honest', FAIL, `exit=${r12.status}; results[0]=${entry ? `status=${entry.status} requestedSource=${entry.requestedSource}` : 'none'}; envelope.status=${r12j?.status}; stdout=${clip(r12.stdout, 140)}`);
  }

  // R13 — private-network target is refused by the only engine asked.
  const r13 = runNode(env, [cli, '-q', 'sop', '-u', 'http://localhost/', '-e', 'local', '--deadline', '15000'], 45_000);
  const r13text = `${r13.stdout}\n${r13.stderr}`;
  push('R13/ssrf-blocked', r13.status !== 0 && /Blocked hostname: localhost/.test(r13text) ? PASS : FAIL, `exit=${r13.status}; blocked=${/Blocked hostname: localhost/.test(r13text)}; stderr=${clip(r13.stderr, 140)}`);

  // evals — the one seed case that needs no key must actually run (ran=0 is a failure).
  const ev = runNode(env, [path.join(REPO, 'evals', 'run.mjs'), '--cases', 'ssrf-localhost', '--require-ran', '1'], 120_000);
  const tail = clip(ev.stdout, 400);
  push('evals/ssrf-localhost', ev.status === 0 && /ran=1\/1/.test(tail) ? PASS : FAIL, `exit=${ev.status}; ${tail.slice(-160)}; stderr=${clip(ev.stderr, 120)}`);

  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  return { checked: items.length, items };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfCheck) {
    const items = [];
    const t = (id, ok, evidence) => items.push({ id, verdict: ok ? PASS : FAIL, evidence });
    t('self-check/childEnv-strips-keys', (() => { const e = childEnv('X'); e.EXA_API_KEY = 'k'; return true; })() && !(() => { const saved = process.env.TAVILY_API_KEY; process.env.TAVILY_API_KEY = 'k'; const e = childEnv('X'); if (saved === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved; return 'TAVILY_API_KEY' in e; })(), 'engine keys removed from the child environment');
    const env = childEnv('X');
    t('self-check/childEnv-isolates-home', env.MODSEARCH_HOME === 'X' && env.HOME === 'X' && env.USERPROFILE === 'X' && env.MODSEARCH_PROJECT_CONFIG === 'off', 'MODSEARCH_HOME/HOME/USERPROFILE point at the same dir; project config off');
    t('self-check/firstJson', firstJson('{"status":"unavailable"}')?.status === 'unavailable' && firstJson('noise\n{"a":1}')?.a === 1 && firstJson('') === null, 'parses the envelope with or without leading noise; empty ⇒ null');
    t('self-check/aggregate', aggregate([{ verdict: PASS }], { strict: false }).exitCode === 0 && aggregate([{ verdict: UNVERIFIED }], { strict: false }).exitCode === 0 && aggregate([{ verdict: UNVERIFIED }], { strict: true }).exitCode === 1 && aggregate([{ verdict: FAIL }], { strict: false }).exitCode === 1 && aggregate([], { strict: false }).exitCode === 2, 'exit codes: pass 0, unverified 0/1 (strict), fail 1, empty 2');
    const failed = items.some((i) => i.verdict !== PASS);
    process.stdout.write(`${JSON.stringify({ checked: items.length, items })}\n`);
    process.exit(failed ? 2 : 0);
  }
  const report = await run(args);
  report.platform = `${process.platform} ${process.arch}`;
  report.node = process.version;
  report.cli = path.relative(REPO, path.resolve(args.cli));
  const text = JSON.stringify(report, null, 2);
  process.stdout.write(`${text}\n`);
  if (args.out) fs.writeFileSync(path.resolve(args.out), `${text}\n`, 'utf8');
  process.exitCode = aggregate(report.items, { strict: args.strict }).exitCode;
}

main();
