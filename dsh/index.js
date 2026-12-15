// DeepSeek Harness (dsh) plugin: routes the harness's web capability through
// the modsearch CLI that ships in this very package. dsh already owns a web
// seam (`ctx.web`) with a native `web_search` tool over pluggable providers,
// so search plugs in as a provider instead of a competing tool: the model
// keeps the stable `web_search` schema and the UI keeps its citation cards,
// while the backend becomes modsearch's keyless engine chain. The two corpora
// dsh has no seam for, X and focused page reading, are registered as tools of
// their own; like modlens's `read_image`, a registered tool schema reaches
// the model on every request, so there is no trigger gamble. The engine is
// spawned from ../dist/main.js inside this package: no PATH lookup, no npx,
// the plugin and its engine version-lock together.
//
// Loaded via the cordis.patch.yml rows (see the package.json `dsh.bundle`
// manifest): one row mounts this plugin, one repoints the `web` seam's
// `searchProvider` at it. Engines, keys, and routing keep living in
// ~/.modsearch/config.json, shared with every harness.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHidden } from './spawnHidden.js';

const CLI_PATH = fileURLToPath(new URL('../dist/main.js', import.meta.url));
// Kept in lockstep with src/schema.ts by a repo test; the plugin file cannot
// import the TS source and stays fully dependency-free (node builtins only).
const SEARCH_OUTPUT_SCHEMA = JSON.parse(
  readFileSync(new URL('./search-schema.json', import.meta.url), 'utf8'),
);
const FETCH_OUTPUT_SCHEMA = JSON.parse(
  readFileSync(new URL('./fetch-schema.json', import.meta.url), 'utf8'),
);

// The CLI's --timeout is per engine, and a failed engine hands over to the
// next with a fresh budget, so each path also passes --deadline: the whole
// run's wall clock. The per-engine share stays well under the deadline so a
// failover engine still gets its turn, and the deadline stays under the
// harness budget so the run always ends in a result or the CLI's descriptive
// error, never the host's bare abort.
//
// Own tools: up to 120s per engine, 180s for the run, plus a cooperative
// backstop past the deadline.
const OWN_TOOL_ENGINE_TIMEOUT_MS = 120_000;
const OWN_TOOL_DEADLINE_MS = 180_000;
const OWN_TOOL_BACKSTOP_MS = OWN_TOOL_DEADLINE_MS + 20_000;
// The provider path runs under tool-web's budget (60s for the shipped search
// route): 40s for one engine leaves a fast fallback room inside a 55s run.
const PROVIDER_TIMEOUT_MS = 40_000;
const PROVIDER_DEADLINE_MS = 55_000;

export const name = 'modsearch';
export const inject = ['tools', 'web'];

export function apply(ctx, config = {}) {
  // The search provider's registration, kept so a settings save that moved
  // the built-in web_search switch can re-register it (see onBuiltinSwitchMoved).
  let providerDispose = null;
  if (config.searchProvider !== false) {
    providerDispose = registerSearchProvider(ctx, config);
  }
  // The fork's three-mode search tool. It sits BESIDE the seam's web_search
  // (which keeps the default priority chain and its citation cards) under the
  // name web_search_pro: a host preset instantiates the seam tool from its own
  // composition, so a same-named registration here would collide or silently
  // lose, and a mode-carrying tool needs to exist regardless of which preset
  // the profile booted.
  if (config.webSearchTool !== false) {
    registerWebSearchTool(ctx);
  }
  // Registered as raw JSON-Schema tool definitions (no dsh package imports:
  // the developer-preview registry accepts these and out-of-tree resolution
  // of @deepseek-ai/dsh-tools is not yet reliable), so this plugin owns its
  // own argument validation inside execute.
  if (config.xSearch !== false) {
    registerXSearchTool(ctx);
  }
  if (config.readPage !== false) {
    registerReadPageTool(ctx);
  }
  // The settings card. dsh web users have no terminal, so `modsearch config
  // set` is out of reach there and an engine key had no way in. The card the
  // browser half (dsh/client.js) contributes talks to the settings route
  // below rather than to a settings schema, because the values live in
  // ~/.modsearch/config.json, shared with the CLI and every other harness.
  //
  // webServer exists only under the web profile, and this cordis has no
  // optional-inject form, so both halves ride scoped ctx.inject calls: the
  // closure runs where the service exists and never runs where it does not.
  // A headless profile keeps the plugin's tools and search provider untouched.
  if (config.settingsCard !== false && typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      try {
        registerConfigRoute(scope, {
          // The built-in web_search is visible to an Agent while the seam's
          // searchReady() answers true, and that asks the selected provider's
          // ready(). A save that moved hideBuiltinWebSearch re-registers the
          // provider: the seam emits web/providers-changed on unregister and
          // on register, every tool-web instance re-asks each Agent, and the
          // next step of every Session declares web_search or drops it. No
          // restart. When the seam surface moved there is nothing to refresh.
          onBuiltinSwitchMoved: () => {
            // Null when the seam surface moved; undefined if a seam took the
            // registration and returned nothing. Either way there is nothing
            // to dispose and re-register.
            if (!providerDispose) {
              return;
            }
            providerDispose();
            providerDispose = registerSearchProvider(ctx, config);
          },
        });
      } catch (error) {
        console.error(`[modsearch] settings card route skipped: ${error}`);
      }
    });
    // From rc.7 to 0.1.6-alpha.1 the settings page dispatched plugin cards
    // by served settings namespace: a card rendered only when its slot key
    // matched a namespace the host answered for. The namespace registered
    // here is an empty pass-through, because its whole job is to make the
    // card dispatchable. The values stay in the config file behind the route
    // above. The schema is duck-typed to what the seam calls on it, callable
    // plus toJSON, so this plugin needs no dsh package import to describe
    // nothing.
    //
    // 0.1.6-alpha.2 moved the card to the Plugins page, keyed by package name,
    // and 0.1.7 removed the registry: its settings service only lists
    // `.volatile()` Config fields, which this plugin has none of. A host
    // without register has nothing to serve here, so the namespace is
    // skipped without a word.
    ctx.inject(['settings'], (scope) => {
      if (typeof scope.settings.register !== 'function') {
        return;
      }
      try {
        const passThrough = (value) => ({ ...(value ?? {}) });
        passThrough.toJSON = () => ({
          uid: 0,
          refs: { 0: { type: 'object', meta: { default: {} }, dict: {} } },
        });
        scope.settings.register('modsearch', passThrough, { base: {} });
      } catch (error) {
        console.error(`[modsearch] settings namespace skipped: ${error}`);
      }
    });
  }
}

/**
 * The web seam's search capability, backed by the modsearch engine chain
 * (Firecrawl keyless by default with no signup, agy by sign-in, Tavily and Exa
 * by key, with cooldown-aware fallback). `available()` must stay cheap and
 * offline, and the CLI plus its
 * router always ship, so it answers true and leaves the honest verdict to
 * execution: a run with no usable engine fails with the per-engine attempt
 * list, which beats a silent false here.
 *
 * `ready()` is the seam's per-Agent visibility check (dsh-tool-web asks it
 * through ctx.web.searchReady before an Agent sees web_search): false takes
 * the built-in tool off every Agent's list while the plugin's own
 * web_search_pro stays. `available()` must stay true regardless — a
 * configured provider that is unavailable makes the seam's selection throw,
 * and tool-web reads a failed selection as ready, so the tool would show up
 * and fail at execution instead. The switch is read per call from the shared
 * config, so the answer at agent/created is the file's, not a copy from load
 * time. Returns the registration's disposer for the re-registration above.
 */
function registerSearchProvider(ctx, config) {
  if (typeof ctx.web?.registerSearchProvider !== 'function') {
    // A developer-preview surface move: degrade to the tools-only plugin,
    // but say so in the harness log instead of vanishing.
    console.error('[modsearch] web seam has no registerSearchProvider; search provider skipped');
    return null;
  }
  const timeoutMs = config.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS;
  const deadlineMs = config.providerDeadlineMs ?? PROVIDER_DEADLINE_MS;
  return ctx.web.registerSearchProvider({
    id: 'modsearch',
    available: () => true,
    ready: async () => !builtinWebSearchHidden(readModsearchConfig()),
    async search(request, signal) {
      const args = [
        '-q',
        request.query,
        '--source',
        'web',
        '--timeout',
        String(timeoutMs),
        '--deadline',
        String(deadlineMs),
      ];
      if (typeof request.maxResults === 'number') {
        args.push('--max-results', String(request.maxResults));
      }
      const entry = await runCli(args, signal);
      const lines = [entry.summary];
      const uncertainty = Array.isArray(entry.uncertainty) ? entry.uncertainty : [];
      if (uncertainty.length > 0) {
        lines.push(`Uncertain: ${uncertainty.join('; ')}`);
      }
      return {
        content: lines.filter(Boolean).join('\n'),
        sources: toSources(entry.items),
        // The CLI already enforces --max-results; the seam re-caps regardless.
        truncated: false,
      };
    },
  });
}

/**
 * X (Twitter) search: the corpus the web seam has no notion of. Routed by the
 * CLI to Grok Build when it is installed and signed in; otherwise a web
 * engine stands in and the answer is marked degraded, so second-hand evidence
 * is explicit in the canonical value, never silent.
 *
 * All three tools this plugin registers declare `host: 'independent'`, the
 * mode the shipped web_search and web_fetch declare: the CLI runs on the dsh
 * host and reads its own config file there, so a call takes no execution
 * host wherever the Session's working directory lives. A definition that says
 * nothing is local-host only. A direct call still ran, because such a
 * definition resolves to the local host; but a call from inside a `run_code`
 * program inherits the program's target, and once the Session had selected a
 * remote execution host that call failed as HOST_UNSUPPORTED before the tool
 * ran.
 */
function registerXSearchTool(ctx) {
  ctx.tools.register({
    name: 'x_search',
    host: 'independent',
    description:
      'Search X (Twitter) posts through the modsearch bridge. Use for questions about posts, threads, accounts, or discussions on X: what someone posted, reactions to an event, sentiment in a community. Returns structured evidence with a summary, per-post items with URLs, and an uncertainty list. A degraded status means X itself was unreachable and a keyless web search answered second-hand. Run `npx modsearch-plus doctor` to inspect the resolved engines.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What to look for on X (accounts, topics, time bounds in plain words)',
        },
        max_results: {
          type: 'number',
          description: 'Maximum number of result items (default 8)',
        },
      },
      required: ['query'],
    },
    output: {
      schema: SEARCH_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderSearchEvidence(value) }],
      // Durable projection for the native citation card; derived only from
      // the canonical value, so it replays without re-running anything.
      presentationMeta: (_args, value) => ({ sources: toSources(value.items) }),
    },
    // The CLI enforces its own deadline; this is the cooperative backstop.
    timeoutMs: OWN_TOOL_BACKSTOP_MS,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({
      card: 'generic',
      title: 'x_search',
      kind: 'search',
      rawInput: args,
    }),
    presentResult: (_args, result) => {
      if (result.isError || !result.meta || !Array.isArray(result.meta.sources)) {
        return undefined;
      }
      return { card: 'web', kind: 'search', sources: result.meta.sources, truncated: false };
    },
    async execute(args, exec) {
      if (typeof args?.query !== 'string' || args.query.trim() === '') {
        throw new Error('x_search needs a non-empty string "query".');
      }
      const cliArgs = ['-q', args.query, '--source', 'x', ...ownToolBudget()];
      if (typeof args.max_results === 'number' && args.max_results > 0) {
        cliArgs.push('--max-results', String(Math.floor(args.max_results)));
      }
      const entry = await runCli(cliArgs, exec.signal);
      // The canonical value is the evidence plus its provenance; routing
      // details (attempts, durations, engine spend) stay operational.
      return {
        status: entry.status,
        source: entry.source,
        summary: entry.summary,
        items: Array.isArray(entry.items) ? entry.items : [],
        uncertainty: Array.isArray(entry.uncertainty) ? entry.uncertainty : [],
      };
    },
  });
}

/**
 * Focused page reading: fetch one URL and return evidence, optionally shaped
 * by an answer focus. Deliberately a tool of its own rather than a web-seam
 * fetch provider: the seam's fetch contract is safe raw retrieval (real
 * status code, undigested body) and excludes reading focus by design, while
 * this is an LLM-processed read with a summary, extracted content, links,
 * an uncertainty list, and operational warnings. The CLI blocks private-network
 * targets by default, and this tool exposes no override for that. dsh also
 * exposes its own raw web_fetch by default, so the description names the split.
 */
function registerReadPageTool(ctx) {
  ctx.tools.register({
    name: 'read_page',
    host: 'independent',
    description:
      'Read one web page through the modsearch bridge and return digested evidence: a summary, the extracted content, outgoing links, uncertainty, and operational warnings such as cloud fetching. Use it over web_fetch when you want the page digested or focused on one question (pass "query"), or when the page is rendered by JavaScript and a plain fetch returns an empty shell. Use web_fetch, where available, when you need the raw page text or the HTTP status code. Private-network URLs are blocked. Page reading needs no engine setup. Run `npx modsearch-plus doctor` to inspect the resolved route.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The http(s) URL to read',
        },
        query: {
          type: 'string',
          description:
            'Optional question to focus the reading on (e.g. "what are the rate limits")',
        },
      },
      required: ['url'],
    },
    output: {
      schema: FETCH_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderFetchEvidence(value) }],
    },
    timeoutMs: OWN_TOOL_BACKSTOP_MS,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({
      card: 'generic',
      title: 'read_page',
      kind: 'fetch',
      rawInput: args,
    }),
    async execute(args, exec) {
      if (typeof args?.url !== 'string' || !/^https?:\/\//i.test(args.url.trim())) {
        throw new Error('read_page needs an http(s) "url".');
      }
      const cliArgs = ['-u', args.url, ...ownToolBudget()];
      if (typeof args.query === 'string' && args.query.trim() !== '') {
        cliArgs.push('-q', args.query);
      }
      const entry = await runCli(cliArgs, exec.signal);
      return {
        summary: entry.summary,
        content: typeof entry.content === 'string' ? entry.content : '',
        ...(Array.isArray(entry.links) ? { links: entry.links } : {}),
        uncertainty: Array.isArray(entry.uncertainty) ? entry.uncertainty : [],
        warnings: Array.isArray(entry.warnings) ? entry.warnings : [],
      };
    },
  });
}

/**
 * The AI permission switches from ~/.modsearch/config.json, plain-JS read for
 * the tool path. Both default to false: without an explicit write the harness
 * AI routes by the configured priority chain and nothing else.
 */
function aiSettingsOf(config) {
  const ai = config && typeof config === 'object' && config.ai && typeof config.ai === 'object'
    ? config.ai
    : {};
  return { allowEngines: ai.allowEngines === true, allowParallel: ai.allowParallel === true };
}

/**
 * Whether the card took dsh's built-in web_search off the Agents' lists: a
 * top-level boolean in the shared config, and only `true` is ever written,
 * since the default is to leave the built-in tool alone. A hand-edited
 * "true" counts, the same tolerance the CLI gives `enabled`.
 */
function builtinWebSearchHidden(config) {
  return coerceBoolean(config?.hideBuiltinWebSearch) === true;
}

/**
 * The fork's three-mode search tool, web_search_pro. Three shapes behind two
 * permission switches the settings card owns:
 *
 * - default (no mode, no engines): the priority chain, one engine at a time,
 *   failing over down the user's drag order. Always available.
 * - `engines: [...]`: a strict chain of the named engines. Only when
 *   ai.allowEngines is on; otherwise the parameter is ignored and a warning
 *   says so, because a silent override is indistinguishable from obedience.
 * - `mode: "parallel"`: the parallel whitelist in one fused query. Only when
 *   ai.allowParallel is on; otherwise ignored with a warning. Every engine in
 *   the set really runs, so this is the switch that spends money.
 *
 * The schema always declares both parameters: a dynamic schema would need the
 * card's save to reach an already-running session, and the execute-time
 * permission check plus an honest warning is the same contract without the
 * machinery.
 */
function registerWebSearchTool(ctx) {
  ctx.tools.register({
    name: 'web_search_pro',
    host: 'independent',
    description:
      'Multi-mode web search through the modsearch engine chain. Default: the user\'s priority chain, one engine at a time with automatic failover. "engines" pins named engines for this run; "mode": "parallel" fans the query across several whitelisted engines at once and fuses the hits — every engine really bills, so reserve it for deep research. Reach for it whenever a task needs a specific engine or cross-checked research, or whenever the host offers no web_search.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What to look for, in plain words',
        },
        max_results: {
          type: 'number',
          description: 'Maximum number of fused result items (default 8)',
        },
        engines: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Engine names to force for this run, tried in order: firecrawl, keenable, youcom, antigravity-cli, tavily, exa, minimax, zhipu, minimax-websearch (e.g. ["minimax","zhipu"]). Only applied when the host allows AI engine selection; otherwise ignored with a warning.',
        },
        mode: {
          type: 'string',
          enum: ['priority', 'parallel'],
          description:
            '"parallel" fans the query out across the whitelisted engines at once and fuses the hits (deep research; every engine bills). Only applied when the host allows AI parallel search; otherwise ignored with a warning. Default "priority" runs the ordered chain.',
        },
      },
      required: ['query'],
    },
    output: {
      schema: SEARCH_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderSearchEvidence(value) }],
      presentationMeta: (_args, value) => ({ sources: toSources(value.items) }),
    },
    timeoutMs: OWN_TOOL_BACKSTOP_MS,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({
      card: 'generic',
      title: 'web_search',
      kind: 'search',
      rawInput: args,
    }),
    presentResult: (_args, result) => {
      if (result.isError || !result.meta || !Array.isArray(result.meta.sources)) {
        return undefined;
      }
      return { card: 'web', kind: 'search', sources: result.meta.sources, truncated: false };
    },
    async execute(args, exec) {
      if (typeof args?.query !== 'string' || args.query.trim() === '') {
        throw new Error('web_search_pro needs a non-empty string "query".');
      }
      const cliArgs = ['-q', args.query, '--source', 'web', ...ownToolBudget()];
      if (typeof args.max_results === 'number' && args.max_results > 0) {
        cliArgs.push('--max-results', String(Math.floor(args.max_results)));
      }
      const ai = aiSettingsOf(readModsearchConfig());
      const ignored = [];
      if (Array.isArray(args.engines) && args.engines.length > 0) {
        if (ai.allowEngines) {
          const names = args.engines.filter((name) => typeof name === 'string' && name.trim());
          if (names.length > 0) {
            cliArgs.push('-e', names.join(','));
          }
        } else {
          ignored.push(
            'engines was ignored: AI engine selection is switched off in the modsearch settings card.',
          );
        }
      }
      if (args.mode === 'parallel') {
        if (ai.allowParallel) {
          cliArgs.push('--parallel');
        } else {
          ignored.push(
            'mode parallel was ignored: AI parallel search is switched off in the modsearch settings card.',
          );
        }
      }
      const entry = await runCli(cliArgs, exec.signal);
      // The ignored parameters lead, in the summary and in the warnings. A
      // notice at the end of the result is easy to miss, and a model that
      // misses it may claim it searched with the engine it asked for — while
      // the chain answered instead.
      const summary =
        ignored.length > 0 ? `${ignored.join(' ')} ${entry.summary ?? ''}`.trim() : entry.summary;
      return {
        status: entry.status,
        source: entry.source,
        requestedSource: entry.requestedSource,
        engine: entry.engine,
        summary,
        items: Array.isArray(entry.items) ? entry.items : [],
        uncertainty: Array.isArray(entry.uncertainty) ? entry.uncertainty : [],
        warnings: [
          ...ignored,
          ...(Array.isArray(entry.warnings) ? entry.warnings : []),
        ],
        attempts: Array.isArray(entry.attempts) ? entry.attempts : [],
      };
    },
  });
}

/** The CLI budget flags for the plugin's own tools. */
function ownToolBudget() {
  return [
    '--timeout',
    String(OWN_TOOL_ENGINE_TIMEOUT_MS),
    '--deadline',
    String(OWN_TOOL_DEADLINE_MS),
  ];
}

/**
 * Run the CLI once and return the single source entry from its envelope.
 * Throws with the per-engine attempt trail when the run failed or the source
 * came back unavailable, so the harness error names what was actually tried.
 */
/**
 * The environment a spawned CLI needs. Electron exposes the desktop
 * executable as process.execPath, and its child must enter Node mode or the
 * CLI path and flags are handed back to the app.
 *
 * Project config is switched off: one dsh process serves every workspace and
 * a tool call does not say which one it came from, so the CLI's working
 * directory is dsh's own, not the workspace's. A project file found from
 * there would apply to every workspace at once.
 */
function childEnv() {
  return {
    ...process.env,
    MODSEARCH_PROJECT_CONFIG: 'off',
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
}

/**
 * The CLI this plugin spawns. Only the npm package ships dist/: a GitHub
 * source install (DSH's add dialog takes a repo URL) carries no build, and
 * the bare "Cannot find module" Node prints then names no way out.
 */
function cliPath() {
  const cli = process.env.MODSEARCH_DSH_CLI || CLI_PATH;
  if (!existsSync(cli)) {
    throw new Error(
      `modsearch's CLI build is missing (${cli}). This happens when the plugin was ` +
        'installed from its GitHub repository, which ships source only. Remove the ' +
        'plugin and add it again by package name: modsearch-plus',
    );
  }
  return cli;
}

async function runCli(args, signal) {
  const cli = cliPath();
  const { stdout, stderr, code } = await run(process.execPath, [cli, ...args], signal, childEnv());
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // No envelope at all — a plain crash before any answer. The exit code and
    // stderr carry the cause. A nonzero exit alone is not that: a fetch of a
    // 404 or an empty shell now exits 1 while still answering as an envelope,
    // and its page text must reach the caller instead of dying as an error.
    throw new Error(`modsearch failed (exit ${code}): ${(stderr || stdout).trim().slice(0, 500)}`);
  }
  const entry = Array.isArray(parsed.results) ? parsed.results[0] : undefined;
  if (!entry || typeof entry.summary !== 'string') {
    throw new Error('modsearch returned an envelope without a usable source entry');
  }
  if (entry.status === 'unavailable' && parsed.mode !== 'fetch') {
    // Nothing answered and there is no page text to fall back on. A fetch
    // keeps going: its uncertainty opens with "Treat this fetch as failed"
    // and the body still carries whatever the server answered with, which the
    // caller needs to see rather than an error in its place.
    const attempts = (Array.isArray(entry.attempts) ? entry.attempts : [])
      .map((attempt) => `${attempt.engine}: ${attempt.error ?? 'skipped'}`)
      .join('; ');
    throw new Error(
      `modsearch could not reach the requested source${attempts ? ` (${attempts})` : ''}. ` +
        'Run `npx modsearch-plus doctor` in a terminal to check the engine setup.',
    );
  }
  return entry;
}

/** Map CLI result items to the seam's citeable-source shape, dropping junk. */
function toSources(items) {
  if (!Array.isArray(items)) {
    return [];
  }
  return items
    .filter((item) => item && typeof item.url === 'string' && item.url !== '')
    .map((item) => ({
      url: item.url,
      ...(typeof item.title === 'string' && item.title !== '' ? { title: item.title } : {}),
      ...(typeof item.snippet === 'string' && item.snippet !== '' ? { snippet: item.snippet } : {}),
      ...(typeof item.published_at === 'string' && item.published_at !== ''
        ? { publishedAt: item.published_at }
        : {}),
    }));
}

function renderSearchEvidence(value) {
  const lines = [];
  if (value.status === 'degraded') {
    lines.push(
      `[X was unreachable; a ${value.source} search answered second-hand. Treat as indirect evidence.]`,
    );
  }
  lines.push(value.summary);
  // Routing facts ride in the rendered text, not only in the structured
  // value: which engine answered, and every warning — including the
  // "engines/mode was ignored" notices the permission gates add. A model that
  // cannot see them would believe a pinned engine was honored when it was
  // not, which is exactly the silent-override this tool exists to prevent.
  if (value.engine) {
    lines.push(`[answered by: ${value.engine}]`);
  }
  const warnings = Array.isArray(value.warnings) ? value.warnings : [];
  if (warnings.length > 0) {
    lines.push('', 'Warnings:');
    warnings.forEach((warning) => {
      lines.push(`- ${warning}`);
    });
  }
  const items = value.items ?? [];
  if (items.length > 0) {
    lines.push('', 'Results:');
    items.forEach((item, index) => {
      const dated = item.published_at ? ` (${item.published_at})` : '';
      const sources = Array.isArray(item.engines) && item.engines.length > 0
        ? ` [${item.engines.join(', ')}]`
        : '';
      lines.push(`${index + 1}. ${item.title}${dated} — ${item.url}${sources}`);
      if (item.snippet) {
        lines.push(`   ${item.snippet}`);
      }
    });
  }
  const uncertainty = value.uncertainty ?? [];
  if (uncertainty.length > 0) {
    lines.push('', `Uncertain: ${uncertainty.join('; ')}`);
  }
  return lines.join('\n');
}

const RENDER_CONTENT_CAP = 20_000;
const RENDER_LINK_CAP = 20;

function renderFetchEvidence(value) {
  const lines = [value.summary];
  const content = value.content?.trim();
  if (content) {
    lines.push(
      '',
      'Content:',
      content.length > RENDER_CONTENT_CAP ? `${content.slice(0, RENDER_CONTENT_CAP)}…` : content,
    );
  }
  const links = Array.isArray(value.links) ? value.links.slice(0, RENDER_LINK_CAP) : [];
  if (links.length > 0) {
    lines.push('', 'Links:');
    for (const link of links) {
      lines.push(`- ${link.text} — ${link.url}`);
    }
  }
  const uncertainty = value.uncertainty ?? [];
  if (uncertainty.length > 0) {
    lines.push('', `Uncertain: ${uncertainty.join('; ')}`);
  }
  const warnings = value.warnings ?? [];
  if (warnings.length > 0) {
    lines.push('', `Warnings: ${warnings.join('; ')}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Settings card, host half: it reads and writes ~/.modsearch/config.json, the
// same file the CLI edits, so a key set in the browser is the key every other
// harness uses. The browser never receives a key, only whether one is stored.
// ---------------------------------------------------------------------------

/** The engines the card offers, in the order the docs introduce them. */
const CARD_ENGINES = [
  'antigravity-cli',
  'tavily',
  'exa',
  'firecrawl',
  'keenable',
  'youcom',
  'minimax',
  'minimax-websearch',
  'zhipu',
  'grok-cli',
  'local',
];
/** The HTTP engines: the only ones with a key and an endpoint to configure. */
const KEYED_ENGINES = [
  'tavily',
  'exa',
  'firecrawl',
  'keenable',
  'minimax',
  'minimax-websearch',
  'zhipu',
];
/**
 * The engines that search with no key and no signup. The card used to carry
 * its own copy of this list (and of CARD_ENGINES); two lists that must agree
 * drift the first time one of them is edited, so the summary now hands the
 * card both and the card's copy is only the fallback for before the summary
 * arrives. A contract test in src/dshPlugin.test.ts pins the two sources
 * together.
 */
const KEYLESS_ENGINES = ['firecrawl', 'keenable', 'youcom'];
/**
 * Engines whose only role is X search. The probe asks each engine through its
 * own source: a social-only engine answers no web query, so probing it with
 * `--source web` failed every run and the traffic light reported a confusing
 * reason instead of the real one (installed? signed in?).
 */
const SOCIAL_ENGINES = new Set(['grok-cli']);
/** The only engine with a billing-channel mode. */
const ZHIPU_MODES = ['auto', 'coding', 'rest'];
/**
 * Environment variables that may carry the Zhipu key besides the bound
 * ZHIPU_API_KEY: harnesses and coding plans ship it under their own names,
 * and an engine working off those must not read as unconfigured.
 */
const ZHIPU_ENV_FALLBACKS = ['ZAI_API_KEY', 'ZHIPUAI_API_KEY', 'ZAI_CODING_CN_API_KEY', 'BIGMODEL_API_KEY'];
/**
 * Engines whose `model` setting a run actually reads. The others are shown
 * without the field rather than with one nothing is behind: the HTTP engines
 * ignore it, and grok-cli follows whatever Grok Build is signed in
 * with. The zhipu engine reads it as the REST search-engine code, and
 * minimax-websearch reads it as the model that runs the search.
 */
const MODEL_ENGINES = ['antigravity-cli', 'minimax-websearch', 'zhipu'];
/**
 * Every accepted spelling, mirroring CANONICAL_ENGINE in src/config.ts.
 * Settings saved under an alias are the same engine's settings, so the card
 * has to read and write them where they already are.
 */
const ENGINE_ALIASES = {
  antigravity: 'antigravity-cli',
  agy: 'antigravity-cli',
  grok: 'grok-cli',
  http: 'local',
  direct: 'local',
  'minimax-search': 'minimax',
};
/**
 * The variables that override the file per field, mirroring ENV_BINDINGS in
 * src/config.ts. A card that read only the file would show an empty form for
 * a container that exports its key, and call a working engine unconfigured.
 */
const ENGINE_ENV_BINDINGS = {
  tavily: { apiKey: 'TAVILY_API_KEY', baseURL: 'TAVILY_BASE_URL' },
  exa: { apiKey: 'EXA_API_KEY', baseURL: 'EXA_BASE_URL' },
  firecrawl: { apiKey: 'FIRECRAWL_API_KEY', baseURL: 'FIRECRAWL_BASE_URL' },
  keenable: { apiKey: 'KEENABLE_API_KEY', baseURL: 'KEENABLE_BASE_URL' },
  zhipu: { apiKey: 'ZHIPU_API_KEY', baseURL: 'ZHIPU_BASE_URL' },
  minimax: { apiKey: 'MINIMAX_API_KEY', baseURL: 'MINIMAX_BASE_URL' },
  'minimax-websearch': { apiKey: 'MINIMAX_API_KEY', baseURL: 'MINIMAX_BASE_URL' },
};

/** The canonical engine a stored name means, or '' when it names none. */
function canonicalEngine(name) {
  if (typeof name !== 'string') {
    return '';
  }
  const trimmed = name.trim().toLowerCase();
  if (CARD_ENGINES.includes(trimmed)) {
    return trimmed;
  }
  // Own properties only: a bare index walks the prototype chain, so
  // "constructor" would come back as a function and read as an engine.
  return Object.hasOwn(ENGINE_ALIASES, trimmed) ? ENGINE_ALIASES[trimmed] : '';
}

/** JSON objects only: null, arrays and prototype residents are not settings. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Match the CLI's hand-edited boolean handling without migrating the file. */
function coerceBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
  }
  return undefined;
}

/**
 * Whether an API-key value holds at least one real key. Keys may be separated
 * by commas or whitespace (the CLI's own split); any non-blank value counts,
 * so a list joined either way reads as configured.
 */
function hasApiKeys(value) {
  return (
    typeof value === 'string' &&
    value
      .split(',')
      .map((key) => key.trim())
      .some((key) => key !== '')
  );
}

/**
 * The modsearch data directory: MODSEARCH_HOME when set (e2e and multi-host
 * isolation — os.homedir() only follows USERPROFILE, so a redirected DSH_HOME
 * does nothing for this path on Windows), else ~/.modsearch, the one file
 * every harness shares.
 */
function modsearchDataDir() {
  const env = process.env.MODSEARCH_HOME;
  return env && env.trim() !== '' ? env.trim() : join(homedir(), '.modsearch');
}

function modsearchConfigPath() {
  return join(modsearchDataDir(), 'config.json');
}

/**
 * The shared config, verbatim. Only a missing file reads as empty: a file
 * that exists but cannot be parsed is somebody's configuration, and a card
 * that treated it as empty would overwrite it on the next save.
 *
 * Deliberately not the CLI's loadConfigFile: that one migrates legacy shapes
 * on the way in, and a save is not the moment to rewrite a file the user did
 * not ask about. What the card does not own, it does not touch.
 */
function readModsearchConfig() {
  const file = modsearchConfigPath();
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {};
    }
    throw new Error(`cannot read ${file}: ${error?.message ?? error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error?.message ?? error}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${file} does not hold a JSON object`);
  }
  return parsed;
}

/** The file entry keys holding one engine's settings: its own, plus aliases. */
function fileKeysFor(engine, config) {
  const engines = isPlainObject(config.engines) ? config.engines : {};
  return Object.keys(engines).filter((key) => canonicalEngine(key) === engine);
}

/**
 * One engine's file settings, alias entries merged the way the CLI merges
 * them: in file order, so a later entry wins, exactly as migrateLegacyConfig
 * folds them.
 */
function fileSettingsFor(engine, config) {
  const engines = isPlainObject(config.engines) ? config.engines : {};
  let settings = {};
  for (const key of fileKeysFor(engine, config)) {
    if (isPlainObject(engines[key])) {
      settings = { ...settings, ...engines[key] };
    }
  }
  return settings;
}

/** One engine's environment settings, per field, as engineSettings applies them. */
function envSettingsFor(engine, env = process.env) {
  const settings = {};
  const bindings = Object.hasOwn(ENGINE_ENV_BINDINGS, engine) ? ENGINE_ENV_BINDINGS[engine] : {};
  for (const [field, variable] of Object.entries(bindings)) {
    const value = typeof env[variable] === 'string' ? env[variable].trim() : '';
    if (value !== '' && (field !== 'apiKey' || hasApiKeys(value))) {
      settings[field] = value;
    }
  }
  // The bound variable is the name `config show` reports, but the engine also
  // reads the vendor's other env spellings; a key under one of those means the
  // engine is configured and the card must say so.
  if (engine === 'zhipu' && settings.apiKey === undefined) {
    for (const variable of ZHIPU_ENV_FALLBACKS) {
      const value = typeof env[variable] === 'string' ? env[variable].trim() : '';
      if (value !== '' && hasApiKeys(value)) {
        settings.apiKey = value;
        settings.apiKeyEnvVariable = variable;
        break;
      }
    }
  }
  return settings;
}

/**
 * What the card is allowed to know: every engine's endpoint and model, plus
 * whether a key is stored and where it came from, and never the key itself. A
 * browser that cannot read a secret cannot leak one, and cannot write a blank
 * one back over it either.
 */
function engineSummary(config = readModsearchConfig(), env = process.env) {
  const engines = {};
  for (const name of CARD_ENGINES) {
    const fromFile = fileSettingsFor(name, config);
    const fromEnv = envSettingsFor(name, env);
    const fileKey = hasApiKeys(fromFile.apiKey);
    const envKey = hasApiKeys(fromEnv.apiKey);
    engines[name] = {
      baseURL: fromEnv.baseURL ?? (typeof fromFile.baseURL === 'string' ? fromFile.baseURL : ''),
      model: typeof fromFile.model === 'string' ? fromFile.model : '',
      // The billing-channel mode; only zhipu reads it. An absent or unknown
      // value is the built-in default (auto), which is also what the card
      // shows when nothing is stored.
      channel:
        name === 'zhipu' && ZHIPU_MODES.includes(String(fromFile.channel).toLowerCase())
          ? String(fromFile.channel).toLowerCase()
          : 'auto',
      hasKey: envKey || fileKey,
      enabled: coerceBoolean(fromFile.enabled) !== false,
      // Parallel participation and the drag position: undefined means out of
      // the parallel set and no drag override respectively.
      parallel: coerceBoolean(fromFile.parallel) === true,
      priority: typeof fromFile.priority === 'number' ? fromFile.priority : null,
      // An environment key wins over a file key at run time, so a card that
      // reported the file's would explain the wrong thing when a save appears
      // to change nothing.
      keySource: envKey ? 'env' : fileKey ? 'file' : null,
    };
  }
  return {
    // Three states kept apart: pinned to an engine, pinned by one of its
    // aliases (reported canonically), or not pinned at all, which means the
    // chain picks by availability.
    engine: canonicalEngine(config.engine),
    engines,
    keyed: KEYED_ENGINES,
    // The card's two engine lists come from here too, so the card and the host
    // can never disagree about which engines exist or which are keyless.
    cardEngines: CARD_ENGINES,
    keyless: KEYLESS_ENGINES,
    models: MODEL_ENGINES,
    ai: aiSettingsOf(config),
    hideBuiltinWebSearch: builtinWebSearchHidden(config),
    // The last real outcome per engine, straight from the state file: this is
    // what the traffic lights render, and a probe (POST /modsearch/probe)
    // refreshes it by running real searches through the CLI.
    health: readHealthState().engineHealth,
  };
}

/** The state file next to the config file, same directory, same posture. */
function modsearchStatePath() {
  return join(dirname(modsearchConfigPath()), 'state.json');
}

/** Corrupt or missing state reads as no history; never throws. */
function readHealthState() {
  try {
    const parsed = JSON.parse(readFileSync(modsearchStatePath(), 'utf8'));
    const health =
      parsed && typeof parsed === 'object' && parsed.engineHealth && typeof parsed.engineHealth === 'object'
        ? parsed.engineHealth
        : {};
    const engineHealth = {};
    for (const [engine, entry] of Object.entries(health)) {
      if (entry && typeof entry === 'object' && typeof entry.ok === 'boolean' && typeof entry.at === 'string') {
        engineHealth[canonicalEngine(engine)] = entry;
      }
    }
    return { engineHealth };
  } catch {
    return { engineHealth: {} };
  }
}

/**
 * Apply one card submission to the shared file. Only the card's three concerns
 * can move: the engine preference, the named engine's own key, endpoint and
 * model, and automatic participation. `bin`, `allowPrivateNetwork`, `cooldown`
 * and `keylessFetch` stay CLI only, and every other key is copied through.
 *
 * An absent or empty `apiKey` leaves the stored one alone: the card never
 * receives a key, so it must never be able to clear one by submitting the
 * blank field it was shown.
 */
function applyCardSettings(patch) {
  const config = readModsearchConfig();
  const builtinBefore = builtinWebSearchHidden(config);
  if (patch?.engine !== undefined) {
    const pin = typeof patch.engine === 'string' ? patch.engine.trim() : '';
    if (pin === '') {
      // Empty is the CLI's own spelling of automatic, not a missing value.
      config.engine = '';
    } else {
      const engine = canonicalEngine(pin);
      if (!CARD_ENGINES.includes(engine)) {
        throw new Error(`unknown engine: ${patch.engine}`);
      }
      config.engine = engine;
    }
  }
  // AI permission switches. false is the default, so only an explicit true
  // needs to live in the file; a false un-sets it, same shape as enabled.
  if (isPlainObject(patch?.ai)) {
    config.ai = { ...(isPlainObject(config.ai) ? config.ai : {}) };
    for (const field of ['allowEngines', 'allowParallel']) {
      const value = patch.ai[field];
      if (typeof value !== 'boolean') {
        continue;
      }
      if (value) {
        config.ai[field] = true;
      } else {
        delete config.ai[field];
      }
    }
    if (Object.keys(config.ai).length === 0) {
      delete config.ai;
    }
  }
  // The built-in web_search switch, same shape: off is the default, so a
  // false un-sets it.
  if (typeof patch?.hideBuiltinWebSearch === 'boolean') {
    if (patch.hideBuiltinWebSearch) {
      config.hideBuiltinWebSearch = true;
    } else {
      delete config.hideBuiltinWebSearch;
    }
  }
  // The drag ordering: a full list of search-engine names, first is tried
  // first. Every named engine that the file actually configures gets a
  // consecutive priority; a search engine the list omits loses any stored
  // priority and falls back to the built-in order. `local` is a fetcher and
  // never takes a position.
  if (Array.isArray(patch?.order)) {
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error('the "engines" section of the config file is not an object');
    }
    config.engines = { ...config.engines };
    const named = new Set();
    let position = 0;
    patch.order.forEach((name) => {
      const engine = canonicalEngine(typeof name === 'string' ? name : '');
      if (!CARD_ENGINES.includes(engine) || engine === 'local') {
        throw new Error(`engine ${name} cannot take a chain position`);
      }
      named.add(engine);
      const holders = fileKeysFor(engine, config);
      // A chain position for a KEYED engine the file never configured stays a
      // position on the card only. Writing `{ priority: N }` here used to
      // mint a config entry out of thin air, which flipped an engine the user
      // never set up (an uninstalled grok-cli, an unsigned-in antigravity-cli)
      // into the automatic chain with no enabled:false to hold it back.
      //
      // A keyless engine (firecrawl, keenable, youcom) is different: it needs
      // no key and is in the chain by default, so a priority entry cannot
      // switch it on — and skipping it lost the drag: the card showed the new
      // order, the file kept none of it, and the next load restored the
      // built-in one. Its position is written under its own name.
      const keyless = KEYLESS_ENGINES.includes(engine);
      if (holders.length === 0 && !keyless) {
        return;
      }
      position += 1;
      const target = holders.length > 0 ? holders[holders.length - 1] : engine;
      if (config.engines[target] !== undefined && !isPlainObject(config.engines[target])) {
        throw new Error(`the "engines.${target}" entry of the config file is not an object`);
      }
      config.engines[target] = { ...config.engines[target], priority: position };
    });
    for (const engine of CARD_ENGINES) {
      if (engine === 'local' || named.has(engine)) {
        continue;
      }
      for (const holder of fileKeysFor(engine, config)) {
        if (!isPlainObject(config.engines[holder])) {
          throw new Error(`the "engines.${holder}" entry of the config file is not an object`);
        }
        const settings = { ...config.engines[holder] };
        delete settings.priority;
        if (Object.keys(settings).length === 0) {
          delete config.engines[holder];
        } else {
          config.engines[holder] = settings;
        }
      }
    }
  }
  // Parallel participation. true joins the parallel set; false (the default)
  // removes the flag rather than storing it.
  if (isPlainObject(patch?.parallel)) {
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error('the "engines" section of the config file is not an object');
    }
    config.engines = { ...config.engines };
    for (const rawName of Object.keys(patch.parallel)) {
      const engine = canonicalEngine(rawName);
      if (!CARD_ENGINES.includes(engine)) {
        throw new Error(`unknown engine: ${rawName}`);
      }
      const value = patch.parallel[rawName];
      if (typeof value !== 'boolean') {
        continue;
      }
      const holders = fileKeysFor(engine, config);
      if (!value) {
        for (const holder of holders) {
          if (!isPlainObject(config.engines[holder])) {
            throw new Error(`the "engines.${holder}" entry of the config file is not an object`);
          }
          const settings = { ...config.engines[holder] };
          delete settings.parallel;
          if (Object.keys(settings).length === 0) {
            delete config.engines[holder];
          } else {
            config.engines[holder] = settings;
          }
        }
        continue;
      }
      const target = holders.length > 0 ? holders[holders.length - 1] : engine;
      if (config.engines[target] !== undefined && !isPlainObject(config.engines[target])) {
        throw new Error(`the "engines.${target}" entry of the config file is not an object`);
      }
      config.engines[target] = { ...config.engines[target], parallel: true };
    }
  }
  // Engine fields are edited one engine at a time, named by `target`. Absent
  // means this save touched no engine settings, which is what a pin-only save
  // looks like.
  if (patch?.target !== undefined) {
    const engine = canonicalEngine(patch.target);
    if (!CARD_ENGINES.includes(engine)) {
      throw new Error(`unknown engine: ${patch.target}`);
    }
    if (
      !KEYED_ENGINES.includes(engine) &&
      (patch.apiKey !== undefined || patch.baseURL !== undefined)
    ) {
      throw new Error(`${engine} takes no API key or base URL`);
    }
    if (!MODEL_ENGINES.includes(engine) && patch.model !== undefined) {
      throw new Error(`${engine} takes no model setting`);
    }
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error('the "engines" section of the config file is not an object');
    }
    // Write where the read takes effect: the last entry holding this engine's
    // settings is the one the merge lets win, so a key saved under an alias is
    // updated rather than shadowed by a second copy the CLI never reads.
    const holders = fileKeysFor(engine, config);
    const target = holders.length > 0 ? holders[holders.length - 1] : engine;
    config.engines = { ...config.engines };
    if (config.engines[target] !== undefined && !isPlainObject(config.engines[target])) {
      throw new Error(`the "engines.${target}" entry of the config file is not an object`);
    }
    const settings = { ...config.engines[target] };
    if (patch.baseURL !== undefined) {
      const baseURL = typeof patch.baseURL === 'string' ? patch.baseURL.trim() : '';
      if (baseURL === '') {
        // Empty unsets the override, back to the official endpoint.
        delete settings.baseURL;
      } else if (!/^https?:\/\//i.test(baseURL)) {
        // The same rule the CLI applies, and for the same reason: this host
        // receives the engine's API key.
        throw new Error(
          `invalid base URL: ${baseURL}. Use a full http(s) URL, e.g. https://api.example.com`,
        );
      } else {
        settings.baseURL = baseURL;
      }
    }
    if (patch.model !== undefined) {
      const model = typeof patch.model === 'string' ? patch.model.trim() : '';
      if (model === '') {
        delete settings.model;
      } else {
        settings.model = model;
      }
    }
    const apiKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : '';
    if (apiKey !== '') {
      settings.apiKey = apiKey;
    }
    config.engines[target] = settings;
  }
  // The zhipu engine's billing-channel mode. It is its own field rather than
  // part of the engine-field save: the channel belongs to the zhipu engine,
  // not to whichever engine the card happens to be editing.
  if (patch?.channel !== undefined) {
    const channel = typeof patch.channel === 'string' ? patch.channel.trim().toLowerCase() : '';
    if (!ZHIPU_MODES.includes(channel)) {
      throw new Error(`invalid channel: ${patch.channel}. Use auto, coding, or rest.`);
    }
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error('the "engines" section of the config file is not an object');
    }
    config.engines = { ...config.engines };
    const holders = fileKeysFor('zhipu', config);
    const target = holders.length > 0 ? holders[holders.length - 1] : 'zhipu';
    if (config.engines[target] !== undefined && !isPlainObject(config.engines[target])) {
      throw new Error(`the "engines.${target}" entry of the config file is not an object`);
    }
    const settings = { ...config.engines[target] };
    // auto is the built-in default, so the file keeps holding only the
    // choices that depart from it.
    if (channel === 'auto') {
      delete settings.channel;
    } else {
      settings.channel = channel;
    }
    if (Object.keys(settings).length === 0) {
      delete config.engines[target];
    } else {
      config.engines[target] = settings;
    }
  }
  // Automatic routing grants. Missing means this save did not touch the
  // engine chain. `true` removes the override because enabled is the built-in
  // default. Only an opt-out needs to exist in the file.
  if (isPlainObject(patch?.enabled)) {
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error('the "engines" section of the config file is not an object');
    }
    config.engines = { ...config.engines };
    for (const engine of CARD_ENGINES) {
      const enabled = patch.enabled[engine];
      if (typeof enabled !== 'boolean') {
        continue;
      }
      const holders = fileKeysFor(engine, config);
      if (enabled) {
        // Remove every alias override. Deleting only the last one could expose
        // an earlier `enabled: false` that the merged config would then read.
        for (const holder of holders) {
          if (!isPlainObject(config.engines[holder])) {
            throw new Error(`the "engines.${holder}" entry of the config file is not an object`);
          }
          const settings = { ...config.engines[holder] };
          delete settings.enabled;
          if (Object.keys(settings).length === 0) {
            delete config.engines[holder];
          } else {
            config.engines[holder] = settings;
          }
        }
        continue;
      }
      const target = holders.length > 0 ? holders[holders.length - 1] : engine;
      if (config.engines[target] !== undefined && !isPlainObject(config.engines[target])) {
        throw new Error(`the "engines.${target}" entry of the config file is not an object`);
      }
      config.engines[target] = { ...config.engines[target], enabled: false };
    }
  }
  writeConfigFile(config);
  // What the host must act on beyond the file: the search provider's ready()
  // reads the switch per call, so a moved switch needs the seam to re-ask
  // every Agent, which the caller triggers by re-registering the provider.
  return { builtinSwitchMoved: builtinWebSearchHidden(config) !== builtinBefore };
}

/**
 * Write the config back the way src/config.ts writes it: a fresh 0600 file in
 * the same directory, renamed into place. writeFileSync's mode only applies
 * when it CREATES the file, so rewriting an existing 0644 config would land
 * the new key world-readable until the chmod.
 */
function writeConfigFile(config) {
  const file = modsearchConfigPath();
  // A symlink here would write through to wherever it points, so it is
  // refused rather than followed: the CLI writes a real file, and anything
  // else is a setup this card should not silently honor.
  try {
    if (lstatSync(file).isSymbolicLink()) {
      throw new Error(`${file} is a symlink; edit the file it points at instead`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const tmp = join(dir, `.config.${unique}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // the rename failure is the error worth reporting
    }
    throw error;
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort on platforms without POSIX modes
  }
}

/**
 * The read-only readiness list behind the card's auto-mode section: which
 * engines are set up on this machine. `doctor --json` already answers that
 * without network or quota, so the route spawns the CLI this package ships
 * and lifts the per-engine verdicts out of its roles. Cached briefly, since
 * one probe costs a process start and re-expanding the card should not re-pay
 * it, and keyed by the CLI path so a different binary is a different answer.
 */
const READINESS_TTL_MS = 60_000;
const READINESS_TIMEOUT_MS = 20_000;
/** Search first: the card is about searching, and it is the configured role. */
const READINESS_ROLES = ['search', 'social', 'fetch'];
let readinessCache = null;

async function engineReadiness() {
  const cli = process.env.MODSEARCH_DSH_CLI || CLI_PATH;
  if (readinessCache !== null && readinessCache.cli === cli) {
    if (Date.now() - readinessCache.at < READINESS_TTL_MS) {
      return readinessCache.value;
    }
  }
  try {
    // Bounded and abortable: a probe that hung would hang the card's expand,
    // and the card can live without this section.
    const { stdout, code } = await run(
      process.execPath,
      [cli, 'doctor', '--json'],
      AbortSignal.timeout(READINESS_TIMEOUT_MS),
      childEnv(),
    );
    if (code !== 0) {
      return null;
    }
    const roles = JSON.parse(stdout)?.roles;
    if (!Array.isArray(roles)) {
      return null;
    }
    const found = new Map();
    // The order the candidates arrive in, which is the order a run walks
    // them. Kept beside the verdicts so the list can be handed over in it.
    const order = [];
    const ordered = [...roles].sort(
      (a, b) => READINESS_ROLES.indexOf(a?.role) - READINESS_ROLES.indexOf(b?.role),
    );
    for (const role of ordered) {
      for (const candidate of Array.isArray(role?.candidates) ? role.candidates : []) {
        const engine = canonicalEngine(candidate?.engine);
        // An engine judged by its own role, once: firecrawl serves search and
        // fetch with different verdicts, and the card is about search.
        if (!CARD_ENGINES.includes(engine) || found.has(engine)) {
          continue;
        }
        found.set(engine, {
          engine,
          role: typeof role.role === 'string' ? role.role : '',
          ready: candidate.ready === true,
          reason: typeof candidate.reason === 'string' ? candidate.reason : '',
          keySource: candidate.keySource ?? null,
        });
        // The order the candidates came in is the order a run walks them:
        // the user's priorities, then the built-in order for the rest. Putting
        // the built-in list in front of it threw that order away, so the card
        // showed the documented order whatever the user had arranged, and a
        // saved arrangement snapped back to it.
        order.push(engine);
      }
    }
    const value = order.map((name) => found.get(name));
    readinessCache = { cli, at: Date.now(), value };
    return value;
  } catch {
    return null;
  }
}

/**
 * Whether this request came from a page the browser is showing.
 *
 * The route registry hands out the raw HTTP server, so a route does not
 * inherit the harness' own authentication: without a policy of its own, a
 * page open in the browser could post to this route and have the engine
 * settings rewritten, or spend the operator's quota on probes.
 *
 * The browser says which it is. A cross-site request carries
 * `Sec-Fetch-Site: cross-site`, and an Origin that is not this host's own.
 * A request with neither is a command-line tool or a local script: those are
 * allowed, because covering the route is the deployment's job (the route
 * does not sit behind the harness' authentication).
 */
function isCrossSiteRequest(req) {
  const headers = req && req.headers ? req.headers : {};
  const site = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'] : '';
  if (site === 'cross-site') {
    return true;
  }
  const origin = typeof headers.origin === 'string' ? headers.origin : '';
  if (origin === '') {
    return false;
  }
  try {
    const originHost = new URL(origin).host;
    const host = typeof headers.host === 'string' ? headers.host : '';
    return originHost !== host;
  } catch {
    // An Origin that does not parse is not this host's origin.
    return true;
  }
}

/**
 * GET /modsearch/config: the summary above. POST: one card submission.
 * Deployment authentication must cover this route. The raw webServer registry
 * does not inherit dsh Connection authentication, and the plugin applies no
 * Host, Origin, or Fetch Metadata policy of its own.
 *
 * The registry hands back a disposer and ties it to nobody's lifetime, and
 * the server outlives this plugin: the Plugins page switches a bundle off and
 * on without a restart. Held by an effect, the route goes when the plugin
 * does. Left loose, it kept serving the config file for a plugin that was off
 * and made the next switch-on a duplicate registration.
 *
 * `hooks.onBuiltinSwitchMoved` runs after a save moved hideBuiltinWebSearch.
 * A failure there is logged and the save still answers 200: the file already
 * holds the switch, so the Agents created from here on see its answer; only
 * the Agents that exist at that moment keep the previous one until a restart.
 */
function registerConfigRoute(ctx, hooks = {}) {
  const route = {
    name: 'modsearch-config',
    kind: 'exact',
    path: '/modsearch/config',
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (isCrossSiteRequest(req)) {
        // A page in the browser must not drive this route.
        send(403, { error: 'cross-site request refused' });
        return;
      }
      if (req.method === 'GET') {
        try {
          const summary = engineSummary();
          if (new URL(req.url, 'http://localhost').searchParams.has('doctor')) {
            // null when the probe failed: the card then shows no readiness
            // section rather than inventing one.
            summary.readiness = await engineReadiness();
          }
          send(200, summary);
        } catch (error) {
          send(409, { error: String(error?.message ?? error) });
        }
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      try {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 64 * 1024) {
            send(413, { error: 'config payload too large' });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        const moved = applyCardSettings(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        // The cached verdict was about the file this save just rewrote. Serving
        // it for another minute would tell the card an engine is still unset
        // right after the key that sets it was stored.
        readinessCache = null;
        if (moved.builtinSwitchMoved) {
          try {
            hooks.onBuiltinSwitchMoved?.();
          } catch (error) {
            console.error(
              `[modsearch] built-in web_search switch saved, but the search provider was not re-registered: ${error}`,
            );
          }
        }
        send(200, engineSummary());
      } catch (error) {
        send(400, { error: String(error?.message ?? error) });
      }
    },
  };
  // The traffic-light probe: one real search per requested engine, through
  // the CLI (which records health as any run does), so the card's lights come
  // from evidence rather than optimism. This genuinely bills every engine it
  // probes — the card confirms with the user before calling, and the body must
  // name the engines (an empty list is a 400, never "all of them").
  const probe = {
    name: 'modsearch-probe',
    kind: 'exact',
    path: '/modsearch/probe',
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (isCrossSiteRequest(req)) {
        // A probe spends real quota, so a page in the browser must not be
        // able to trigger one.
        send(403, { error: 'cross-site request refused' });
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      try {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 16 * 1024) {
            send(413, { error: 'probe payload too large' });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const requested = Array.isArray(body?.engines)
          ? body.engines
              .map((name) => canonicalEngine(typeof name === 'string' ? name : ''))
              .filter((name) => CARD_ENGINES.includes(name) && name !== 'local')
          : [];
        // An empty list is refused rather than widened to every keyed engine.
        // The default used to be "all seven", so a mistyped body (or no body
        // at all) spent real quota on engines nobody asked about; a caller
        // that means every engine names every engine. The cross-site check
        // above keeps a browser page from reaching here at all, so the only
        // callers are this card and a local script, and both can spell the
        // list out.
        if (requested.length === 0) {
          send(400, {
            error:
              'engines list required: name the engines to probe, e.g. {"engines":["tavily"]}',
          });
          return;
        }
        const names = [...new Set(requested)].slice(0, 10);
        const probeQuery =
          typeof body?.query === 'string' && body.query.trim() !== ''
            ? body.query.trim().slice(0, 200)
            : 'connectivity probe';
        const results = await Promise.all(
          names.map(async (name) => {
            const startedAt = Date.now();
            // Each engine through its own source: the explicit `-e` is a hard
            // force with no fallback, so the failure this reports is the
            // engine's own, whatever source it serves.
            const source = SOCIAL_ENGINES.has(name) ? 'x' : 'web';
            try {
              await runCli(
                ['-q', probeQuery, '-e', name, '--source', source, '--max-results', '1',
                 '--timeout', '45000', '--deadline', '60000'],
                AbortSignal.timeout(70_000),
              );
              return { engine: name, ok: true, durationSeconds: (Date.now() - startedAt) / 1000 };
            } catch (error) {
              return {
                engine: name,
                ok: false,
                error: String(error?.message ?? error).slice(0, 300),
                durationSeconds: (Date.now() - startedAt) / 1000,
              };
            }
          }),
        );
        send(200, { results, health: readHealthState().engineHealth });
      } catch (error) {
        send(400, { error: String(error?.message ?? error) });
      }
    },
  };
  ctx.effect(() => ctx.webServer.register(route), 'modsearch: settings route');
  ctx.effect(() => ctx.webServer.register(probe), 'modsearch: probe route');
}

// The half of the settings card that lives on this side of the socket,
// reachable from the test suite the way client.js exposes `__card`. It reads
// and writes a real file and a real environment, so it is tested against both
// rather than only through the HTTP route.
export const __config = { engineSummary, applyCardSettings, modsearchConfigPath };

function run(command, args, signal, env) {
  return new Promise((resolve, reject) => {
    const child = spawnHidden(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ stdout, stderr, code }));
  });
}
