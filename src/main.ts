#!/usr/bin/env node

declare const __APP_VERSION__: string;

import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import {
  currentConfigPath,
  initConfigFile,
  describeIgnoredProjectFields,
  loadConfigFile,
  loadEffectiveConfig,
  renderEffectiveConfig,
  setConfigValue,
} from './config.ts';
import { buildCooldownController, clearAllCooldowns, currentStatePath } from './cooldown.ts';
import { formatDoctorReport, runDoctor } from './doctor.ts';
import { findEngine, listEngines } from './providers/index.ts';
import { MAX_RESULTS_CEILING } from './providers/limits.ts';
import { isSourceRunError, runSearch, unavailableEnvelope } from './search.ts';
import { waitForPendingKills } from './subprocess.ts';
import { readSecret } from './util/secretInput.ts';

if (process.env.MODSEARCH_NESTED) {
  process.stderr.write(
    'modsearch refused to run: it was started from inside an engine that modsearch itself spawned (recursion guard). An engine such as Grok Build tried to call modsearch instead of using its own search tools.\n',
  );
  process.exit(1);
}

/** How long a finished run may wait for abandoned work before it is ended. */
const EXIT_BACKSTOP_MS = 2_000;

/** Write and wait until the stream has taken it, so exiting cannot cut it short. */
function writeFully(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

const program = new Command();

program
  .name('modsearch')
  .description(
    'Plug-in web search and page fetch for models without native web access: query or URL in, structured JSON evidence out',
  )
  .version(__APP_VERSION__);

program
  .command('search', { isDefault: true })
  .description('Search the web or X, or fetch a page (default command)')
  .option('-q, --query <text>', 'Search query (or answer focus when combined with -u)')
  .option('-u, --url <url>', 'Fetch this web page instead of searching (this is the fetch mode; there is no separate fetch command)')
  .option('-o, --output <path>', 'Write result JSON to a file (stdout then carries a one-line summary instead of the full JSON)')
  .option(
    '-s, --source <list>',
    'Where to search: web, x, or web,x (default: web, or x when the query is about X)',
  )
  .option(
    '-e, --engine <name>',
    'Engine for this run, overriding config (antigravity-cli, tavily, exa, firecrawl, keenable, youcom, minimax, zhipu, minimax-websearch, grok-cli, local); a comma list (minimax,zhipu) is a strict chain',
  )
  .option(
    '--parallel',
    'Run the query across several engines at once (the --engine list when given, else the engines flagged parallel in config) and fuse the results',
  )
  .option('-m, --model <name>', 'Engine model, where the engine has one')
  .option('--prompt <text>', 'Extra constraints for this run')
  .option('--max-results <n>', 'Maximum number of search results', '8')
  .option('--timeout <ms>', 'Engine timeout in milliseconds', '180000')
  .option(
    '--deadline <ms>',
    'Wall-clock budget for the whole run in milliseconds, across every engine tried (default: none)',
  )
  .option('--workdir <path>', 'Working directory for engines that run a command')
  .option(
    '--allow-private-network',
    'Allow reserved address ranges for this run, for VPNs that map public hosts into them',
  )
  .action(async (options) => {
    let exitCode = 0;
    try {
      const timeoutMs = Number.parseInt(options.timeout, 10);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error('Invalid --timeout. Use a positive integer in milliseconds.');
      }

      let deadlineMs: number | undefined;
      if (options.deadline !== undefined) {
        deadlineMs = Number.parseInt(options.deadline, 10);
        if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
          throw new Error('Invalid --deadline. Use a positive integer in milliseconds.');
        }
      }

      const maxResults = Number.parseInt(options.maxResults, 10);
      if (!Number.isFinite(maxResults) || maxResults <= 0) {
        throw new Error('Invalid --max-results. Use a positive integer.');
      }
      // The cap is real, not a notice: engines differ in their own ceilings
      // (some hard-reject larger counts with a 400), so the run carries the
      // capped number and stderr says the ask was reduced.
      let effectiveMaxResults = maxResults;
      if (maxResults > MAX_RESULTS_CEILING) {
        effectiveMaxResults = MAX_RESULTS_CEILING;
        await writeFully(
          process.stderr,
          `Note: --max-results ${maxResults} was reduced to ${MAX_RESULTS_CEILING}; no engine returns more than ${MAX_RESULTS_CEILING} results.\n`,
        );
      }

      // Load the config once so the cooldown controller reads the same switch
      // the run does. Off returns no controller, and the run touches no state.
      const { config, project } = loadEffectiveConfig();
      const ignored = project && describeIgnoredProjectFields(project);
      if (ignored) {
        process.stderr.write(`${ignored}\n`);
      }
      const result = await runSearch({
        query: options.query,
        url: options.url,
        engine: options.engine,
        parallel: options.parallel === true,
        sources: options.source,
        model: options.model,
        prompt: options.prompt,
        timeoutMs,
        deadlineMs,
        // Count the deadline from process start, so Node startup and config
        // loading come out of the budget the caller is holding.
        deadlineStartedAt: performance.timeOrigin,
        maxResults: effectiveMaxResults,
        workdir: options.workdir,
        allowPrivateNetwork: options.allowPrivateNetwork,
        config,
        cooldown: buildCooldownController(config),
      });

      const output = JSON.stringify(result, null, 2);

      if (options.output) {
        const outputPath = path.resolve(options.output);
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, output, 'utf-8');
        // The full JSON lives in the file; a scripted caller's stdout carries a
        // one-line receipt instead of a second copy of ~15 KB of JSON.
        await writeFully(
          process.stdout,
          `Wrote ${outputPath} (mode=${result.mode}, ${result.results.length} source(s), status=${result.results
            .map((entry) => entry.status)
            .join('/')}).\n`,
        );
      } else {
        await writeFully(process.stdout, `${output}\n`);
      }

      // A fetch whose only source came back as an HTTP error page or an empty
      // shell (status "unavailable") must not exit 0: scripts and agents gate
      // on the exit code. Same for a run where nothing at all answered — the
      // serial path exits 1 too, with its envelope below. A search with at
      // least one answering source still exits 0.
      const anyUnavailable = result.results.some((entry) => entry.status === 'unavailable');
      const allUnavailable = result.results.length > 0 && result.results.every((entry) => entry.status === 'unavailable');
      if (allUnavailable || (result.mode === 'fetch' && anyUnavailable)) {
        exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let unwritableOutput: string | null = null;
      // A serial run whose one source ran out of engines used to leave stdout
      // empty and say why on stderr only — while the same failure under
      // --parallel answered with a JSON envelope. A caller that parses stdout
      // saw "no output" for one and `{status: "unavailable"}` for the other.
      // The envelope now goes out on both paths; the error text still leads on
      // stderr, and the exit code stays 1 either way.
      if (isSourceRunError(error)) {
        // The error names the source that ran out; `--source` is a comma
        // separated list, so it is not something to pick a character out of.
        const envelope = unavailableEnvelope(
          {
            mode: options.url ? 'fetch' : 'search',
            query: options.query ?? null,
            url: options.url ?? null,
          },
          error,
        );
        if (options.output) {
          // `-o` is honoured when nothing answered too: the file used to be
          // written on the success path only, so a caller that had asked for
          // it found nothing and had to parse stderr. It gets the same
          // envelope stdout would carry, and stdout keeps the receipt.
          const outputPath = path.resolve(options.output);
          try {
            fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            fs.writeFileSync(outputPath, JSON.stringify(envelope, null, 2), 'utf-8');
            await writeFully(
              process.stdout,
              `Wrote ${outputPath} (mode=${envelope.mode}, ${envelope.results.length} source(s), status=${envelope.results
                .map((entry) => entry.status)
                .join('/')}).\n`,
            );
          } catch (writeError) {
            // The engine failure is the news. A file that could not be
            // written is reported beside it, after it — never instead of it:
            // thrown loose from here, it replaced the error that named the
            // engines with a stack trace.
            unwritableOutput = `Error: could not write ${outputPath}: ${
              writeError instanceof Error ? writeError.message : String(writeError)
            }`;
          }
        } else {
          await writeFully(process.stdout, `${JSON.stringify(envelope, null, 2)}\n`);
        }
      }
      // The engine roster belongs on engine problems only: appending it to a
      // bad --max-results read as advice nobody asked for.
      const lines = /engine/i.test(message) && !message.includes('Known engines')
        ? [`Error: ${message}`, `Known engines: ${listEngines().join(', ')}`]
        : [`Error: ${message}`];
      await writeFully(process.stderr, `${lines.join('\n')}\n`);
      if (unwritableOutput) {
        await writeFully(process.stderr, `${unwritableOutput}\n`);
      }
      exitCode = 1;
    }
    // Wait for any pending SIGKILL so an engine that ignored SIGTERM is not
    // orphaned, then let the event loop end the process. Exiting on the spot
    // tore down fetch sockets mid-close, which aborts Node on Windows with a
    // libuv assertion after the result was already written (#38). Work the
    // run abandoned at its deadline (a DNS lookup the resolver has not
    // answered) can still hold the loop, so an unref'd backstop ends it.
    await waitForPendingKills();
    process.exitCode = exitCode;
    setTimeout(() => process.exit(exitCode), EXIT_BACKSTOP_MS).unref();
  });

program
  .command('doctor')
  .description('Diagnose config and routing on this machine (no quota, no network)')
  .option('--json', 'Print the report as JSON')
  .action((options: { json?: boolean }) => {
    try {
      const report = runDoctor();
      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatDoctorReport(report)}\n`);
      }
    } catch (error) {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  });

const config = program
  .command('config')
  .description(`Manage ${currentConfigPath()}. Optional: modsearch runs without it.`);

config
  .command('init')
  .description(`Create a starter config at ${currentConfigPath()}`)
  .option('--force', 'Overwrite an existing config file')
  .action((options: { force?: boolean }) => {
    try {
      const configPath = currentConfigPath();
      initConfigFile(configPath, Boolean(options.force));
      process.stdout.write(
        [
          `Created ${configPath}`,
          'Everything is optional. Things you can set:',
          '  modsearch config set engine <antigravity-cli|tavily|exa|firecrawl|keenable|youcom>   which engine searches',
          '  modsearch config set <engine>.<apiKey|bin|model|baseURL|channel|keylessFetch> <value>   engine settings (channel: zhipu only, auto|coding|rest)',
          '  modsearch config set cooldown <on|off>   quota cooldown failover (default on)',
          '  modsearch config set allowPrivateNetwork <true|false>   reach reserved/private ranges (default false)',
          'Search, page fetch, and X need no settings at all: keyless Firecrawl works out of the box.',
          '',
        ].join('\n'),
      );
    } catch (error) {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  });

config
  .command('set <key> [value]')
  .description(
    'Set a value, e.g. tavily.apiKey <key>, or search.engine tavily. Omit the value for an .apiKey to be prompted with the echo muted, so the key stays out of argv and shell history (a pipe works too: pbpaste | modsearch config set tavily.apiKey)',
  )
  .action(async (key: string, value: string | undefined) => {
    try {
      if (value === undefined) {
        // Only keys may be prompted for: every other field is ordinary
        // configuration, and omitting its value is a mistake worth naming.
        if (!key.endsWith('.apiKey')) {
          throw new Error(`${key} needs a value: modsearch config set ${key} <value>`);
        }
        // Validate the engine name BEFORE prompting: a typo must fail here,
        // not after the user has typed their key in (or, on a pipe, after a
        // line of someone's stdin has been consumed).
        const parts = key.split('.').filter(Boolean);
        const engineName = parts[0] === 'engines' ? parts[1] : parts[0];
        if (!engineName || !findEngine(engineName)) {
          throw new Error(
            `Unknown engine: ${engineName ?? key}. Known engines: ${listEngines().join(', ')}.`,
          );
        }
        value = await readSecret(`Enter the value for ${key} (input hidden): `);
      }
      setConfigValue(key, value);
      // The path the write actually used (MODSEARCH_HOME redirects it), not a
      // module-load constant that would name the wrong file.
      process.stdout.write(`Saved ${key} to ${currentConfigPath()}\n`);
    } catch (error) {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  });

config
  .command('show')
  .alias('get')
  .description('Print the effective config (file + env, source-tagged) with API keys masked')
  .action(() => {
    try {
      const global = loadConfigFile();
      const { project } = loadEffectiveConfig();
      process.stdout.write(`${renderEffectiveConfig(global, process.env, project)}\n`);
    } catch (error) {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  });

const state = program
  .command('state')
  .description(`Manage the quota cooldown state at ${currentStatePath()}`);

state
  .command('clear')
  .description(
    'Forget every engine cooldown, so all engines are tried at full priority again (engine health history is kept)',
  )
  .action(() => {
    try {
      const statePath = currentStatePath();
      clearAllCooldowns(statePath);
      process.stdout.write(`Cleared cooldown state (${statePath}).\n`);
    } catch (error) {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  });

// parseAsync: the hidden-prompt path in `config set` awaits user input.
await program.parseAsync(process.argv, { from: 'node' });
