#!/usr/bin/env node
/**
 * D5 - pack manifest check.
 *
 * The caller must have built the package first. `npm pack` does not run
 * `prepublishOnly` (that is the `pnpm build` hook), so a clean checkout has
 * no dist/ and the tarball would ship without the CLI. This script refuses to
 * guess: when dist/main.js is missing it fails and says who has to build.
 *
 * stdout carries exactly one line of JSON (the CI-0 shape). Everything else
 * goes to stderr. This script never unlinks anything.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

/** Files the published tarball must carry. */
const REQUIRED_FILES = [
  'dist/main.js',
  'dsh/index.js',
  'dsh/client.js',
  'dsh/search-schema.json',
  'dsh/fetch-schema.json',
  'skills/modsearch/SKILL.md',
  'skills/modsearch/references/output-schema.md',
  'cordis.patch.yml',
  'package.json',
];

/** npm >= 12 answers `npm view --json` with an array; this unwraps it. */
function one(value) {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * `npm pack --dry-run --json` answers with an array on npm <= 11 and with an
 * object keyed by package name on npm >= 12. Both shapes reach the same
 * manifest through here.
 */
function pkgOf(parsed) {
  if (Array.isArray(parsed)) return parsed[0];
  if (parsed && typeof parsed === 'object') {
    const keys = Object.keys(parsed);
    return keys.length > 0 ? parsed[keys[0]] : null;
  }
  return null;
}

/** Tarball listings may or may not carry the `package/` prefix. */
function normalizePackPath(entry) {
  let value = String(entry).replace(/\\/g, '/');
  if (value.startsWith('package/')) value = value.slice('package/'.length);
  return value;
}

function baseName(entry) {
  const parts = normalizePackPath(entry).split('/');
  return parts[parts.length - 1];
}

/**
 * Paths the package must not carry. `skills/**\/scripts\/` stays legal: the
 * skill ships run.ps1 / run.sh on purpose, only a top-level scripts/ folder
 * would drag the CI gate scripts into the published package.
 */
function forbiddenHits(filePaths) {
  const hits = [];
  for (const raw of filePaths) {
    const entry = normalizePackPath(raw);
    const name = baseName(entry);
    let rule = null;
    if (entry.startsWith('src/')) rule = 'src/ must not ship';
    else if (name.endsWith('.test.ts')) rule = '*.test.ts must not ship';
    else if (name.startsWith('.credentials')) rule = '.credentials* must not ship';
    else if (name === 'config.json') rule = 'config.json must not ship';
    else if (name.endsWith('.log')) rule = '*.log must not ship';
    else if (name.endsWith('.png')) rule = '*.png must not ship';
    else if (entry.startsWith('scripts/')) rule = 'top-level scripts/ must not ship';
    if (rule) hits.push(`${rule}: ${entry}`);
  }
  return hits;
}

/** Pull the manifest out of either npm JSON shape. */
function parsePackManifest(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const pkg = pkgOf(parsed);
  if (!pkg || !Array.isArray(pkg.files)) return null;
  return pkg;
}

function shellQuote(value) {
  const text = String(value);
  return /\s/.test(text) ? `"${text}"` : text;
}

/** On Windows npm is npm.cmd, which node cannot spawn without a shell. */
function runNpm(args, cwd) {
  const quoted = args.map(shellQuote).join(' ');
  const result = spawnSync(`npm ${quoted}`, [], {
    cwd,
    shell: true,
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    code: result.status === null ? -1 : result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? String(result.error.message) : null,
  };
}

let emitOut = null; // set by main() from --out; emit() writes the CI-0 JSON there too

function parseArgs(argv) {
  const options = { cwd: path.dirname(scriptDir), out: null, selfCheck: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--self-check') options.selfCheck = true;
    else if (arg === '--cwd') {
      options.cwd = argv[index + 1] ?? options.cwd;
      index += 1;
    } else if (arg.startsWith('--cwd=')) options.cwd = arg.slice('--cwd='.length);
    else if (arg === '--out') {
      options.out = argv[index + 1] ?? options.out;
      index += 1;
    } else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else {
      process.stderr.write(`pack-manifest-check: unknown argument ${arg}\n`);
      process.stderr.write('usage: node scripts/pack-manifest-check.mjs [--cwd <dir>] [--out <file>] [--self-check]\n');
      process.exit(2);
    }
  }
  return options;
}

function emit(items, extra = {}) {
  const payload = { checked: items.length, items, ...extra };
  const text = `${JSON.stringify(payload)}\n`;
  process.stdout.write(text);
  if (emitOut) fs.writeFileSync(path.resolve(emitOut), text, 'utf8');
}

function verdictOf(failures) {
  return failures.length === 0 ? 'pass' : 'fail';
}

/**
 * The self-check runs on fixed input only: it proves the JSON unwrapping and
 * the forbidden-path rules behave before any real npm command runs.
 */
function selfCheck() {
  const items = [];
  const arrayShape = JSON.parse('[{"name":"modsearch-plus","files":[{"path":"dist/main.js"}]}]');
  const objectShape = JSON.parse('{"modsearch-plus":{"name":"modsearch-plus","files":[{"path":"dsh/index.js"}]}}');
  const fromArray = pkgOf(arrayShape);
  const fromObject = pkgOf(objectShape);
  const arrayOk = fromArray?.files?.[0]?.path === 'dist/main.js';
  const objectOk = fromObject?.files?.[0]?.path === 'dsh/index.js';
  items.push({
    id: 'self-check/npm-json-shape',
    verdict: arrayOk && objectOk ? 'pass' : 'fail',
    evidence: `npm<=11 array shape -> ${fromArray?.files?.[0]?.path}; npm>=12 object shape -> ${fromObject?.files?.[0]?.path}`,
  });

  const legal = [
    'dist/main.js',
    'package.json',
    'skills/modsearch/scripts/run.ps1',
    'skills/modsearch/scripts/run.sh',
  ];
  const illegal = [
    'src/search.ts',
    'src/search.test.ts',
    '.credentials.yaml',
    'config.json',
    'debug.log',
    'assets/logo.png',
    'scripts/release.mjs',
  ];
  const legalHits = forbiddenHits(legal);
  const illegalHits = forbiddenHits(illegal);
  const rulesOk = legalHits.length === 0 && illegalHits.length === illegal.length;
  items.push({
    id: 'self-check/forbidden-path-rules',
    verdict: rulesOk ? 'pass' : 'fail',
    evidence: `legal hits=${legalHits.length}; illegal hits=${illegalHits.length}/${illegal.length} (${illegalHits.join('; ')})`,
  });

  const manifest = parsePackManifest('{"modsearch-plus":{"files":[{"path":"dist/main.js"}]}}');
  const parseOk = manifest?.files?.length === 1;
  items.push({
    id: 'self-check/manifest-parser',
    verdict: parseOk ? 'pass' : 'fail',
    evidence: parseOk ? 'parsed 1 file from the object shape' : 'parser returned no manifest',
  });

  const failed = items.some((item) => item.verdict !== 'pass');
  emit(items);
  process.exit(failed ? 2 : 0);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  emitOut = options.out;
  if (options.selfCheck) {
    selfCheck();
    return;
  }

  const cwd = path.resolve(options.cwd);
  const items = [];

  const distMain = path.join(cwd, 'dist', 'main.js');
  if (!fs.existsSync(distMain)) {
    items.push({
      id: 'pack/dist-precondition',
      verdict: 'fail',
      evidence: `caller must run pnpm build first: ${path.relative(cwd, distMain) || 'dist/main.js'} does not exist`,
    });
    emit(items);
    process.exit(1);
  }
  items.push({
    id: 'pack/dist-precondition',
    verdict: 'pass',
    evidence: `dist/main.js exists (${fs.statSync(distMain).size} bytes)`,
  });

  const versionRun = runNpm(['--version'], cwd);
  const npmVersion = versionRun.stdout.trim() || `exit ${versionRun.code}`;
  items.push({
    id: 'pack/npm-version',
    verdict: versionRun.code === 0 ? 'pass' : 'fail',
    evidence: `npm --version => ${npmVersion}`,
  });

  const packRun = runNpm(['pack', '--dry-run', '--json'], cwd);
  const manifest = parsePackManifest(packRun.stdout);
  if (!manifest) {
    items.push({
      id: 'pack/dry-run',
      verdict: 'fail',
      evidence: `npm pack --dry-run --json did not answer with a manifest (exit ${packRun.code}): ${(packRun.stderr || packRun.stdout).trim().slice(0, 300)}`,
    });
    emit(items);
    process.exit(1);
  }

  const filePaths = manifest.files.map((file) => file.path);
  items.push({
    id: 'pack/dry-run',
    verdict: 'pass',
    evidence: `npm pack --dry-run --json => ${manifest.name}@${manifest.version}, ${filePaths.length} files`,
  });

  const present = new Set(filePaths.map(normalizePackPath));
  const missing = REQUIRED_FILES.filter((file) => !present.has(file));
  items.push({
    id: 'pack/required-files',
    verdict: verdictOf(missing),
    evidence:
      missing.length === 0
        ? `all ${REQUIRED_FILES.length} required files present: ${REQUIRED_FILES.join(', ')}`
        : `missing ${missing.length}/${REQUIRED_FILES.length}: ${missing.join(', ')}`,
  });

  const hits = forbiddenHits(filePaths);
  items.push({
    id: 'pack/forbidden-files',
    verdict: verdictOf(hits),
    evidence:
      hits.length === 0
        ? `no forbidden path among ${filePaths.length} packed files`
        : `${hits.length} forbidden path(s): ${hits.join('; ')}`,
  });

  const failed = items.some((item) => item.verdict === 'fail');
  emit(items);
  process.exit(failed ? 1 : 0);
}

main();
