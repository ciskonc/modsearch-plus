import { engineSettings, loadEffectiveConfig, type ModsearchConfig } from './config.ts';
import { coolingEntry, isTransientRateLimit, type CooldownController } from './cooldown.ts';
import {
  enginesForRole,
  type EngineOutput,
  type EngineRequest,
  type RunMode,
  type SearchEngine,
  type Source,
} from './providers/index.ts';
import { parseSources, planRun, SOURCE_ROLE, type SourcePlan } from './router.ts';
import { runCommand } from './subprocess.ts';
import { ApiKeyFailureError, isApiKeyFailure, splitApiKeys } from './util/apiKeys.ts';
import { recordHealth } from './util/health.ts';
import { canonicalUrlKey, dedupeUrlVariants } from './util/paths.ts';
import { redactSecrets } from './util/redact.ts';

export interface RunSearchOptions {
  query?: string;
  url?: string;
  /** Engine override for this run, e.g. `tavily`; a comma list is a chain. */
  engine?: string;
  /**
   * Run the query across several engines at once instead of one chain. The
   * engines are the explicit --engine list when one was given, else the
   * engines flagged `parallel: true` in config. Each engine answers
   * independently under its own timeout; the hits fuse with reciprocal rank
   * fusion, deduplicated by URL. Search mode only, and every engine in the
   * set is really called, so everything bills.
   */
  parallel?: boolean;
  /** Source list, e.g. `web,x`. Undefined decides from the query. */
  sources?: string;
  model?: string;
  prompt?: string;
  /** Per-engine budget: each attempt gets this long. */
  timeoutMs?: number;
  /**
   * Wall-clock budget for the whole run, counted from its start. Each attempt
   * gets the smaller of `timeoutMs` and what is left, and an engine whose turn
   * comes after the budget is spent is skipped. Absent means no run-wide cap,
   * so a chain of N engines may take up to N times `timeoutMs`.
   */
  deadlineMs?: number;
  /**
   * Epoch milliseconds the deadline counts from. Defaults to the start of this
   * run. The CLI passes its process start, so Node startup and config loading
   * come out of the same budget the caller is holding.
   */
  deadlineStartedAt?: number;
  maxResults?: number;
  workdir?: string;
  /** One-off override for the local engine's private network guard. */
  allowPrivateNetwork?: boolean;
  /** Injected config, for tests. Loaded from ~/.modsearch/config.json otherwise. */
  config?: ModsearchConfig;
  env?: NodeJS.ProcessEnv;
  /**
   * Quota cooldown for this run: orders the chain away from spent engines and
   * records or clears their state as the run plays out. Absent means the
   * cooldown is off (the switch, or a caller that does not use it), and routing
   * is exactly as it was before cooldowns existed.
   */
  cooldown?: CooldownController;
}

/** How well this entry served the source that was requested. */
export type SourceStatus = 'ok' | 'degraded' | 'unavailable';

/** One try at one engine, in the order they were attempted. */
export interface EngineAttempt {
  engine: string;
  /** Zero-based configured key index. Present only when an engine has multiple keys. */
  keyIndex?: number;
  /** True when the engine returned a result, false when it failed or was skipped. */
  ok: boolean;
  /** Present only when `ok` is false: the failure message. */
  error?: string;
  /** How long this attempt took, or null when nothing ran. */
  durationSeconds: number | null;
  /** US-dollar cost this attempt reported, where the engine tracks one (exa). Absent otherwise. */
  cost?: number;
  /** Credits this attempt spent, where the engine tracks them (firecrawl). Absent otherwise. */
  credits?: number;
}

/** The spend an engine reported on its usage: exa dollars, firecrawl credits. */
function engineSpend(usage: unknown): { cost?: number; credits?: number } {
  if (!usage || typeof usage !== 'object') {
    return {};
  }
  const record = usage as Record<string, unknown>;
  const spend: { cost?: number; credits?: number } = {};
  if (typeof record.costDollars === 'number') {
    spend.cost = record.costDollars;
  }
  if (typeof record.creditsUsed === 'number') {
    spend.credits = record.creditsUsed;
  }
  return spend;
}

/** One source's answer. Engine result fields are flattened in beside them. */
export interface SourceResult {
  /** The corpus this entry actually came from. May differ from requestedSource. */
  source: Source;
  /** The corpus that was asked for. Equals `source` unless the run degraded. */
  requestedSource: Source;
  /** Which engine answered, or null when the source was unreachable. */
  engine: string | null;
  model?: string;
  /**
   * `ok`: served the requested source. `degraded`: a stand-in corpus answered
   * (e.g. the web answering an X request, so it is second-hand). `unavailable`:
   * nothing could serve the source, and `items` is empty.
   */
  status: SourceStatus;
  /**
   * Routing and runtime warnings for this source: an engine that failed and was
   * replaced, a degrade to a stand-in corpus, a config typo, the local engine's
   * "no synthesis" and "private network allowed" notices. These are about how
   * the answer was produced, not about the facts in it.
   */
  warnings: string[];
  /** Every engine tried for this source, in order, with per-try outcome. */
  attempts: EngineAttempt[];
  durationSeconds: number | null;
  [resultField: string]: unknown;
}

export interface RunSearchResult {
  mode: RunMode;
  query: string | null;
  url: string | null;
  /** Always an array, one entry per source, so the shape never changes. */
  results: SourceResult[];
  meta: {
    generatedAt: string;
    durationSeconds: number;
  };
}

const DEFAULT_TIMEOUT_MS = 180_000;
// Give the engine's own timeout a chance to fire first; SIGTERM is the backstop.
const KILL_GRACE_MS = 30_000;
// Under a run deadline the grace is short, so an engine that ignores its own
// timeout cannot spend the time a fallback engine was meant to have.
const DEADLINE_KILL_GRACE_MS = 5_000;

/**
 * A source ran out of engines. Carries the per-engine attempts so a multi-source
 * run can surface them in the source's `attempts` instead of losing them to the
 * throw. Its message is unchanged from the old plain Error, so the single-source
 * path (which lets this reach the CLI) prints exactly what it always did.
 */
export class SourceRunError extends Error {
  /** The source the run was serving; the CLI's envelope must name it, not guess it. */
  readonly source: Source;

  constructor(
    message: string,
    readonly attempts: EngineAttempt[],
    source: Source = 'web',
  ) {
    super(message);
    this.name = 'SourceRunError';
    this.source = source;
  }
}

/** Turn a source that exhausted its engines into an explicit unavailable entry. */
function failedSourceEntry(plan: Pick<SourcePlan, 'source'>, error: unknown): SourceResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    source: plan.source,
    requestedSource: plan.source,
    engine: null,
    status: 'unavailable',
    summary: '',
    items: [],
    uncertainty: [],
    warnings: [message],
    attempts: error instanceof SourceRunError ? error.attempts : [],
    durationSeconds: null,
  };
}

/** Whether an error is a source running out of engines (and carries its attempts). */
export function isSourceRunError(error: unknown): error is SourceRunError {
  return error instanceof SourceRunError;
}

/**
 * The envelope for a run that ran out of engines on its single source: the
 * same `unavailable` entry the parallel and multi-source paths answer with.
 * The serial path throws out of `runSearch` (its message is the CLI's own
 * error text), and the CLI prints this envelope on stdout beside that error so
 * a scripted caller gets JSON either way — the exit code stays 1.
 * The source comes from the error itself: the CLI's `--source` is a comma
 * separated list, and taking "the first one" from it once yielded `"w"`.
 */
export function unavailableEnvelope(
  options: { mode: RunMode; query: string | null; url: string | null },
  error: SourceRunError,
): RunSearchResult {
  const attempts = error.attempts ?? [];
  const durationSeconds = attempts.reduce((sum, attempt) => sum + (attempt.durationSeconds ?? 0), 0);
  return {
    mode: options.mode,
    query: options.query,
    url: options.url,
    results: [failedSourceEntry({ source: error.source }, error)],
    meta: { generatedAt: new Date().toISOString(), durationSeconds: Number(durationSeconds.toFixed(3)) },
  };
}

export function resolveMode(query?: string, url?: string): RunMode {
  const hasQuery = Boolean(query?.trim());
  const hasUrl = Boolean(url?.trim());

  if (!hasQuery && !hasUrl) {
    throw new Error('Provide a search query (-q) or a URL to fetch (-u).');
  }

  return hasUrl ? 'fetch' : 'search';
}

export function validateUrl(url: string): string {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error(`Fetch URL must start with http:// or https://, got: ${trimmed}`);
  }
  return trimmed;
}

export async function runSearch(options: RunSearchOptions): Promise<RunSearchResult> {
  const startedAt = Date.now();
  const query = options.query?.trim() || undefined;
  const url = options.url?.trim() ? validateUrl(options.url) : undefined;
  const mode = resolveMode(query, url);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = options.env ?? process.env;
  const config = options.config ?? loadEffectiveConfig().config;

  const plans = planRun({
    mode,
    query,
    config,
    requestedEngine: options.engine,
    requestedSources: options.sources === undefined ? undefined : parseSources(options.sources),
    env,
    cooldown: options.cooldown
      ? { state: options.cooldown.state, now: options.cooldown.now }
      : undefined,
  });

  const deadline =
    options.deadlineMs === undefined
      ? undefined
      : {
          at: (options.deadlineStartedAt ?? startedAt) + options.deadlineMs,
          ms: options.deadlineMs,
        };
  const context = { mode, query, url, timeoutMs, deadline, config, env, options };

  // Parallel mode is a search-only shape: one query fanned out across several
  // engines at once, fused into a single entry. Everything else keeps the
  // serial failover path below, untouched. A run where every engine failed is
  // still an envelope — parallel is the mode most likely to fail everywhere at
  // once (paid engines run out together), and the caller parses the output as
  // JSON regardless.
  if (options.parallel === true && mode === 'search') {
    let result: SourceResult;
    try {
      result = await runParallelSearch(context);
    } catch (error) {
      result = failedSourceEntry(plans[0], error);
    }
    return {
      mode,
      query: query ?? null,
      url: url ?? null,
      results: [result],
      meta: {
        generatedAt: new Date().toISOString(),
        durationSeconds: (Date.now() - startedAt) / 1000,
      },
    };
  }

  // Run every source's plan concurrently and reassemble in request order, so a
  // web,x run costs about the time of its slowest source, not their sum.
  // Promise.all preserves index order regardless of which settled first.
  const results = await Promise.all(
    plans.map((plan) =>
      runOneSource(plan, context).catch((error): SourceResult => {
        // A single-source run keeps its exact prior behavior: the failure
        // propagates and the CLI exits. With more than one source, one source
        // failing must not sink the others, so it becomes an explicit
        // unavailable entry, matching the router's own unavailable semantics.
        if (plans.length === 1) {
          throw error;
        }
        return failedSourceEntry(plan, error);
      }),
    ),
  );

  return {
    mode,
    query: query ?? null,
    url: url ?? null,
    results,
    meta: {
      generatedAt: new Date().toISOString(),
      durationSeconds: (Date.now() - startedAt) / 1000,
    },
  };
}

/** Reciprocal rank fusion constant; 60 is the field-standard dampener. */
const RRF_K = 60;

interface ParallelEngineOutput {
  engine: SearchEngine;
  ok: boolean;
  entry?: EngineOutput;
  error?: string;
  durationSeconds: number;
}

/**
 * A parallel launch that starts every engine in the same tick stacks all the
 * requests on the same second: two engines sharing one key (minimax and
 * minimax-websearch read one key) and vendor per-account concurrency caps
 * (exa starts refusing at eight or so concurrent requests) see a spike a
 * staggered launch never produces. The step is small enough that the
 * engines' own timeouts, not the stagger, still dominate the wall clock, and
 * it stops growing after 24 engines (six seconds) — past every chain this
 * CLI ships, so no two engines ever share a launch tick.
 */
const LAUNCH_STAGGER_MS = 250;
const LAUNCH_STAGGER_MAX_STEP = 24;
/** The single backoff wait before a transient rate-limit refusal is retried. */
const RATE_RETRY_BACKOFF_MS = 2_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One retry for a transient rate limit: a parallel set that launches together
 * can trip a vendor's per-account concurrency cap even when each individual
 * engine is well under it, and that kind of cap clears in seconds. Retried
 * only when the run's budget can absorb the wait plus a real second attempt —
 * a deadline about to expire just reports the refusal. A quota failure (a
 * spent budget) is never retried; waiting does not refill it.
 */
async function attemptWithRateRetry<T>(
  attempt: () => Promise<T>,
  deadline?: RunDeadline,
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!isTransientRateLimit(error)) {
      throw error;
    }
    const leftMs = deadline ? deadline.at - Date.now() : Number.POSITIVE_INFINITY;
    if (leftMs <= RATE_RETRY_BACKOFF_MS + 1_000) {
      throw error;
    }
    await delay(RATE_RETRY_BACKOFF_MS);
    return attempt();
  }
}

/**
 * One query, many engines at once. The engine set is an explicit --engine
 * list when one was given, else every search engine flagged `parallel: true`
 * in config; a run that resolves to no engine names the gap instead of
 * guessing. Each engine answers on its own under the full per-engine timeout,
 * failures do not touch their siblings, and the successes are fused with
 * reciprocal rank fusion, deduplicated by URL, each hit carrying the engines
 * that returned it.
 */
async function runParallelSearch(context: {
  mode: RunMode;
  query?: string;
  url?: string;
  timeoutMs: number;
  deadline?: RunDeadline;
  config: ModsearchConfig;
  env: NodeJS.ProcessEnv;
  options: RunSearchOptions;
}): Promise<SourceResult> {
  const { mode, query, url, timeoutMs, deadline, config, env, options } = context;
  const startedAt = Date.now();

  // The plan gives the availability-filtered search chain; the parallel set
  // is the explicit list when given, else the whitelist slice of that chain.
  // The cooldown rides along exactly as it does on the serial path — without
  // it a cooling key was re-called for real in parallel while the serial run
  // correctly skipped it.
  const plans = planRun({
    mode,
    query,
    config,
    requestedEngine: options.engine,
    env,
    cooldown: options.cooldown
      ? { state: options.cooldown.state, now: options.cooldown.now }
      : undefined,
  });
  const webPlan = plans.find((plan) => plan.source === 'web');
  const chain = (webPlan?.engine
    ? [webPlan.engine!, ...plans[0].fallbacks]
    : []
  ).filter(Boolean) as SearchEngine[];
  // An engine named in the request but dropped from the chain is a fact the
  // caller needs: it changes what the run covered and what it billed. The
  // notes carry why each one was dropped.
  const planNotes = webPlan?.notes ?? [];

  const explicitList = options.engine?.trim();
  const set = explicitList
    ? chain
    : chain.filter((engine) => engineSettings(engine.name, config, env).parallel === true);

  const attempts: EngineAttempt[] = [];
  if (set.length === 0) {
    const hint = explicitList
      ? `No engine from the list could serve the parallel run.`
      : `No engine is flagged for parallel search. Tick engines in the settings card, or run: modsearch config set <engine>.parallel true`;
    // The plan notes name what was dropped and why (a typo, a role mismatch):
    // without them an all-typo parallel run reads as a bare "no engines" with
    // no cause, which is the exact gap the serial path closed.
    throw new SourceRunError(
      [`Parallel search has no engines to run. ${hint}`, ...planNotes].join('\n'),
      [],
      'web',
    );
  }

  // One attempt per engine: the first configured key, its own timeout budget.
  // Key rotation stays a serial-path concern; a parallel run reports the
  // failure per engine rather than retrying inside it. The launch is
  // staggered and a transient rate limit gets one backoff retry — the two
  // constants above runParallelSearch explain why.
  const outcomes = await Promise.all(
    set.map(async (engine, index): Promise<ParallelEngineOutput> => {
      const settings = engineSettings(engine.name, config, env);
      const model = options.model || settings.model || engine.defaultModel;
      const apiKeys = splitApiKeys(settings.apiKey);
      const apiKey = apiKeys[0];
      const engineStartedAt = Date.now();
      const attemptOnce = () =>
        withinTime(
          engine.name,
          engine.execute!({
            mode,
            query,
            url,
            model,
            maxResults: options.maxResults,
            extraPrompt: options.prompt,
            workdir: options.workdir,
            timeoutMs,
            settings: { ...settings, apiKey },
            apiKeySecrets: apiKeys,
            allowPrivateNetwork:
              options.allowPrivateNetwork === true || config.allowPrivateNetwork === true,
          }),
          deadline ? Math.max(1_000, deadline.at - Date.now()) : timeoutMs,
        );
      try {
        if (index > 0) {
          await delay(LAUNCH_STAGGER_MS * Math.min(index, LAUNCH_STAGGER_MAX_STEP));
        }
        const output = await attemptWithRateRetry(attemptOnce, deadline);
        const durationSeconds = (Date.now() - engineStartedAt) / 1000;
        recordHealth(engine.name, { ok: true, durationSeconds });
        attempts.push({
          engine: engine.name,
          ok: true,
          durationSeconds,
          ...engineSpend(output.meta.usage),
        });
        return { engine, ok: true, entry: output, durationSeconds };
      } catch (error) {
        const message = redactSecrets(
          error instanceof Error ? error.message : String(error),
          apiKeys,
        );
        const durationSeconds = (Date.now() - engineStartedAt) / 1000;
        recordHealth(engine.name, { ok: false, error: message, durationSeconds });
        attempts.push({ engine: engine.name, ok: false, error: message, durationSeconds });
        return { engine, ok: false, error: message, durationSeconds };
      }
    }),
  );

  const succeeded = outcomes.filter((outcome) => outcome.ok && outcome.entry);
  if (succeeded.length === 0) {
    // The envelope must say why nothing answered. A run whose explicit engine
    // list was all typos never launched anything, so `outcomes` is empty and
    // per-engine errors alone would read as a bare "failed" with no cause —
    // the plan notes (unknown engine, availability, cooldown) are the reason.
    throw new SourceRunError(
      [
        'Every engine in the parallel run failed.',
        ...planNotes,
        ...outcomes.map((outcome) => `  - ${outcome.engine.name}: ${outcome.error ?? 'failed'}`),
      ]
        .join('\n'),
      attempts,
      'web',
    );
  }

  const maxResults = options.maxResults ?? 10;
  const rawHits = succeeded.reduce((sum, outcome) => {
    const items = (outcome.entry!.result as { items?: unknown }).items;
    return sum + (Array.isArray(items) ? items.length : 0);
  }, 0);
  const fused = fuseParallelOutputs(
    succeeded.map((outcome) => ({ engine: outcome.engine.name, entry: outcome.entry! })),
    maxResults,
  );

  const warnings = [
    // An engine the caller asked for but the chain dropped is the first thing
    // to know: it changes what the run covered and what it billed.
    ...planNotes,
    ...outcomes.map((outcome) =>
      outcome.ok
        ? `The ${outcome.engine.name} engine answered in ${outcome.durationSeconds.toFixed(1)}s.`
        : `The ${outcome.engine.name} engine failed: ${outcome.error}`,
    ),
  ];

  return {
    source: 'web',
    requestedSource: 'web',
    engine: `parallel:${succeeded.map((outcome) => outcome.engine.name).join('+')}`,
    model: options.model,
    status: 'ok',
    warnings,
    attempts,
    durationSeconds: (Date.now() - startedAt) / 1000,
    summary: `Parallel query across ${outcomes.length} engine(s): ${succeeded.length} answered, fused into ${fused.length} unique result(s)${rawHits > fused.length ? ` from ${rawHits} raw hit(s)` : ''} (reciprocal rank fusion, deduplicated by URL). Each item lists the engines that returned it.`,
    items: fused,
    uncertainty: [
      ...(succeeded.length < outcomes.length
        ? [`${outcomes.length - succeeded.length} engine(s) in the parallel set failed; the fusion covers only the engines that answered.`]
        : []),
      ...(fused.length < rawHits
        ? [`${rawHits - fused.length} raw hit(s) were dropped while fusing and capping at ${maxResults} result(s); the items shown are the top-ranked survivors, not everything the engines returned.`]
        : []),
    ],
  };
}

/**
 * Reciprocal rank fusion over per-engine result lists. An URL seen in several
 * engines rises (its scores add) and carries every engine that returned it;
 * an URL only one engine found keeps that engine's name. The first engine to
 * return a hit donates its title/snippet/date.
 */
function fuseParallelOutputs(
  outputs: Array<{ engine: string; entry: EngineOutput }>,
  limit: number,
): Array<Record<string, unknown>> {
  const byUrl = new Map<
    string,
    { item: Record<string, unknown>; engines: Set<string>; score: number }
  >();
  for (const { engine, entry } of outputs) {
    const items = Array.isArray((entry.result as { items?: unknown }).items)
      ? ((entry.result as { items: Array<Record<string, unknown>> }).items ?? [])
      : [];
    items.forEach((item, index) => {
      const link = typeof item.url === 'string' ? item.url : '';
      const key = canonicalUrlKey(link) ?? (link || `no-url:${engine}:${index}`);
      const seen = byUrl.get(key);
      if (seen) {
        seen.engines.add(engine);
        seen.score += 1 / (RRF_K + index + 1);
      } else {
        byUrl.set(key, {
          item: { ...item, engines: [engine] },
          engines: new Set([engine]),
          score: 1 / (RRF_K + index + 1),
        });
      }
    });
  }
  return [...byUrl.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((seen) => ({ ...seen.item, engines: [...seen.engines] }));
}

async function runOneSource(
  plan: SourcePlan,
  context: {
    mode: RunMode;
    query?: string;
    url?: string;
    timeoutMs: number;
    deadline?: RunDeadline;
    config: ModsearchConfig;
    env: NodeJS.ProcessEnv;
    options: RunSearchOptions;
  },
): Promise<SourceResult> {
  const { mode, query, url, timeoutMs, deadline, config, env, options } = context;

  // The source was asked for but nothing can serve it. Return an explicit
  // empty entry rather than dropping the slot, so a consumer sees it was
  // requested and came back empty on purpose.
  if (plan.unavailable) {
    return {
      source: plan.source,
      requestedSource: plan.source,
      engine: null,
      status: 'unavailable',
      summary: '',
      items: [],
      // The router's notes (e.g. the X-degrade caveat) are about routing, not
      // facts, so they belong in warnings. Nothing ran, so no attempts.
      uncertainty: [],
      warnings: plan.notes,
      attempts: [],
      durationSeconds: null,
    };
  }

  const candidates = [plan.engine, ...plan.fallbacks].filter(Boolean) as SearchEngine[];

  if (candidates.length === 0) {
    // A typo in --engine (or forcing an engine into a role it does not have)
    // is the actual problem, and the plan notes name it. Stop there: the
    // generic "no engine on this machine" pitch below would then claim engines
    // are missing that are in fact configured and working.
    if (plan.notes.some((note) => note.includes('--engine'))) {
      throw new SourceRunError(plan.notes.join(' '), [], plan.source);
    }
    const base = noEngineMessage(SOURCE_ROLE[plan.source] === 'social' ? 'social' : mode);
    throw new SourceRunError(
      plan.notes.length > 0 ? `${plan.notes.join(' ')}\n${base}` : base,
      [],
      plan.source,
    );
  }

  const controller = options.cooldown;
  const failures: string[] = [];
  const attempts: EngineAttempt[] = [];
  // Global network policy for the run: the config's top-level switch, or the
  // --allow-private-network flag as a one-off override for this run.
  const allowPrivateNetwork =
    options.allowPrivateNetwork === true || config.allowPrivateNetwork === true;
  // Notes about engines that hit a quota wall this run, surfaced on the entry
  // that finally answers so the reader sees who is now cooling and until when.
  const cooldownNotes: string[] = [];
  for (const engine of candidates) {
    const failuresBeforeEngine = failures.length;
    const settings = engineSettings(engine.name, config, env);
    const model = options.model || settings.model || engine.defaultModel;
    const apiKeys = splitApiKeys(settings.apiKey);
    const configuredKeyRuns =
      apiKeys.length > 0
        ? apiKeys.map((apiKey, keyIndex) => ({ apiKey, keyIndex }))
        : [{ apiKey: undefined, keyIndex: undefined }];
    const keyRuns = controller
      ? [
          ...configuredKeyRuns.filter(
            (run) =>
              run.keyIndex === undefined ||
              !coolingEntry(controller.state, engine.name, controller.now, run.keyIndex),
          ),
          ...configuredKeyRuns.filter(
            (run) =>
              run.keyIndex !== undefined &&
              coolingEntry(controller.state, engine.name, controller.now, run.keyIndex),
          ),
        ]
      : configuredKeyRuns;

    let output: EngineOutput | undefined;
    let successfulStartedAt = 0;
    let successfulKeyIndex: number | undefined;
    for (let runIndex = 0; runIndex < keyRuns.length; runIndex += 1) {
      const keyRun = keyRuns[runIndex];
      const budget = attemptBudget(timeoutMs, deadline);
      if (!budget) {
        // The run is out of time: record the engine as skipped rather than
        // starting it, so the trail shows the deadline, not a silent gap.
        const message = `skipped: the run deadline of ${deadline?.ms} ms was used up before it could start.`;
        failures.push(`${engine.name}: ${message}`);
        attempts.push({ engine: engine.name, ok: false, error: message, durationSeconds: null });
        break;
      }
      const startedAt = Date.now();
      try {
        output = await callEngine(
          engine,
          {
            mode,
            query,
            url,
            model,
            maxResults: options.maxResults,
            extraPrompt: options.prompt,
            workdir: options.workdir,
            timeoutMs: budget.engineTimeoutMs,
            settings: { ...settings, apiKey: keyRun.apiKey },
            apiKeySecrets: apiKeys,
            allowPrivateNetwork,
          },
          budget.killAfterMs,
        );
        successfulStartedAt = startedAt;
        successfulKeyIndex = keyRun.keyIndex;
        recordHealth(engine.name, {
          ok: true,
          durationSeconds: (Date.now() - startedAt) / 1000,
        });
        break;
      } catch (error) {
        // Engines redact their own errors, but attempts and warnings travel into
        // output and model contexts, so the record gets the belt too.
        const message = redactSecrets(
          error instanceof Error ? error.message : String(error),
          apiKeys,
        );
        recordHealth(engine.name, {
          ok: false,
          error: message,
          durationSeconds: (Date.now() - startedAt) / 1000,
        });
        const keyLabel = apiKeys.length > 1 ? ` (API key ${Number(keyRun.keyIndex) + 1})` : '';
        failures.push(`${engine.name}${keyLabel}: ${message}`);
        attempts.push({
          engine: engine.name,
          ...(apiKeys.length > 1 ? { keyIndex: keyRun.keyIndex } : {}),
          ok: false,
          error: message,
          durationSeconds: (Date.now() - startedAt) / 1000,
        });
        // A lasting failure (quota, region lock) is remembered so a later run
        // fails over first. A transient one (rate limit, timeout) records nothing.
        if (controller) {
          const entry = controller.record(engine.name, error, keyRun.keyIndex);
          if (entry) {
            const keyNote = keyRun.keyIndex === undefined ? '' : ` API key ${keyRun.keyIndex + 1}`;
            cooldownNotes.push(
              `The ${engine.name} engine${keyNote} hit a lasting limit (quota or region) and is now cooling until ${entry.until}.`,
            );
          }
        }
        const hasNextKey = runIndex + 1 < keyRuns.length;
        if (hasNextKey && isApiKeyFailure(error)) {
          continue;
        }
        break;
      }
    }

    if (!output) {
      continue;
    }

    const durationSeconds = (Date.now() - successfulStartedAt) / 1000;
    // Surface the engine's own spend (exa dollars, firecrawl credits) on the
    // attempt, when it reported any. The orchestrator otherwise drops it.
    attempts.push({
      engine: engine.name,
      ...(apiKeys.length > 1 ? { keyIndex: successfulKeyIndex } : {}),
      ok: true,
      durationSeconds,
      ...engineSpend(output.meta.usage),
    });
    // This engine answered, so clear any cooldown it was carrying from before.
    // Unless the answer came from somewhere else because the key was spent:
    // then the key is still out of credit, and clearing its cooldown would put
    // it back at the front of the chain to be refused again next run.
    if (output.meta.keyFailure) {
      // The failure carries the vendor's reset time when it has one, so the
      // recorded cooldown lands on the real reset rather than the default
      // window — the same precision a direct failure would have had.
      const failure = new ApiKeyFailureError(output.meta.keyFailure.message);
      if (typeof output.meta.keyFailure.resetAt === 'number') {
        Object.assign(failure, { resetAt: output.meta.keyFailure.resetAt });
      }
      const entry = controller?.record(
        engine.name,
        failure,
        successfulKeyIndex,
      );
      if (entry) {
        const keyNote = successfulKeyIndex === undefined ? '' : ` API key ${successfulKeyIndex + 1}`;
        cooldownNotes.push(
          `The ${engine.name} engine${keyNote} is out of credit and is now cooling until ${entry.until}; the answer came from another route.`,
        );
      }
    } else {
      controller?.clear(engine.name, successfulKeyIndex);
    }

    // Routing and runtime warnings, kept apart from the engine's epistemic
    // uncertainty. Config typos and degrade caveats travel on the plan.
    const warnings = [...plan.notes, ...cooldownNotes, ...(controller?.warnings ?? [])];
    if (failures.length > 0) {
      const rotatedWithinEngine =
        failuresBeforeEngine === 0 &&
        failures.length > failuresBeforeEngine &&
        successfulKeyIndex !== undefined;
      warnings.push(
        rotatedWithinEngine && successfulKeyIndex !== undefined
          ? `Rotated to ${engine.name} API key ${successfulKeyIndex + 1} after: ${failures.join(' | ')}`
          : `Fell back to ${engine.name} after: ${failures.join(' | ')}`,
      );
      // A web engine answering an X request is second-hand evidence whether the
      // X engine was missing or died mid-run.
      if (plan.degradeNote && !engine.roles.includes('social')) {
        warnings.push(plan.degradeNote);
      }
    }

    // The corpus this answer really came from. An X plan served by a web engine
    // (Grok missing or dead) is second-hand web data: label it `web` with
    // `status: "degraded"` so nobody reads it as X coverage. A social engine
    // answering an X plan is the real thing.
    const requestedSource = plan.source;
    let actualSource: Source = plan.source;
    let status: SourceStatus = 'ok';
    if (plan.source === 'x' && !engine.roles.includes('social')) {
      actualSource = 'web';
      status = 'degraded';
    }

    const body =
      output.result && typeof output.result === 'object'
        ? ({ ...output.result } as Record<string, unknown>)
        : ({ result: output.result } as Record<string, unknown>);

    // A fetch that came back as an HTTP error page or an empty shell must not
    // read as a successful read: the engine declared it (meta.fetchFailure),
    // so the source flips to `unavailable` and the uncertainty opens with the
    // explicit "Treat this fetch as failed" instruction the envelope used to
    // leave to a sparse-page disclaimer buried mid-list.
    let fetchFailureNote: string | null = null;
    if (mode === 'fetch' && output.meta.fetchFailure) {
      status = 'unavailable';
      fetchFailureNote = `Treat this fetch as failed: ${output.meta.fetchFailure.reason}.`;
      const existing = Array.isArray(body.uncertainty)
        ? (body.uncertainty as unknown[]).filter((line): line is string => typeof line === 'string')
        : [];
      body.uncertainty = [fetchFailureNote, ...existing];
    }

    // The local engine hands its own runtime notices back as `warnings`. Merge
    // those in after the routing ones. Other engines emit no warnings key.
    const engineWarnings = Array.isArray(body.warnings)
      ? (body.warnings as unknown[]).filter((line): line is string => typeof line === 'string')
      : [];

    // Routing facts and the warnings/attempts channels are stamped by modsearch,
    // never by the engine: strip any key the engine returned with these names so
    // it cannot rewrite who answered or forge a routing warning.
    delete body.source;
    delete body.requestedSource;
    delete body.engine;
    delete body.model;
    delete body.status;
    delete body.durationSeconds;
    delete body.warnings;
    delete body.attempts;

    // One page under several URL spellings (fragment scrolls, trailing slash,
    // an explicit www. alias) is one result to the reader: keep the first,
    // which is the better-ranked occurrence. Real query differences stay.
    if (Array.isArray(body.items) && body.items.length > 1) {
      body.items = dedupeUrlVariants(body.items as Array<{ url?: unknown }>);
    }

    return {
      ...body,
      source: actualSource,
      requestedSource,
      engine: engine.name,
      model,
      status,
      warnings: [...warnings, ...engineWarnings],
      attempts,
      durationSeconds,
    };
  }

  throw new SourceRunError(
    `Every engine for the ${plan.source} source failed.\n${failures.map((line) => `  - ${line}`).join('\n')}`,
    attempts,
    plan.source,
  );
}

/** The run-wide deadline: when it falls, and the budget it came from. */
interface RunDeadline {
  at: number;
  ms: number;
}

/**
 * The time one attempt may take: the engine's own timeout, and the moment the
 * run stops waiting on an engine that ignores it (a subprocess is killed then).
 * Both are capped by what the run deadline has left. Null when the deadline is
 * already spent.
 */
function attemptBudget(
  timeoutMs: number,
  deadline: RunDeadline | undefined,
): { engineTimeoutMs: number; killAfterMs: number } | null {
  if (!deadline) {
    return { engineTimeoutMs: timeoutMs, killAfterMs: timeoutMs + KILL_GRACE_MS };
  }
  // Whole milliseconds: the start clock may carry fractions, and engines hand
  // this to AbortSignal.timeout, which rejects a fractional delay.
  const remaining = Math.floor(deadline.at - Date.now());
  if (remaining <= 0) {
    return null;
  }
  return {
    engineTimeoutMs: Math.min(timeoutMs, remaining),
    killAfterMs: Math.min(timeoutMs + DEADLINE_KILL_GRACE_MS, remaining),
  };
}

async function callEngine(
  engine: SearchEngine,
  request: EngineRequest,
  killAfterMs: number,
): Promise<EngineOutput> {
  if (engine.execute) {
    return withinTime(engine.name, engine.execute(request), killAfterMs);
  }
  if (engine.buildInvocation && engine.parseOutput) {
    const invocation = engine.buildInvocation(request);
    const commandResult = await runCommand(
      engine.name,
      invocation,
      killAfterMs,
      engine.describeFailure,
    );
    return engine.parseOutput(commandResult.stdout);
  }
  throw new Error(`Engine ${engine.name} implements neither execute nor buildInvocation.`);
}

/**
 * Stop waiting on an in-process engine that overran its own timeout. Engines
 * cancel their own requests on time, so this only fires on an engine bug, and
 * it keeps that bug from holding the run past its deadline.
 */
async function withinTime<T>(engineName: string, work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const overrun = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            // Neutral on purpose: this budget is the engine's own timeout or
            // the run-wide deadline, whichever fired first — withinTime only
            // knows which one arrived, not which one was meant.
            `${engineName} did not finish within its budget (${Math.round(ms)} ms).`,
          ),
        ),
      ms,
    );
  });
  try {
    return await Promise.race([work, overrun]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Nothing on this machine can do this job. Say what would fix it, one line per
 * engine, instead of naming a single dependency as if it were mandatory.
 */
export function noEngineMessage(role: 'search' | 'fetch' | 'social'): string {
  const options = enginesForRole(role)
    .map((engine) => `  - ${engine.name}: ${engine.requirement}`)
    .join('\n');
  const job = role === 'fetch' ? 'fetch a page' : role === 'social' ? 'search X' : 'search the web';
  return `No engine on this machine can ${job}. Any one of these enables it:\n${options}`;
}
