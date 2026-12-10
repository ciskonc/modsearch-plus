import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupTempDirs, tempDir, withTempHome } from './testing/helpers.ts';

const originalArgv = process.argv;
const originalElectronDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron');
const originalElectronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
const originalNested = process.env.MODSEARCH_NESTED;
let restoreHome: (() => void) | undefined;

afterEach(() => {
  process.argv = originalArgv;
  if (originalElectronRunAsNode === undefined) {
    delete process.env.ELECTRON_RUN_AS_NODE;
  } else {
    process.env.ELECTRON_RUN_AS_NODE = originalElectronRunAsNode;
  }
  if (originalNested === undefined) {
    delete process.env.MODSEARCH_NESTED;
  } else {
    process.env.MODSEARCH_NESTED = originalNested;
  }
  if (originalElectronDescriptor) {
    Object.defineProperty(process.versions, 'electron', originalElectronDescriptor);
  } else {
    Reflect.deleteProperty(process.versions, 'electron');
  }
  restoreHome?.();
  restoreHome = undefined;
  cleanupTempDirs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('CLI entry point', () => {
  it(
    'uses Node argv layout when Electron runs as Node',
    async () => {
      ({ restore: restoreHome } = withTempHome());
      process.env.ELECTRON_RUN_AS_NODE = '1';
      process.argv = [
        process.execPath,
        '/package/dist/main.js',
        'doctor',
        '--json',
      ];
      Object.defineProperty(process.versions, 'electron', {
        value: '43.4.0',
        configurable: true,
      });
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new Error(`unexpected process.exit(${code})`);
      });

      await import('./main.ts');

      expect(stdout).toHaveBeenCalledOnce();
      expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({
        node: { ok: true },
        roles: expect.any(Array),
      });
    },
    // The doctor runs a real config read over every engine; under a parallel
    // suite that can outlast vitest's default five seconds without anything
    // being wrong.
    30_000,
  );

  it('refuses to run when spawned from inside an engine', async () => {
    process.env.MODSEARCH_NESTED = '1';
    process.argv = [process.execPath, '/package/dist/main.js', 'doctor', '--json'];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });

    await expect(import('./main.ts')).rejects.toThrow(/process\.exit\(1\)/);
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(stderr.mock.calls.map((call) => call[0]).join(''))).toContain(
      'modsearch refused to run: it was started from inside an engine that modsearch itself spawned (recursion guard).',
    );
  });
});

/** A stream write stub that reports the chunk as flushed, as a real stream would. */
function acceptWrite(...args: unknown[]): boolean {
  const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
  callback?.();
  return true;
}

describe('search flags', () => {
  async function runCli(
    args: string[],
    pendingKills: Promise<void> = Promise.resolve(),
    search: () => Promise<unknown> = async () => ({ mode: 'search', results: [], meta: {} }),
  ) {
    const runSearch = vi.fn(search);
    // Only `runSearch` is replaced: the CLI's failure envelope is built from
    // the real `SourceRunError` and `unavailableEnvelope`, so the serial
    // failure test below exercises the same code a real run does.
    vi.doMock('./search.ts', async () => ({
      ...(await vi.importActual<typeof import('./search.ts')>('./search.ts')),
      runSearch,
    }));
    const waitForPendingKills = vi.fn(() => pendingKills);
    vi.doMock('./subprocess.ts', () => ({ waitForPendingKills }));
    ({ restore: restoreHome } = withTempHome());
    process.argv = [process.execPath, '/package/dist/main.js', ...args];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(acceptWrite);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(acceptWrite);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    // The entry awaits the whole action at top level, pending kills included,
    // so the import is not awaited here: a test may be holding those kills.
    const loading = import('./main.ts');
    await vi.waitFor(
      () => {
        expect(runSearch.mock.calls.length + stderr.mock.calls.length).toBeGreaterThan(0);
      },
      // The CLI is a fresh module graph every run; importing commander and the
      // whole config layer can take longer than waitFor's default second when
      // the suite runs in parallel, and a slow start is not a broken flag.
      { timeout: 15_000, interval: 50 },
    );
    return { runSearch, stdout, stderr, exit, waitForPendingKills, loading };
  }

  afterEach(() => {
    vi.doUnmock('./search.ts');
    vi.doUnmock('./subprocess.ts');
    vi.useRealTimers();
    process.exitCode = undefined;
  });

  it('passes --deadline through as the run-wide budget', async () => {
    const { runSearch } = await runCli([
      '-q',
      'anything',
      '--timeout',
      '40000',
      '--deadline',
      '55000',
    ]);
    // The clock starts at process start: a slow Node boot spends the same
    // budget the caller is holding.
    expect(runSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: 40_000,
        deadlineMs: 55_000,
        deadlineStartedAt: performance.timeOrigin,
      }),
    );
  });

  it('lets the event loop drain after pending engine kills land', async () => {
    // Exiting on the spot tore down fetch sockets mid-close, which aborts Node
    // on Windows (libuv async.c assertion, exit 0xC0000409) after a good
    // result was already written (#38). So the CLI sets its exit code and lets
    // the loop end the process. It waits for a pending SIGKILL first, or the
    // exit would orphan an engine that ignored SIGTERM.
    let releaseKills = () => {};
    const pendingKills = new Promise<void>((resolve) => {
      releaseKills = resolve;
    });
    const { exit, waitForPendingKills, loading } = await runCli(['-q', 'anything'], pendingKills);
    await vi.waitFor(() => expect(waitForPendingKills).toHaveBeenCalled(), {
      timeout: 15_000,
      interval: 50,
    });
    vi.useFakeTimers();
    releaseKills();
    await loading;
    expect(process.exitCode).toBe(0);
    expect(exit).not.toHaveBeenCalled();
    // Abandoned work (a DNS lookup nobody answers) may still hold the loop,
    // so a backstop ends the process anyway.
    vi.runOnlyPendingTimers();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('leaves the run uncapped without --deadline', async () => {
    const { runSearch } = await runCli(['-q', 'anything']);
    expect(runSearch).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs: undefined }));
  });

  it('rejects a --deadline that is not a positive integer', async () => {
    const { runSearch, stderr, loading } = await runCli(['-q', 'anything', '--deadline', '0']);
    await loading;
    expect(process.exitCode).toBe(1);
    expect(runSearch).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls.map((call) => call[0]).join(''))).toContain(
      'Invalid --deadline',
    );
  });

  it('answers a serial run that ran out of engines with the JSON envelope beside its error', async () => {
    // The parallel and multi-source paths answer "nothing answered" as a
    // result with status "unavailable"; the serial path used to throw and
    // leave stdout empty, so a caller parsing stdout saw "no output" for one
    // and an envelope for the other. The error text still leads on stderr and
    // the exit code stays 1.
    const { SourceRunError } = await vi.importActual<typeof import('./search.ts')>('./search.ts');
    const failure = new SourceRunError(
      'Every engine for the x source failed.\n  - grok-cli: not installed',
      [{ engine: 'grok-cli', ok: false, error: 'not installed', durationSeconds: 0.2 }],
      'x',
    );
    const { stdout, stderr, loading } = await runCli(
      ['-q', 'anything', '--source', 'x'],
      Promise.resolve(),
      async () => {
        throw failure;
      },
    );
    await loading;
    const out = String(stdout.mock.calls.map((call) => call[0]).join(''));
    const envelope = JSON.parse(out) as {
      mode: string;
      query: string;
      meta: { durationSeconds: number };
      results: Array<{ source: string; status: string; engine: string | null; warnings: string[] }>;
    };
    expect(envelope.mode).toBe('search');
    expect(envelope.query).toBe('anything');
    expect(envelope.results).toHaveLength(1);
    // The source is the one the error names, whole — not the first character
    // of the CLI's comma separated `--source` list (which read "x" as "x" but
    // once read "web" as "w").
    expect(envelope.results[0]).toMatchObject({
      source: 'x',
      status: 'unavailable',
      engine: null,
      warnings: ['Every engine for the x source failed.\n  - grok-cli: not installed'],
    });
    expect(envelope.meta.durationSeconds).toBeCloseTo(0.2, 3);
    expect(String(stderr.mock.calls.map((call) => call[0]).join(''))).toContain(
      'Error: Every engine for the x source failed.',
    );
    expect(process.exitCode).toBe(1);
  });

  it('names the source the error carries even when the CLI was given a list', async () => {
    // `--source web,x` is a list; the envelope must not take "the first item"
    // by slicing the string, which yields "w".
    const { SourceRunError } = await vi.importActual<typeof import('./search.ts')>('./search.ts');
    const failure = new SourceRunError(
      'Every engine for the web source failed.\n  - tavily: 401',
      [{ engine: 'tavily', ok: false, error: '401', durationSeconds: 0.1 }],
      'web',
    );
    const { stdout, loading } = await runCli(
      ['-q', 'anything', '--source', 'web,x'],
      Promise.resolve(),
      async () => {
        throw failure;
      },
    );
    await loading;
    const envelope = JSON.parse(String(stdout.mock.calls.map((call) => call[0]).join(''))) as {
      results: Array<{ source: string }>;
    };
    expect(envelope.results[0]?.source).toBe('web');
  });

  it('writes the -o file when the run fails too, and leaves a one-line receipt on stdout', async () => {
    // `-o` was honoured on the success path only. A serial run where nothing
    // answered printed its envelope to stdout and wrote no file, so a caller
    // that had asked for the file found nothing and had to parse stderr
    // (seen live on 2026-12-09: the file was missing while stdout held the
    // full envelope). The file now gets the same envelope, nested folders
    // included, and stdout keeps the receipt form the success path uses.
    const { SourceRunError } = await vi.importActual<typeof import('./search.ts')>('./search.ts');
    const outputPath = path.join(tempDir('modsearch-o-flag-'), 'nested', 'out.json');
    const failure = new SourceRunError(
      'Every engine for the web source failed.\n  - tavily: 401',
      [{ engine: 'tavily', ok: false, error: '401', durationSeconds: 0.1 }],
      'web',
    );
    const { stdout, stderr, loading } = await runCli(
      ['-q', 'anything', '-o', outputPath],
      Promise.resolve(),
      async () => {
        throw failure;
      },
    );
    await loading;
    const onDisk = JSON.parse(fs.readFileSync(outputPath, 'utf-8')) as {
      mode: string;
      results: Array<{ source: string; status: string; warnings: string[] }>;
    };
    expect(onDisk.mode).toBe('search');
    expect(onDisk.results[0]).toMatchObject({
      source: 'web',
      status: 'unavailable',
      warnings: ['Every engine for the web source failed.\n  - tavily: 401'],
    });
    const out = String(stdout.mock.calls.map((call) => call[0]).join(''));
    expect(out).toContain(`Wrote ${outputPath}`);
    expect(out).toContain('status=unavailable');
    expect(out).not.toContain('"results"');
    expect(String(stderr.mock.calls.map((call) => call[0]).join(''))).toContain(
      'Error: Every engine for the web source failed.',
    );
    expect(process.exitCode).toBe(1);
  });

  it('keeps the engine error when the -o file cannot be written', async () => {
    // The write now happens inside the failure branch, so a bad path throws
    // there. Thrown loose, it replaced the error that named the engines: the
    // caller saw a Node stack trace and no reason (found by an adversarial
    // review, 2026-12-10). The engine failure is the news; the file problem
    // is reported beside it.
    const { SourceRunError } = await vi.importActual<typeof import('./search.ts')>('./search.ts');
    // A directory cannot be opened for writing.
    const outputPath = tempDir('modsearch-o-flag-dir-');
    const failure = new SourceRunError(
      'Every engine for the web source failed.\n  - tavily: 401',
      [{ engine: 'tavily', ok: false, error: '401', durationSeconds: 0.1 }],
      'web',
    );
    const { stdout, stderr, loading } = await runCli(
      ['-q', 'anything', '-o', outputPath],
      Promise.resolve(),
      async () => {
        throw failure;
      },
    );
    await loading;
    const err = String(stderr.mock.calls.map((call) => call[0]).join(''));
    expect(err).toContain('Error: Every engine for the web source failed.');
    expect(err).toContain(`could not write ${outputPath}`);
    expect(String(stdout.mock.calls.map((call) => call[0]).join(''))).not.toContain('Wrote');
    expect(process.exitCode).toBe(1);
  });

  it('prints no envelope for a failure that is not an engine failure', async () => {
    // A bad flag or a config problem is the CLI's own error, not a source's
    // result: stdout stays empty so a caller does not parse a result that
    // never existed.
    const { stdout, stderr, loading } = await runCli(['-q', 'anything'], Promise.resolve(), async () => {
      throw new Error('Invalid --max-results: "abc" is not a number');
    });
    await loading;
    expect(String(stdout.mock.calls.map((call) => call[0]).join(''))).toBe('');
    expect(String(stderr.mock.calls.map((call) => call[0]).join(''))).toContain(
      'Error: Invalid --max-results',
    );
  });
});
