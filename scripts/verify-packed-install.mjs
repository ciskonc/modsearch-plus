#!/usr/bin/env node
/**
 * D6 - install the packed tarball and run the installed CLI.
 *
 * The tarball is not unpacked by hand: an unpacked tree has no node_modules,
 * so the CLI would die with ERR_MODULE_NOT_FOUND on commander. Instead the
 * tarball is installed into a throwaway directory and the CLI that comes out
 * of node_modules is the one that gets exercised.
 *
 * The temporary directory is left in place on purpose and its path is printed
 * to stderr: the caller decides what happens to it. This script never unlinks
 * anything.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

/** npm >= 12 answers `npm view --json` with an array; this unwraps it. */
function one(value) {
  return Array.isArray(value) ? value[0] : value;
}

/** Read one file out of a gzipped tar without shelling out to tar. */
function readTarEntry(tarballBytes, wanted) {
  const tar = gunzipSync(tarballBytes);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    let name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    if (prefix) name = `${prefix}/${name}`;
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    const type = String.fromCharCode(header[156]);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if ((type === '0' || type === '\0' || type === '') && name === wanted) {
      return body.toString('utf8');
    }
  }
  return null;
}

function shellQuote(value) {
  const text = String(value);
  return /\s/.test(text) ? `"${text}"` : text;
}

/** On Windows npm is npm.cmd, which node cannot spawn without a shell. */
function runNpm(args, cwd, env) {
  const quoted = args.map(shellQuote).join(' ');
  const result = spawnSync(`npm ${quoted}`, [], {
    cwd,
    shell: true,
    encoding: 'utf8',
    windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
  });
  return {
    code: result.status === null ? -1 : result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? String(result.error.message) : null,
  };
}

function runNode(args, options = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    timeout: options.timeoutMs ?? 120_000,
  });
  return {
    code: result.status === null ? -1 : result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? String(result.error.message) : null,
  };
}

/** Compare a dotted version against one npm semver range such as ">=22.13". */
function satisfiesEngine(version, range) {
  if (typeof range !== 'string' || range.trim() === '') return false;
  const current = String(version)
    .replace(/^v/, '')
    .split('.')
    .map((part) => parseInt(part, 10) || 0);
  const clauses = range.trim().split(/\s+/).filter(Boolean);
  for (const clause of clauses) {
    const match = clause.match(/^(>=|<=|>|<|=)?\s*v?(\d+(?:\.\d+)*)$/);
    if (!match) return false;
    const operator = match[1] ?? '=';
    const wanted = match[2].split('.').map((part) => parseInt(part, 10) || 0);
    const length = Math.max(current.length, wanted.length);
    const left = current.concat(Array(length - current.length).fill(0));
    const right = wanted.concat(Array(length - wanted.length).fill(0));
    let order = 0;
    for (let index = 0; index < length; index += 1) {
      if (left[index] !== right[index]) {
        order = left[index] > right[index] ? 1 : -1;
        break;
      }
    }
    if (operator === '>=' && order < 0) return false;
    if (operator === '>' && order <= 0) return false;
    if (operator === '<=' && order > 0) return false;
    if (operator === '<' && order >= 0) return false;
    if ((operator === '=' || operator === undefined) && order !== 0) return false;
  }
  return true;
}

/** Build one ustar entry so the tar reader can be proven on real bytes. */
function buildTarEntry(name, content) {
  const body = Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

function parseArgs(argv) {
  const options = { tarball: null, tmp: null, out: null, selfCheck: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--self-check') options.selfCheck = true;
    else if (arg === '--tarball') {
      options.tarball = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith('--tarball=')) options.tarball = arg.slice('--tarball='.length);
    else if (arg === '--tmp') {
      options.tmp = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith('--tmp=')) options.tmp = arg.slice('--tmp='.length);
    else if (arg === '--out') {
      options.out = argv[index + 1] ?? options.out;
      index += 1;
    } else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else {
      process.stderr.write(`verify-packed-install: unknown argument ${arg}\n`);
      process.stderr.write('usage: node scripts/verify-packed-install.mjs --tarball <tgz> [--tmp <dir>] [--out <file>] [--self-check]\n');
      process.exit(2);
    }
  }
  return options;
}

let emitOut = null; // set by main() from --out; emit() writes the CI-0 JSON there too

function emit(items) {
  const text = `${JSON.stringify({ checked: items.length, items })}\n`;
  process.stdout.write(text);
  if (emitOut) fs.writeFileSync(path.resolve(emitOut), text, 'utf8');
}

function selfCheck() {
  const items = [];
  const oneOk = one(['5.11.4']) === '5.11.4' && one('5.11.4') === '5.11.4';
  items.push({
    id: 'self-check/npm-json-shape',
    verdict: oneOk ? 'pass' : 'fail',
    evidence: `one(['5.11.4']) => ${one(['5.11.4'])}; one('5.11.4') => ${one('5.11.4')}`,
  });

  const engineCases = [
    ['24.18.0', '>=22.13', true],
    ['22.13.0', '>=22.13', true],
    ['22.12.0', '>=22.13', false],
    ['20.0.0', '>=22.13', false],
  ];
  const engineOk = engineCases.every(([version, range, want]) => satisfiesEngine(version, range) === want);
  items.push({
    id: 'self-check/engine-range',
    verdict: engineOk ? 'pass' : 'fail',
    evidence: engineCases
      .map(([version, range, want]) => `${version} vs ${range} => ${satisfiesEngine(version, range)} (want ${want})`)
      .join('; '),
  });

  const tarBytes = buildTarEntry('package/package.json', '{"name":"modsearch-plus","version":"5.11.4"}');
  const tarEntry = readTarEntry(gzipSync(tarBytes), 'package/package.json');
  const tarEntryOk = tarEntry !== null && JSON.parse(tarEntry).version === '5.11.4';
  items.push({
    id: 'self-check/tar-reader',
    verdict: tarEntryOk ? 'pass' : 'fail',
    evidence: tarEntryOk
      ? `tar reader found package/package.json in a ${tarBytes.length}-byte entry: ${tarEntry}`
      : `tar reader did not find package/package.json (got ${JSON.stringify(tarEntry)})`,
  });

  const emptyArchive = readTarEntry(gzipSync(Buffer.alloc(0)), 'package/package.json');
  items.push({
    id: 'self-check/tar-reader-empty',
    verdict: emptyArchive === null ? 'pass' : 'fail',
    evidence: emptyArchive === null ? 'empty archive answers null instead of throwing' : 'empty archive answered content',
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

  const items = [];
  if (!options.tarball) {
    // Default to the one tarball `npm pack` left in the working directory, so
    // `npm pack && pnpm verify:packed-install` works without plumbing a path.
    const candidates = fs.readdirSync(process.cwd()).filter((name) => /^modsearch-plus-.*\.tgz$/.test(name));
    if (candidates.length !== 1) {
      process.stderr.write(`verify-packed-install: expected exactly one modsearch-plus-*.tgz in ${process.cwd()}, found ${candidates.length}; give the tarball with --tarball <tgz>\n`);
      process.exit(2);
    }
    options.tarball = path.join(process.cwd(), candidates[0]);
  }
  const tarball = path.resolve(options.tarball);
  if (!fs.existsSync(tarball)) {
    process.stderr.write(`verify-packed-install: no such tarball: ${tarball}\n`);
    process.exit(2);
  }

  const tmpRoot = options.tmp ? path.resolve(options.tmp) : os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'modsearch-packed-'));
  const homeDir = path.join(workDir, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  process.stderr.write(`verify-packed-install: temporary directory ${workDir}\n`);

  const localTarball = path.join(workDir, path.basename(tarball));
  fs.copyFileSync(tarball, localTarball);

  // npm resolves the "local prefix" by walking up for a package.json. Without
  // one here it can walk past workDir and install into an unrelated ancestor
  // (this machine has %TEMP%\package.json), which silently produces no
  // node_modules. A throwaway manifest keeps the install inside workDir.
  fs.writeFileSync(
    path.join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'modsearch-packed-install-check', version: '0.0.0', private: true }, null, 2)}\n`,
    'utf8',
  );

  let tarballManifest = null;
  try {
    const text = readTarEntry(fs.readFileSync(localTarball), 'package/package.json');
    tarballManifest = text ? JSON.parse(text) : null;
  } catch (error) {
    process.stderr.write(`verify-packed-install: could not read the tarball manifest: ${error?.message ?? error}\n`);
  }

  const installEnv = {
    MODSEARCH_HOME: homeDir,
    HOME: homeDir,
    USERPROFILE: homeDir,
    MODSEARCH_PROJECT_CONFIG: 'off',
  };
  const install = runNpm(
    ['install', '--omit=dev', '--ignore-scripts', '--no-package-lock', localTarball],
    workDir,
    installEnv,
  );
  if (install.code !== 0) {
    items.push({
      id: 'install/npm-install',
      verdict: 'fail',
      evidence: `npm install exited ${install.code}: ${(install.stderr || install.stdout).trim().slice(0, 400)}`,
    });
    emit(items);
    process.exit(1);
  }
  items.push({
    id: 'install/npm-install',
    verdict: 'pass',
    evidence: `npm install --omit=dev --ignore-scripts --no-package-lock ${path.basename(localTarball)} exited 0`,
  });

  const packageName = tarballManifest?.name ?? 'modsearch-plus';
  const installedDir = path.join(workDir, 'node_modules', packageName);
  const installedManifestPath = path.join(installedDir, 'package.json');
  if (!fs.existsSync(installedManifestPath)) {
    items.push({
      id: 'install/package-present',
      verdict: 'fail',
      evidence: `no ${path.relative(workDir, installedManifestPath)} after npm install`,
    });
    emit(items);
    process.exit(1);
  }
  const installedManifest = JSON.parse(fs.readFileSync(installedManifestPath, 'utf8'));
  items.push({
    id: 'install/package-present',
    verdict: 'pass',
    evidence: `installed ${packageName}@${installedManifest.version} at node_modules/${packageName}`,
  });

  const cliPath = path.join(installedDir, 'dist', 'main.js');
  if (!fs.existsSync(cliPath)) {
    items.push({
      id: 'doctor/cli-present',
      verdict: 'fail',
      evidence: `installed package carries no dist/main.js (${path.relative(workDir, cliPath)})`,
    });
    emit(items);
    process.exit(1);
  }

  const doctor = runNode([cliPath, 'doctor', '--json'], { cwd: workDir, env: installEnv });
  items.push({
    id: 'doctor/exit-code',
    verdict: doctor.code === 0 ? 'pass' : 'fail',
    evidence: `doctor exited ${doctor.code}`,
  });

  let report = null;
  let parseError = null;
  try {
    report = JSON.parse(doctor.stdout);
  } catch (error) {
    parseError = error?.message ?? String(error);
  }
  items.push({
    id: 'doctor/json-parsable',
    verdict: report ? 'pass' : 'fail',
    evidence: report
      ? `doctor --json answered ${doctor.stdout.length} bytes of JSON`
      : `doctor --json was not parsable: ${parseError} / ${doctor.stdout.trim().slice(0, 200)}`,
  });

  const nodeOk = report?.node?.ok === true;
  items.push({
    id: 'doctor/node-ok',
    verdict: nodeOk ? 'pass' : 'fail',
    evidence: `doctor node => ${JSON.stringify(report?.node ?? null)}`,
  });

  const rolesLength = Array.isArray(report?.roles) ? report.roles.length : 0;
  items.push({
    id: 'doctor/roles-present',
    verdict: rolesLength > 0 ? 'pass' : 'fail',
    evidence: `doctor roles => ${rolesLength} (${(report?.roles ?? []).map((role) => role.role).join(', ')})`,
  });

  const withCandidates = (report?.roles ?? []).filter((role) => (role.candidates ?? []).length > 0);
  items.push({
    id: 'doctor/role-candidates',
    verdict: withCandidates.length > 0 ? 'pass' : 'fail',
    evidence: `roles with candidates => ${withCandidates.length} (${withCandidates.map((role) => `${role.role}:${role.candidates.length}`).join(', ')})`,
  });

  const installedVersion = installedManifest.version;
  const tarballVersion = tarballManifest?.version ?? null;
  const versionMatches = Boolean(tarballVersion) && installedVersion === tarballVersion;
  items.push({
    id: 'install/version-match',
    verdict: versionMatches ? 'pass' : 'fail',
    evidence: `installed package version ${installedVersion}; tarball package.json version ${tarballVersion}`,
  });

  const engineRange = installedManifest.engines?.node;
  const engineIsString = typeof engineRange === 'string';
  items.push({
    id: 'install/engine-declared',
    verdict: engineIsString ? 'pass' : 'fail',
    evidence: `engines.node => ${JSON.stringify(engineRange)}`,
  });

  const runtimeVersion = report?.node?.version ?? null;
  const engineOk =
    engineIsString && typeof runtimeVersion === 'string' && satisfiesEngine(runtimeVersion, engineRange);
  items.push({
    id: 'doctor/node-engine-range',
    verdict: engineOk ? 'pass' : 'fail',
    evidence: `doctor node.version ${runtimeVersion} against engines.node ${JSON.stringify(engineRange)}`,
  });

  const failed = items.some((item) => item.verdict === 'fail');
  emit(items);
  process.exit(failed ? 1 : 0);
}

main();
