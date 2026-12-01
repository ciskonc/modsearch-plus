#!/usr/bin/env node
// modsearch eval runner (v1). Runs the seed cases against the real CLI, writes
// one evidence artifact per case under evals/results/<date>/, and prints a
// pass-rate and latency summary. Meant to be run locally, on demand, not in CI:
// most cases spend real engine quota. The SSRF case spends nothing and always
// runs. The rest run only when this machine has the engine each one needs.
//
// D9 (e2e-sop-v3.2.md L752) additions:
//   --require-ran <N>   实际执行的 case 数（PASS 或 FAIL）少于 N ⇒ exit 1；ran == 0 ⇒ exit 1
//   --cases a,b,c       只跑这些 case（用 case 文件名，不含路径、不含 .mjs）；
//                       任何一个名字匹配不到文件 ⇒ exit 1
//   --self-check        用内置样例先验参数解析/选择/计数/末行格式，不调用 CLI
// 末行固定输出：`ran=2/3, skipped=1, failed=0`（分母＝--cases 数量，否则全部 case 数量）
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const evalsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(evalsDir);
const cliPath = path.join(repoRoot, 'dist', 'main.js');
const casesDir = path.join(evalsDir, 'cases');

const RUN_TIMEOUT_MS = 240_000;

/* ------------------------------------------------------------ 参数解析 */
export function parseArgs(argv) {
  const out = { requireRan: 0, cases: null, selfCheck: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-ran') {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) out.errors.push(`--require-ran 需要非负整数，收到 "${raw}"`);
      else out.requireRan = n;
    } else if (arg.startsWith('--require-ran=')) {
      const raw = arg.slice('--require-ran='.length);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) out.errors.push(`--require-ran 需要非负整数，收到 "${raw}"`);
      else out.requireRan = n;
    } else if (arg === '--cases') {
      out.cases = splitCases(argv[++i]);
    } else if (arg.startsWith('--cases=')) {
      out.cases = splitCases(arg.slice('--cases='.length));
    } else if (arg === '--self-check') {
      out.selfCheck = true;
    } else {
      out.errors.push(`未知参数：${arg}`);
    }
  }
  return out;
}

function splitCases(raw) {
  if (raw == null) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim().replace(/\.mjs$/i, ''))
    .filter(Boolean);
}

/** 按文件名选 case；requested 为空表示全选。返回 { selected, missing }。 */
export function selectCaseFiles(files, requested) {
  const names = files.map((f) => f.replace(/\.mjs$/i, ''));
  if (!requested || requested.length === 0) {
    return { selected: files.slice(), missing: [] };
  }
  const missing = [];
  const selected = [];
  for (const want of requested) {
    const hit = names.find((n) => n === want);
    if (hit) selected.push(`${hit}.mjs`);
    else missing.push(want);
  }
  return { selected, missing };
}

/** 计数：ran = 实际执行（PASS 或 FAIL）的 case 数。 */
export function countOutcomes(summary) {
  const ran = summary.filter((s) => s.status === 'PASS' || s.status === 'FAIL').length;
  const passed = summary.filter((s) => s.status === 'PASS').length;
  const failed = summary.filter((s) => s.status === 'FAIL').length;
  const skipped = summary.filter((s) => s.status === 'SKIP').length;
  const blocked = summary.filter((s) => s.status === 'BLOCKED').length;
  return { ran, passed, failed, skipped, blocked, total: summary.length };
}

/** 末行固定格式：ran=2/3, skipped=1, failed=0 */
export function formatLastLine(counts, denominator) {
  return `ran=${counts.ran}/${denominator}, skipped=${counts.skipped}, failed=${counts.failed}`;
}

/* ------------------------------------------------------------- self-check */
function runSelfCheck() {
  const checks = [];
  const t = (name, fn) => {
    try {
      const ok = fn();
      checks.push({ name, ok: ok === true, detail: ok === true ? '' : String(ok) });
    } catch (e) {
      checks.push({ name, ok: false, detail: e.message });
    }
  };
  t('parseArgs 解析 --require-ran 3', () => parseArgs(['--require-ran', '3']).requireRan === 3 ? true : 'x');
  t('parseArgs 解析 --require-ran=2', () => parseArgs(['--require-ran=2']).requireRan === 2 ? true : 'x');
  t('parseArgs 拒绝非法 --require-ran', () => parseArgs(['--require-ran', 'x']).errors.length === 1 ? true : 'x');
  t('parseArgs 解析 --cases a,b', () => {
    const r = parseArgs(['--cases', 'a,b']);
    return r.cases && r.cases.join(',') === 'a,b' ? true : JSON.stringify(r.cases);
  });
  t('parseArgs 剥掉 .mjs 后缀', () => parseArgs(['--cases', 'ssrf-localhost.mjs']).cases[0] === 'ssrf-localhost' ? true : 'x');
  t('selectCaseFiles 全选', () => {
    const r = selectCaseFiles(['a.mjs', 'b.mjs'], null);
    return r.selected.length === 2 && r.missing.length === 0 ? true : 'x';
  });
  t('selectCaseFiles 选中存在的名字', () => {
    const r = selectCaseFiles(['a.mjs', 'b.mjs'], ['b']);
    return r.selected.join(',') === 'b.mjs' && r.missing.length === 0 ? true : 'x';
  });
  t('selectCaseFiles 报出匹配不到的名字', () => {
    const r = selectCaseFiles(['a.mjs'], ['zzz']);
    return r.selected.length === 0 && r.missing.join(',') === 'zzz' ? true : 'x';
  });
  t('countOutcomes：PASS+FAIL 算 ran，SKIP 单独计数', () => {
    const c = countOutcomes([
      { status: 'PASS' }, { status: 'FAIL' }, { status: 'SKIP' },
    ]);
    return c.ran === 2 && c.failed === 1 && c.skipped === 1 ? true : JSON.stringify(c);
  });
  t('formatLastLine 固定格式', () => {
    const c = countOutcomes([{ status: 'PASS' }, { status: 'PASS' }, { status: 'SKIP' }]);
    return formatLastLine(c, 3) === 'ran=2/3, skipped=1, failed=0' ? true : formatLastLine(c, 3);
  });
  return { ok: checks.every((c) => c.ok), checks };
}

/* -------------------------------------------------------------- 运行器 */
async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.errors.length > 0) {
    for (const e of args.errors) process.stderr.write(`${e}\n`);
    process.exit(1);
  }

  if (args.selfCheck) {
    const sc = runSelfCheck();
    process.stdout.write(`${JSON.stringify({ selfCheck: sc.ok, checks: sc.checks }, null, 2)}\n`);
    process.exit(sc.ok ? 0 : 2);
  }

  if (!fs.existsSync(cliPath)) {
    process.stderr.write(`Build first: ${cliPath} is missing. Run "pnpm build".\n`);
    process.exit(1);
  }

  const allFiles = fs
    .readdirSync(casesDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort();
  const { selected, missing } = selectCaseFiles(allFiles, args.cases);
  if (missing.length > 0) {
    process.stderr.write(
      `--cases 匹配不到任何 case 文件：${missing.join(', ')}\n可用：${allFiles
        .map((f) => f.replace(/\.mjs$/i, ''))
        .join(', ')}\n`,
    );
    process.exit(1);
  }
  // 分母：指定了 --cases 就用 --cases 的数量，否则用全部 case 数量
  const denominator = args.cases && args.cases.length > 0 ? args.cases.length : allFiles.length;

  const date = new Date().toISOString().slice(0, 10);
  const resultsDir = path.join(evalsDir, 'results', date);
  fs.mkdirSync(resultsDir, { recursive: true });

  const [caps, commit, version, cases] = await Promise.all([
    readCapabilities(),
    gitCommit(),
    Promise.resolve(toolVersion()),
    loadCases(selected),
  ]);

  const summary = [];

  for (const testCase of cases) {
    const reason = skipReason(testCase.requirement, caps);
    const command = `modsearch ${testCase.args.join(' ')}`;
    const base = {
      case: testCase.id,
      title: testCase.title,
      runAt: new Date().toISOString(),
      command,
      tool: { version, commit },
      requirement: testCase.requirement,
      expectation: testCase.expectation,
    };

    if (reason) {
      const artifact = { ...base, skipped: true, skipReason: reason };
      fs.writeFileSync(
        path.join(resultsDir, `${testCase.id}.json`),
        `${JSON.stringify(artifact, null, 2)}\n`,
      );
      summary.push({ id: testCase.id, status: 'SKIP', latencyMs: null, detail: reason });
      continue;
    }

    const run = await runCli(testCase.args);
    let result = null;
    if (!testCase.expectError) {
      try {
        result = JSON.parse(run.stdout);
      } catch {
        // Left null: the check will fail, and the raw output is kept below.
      }
    }

    // A check reports one of four outcomes. PASS/FAIL judge the behavior.
    // SKIP means the case had nothing to exercise here (no key configured).
    // BLOCKED means the provider is configured but its quota is spent: not a
    // defect, but never presented as a pass either. Older checks that return
    // { pass } are normalized.
    let verdict = { outcome: 'FAIL', detail: 'check threw' };
    try {
      const raw = testCase.expectError ? testCase.check(run) : testCase.check(result ?? {}, run);
      const outcome = raw.outcome ?? (raw.pass ? 'PASS' : 'FAIL');
      verdict = { outcome: String(outcome).toUpperCase(), detail: raw.detail ?? null };
    } catch (error) {
      verdict = { outcome: 'FAIL', detail: `check error: ${error?.message ?? error}` };
    }

    const entry = result?.results?.[0] ?? null;
    const artifact = {
      ...base,
      skipped: false,
      query: result?.query ?? null,
      url: result?.url ?? null,
      pass: verdict.outcome === 'PASS',
      outcome: verdict.outcome,
      detail: verdict.detail ?? null,
      exitCode: run.code,
      latencyMs: run.latencyMs,
      metaDurationSeconds: result?.meta?.durationSeconds ?? null,
      engine: entry?.engine ?? null,
      model: entry?.model ?? null,
      status: entry?.status ?? null,
      uncertainty: entry?.uncertainty ?? null,
      warnings: entry?.warnings ?? null,
      attempts: entry?.attempts ?? null,
      tokens: null, // not surfaced by the CLI envelope today
      rawStdout: run.stdout,
      rawStderr: run.stderr,
    };
    fs.writeFileSync(
      path.join(resultsDir, `${testCase.id}.json`),
      `${JSON.stringify(artifact, null, 2)}\n`,
    );
    summary.push({
      id: testCase.id,
      status: verdict.outcome,
      latencyMs: run.latencyMs,
      detail: verdict.detail ?? '',
    });
  }

  // Summary
  const counts = countOutcomes(summary);
  const ran = counts.ran;
  const passed = counts.passed;
  const blocked = counts.blocked;
  const skipped = counts.skipped;
  const latencies = summary
    .filter((s) => s.status === 'PASS' || s.status === 'FAIL')
    .map((s) => s.latencyMs)
    .filter((n) => typeof n === 'number');
  const avg = latencies.length
    ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
    : 0;
  const max = latencies.length ? Math.max(...latencies) : 0;

  process.stdout.write('\nmodsearch evals\n');
  for (const s of summary) {
    const lat = s.latencyMs == null ? '     -' : `${s.latencyMs}`.padStart(6);
    process.stdout.write(`  ${s.status.padEnd(4)} ${s.id.padEnd(16)} ${lat}ms  ${s.detail}\n`);
  }
  process.stdout.write(
    `\n  ${passed}/${ran} passed` +
      (skipped ? `, ${skipped} skipped` : '') +
      (blocked ? `, ${blocked} blocked on spent quota` : '') +
      (latencies.length ? `. latency avg ${avg}ms, max ${max}ms` : '') +
      `\n  artifacts: ${path.relative(repoRoot, resultsDir)}/\n`,
  );
  if (args.requireRan > 0) {
    process.stdout.write(`  require-ran: ${args.requireRan} (实际 ran ${ran})\n`);
  }
  // 末行固定：ran=<ran>/<分母>, skipped=<n>, failed=<n>
  process.stdout.write(`${formatLastLine(counts, denominator)}\n`);

  // 退出码：ran==0 ⇒ 1（不再假绿）；ran < --require-ran ⇒ 1；有 FAIL ⇒ 1
  if (ran === 0) {
    process.stderr.write('eval runner: 没有任何 case 实际执行（ran=0）\n');
    process.exit(1);
  }
  if (args.requireRan > 0 && ran < args.requireRan) {
    process.stderr.write(`eval runner: 实际执行 ${ran} 个 case，少于要求的 ${args.requireRan}\n`);
    process.exit(1);
  }
  process.exit(passed < ran ? 1 : 0);
}

/** Run the built CLI with args, resolving with stdout, stderr, exit code, latency. */
function runCli(args, { timeoutMs = RUN_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [cliPath, ...args], { cwd: repoRoot });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, latencyMs: Date.now() - startedAt });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: String(error), code: -1, latencyMs: Date.now() - startedAt });
    });
  });
}

/** Read what this machine can do, so cases with unmet prerequisites are skipped. */
async function readCapabilities() {
  const { stdout, code } = await runCli(['doctor', '--json'], { timeoutMs: 20_000 });
  if (code !== 0) {
    return { search: false, social: false };
  }
  try {
    const report = JSON.parse(stdout);
    const resolved = (name) => Boolean(report.roles?.find((r) => r.role === name)?.resolved);
    return { search: resolved('search'), social: resolved('social') };
  } catch {
    return { search: false, social: false };
  }
}

/** Does this machine meet a case's requirement? Returns a skip reason or null. */
function skipReason(requirement, caps) {
  switch (requirement) {
    case 'none':
    case 'fetch':
      return null;
    case 'search':
      return caps.search ? null : 'doctor could not resolve a search engine';
    case 'search-no-social':
      if (!caps.search) return 'no search engine is set up to answer the degraded query';
      if (caps.social) return 'Grok is signed in here, so there is nothing to degrade';
      return null;
    default:
      return `unknown requirement "${requirement}"`;
  }
}

function gitCommit() {
  return new Promise((resolve) => {
    const child = spawn('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot });
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.on('close', () => resolve(out.trim() || null));
    child.on('error', () => resolve(null));
  });
}

function toolVersion() {
  try {
    return (
      JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8')).version ?? null
    );
  } catch {
    return null;
  }
}

async function loadCases(files) {
  const cases = [];
  for (const file of files) {
    // Windows 上绝对路径不是合法的 ESM specifier，必须转成 file:// URL
    const mod = await import(pathToFileURL(path.join(casesDir, file)).href);
    if (mod.default) {
      cases.push(mod.default);
    }
  }
  return cases;
}

main().catch((error) => {
  process.stderr.write(`eval runner failed: ${error?.stack ?? error}\n`);
  process.exit(1);
});
