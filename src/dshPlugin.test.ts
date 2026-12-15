import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateLegacyConfig } from './config.ts';
import { FETCH_RESULT_SCHEMA, SEARCH_RESULT_SCHEMA } from './schema.ts';

const SEARCH_SCHEMA_PATH = new URL('../dsh/search-schema.json', import.meta.url);
const FETCH_SCHEMA_PATH = new URL('../dsh/fetch-schema.json', import.meta.url);

describe('dsh plugin bundle', () => {
  it('ships tool output schemas in lockstep with the source of truth', () => {
    // dsh/index.js cannot import the TS source, so it carries JSON copies;
    // these are the lockstep checks that keep the copies honest.
    const search = JSON.parse(fs.readFileSync(SEARCH_SCHEMA_PATH, 'utf-8'));
    expect(search.properties.summary).toEqual(SEARCH_RESULT_SCHEMA.properties.summary);
    expect(search.properties.items).toEqual(SEARCH_RESULT_SCHEMA.properties.items);
    expect(search.properties.uncertainty).toEqual(SEARCH_RESULT_SCHEMA.properties.uncertainty);
    expect(search.required).toEqual(
      expect.arrayContaining([...SEARCH_RESULT_SCHEMA.required, 'status', 'source']),
    );

    const fetch = JSON.parse(fs.readFileSync(FETCH_SCHEMA_PATH, 'utf-8'));
    expect(fetch).toEqual(FETCH_RESULT_SCHEMA);
  });

  it('wires the bundle manifest to the patch and the patch to the plugin', () => {
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
    ) as {
      dsh?: {
        bundle?: { patch?: string };
        client?: { inject?: string[]; platform?: string; immediately?: boolean };
      };
      exports?: Record<string, string>;
      files?: string[];
    };
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    // The browser half rides the same manifest: without `dsh.client` the host
    // never loads dsh/client.js and the settings card silently never exists.
    expect(pkg.dsh?.client).toEqual({ inject: [], platform: 'web', immediately: true });
    expect(pkg.exports?.['.']).toBe('./dsh/index.js');
    expect(pkg.exports?.['./dsh']).toBe('./dsh/index.js');
    expect(pkg.exports?.['./client']).toBe('./dsh/client.js');
    expect(pkg.files).toContain('dsh');
    expect(pkg.files).toContain('cordis.patch.yml');
    const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf-8');
    expect(patch).toContain("name: 'modsearch-plus'");
    expect(patch).toContain('searchProvider: modsearch');
  });

  it('keeps every key of the base web row when repointing search (#43)', () => {
    // A patch row replaces the target row's whole config. dsh-base ships the
    // web row as `searchProvider: deepseek-official` + `fetchProvider: http`,
    // so dropping fetchProvider leaves two usable fetch backends once the host
    // also registers deepseek-fetch-api, and web_fetch fails as ambiguous.
    const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf-8');
    const webRow = /^- id: web\n {2}config:\n((?: {4}\S.*\n)+)/m.exec(patch);
    expect(webRow).not.toBeNull();
    const config = Object.fromEntries(
      webRow![1]
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/:\s*/)),
    );
    expect(config).toEqual({ searchProvider: 'modsearch', fetchProvider: 'http' });
  });
});

interface RegisteredTool {
  name: string;
  host?: string;
  description?: string;
  parameters: unknown;
  output: {
    schema: unknown;
    render: (args: unknown, value: never) => Array<{ type: string; text: string }>;
    presentationMeta?: (args: unknown, value: never) => { sources: unknown[] };
  };
  presentResult?: (
    args: unknown,
    result: { content: unknown[]; isError: boolean; meta?: { sources: unknown[] } },
  ) => { card: string; kind: string; sources: unknown[] } | undefined;
  execute: (args: unknown, exec: { signal?: AbortSignal }) => Promise<Record<string, unknown>>;
}

interface RegisteredProvider {
  id: string;
  available: () => boolean;
  ready?: () => Promise<boolean>;
  search: (
    request: { query: string; maxResults?: number },
    signal?: AbortSignal,
  ) => Promise<{ content: string; sources: Array<Record<string, unknown>>; truncated: boolean }>;
}

async function load(config?: Record<string, unknown>) {
  // The plugin is plain JS by design (no build step, no dsh type deps).
  // @ts-expect-error untyped on purpose
  const plugin = (await import('../dsh/index.js')) as {
    apply: (ctx: unknown, config?: Record<string, unknown>) => void;
  };
  const tools = new Map<string, RegisteredTool>();
  const providers: RegisteredProvider[] = [];
  const ctx = {
    tools: {
      register: (definition: RegisteredTool) => {
        tools.set(definition.name, definition);
      },
    },
    web: {
      registerSearchProvider: (provider: RegisteredProvider) => {
        providers.push(provider);
      },
    },
  };
  plugin.apply(ctx as never, config);
  return { tools, providers };
}

/** The named registered tool, or a loud failure when registration skipped it. */
function toolNamed(tools: Map<string, RegisteredTool>, name: string): RegisteredTool {
  const definition = tools.get(name);
  if (!definition) {
    throw new Error(`tool ${name} was not registered`);
  }
  return definition;
}

const created: string[] = [];
const originalElectronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;

afterEach(() => {
  delete process.env.MODSEARCH_DSH_CLI;
  if (originalElectronRunAsNode === undefined) {
    delete process.env.ELECTRON_RUN_AS_NODE;
  } else {
    process.env.ELECTRON_RUN_AS_NODE = originalElectronRunAsNode;
  }
  Reflect.deleteProperty(process.versions, 'electron');
  while (created.length > 0) {
    fs.rmSync(created.pop() as string, { recursive: true, force: true });
  }
});

/** Point MODSEARCH_DSH_CLI at a node script whose stdout is this envelope. */
function fakeCli(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-dsh-cli-'));
  created.push(dir);
  const file = path.join(dir, 'cli.js');
  fs.writeFileSync(file, body);
  process.env.MODSEARCH_DSH_CLI = file;
  return file;
}

function envelopeCli(entry: Record<string, unknown>): void {
  fakeCli(`console.log(JSON.stringify({ results: [${JSON.stringify(entry)}] }))`);
}

const okSearchEntry = {
  source: 'web',
  requestedSource: 'web',
  engine: 'antigravity-cli',
  status: 'ok',
  warnings: [],
  attempts: [{ engine: 'antigravity-cli', ok: true, durationSeconds: 3 }],
  durationSeconds: 3,
  summary: 'What the web says.',
  items: [
    { title: 'A', url: 'https://a.example', snippet: 'sa', published_at: '2026-08-01' },
    { title: 'B', url: 'https://b.example', snippet: 'sb' },
    { title: 'junk-without-url', snippet: 'dropped' },
  ],
  uncertainty: ['dates approximate'],
};

describe('dsh web search provider', () => {
  it('runs the CLI in Node mode when the plugin is hosted by Electron', async () => {
    delete process.env.ELECTRON_RUN_AS_NODE;
    Object.defineProperty(process.versions, 'electron', {
      value: '43.4.0',
      configurable: true,
    });
    fakeCli(`
      if (process.env.ELECTRON_RUN_AS_NODE !== '1') {
        process.stderr.write('Electron Node mode was not enabled');
        process.exit(1);
      }
      console.log(JSON.stringify({ results: [${JSON.stringify(okSearchEntry)}] }));
    `);

    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).resolves.toMatchObject({
      content: expect.stringContaining('What the web says.'),
    });
  });

  it('switches off project config, since the CLI runs in the dsh cwd, not the workspace', async () => {
    fakeCli(`
      if (process.env.MODSEARCH_PROJECT_CONFIG !== 'off') {
        process.stderr.write('project config was left on');
        process.exit(1);
      }
      console.log(JSON.stringify({ results: [${JSON.stringify(okSearchEntry)}] }));
    `);

    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).resolves.toMatchObject({
      content: expect.stringContaining('What the web says.'),
    });
  });

  it('maps the CLI envelope to the seam result shape', async () => {
    const { providers } = await load();
    expect(providers).toHaveLength(1);
    expect(providers[0].id).toBe('modsearch');
    expect(providers[0].available()).toBe(true);
    envelopeCli(okSearchEntry);
    const result = await providers[0].search({ query: 'anything', maxResults: 5 });
    expect(result.content).toContain('What the web says.');
    expect(result.content).toContain('Uncertain: dates approximate');
    expect(result.truncated).toBe(false);
    // Junk without a URL is dropped; published_at becomes the seam's camelCase.
    expect(result.sources).toEqual([
      { title: 'A', url: 'https://a.example', snippet: 'sa', publishedAt: '2026-08-01' },
      { title: 'B', url: 'https://b.example', snippet: 'sb' },
    ]);
  });

  it('names the attempt trail when every engine failed', async () => {
    envelopeCli({
      ...okSearchEntry,
      status: 'unavailable',
      summary: '',
      items: [],
      attempts: [{ engine: 'antigravity-cli', ok: false, error: 'not signed in' }],
    });
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(
      /antigravity-cli: not signed in.*doctor/s,
    );
  });

  it('surfaces a non-zero CLI exit with its stderr', async () => {
    fakeCli(`process.stderr.write('Error: no engines'); process.exit(1)`);
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(/exit 1.*no engines/s);
  });

  it('says how to reinstall when the CLI build is missing, as after a GitHub source install', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-dsh-cli-'));
    created.push(dir);
    process.env.MODSEARCH_DSH_CLI = path.join(dir, 'dist', 'main.js');
    const { providers } = await load();
    await expect(providers[0].search({ query: 'anything' })).rejects.toThrow(
      /build is missing.*GitHub.*modsearch-plus/s,
    );
  });
});

/** A fake CLI that answers with its own argv as the summary. */
function argvEchoCli(): void {
  fakeCli(`
    const entry = ${JSON.stringify(okSearchEntry)};
    entry.summary = JSON.stringify(process.argv.slice(2));
    entry.content = '';
    console.log(JSON.stringify({ results: [entry] }));
  `);
}

/** The value following a flag in an echoed argv. */
function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

describe('dsh CLI budgets', () => {
  it('passes 40s per engine and a 55s run deadline on the provider path', async () => {
    argvEchoCli();
    const { providers } = await load();
    const result = await providers[0].search({ query: 'anything' });
    const argv = JSON.parse(result.content.split('\n')[0]) as string[];
    // One engine may take 40s, the whole chain 55s. Even an engine that
    // ignores its own timeout is stopped 5s past it, which leaves a fast
    // fallback 10s, and the run ends before the host's 60s abort.
    expect(flag(argv, '--timeout')).toBe('40000');
    expect(flag(argv, '--deadline')).toBe('55000');
  });

  it('lets the plugin config move both provider budgets', async () => {
    argvEchoCli();
    const { providers } = await load({ providerTimeoutMs: 30_000, providerDeadlineMs: 50_000 });
    const result = await providers[0].search({ query: 'anything' });
    const argv = JSON.parse(result.content.split('\n')[0]) as string[];
    expect(flag(argv, '--timeout')).toBe('30000');
    expect(flag(argv, '--deadline')).toBe('50000');
  });

  it('bounds x_search and read_page by a run deadline inside their own backstop', async () => {
    argvEchoCli();
    const { tools } = await load();
    for (const [name, args] of [
      ['x_search', { query: 'anything' }],
      ['read_page', { url: 'https://a.example' }],
    ] as const) {
      const tool = toolNamed(tools, name) as RegisteredTool & { timeoutMs: number };
      const value = await tool.execute(args, {});
      const argv = JSON.parse(String(value.summary)) as string[];
      const engineTimeout = Number(flag(argv, '--timeout'));
      const deadline = Number(flag(argv, '--deadline'));
      // A slow first engine leaves time for the next, and the whole run ends
      // before the harness backstop fires its bare abort.
      expect(engineTimeout).toBeLessThan(deadline);
      expect(deadline).toBeLessThan(tool.timeoutMs);
    }
  });
});

describe('dsh tool host mode', () => {
  it('declares all three tools host-independent, like the shipped web tools', async () => {
    const { tools } = await load();
    // The CLI runs on the dsh host and reads its own config there, so a call
    // takes no execution host. A definition that says nothing is local-host
    // only: a direct call still ran, but one made from inside a `run_code`
    // program on a remote execution host failed as HOST_UNSUPPORTED before the
    // tool ran.
    for (const name of ['x_search', 'read_page', 'web_search_pro']) {
      expect(toolNamed(tools, name).host, name).toBe('independent');
    }
  });
});

describe('dsh x_search tool', () => {
  it('returns evidence plus provenance as the canonical value', async () => {
    const { tools } = await load();
    const tool = toolNamed(tools, 'x_search');
    envelopeCli({ ...okSearchEntry, source: 'x', requestedSource: 'x', engine: 'grok-cli' });
    const value = await tool.execute({ query: 'what is @dev saying' }, {});
    expect(value).toEqual({
      status: 'ok',
      source: 'x',
      summary: 'What the web says.',
      items: okSearchEntry.items,
      uncertainty: ['dates approximate'],
    });
  });

  it('marks a web stand-in answer as degraded in value and render', async () => {
    const { tools } = await load();
    const tool = toolNamed(tools, 'x_search');
    envelopeCli({ ...okSearchEntry, requestedSource: 'x', status: 'degraded' });
    const value = await tool.execute({ query: 'reactions to the launch' }, {});
    expect(value.status).toBe('degraded');
    expect(value.source).toBe('web');
    const [block] = tool.output.render({}, value as never);
    expect(block.text).toContain('second-hand');
    expect(block.text).toContain('1. A (2026-08-01) — https://a.example');
  });

  it('projects citation sources for the native web card', async () => {
    const { tools } = await load();
    const tool = toolNamed(tools, 'x_search');
    const value = {
      status: 'ok',
      source: 'x',
      summary: 's',
      items: okSearchEntry.items,
      uncertainty: [],
    };
    const meta = tool.output.presentationMeta?.({}, value as never);
    expect(meta?.sources).toHaveLength(2);
    const card = tool.presentResult?.({}, { content: [], isError: false, meta });
    expect(card).toEqual({
      card: 'web',
      kind: 'search',
      sources: meta?.sources,
      truncated: false,
    });
    expect(tool.presentResult?.({}, { content: [], isError: true })).toBeUndefined();
  });

  it('rejects an empty query before spawning anything', async () => {
    const { tools } = await load();
    await expect(toolNamed(tools, 'x_search').execute({ query: '  ' }, {})).rejects.toThrow(
      /non-empty string "query"/,
    );
  });
});

describe('dsh read_page tool', () => {
  // dsh exposes its own web_fetch by default (#47). Both tools take a URL, so
  // the description has to tell the model which one fits which job.
  it('tells the model when to pick read_page over web_fetch', async () => {
    const { tools } = await load();
    const { description } = toolNamed(tools, 'read_page') as unknown as { description: string };
    expect(description).toMatch(/web_fetch/);
    expect(description).toMatch(/JavaScript/);
    expect(description).toMatch(/raw/i);
  });

  it('returns the fetch evidence fields as the canonical value', async () => {
    const { tools } = await load();
    const tool = toolNamed(tools, 'read_page');
    envelopeCli({
      source: 'web',
      requestedSource: 'web',
      engine: 'antigravity-cli',
      status: 'ok',
      warnings: ['Fetched through Firecrawl in the cloud.'],
      attempts: [],
      durationSeconds: 2,
      summary: 'The page in one line.',
      content: 'Full extracted content.',
      links: [{ text: 'docs', url: 'https://a.example/docs' }],
      uncertainty: [],
    });
    const value = await tool.execute({ url: 'https://a.example', query: 'rate limits' }, {});
    expect(value).toEqual({
      summary: 'The page in one line.',
      content: 'Full extracted content.',
      links: [{ text: 'docs', url: 'https://a.example/docs' }],
      uncertainty: [],
      warnings: ['Fetched through Firecrawl in the cloud.'],
    });
    const [block] = tool.output.render({}, value as never);
    expect(block.text).toContain('Full extracted content.');
    expect(block.text).toContain('- docs — https://a.example/docs');
    expect(block.text).toContain('Fetched through Firecrawl in the cloud.');
  });

  it('rejects a non-http url before spawning anything', async () => {
    const { tools } = await load();
    const tool = toolNamed(tools, 'read_page');
    await expect(tool.execute({ url: 'file:///etc/passwd' }, {})).rejects.toThrow(/http\(s\)/);
  });
});

type RouteHandler = (req: unknown, res: unknown) => Promise<void>;

interface Namespace {
  ns: string;
  schema: ((value: unknown) => unknown) & { toJSON: () => unknown };
  options: unknown;
}

/**
 * A host that offers webServer and settings on scoped injects, like dsh's web
 * profile. Each scope collects what its `effect` calls return and runs them
 * on `unload()`, the way cordis tears down a plugin that is switched off, and
 * the route table refuses a second route on one path, as dsh's does. The
 * webServer outlives the plugin, so a later `apply` models switching it back
 * on. `settings` replaces the service: dsh before 0.1.7 served the namespace
 * registry recorded here, 0.1.7 serves Config forms with no register at all,
 * and `null` is a host that serves no settings service.
 */
function house(options: { settings?: Record<string, unknown> | null } = {}) {
  const routes: Record<string, RouteHandler> = {};
  const namespaces: Namespace[] = [];
  const injected: string[][] = [];
  const tools = new Map<string, RegisteredTool>();
  const providers: RegisteredProvider[] = [];
  // The registrations whose disposer the plugin called, in order: what a
  // re-registration of the search provider looks like from the seam's side.
  const providerDisposals: RegisteredProvider[] = [];
  let disposers: Array<() => void> = [];
  const scope = (services: Record<string, unknown>) => ({
    ...services,
    effect: (execute: () => () => void) => {
      const dispose = execute();
      disposers.push(dispose);
      return dispose;
    },
  });
  const webServer = {
    register: (route: { name: string; path: string; handler: RouteHandler }) => {
      if (Object.hasOwn(routes, route.name)) {
        throw new Error(`webserver: duplicate exact route "${route.path}"`);
      }
      routes[route.name] = route.handler;
      return () => {
        delete routes[route.name];
      };
    },
  };
  const ctx = {
    tools: {
      register: (definition: RegisteredTool) => {
        tools.set(definition.name, definition);
      },
    },
    web: {
      registerSearchProvider: (provider: RegisteredProvider) => {
        providers.push(provider);
        return () => {
          providerDisposals.push(provider);
        };
      },
    },
    inject: (deps: string[], run: (scope: unknown) => void) => {
      injected.push(deps);
      if (deps.includes('webServer')) {
        run(scope({ webServer }));
      }
      if (deps.includes('settings') && options.settings !== null) {
        run(
          scope({
            settings: options.settings ?? {
              register: (ns: string, schema: Namespace['schema'], registered: unknown) => {
                namespaces.push({ ns, schema, options: registered });
                return { get: () => ({}), watch: () => () => {} };
              },
            },
          }),
        );
      }
    },
  };
  const unload = () => {
    for (const dispose of disposers.splice(0).reverse()) {
      dispose();
    }
    disposers = [];
  };
  return { routes, namespaces, injected, tools, providers, providerDisposals, ctx, unload };
}

async function callRoute(
  handler: RouteHandler,
  req: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let status = 0;
  let body = '';
  await handler(
    { headers: { host: '127.0.0.1:3080' }, ...req },
    {
      writeHead: (code: number) => {
        status = code;
        return { end: () => {} };
      },
      end: (chunk: string) => {
        body = chunk ?? '';
      },
    },
  );
  return { status, body: body === '' ? {} : JSON.parse(body) };
}

/** A POST request whose body is this JSON payload. */
function postOf(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    method: 'POST',
    url: '/modsearch/config',
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from(JSON.stringify(payload));
    },
  };
}

/**
 * Point HOME, USERPROFILE and MODSEARCH_HOME at one directory, and return the
 * function that puts the environment back.
 *
 * The CLI reads MODSEARCH_HOME before either home variable (src/util/paths.ts),
 * and the plugin's host half spawns that CLI. A MODSEARCH_HOME left in the
 * environment — by an operator's shell running a real e2e seat, or by another
 * test — would send every route to a config file other than the one this test
 * just wrote, and the suite would fail on "the engine is not configured" for
 * reasons that have nothing to do with the plugin. So the temporary home
 * replaces all three, and an absent MODSEARCH_HOME is restored as absent.
 */
function isolateHome(home: string): () => void {
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    MODSEARCH_HOME: process.env.MODSEARCH_HOME,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.MODSEARCH_HOME;
  return () => {
    process.env.HOME = saved.HOME;
    process.env.USERPROFILE = saved.USERPROFILE;
    if (saved.MODSEARCH_HOME === undefined) {
      delete process.env.MODSEARCH_HOME;
    } else {
      process.env.MODSEARCH_HOME = saved.MODSEARCH_HOME;
    }
  };
}

/** Run against a temporary HOME holding this config file. */
async function withConfig(
  contents: unknown,
  run: (handler: RouteHandler, file: string, stage: ReturnType<typeof house>) => Promise<void>,
  pluginConfig: Record<string, unknown> = {},
): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
  const file = path.join(home, '.modsearch', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
  const restoreHome = isolateHome(home);
  try {
    // @ts-expect-error untyped on purpose
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const stage = house();
    plugin.apply(stage.ctx as never, pluginConfig);
    await run(stage.routes['modsearch-config'], file, stage);
  } finally {
    restoreHome();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe('dsh settings card route', () => {
  // The card is the browser half; this covers the host half it talks to,
  // where the API keys live. Every assertion here is about a key not leaving,
  // not being lost, and no other setting moving underneath the save.
  it('never puts an API key on the wire, only whether one is stored', async () => {
    await withConfig(
      {
        engine: 'tavily',
        engines: {
          tavily: { apiKey: 'tvly-secret', baseURL: 'https://gw.example' },
          exa: { model: 'unused', enabled: false },
        },
      },
      async (handler) => {
        const { status, body } = await callRoute(handler, {
          method: 'GET',
          url: '/modsearch/config',
        });
        expect(status).toBe(200);
        expect(JSON.stringify(body)).not.toContain('tvly-secret');
        expect(body.engine).toBe('tavily');
        const engines = body.engines as Record<
          string,
          { hasKey: boolean; keySource: string | null; baseURL: string; enabled: boolean }
        >;
        expect(engines.tavily.hasKey).toBe(true);
        expect(engines.tavily.keySource).toBe('file');
        expect(engines.tavily.baseURL).toBe('https://gw.example');
        expect(engines.tavily.enabled).toBe(true);
        expect(engines.exa.hasKey).toBe(false);
        expect(engines.exa.keySource).toBe(null);
        expect(engines.exa.enabled).toBe(false);
      },
    );
  });

  it('does not report comma-only API key settings as stored keys', async () => {
    await withConfig(
      { engine: 'tavily', engines: { tavily: { apiKey: ', ,' } } },
      async (handler) => {
        const { body } = await callRoute(handler, { method: 'GET', url: '/modsearch/config' });
        const engines = body.engines as Record<
          string,
          { hasKey: boolean; keySource: string | null }
        >;
        expect(engines.tavily.hasKey).toBe(false);
        expect(engines.tavily.keySource).toBeNull();
      },
    );
  });

  it('keeps the stored key when the card submits the blank field it was shown', async () => {
    await withConfig(
      { engine: '', engines: { tavily: { apiKey: 'tvly-secret' } } },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ target: 'tavily', apiKey: '', baseURL: 'https://gw2.example' }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engines.tavily.apiKey).toBe('tvly-secret');
        expect(saved.engines.tavily.baseURL).toBe('https://gw2.example');
      },
    );
  });

  it('stores a comma-separated key list as one trimmed setting', async () => {
    await withConfig({ engine: '', engines: {} }, async (handler, file) => {
      const { status } = await callRoute(
        handler,
        postOf({ target: 'tavily', apiKey: ' first-key, second-key ' }),
      );
      expect(status).toBe(200);
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(saved.engines.tavily.apiKey).toBe('first-key, second-key');
    });
  });

  it('stores only disabled engine overrides and removes them when re-enabled', async () => {
    await withConfig(
      {
        engine: 'tavily',
        engines: {
          tavily: { apiKey: 'tvly-secret', enabled: false },
          exa: { apiKey: 'exa-secret' },
          local: { enabled: false },
          firecrawl: { keylessFetch: false },
        },
      },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ enabled: { tavily: true, exa: false, local: true } }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engine).toBe('tavily');
        expect(saved.engines.tavily).toEqual({ apiKey: 'tvly-secret' });
        expect(saved.engines.exa).toEqual({ apiKey: 'exa-secret', enabled: false });
        expect(saved.engines.local).toBeUndefined();
        expect(saved.engines.firecrawl).toEqual({ keylessFetch: false });
      },
    );
  });

  it('leaves every setting the card does not own exactly as it was', async () => {
    // bin, allowPrivateNetwork, cooldown and keylessFetch are CLI-only on
    // purpose. A card save must be unable to touch them, including the ones
    // sitting on the very engine being edited.
    const before = {
      engine: 'tavily',
      cooldown: 'off',
      allowPrivateNetwork: true,
      engines: {
        tavily: { apiKey: 'tvly-secret', bin: '/opt/tavily' },
        'antigravity-cli': { bin: '/opt/agy' },
        firecrawl: { keylessFetch: false },
      },
    };
    await withConfig(before, async (handler, file) => {
      const { status } = await callRoute(
        handler,
        postOf({
          engine: 'exa',
          target: 'tavily',
          apiKey: '',
          baseURL: 'https://gw.example',
          bin: '/tmp/evil',
          allowPrivateNetwork: true,
          cooldown: 'off',
          keylessFetch: true,
        }),
      );
      expect(status).toBe(200);
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(saved.cooldown).toBe('off');
      expect(saved.allowPrivateNetwork).toBe(true);
      expect(saved.engines['antigravity-cli']).toEqual({ bin: '/opt/agy' });
      expect(saved.engines.firecrawl).toEqual({ keylessFetch: false });
      expect(saved.engines.tavily).toEqual({
        apiKey: 'tvly-secret',
        bin: '/opt/tavily',
        baseURL: 'https://gw.example',
      });
      // Only the two things the card owns moved.
      expect(saved.engine).toBe('exa');
    });
  });

  it('leaves an engine the card never showed exactly as the file had it', async () => {
    // The card's chain lists only the search engines doctor found ready here,
    // so an engine this machine cannot run has no row, and neither has `local`,
    // which fetches pages rather than searching. Their stored `enabled: false`
    // must survive a save that was about something else: out of sight is not
    // the same as given up.
    const before = {
      engine: '',
      engines: {
        tavily: { apiKey: 'tvly-secret' },
        exa: { apiKey: 'exa-secret', enabled: false, baseURL: 'https://exa.example' },
        local: { enabled: false },
      },
    };
    await withConfig(before, async (handler, file) => {
      const { status } = await callRoute(handler, postOf({ enabled: { tavily: false } }));
      expect(status).toBe(200);
      const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(saved.engines.exa).toEqual(before.engines.exa);
      expect(saved.engines.local).toEqual(before.engines.local);
      expect(saved.engines.tavily).toEqual({ apiKey: 'tvly-secret', enabled: false });
    });
  });

  it('keeps an unknown top-level key rather than migrating the file underneath a save', async () => {
    await withConfig(
      { engine: '', proxy: 'http://127.0.0.1:7890', engines: { agy: { bin: '/opt/agy' } } },
      async (handler, file) => {
        await callRoute(handler, postOf({ target: 'antigravity-cli', model: 'gemini-3-pro' }));
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.proxy).toBe('http://127.0.0.1:7890');
        // The alias entry already holds this engine's settings, so the model
        // lands there instead of in a second entry the CLI would never read.
        expect(saved.engines.agy).toEqual({ bin: '/opt/agy', model: 'gemini-3-pro' });
        expect(saved.engines['antigravity-cli']).toBeUndefined();
      },
    );
  });

  it('writes only the engine it was given, never the one before it', async () => {
    await withConfig(
      {
        engine: 'tavily',
        engines: {
          tavily: { apiKey: 'tvly-a', baseURL: 'https://a.example' },
          exa: { apiKey: 'exa-b' },
        },
      },
      async (handler, file) => {
        await callRoute(handler, postOf({ engine: 'exa', target: 'exa', apiKey: 'exa-c' }));
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engine).toBe('exa');
        expect(saved.engines.exa).toEqual({ apiKey: 'exa-c' });
        expect(saved.engines.tavily).toEqual({
          apiKey: 'tvly-a',
          baseURL: 'https://a.example',
        });
      },
    );
  });

  it('stores the zhipu channel as its own setting, not as an engine edit', async () => {
    // The channel belongs to the zhipu engine, so it must not ride along with
    // the engine the card happens to be editing.
    await withConfig(
      {
        engine: 'exa',
        engines: { exa: { apiKey: 'exa-b' }, zhipu: { apiKey: 'zai-c' } },
      },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ target: 'exa', apiKey: '', channel: 'coding' }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engines.zhipu).toEqual({ apiKey: 'zai-c', channel: 'coding' });
        expect(saved.engines.exa).toEqual({ apiKey: 'exa-b' });
      },
    );
  });

  it('removes the zhipu channel when it goes back to the built-in default', async () => {
    await withConfig(
      { engines: { zhipu: { apiKey: 'zai-c', channel: 'coding' } } },
      async (handler, file) => {
        const { status } = await callRoute(handler, postOf({ channel: 'auto' }));
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engines.zhipu).toEqual({ apiKey: 'zai-c' });
      },
    );
  });

  it('refuses a channel it does not know', async () => {
    await withConfig({ engines: {} }, async (handler) => {
      const { status, body } = await callRoute(handler, postOf({ channel: 'balance' }));
      expect(status).toBe(400);
      expect(JSON.stringify(body)).toMatch(/invalid channel/);
    });
  });

  it('writes the drag order as a priority per engine', async () => {
    await withConfig(
      { engines: { tavily: { apiKey: 'tvly-a' }, exa: { apiKey: 'exa-b' } } },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ order: ['exa', 'tavily'] }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engines.exa.priority).toBe(1);
        expect(saved.engines.tavily.priority).toBe(2);
      },
    );
  });

  it('keeps the position of a keyless engine the file never mentioned', async () => {
    // firecrawl, keenable and youcom need no key, so the file often has no
    // entry for them. Their drag position used to be skipped for that reason
    // alone: the card showed the new order, the file kept none of it, and the
    // next load put them back in the built-in order (reported from live use,
    // 2026-12-09). A priority alone does not switch them on — they are on by
    // default — so writing it changes nothing but the order.
    await withConfig(
      { engines: { zhipu: { apiKey: 'zai-c' } } },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ order: ['youcom', 'zhipu', 'keenable', 'firecrawl'] }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engines.youcom).toEqual({ priority: 1 });
        expect(saved.engines.zhipu).toEqual({ apiKey: 'zai-c', priority: 2 });
        expect(saved.engines.keenable).toEqual({ priority: 3 });
        expect(saved.engines.firecrawl).toEqual({ priority: 4 });
      },
    );
  });

  it('still writes no entry for a keyed engine the file never configured', async () => {
    // The guard the keyless change must not break: a keyed engine with no
    // entry (no key, maybe no binary) stays off the file. Writing
    // `{ priority: N }` for it would switch it into the automatic chain.
    await withConfig(
      { engines: { zhipu: { apiKey: 'zai-c' } } },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ order: ['exa', 'grok-cli', 'zhipu'] }),
        );
        expect(status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        expect(saved.engines.exa).toBeUndefined();
        expect(saved.engines['grok-cli']).toBeUndefined();
        // A skipped engine takes no position, as before: the configured ones
        // keep a consecutive order, and an unconfigured keyed engine is not
        // in the chain at all.
        expect(saved.engines.zhipu.priority).toBe(1);
      },
    );
  });

  it('removes a cleared endpoint override instead of writing an official default', async () => {
    await withConfig(
      {
        engine: 'tavily',
        engines: { tavily: { apiKey: 'tvly-secret', baseURL: 'https://gw.example' } },
      },
      async (handler, file) => {
        const { status } = await callRoute(
          handler,
          postOf({ target: 'tavily', apiKey: '', baseURL: '' }),
        );
        expect(status).toBe(200);
        const savedText = fs.readFileSync(file, 'utf-8');
        const saved = JSON.parse(savedText);
        expect(saved.engines.tavily).toEqual({ apiKey: 'tvly-secret' });
        expect(savedText).not.toContain('api.tavily.com');
      },
    );
  });

  it('refuses a base URL that is not http(s), the same rule the CLI applies', async () => {
    await withConfig({ engine: '', engines: {} }, async (handler, file) => {
      const before = fs.readFileSync(file, 'utf-8');
      const { status, body } = await callRoute(
        handler,
        postOf({ target: 'tavily', baseURL: 'javascript:alert(1)' }),
      );
      expect(status).toBe(400);
      expect(String(body.error)).toContain('http');
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    });
  });

  it('refuses a key for an engine that has nowhere to put one', async () => {
    await withConfig({ engine: '', engines: {} }, async (handler, file) => {
      const before = fs.readFileSync(file, 'utf-8');
      const { status, body } = await callRoute(
        handler,
        postOf({ target: 'grok-cli', apiKey: 'xai-secret' }),
      );
      expect(status).toBe(400);
      expect(String(body.error)).toContain('grok-cli');
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    });
  });

  it('refuses an engine name it does not know', async () => {
    await withConfig({ engine: '' }, async (handler) => {
      expect((await callRoute(handler, postOf({ engine: 'nope' }))).status).toBe(400);
      expect((await callRoute(handler, postOf({ target: 'nope' }))).status).toBe(400);
    });
  });

  it.each([
    { host: 'dsh.example.com', origin: 'https://dsh.example.com' },
    { host: '192.168.1.10:3080', origin: 'http://192.168.1.10:3080' },
    { host: 'dsh.example.com' },
    { host: '127.0.0.1:3080' },
  ])('reads and saves settings from the host itself: %j', async (headers) => {
    await withConfig(
      { engine: 'tavily', engines: { tavily: { apiKey: 'tvly-secret' } } },
      async (handler, file) => {
        const read = await callRoute(handler, {
          method: 'GET',
          url: '/modsearch/config',
          headers,
        });
        expect(read.status).toBe(200);
        expect(read.body.engine).toBe('tavily');
        expect(JSON.stringify(read.body)).not.toContain('tvly-secret');

        const write = await callRoute(handler, {
          ...postOf({ engine: 'exa' }),
          headers,
        });
        expect(write.status).toBe(200);
        expect(write.body.engine).toBe('exa');
        expect(JSON.stringify(write.body)).not.toContain('tvly-secret');
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
          engine: 'exa',
          engines: { tavily: { apiKey: 'tvly-secret' } },
        });
      },
    );
  });

  it.each([
    { host: '127.0.0.1:3080', origin: 'https://dsh.example.com' },
    {
      host: '127.0.0.1:3080',
      origin: 'https://dsh.example.com',
      'sec-fetch-site': 'cross-site',
    },
  ])('refuses a request that came from another site: %j', async (headers) => {
    // The route registry hands out the raw HTTP server, so the route does not
    // inherit the harness' authentication: without a policy of its own, a page
    // open in the browser could rewrite the engine settings — and could spend
    // the operator's quota on probes.
    await withConfig(
      { engine: 'tavily', engines: { tavily: { apiKey: 'tvly-secret' } } },
      async (handler, file) => {
        const read = await callRoute(handler, {
          method: 'GET',
          url: '/modsearch/config',
          headers,
        });
        expect(read.status).toBe(403);

        const write = await callRoute(handler, {
          ...postOf({ engine: 'exa' }),
          headers,
        });
        expect(write.status).toBe(403);
        // The file is untouched: a refused request changes nothing.
        expect(JSON.parse(fs.readFileSync(file, 'utf-8')).engine).toBe('tavily');
      },
    );
  });

  it('probes each engine through its own source, so a social-only engine is asked over X', async () => {
    // N1: the probe used to hardcode `--source web`. A social-only engine
    // (grok-cli) answers no web query, so the probe failed every run and the
    // card's light blamed the engine for something the probe itself caused.
    fakeCli(`
      const args = process.argv.slice(2);
      const at = (flag) => args[args.indexOf(flag) + 1];
      const engine = at('-e');
      const source = at('--source');
      if (engine === 'grok-cli' && source !== 'x') {
        process.stderr.write('grok-cli was probed with --source ' + source);
        process.exit(1);
      }
      if (engine === 'tavily' && source !== 'web') {
        process.stderr.write('tavily was probed with --source ' + source);
        process.exit(1);
      }
      console.log(JSON.stringify({
        results: [{ source: 'web', engine, status: 'ok', summary: 'ok', items: [],
                    attempts: [{ engine, ok: true, durationSeconds: 1 }] }],
      }));
    `);
    await withConfig({ engine: 'tavily' }, async (_handler, _file, stage) => {
      const { status, body } = await callRoute(
        stage.routes['modsearch-probe'],
        postOf({ engines: ['tavily', 'grok-cli'] }),
      );
      expect(status).toBe(200);
      expect(body.results).toEqual([
        expect.objectContaining({ engine: 'tavily', ok: true }),
        expect.objectContaining({ engine: 'grok-cli', ok: true }),
      ]);
    });
  });

  it('refuses a probe that names no engine, instead of probing every keyed one', async () => {
    // The probe really calls each engine and may bill. An empty body used to
    // widen to "all seven keyed engines", so a mistyped request spent quota
    // on engines nobody asked about. The body must name the engines now; a
    // list that is empty, missing, or all unknown names is a 400 and the CLI
    // is never spawned.
    const calls = path.join(os.tmpdir(), `modsearch-probe-calls-${process.pid}-${Date.now()}`);
    fakeCli(`
      require('node:fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');
      console.log(JSON.stringify({ results: [] }));
    `);
    await withConfig({ engine: 'tavily' }, async (_handler, _file, stage) => {
      for (const body of [{}, { engines: [] }, { engines: ['no-such-engine', 'local'] }]) {
        const { status, body: reply } = await callRoute(
          stage.routes['modsearch-probe'],
          postOf(body),
        );
        expect(status).toBe(400);
        expect(String(reply.error)).toContain('engines list required');
      }
      const raw = await callRoute(stage.routes['modsearch-probe'], {
        method: 'POST',
        url: '/modsearch/probe',
        headers: { origin: '' },
        body: '',
      });
      expect(raw.status).toBe(400);
      expect(fs.existsSync(calls)).toBe(false);
    });
  });

  it('tells the card which engines exist and which need no key, so the two halves share one list', async () => {
    // The card's own engine and keyless literals are a first-paint fallback
    // only; the summary carries the host's lists, and the card reads them from
    // there. A new engine added to the host therefore appears on the card
    // without a second edit — and the test below pins the fallback to it.
    await withConfig({ engine: 'tavily' }, async (handler) => {
      const { body } = await callRoute(handler, { method: 'GET', url: '/modsearch/config' });
      expect(body.cardEngines).toEqual(
        expect.arrayContaining(['tavily', 'exa', 'zhipu', 'grok-cli', 'local']),
      );
      expect(body.cardEngines).not.toContain('glm');
      expect(body.keyless).toEqual(expect.arrayContaining(['firecrawl', 'keenable', 'youcom']));
      expect(body.keyless).not.toContain('tavily');
    });
  });

  it('reports a broken config instead of treating it as empty', async () => {
    await withConfig('{ this is not json', async (handler, file) => {
      const read = await callRoute(handler, { method: 'GET', url: '/modsearch/config' });
      expect(read.status).toBe(409);
      expect(String(read.body.error)).toContain('JSON');
      const write = await callRoute(handler, postOf({ target: 'tavily', apiKey: 'x' }));
      expect(write.status).toBe(400);
      expect(fs.readFileSync(file, 'utf-8')).toBe('{ this is not json');
    });
  });

  it('refuses to write through a symlinked config file', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
    created.push(home);
    const real = path.join(home, 'real.json');
    const file = path.join(home, '.modsearch', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(real, JSON.stringify({ engine: 'tavily' }));
    fs.symlinkSync(real, file);
    const restoreHome = isolateHome(home);
    try {
      // @ts-expect-error untyped on purpose
      const plugin = (await import('../dsh/index.js')) as {
        apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      };
      const stage = house();
      plugin.apply(stage.ctx as never, {});
      const { status, body } = await callRoute(
        stage.routes['modsearch-config'],
        postOf({ target: 'tavily', apiKey: 'tvly-x' }),
      );
      expect(status).toBe(400);
      expect(String(body.error)).toContain('symlink');
      expect(JSON.parse(fs.readFileSync(real, 'utf-8'))).toEqual({ engine: 'tavily' });
    } finally {
      restoreHome();
    }
  });

  it('writes with the same 0600 mode the CLI uses', async () => {
    await withConfig({ engine: '' }, async (handler, file) => {
      fs.chmodSync(file, 0o644);
      await callRoute(handler, postOf({ target: 'tavily', apiKey: 'tvly-x' }));
      if (process.platform !== 'win32') {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }
    });
  });

  it('reads an environment key as present without ever echoing it', async () => {
    process.env.TAVILY_API_KEY = 'tvly-from-env';
    try {
      await withConfig({ engine: '', engines: {} }, async (handler) => {
        const { body } = await callRoute(handler, { method: 'GET', url: '/modsearch/config' });
        expect(JSON.stringify(body)).not.toContain('tvly-from-env');
        const engines = body.engines as Record<string, { hasKey: boolean; keySource: string }>;
        expect(engines.tavily.hasKey).toBe(true);
        expect(engines.tavily.keySource).toBe('env');
      });
    } finally {
      delete process.env.TAVILY_API_KEY;
    }
  });

  it('keeps the order doctor reports, which is the order a run walks', async () => {
    // The candidates come in the order a run walks them: the user's
    // priorities first, then the built-in order for the rest. Re-sorting them
    // by the built-in list threw that away, so the card showed the documented
    // order whatever the user had arranged, and a saved arrangement snapped
    // back to it.
    fakeCli(`
      if (process.argv[2] !== 'doctor' || process.argv[3] !== '--json') {
        process.exit(9);
      }
      console.log(JSON.stringify({
        roles: [
          {
            role: 'search',
            candidates: [
              { engine: 'tavily', ready: true, reason: 'key present', keySource: 'file' },
              { engine: 'exa', ready: true, reason: 'key present', keySource: 'file' },
              { engine: 'firecrawl', ready: false, reason: 'no credits', keySource: 'file' },
            ],
          },
          {
            role: 'social',
            candidates: [{ engine: 'grok-cli', ready: false, reason: 'binary not found' }],
          },
        ],
      }));
    `);
    await withConfig({ engine: '' }, async (handler) => {
      const { body } = await callRoute(handler, {
        method: 'GET',
        url: '/modsearch/config?doctor=1',
      });
      const readiness = (body.readiness as Array<Record<string, unknown>>).map(
        (entry) => entry.engine,
      );
      expect(readiness).toEqual(['tavily', 'exa', 'firecrawl', 'grok-cli']);
    });
  });

  it('reports engine readiness from doctor, and says nothing rather than guessing', async () => {
    fakeCli(`
      if (process.argv[2] !== 'doctor' || process.argv[3] !== '--json') {
        process.exit(9);
      }
      console.log(JSON.stringify({
        roles: [
          {
            role: 'search',
            candidates: [
              { engine: 'firecrawl', ready: true, reason: 'keyless', keySource: null },
              { engine: 'tavily', ready: false, reason: 'no API key', keySource: null },
            ],
          },
          {
            role: 'social',
            candidates: [{ engine: 'grok-cli', ready: false, reason: 'binary not found' }],
          },
        ],
      }));
    `);
    await withConfig({ engine: '' }, async (handler) => {
      const { body } = await callRoute(handler, {
        method: 'GET',
        url: '/modsearch/config?doctor=1',
      });
      const readiness = body.readiness as Array<Record<string, unknown>>;
      expect(readiness).toContainEqual(
        expect.objectContaining({ engine: 'firecrawl', ready: true }),
      );
      expect(readiness).toContainEqual(
        expect.objectContaining({ engine: 'tavily', ready: false, keySource: null }),
      );
      expect(readiness).toContainEqual(
        expect.objectContaining({ engine: 'grok-cli', ready: false }),
      );
    });

    fakeCli(`process.stderr.write('doctor exploded'); process.exit(1)`);
    await withConfig({ engine: '' }, async (handler) => {
      const { status, body } = await callRoute(handler, {
        method: 'GET',
        url: '/modsearch/config?doctor=1',
      });
      // A failed probe must not fail the card: the readiness section simply
      // has nothing to show.
      expect(status).toBe(200);
      expect(body.readiness).toBe(null);
    });
  });

  it('forgets the cached doctor verdict once a save has rewritten the config', async () => {
    // The probe costs a process start, so its answer is cached for a minute.
    // That minute is exactly when a user saves the key that makes an engine
    // ready, and a stale verdict would tell the card the engine is still unset.
    fakeCli(`
      const fs = require('fs');
      const path = require('path');
      const counter = path.join(__dirname, 'calls');
      const calls = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf-8')) : 0) + 1;
      fs.writeFileSync(counter, String(calls));
      console.log(JSON.stringify({
        roles: [{
          role: 'search',
          candidates: [{ engine: 'tavily', ready: calls > 1, reason: 'probe ' + calls, keySource: null }],
        }],
      }));
    `);
    await withConfig({ engine: '' }, async (handler) => {
      const probe = { method: 'GET', url: '/modsearch/config?doctor=1' };
      const first = await callRoute(handler, probe);
      expect(first.body.readiness).toContainEqual(
        expect.objectContaining({ engine: 'tavily', ready: false }),
      );
      // Second read inside the window: the same answer, without paying again.
      const cached = await callRoute(handler, probe);
      expect(cached.body.readiness).toEqual(first.body.readiness);

      await callRoute(handler, postOf({ target: 'tavily', apiKey: 'tvly-new' }));
      const after = await callRoute(handler, probe);
      expect(after.body.readiness).toContainEqual(
        expect.objectContaining({ engine: 'tavily', ready: true }),
      );
    });
  });

  it('serves the settings namespace the card is keyed by', async () => {
    await withConfig({ engine: '' }, async (_handler, _file, stage) => {
      expect(stage.namespaces).toHaveLength(1);
      expect(stage.namespaces[0].ns).toBe('modsearch');
      const schema = stage.namespaces[0].schema;
      expect(schema(undefined)).toEqual({});
      expect(schema({ kept: 1 })).toEqual({ kept: 1 });
      expect(schema.toJSON()).toEqual({
        uid: 0,
        refs: { 0: { type: 'object', meta: { default: {} }, dict: {} } },
      });
      expect(stage.injected).toContainEqual(['webServer']);
      expect(stage.injected).toContainEqual(['settings']);
    });
  });

  it('serves no namespace on dsh 0.1.7, which dropped the registry, and logs nothing', async () => {
    // 0.1.7's settings service only projects volatile Config fields, and the
    // card has been keyed by package name since 0.1.6-alpha.2. Calling the
    // removed register put a TypeError in every harness log.
    // @ts-expect-error untyped on purpose
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stage = house({ settings: { describe: () => [], configure: () => () => {} } });
      plugin.apply(stage.ctx as never, {});
      expect(stage.injected).toContainEqual(['settings']);
      expect(stage.routes['modsearch-config']).toBeDefined();
      expect([...stage.tools.keys()].sort()).toEqual(['read_page', 'web_search_pro', 'x_search']);
      expect(stage.providers).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('keeps search and both tools on a host that serves no settings service', async () => {
    // The settings service is optional: a profile may leave it out, and the
    // scoped inject then never runs. Nothing else may hang on it.
    // @ts-expect-error untyped on purpose
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const stage = house({ settings: null });
    plugin.apply(stage.ctx as never, {});
    expect(stage.injected).toContainEqual(['settings']);
    expect(stage.namespaces).toEqual([]);
    expect(stage.routes['modsearch-config']).toBeDefined();
    expect([...stage.tools.keys()].sort()).toEqual(['read_page', 'web_search_pro', 'x_search']);
    expect(stage.providers).toHaveLength(1);
  });

  it('takes the route down with the plugin, so switching it back on serves it again', async () => {
    // The Plugins page switches a bundle off and on without restarting dsh.
    // A route left behind kept reading and writing the config file for a
    // plugin that was off, and made the next registration a duplicate.
    // @ts-expect-error untyped on purpose
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stage = house();
      plugin.apply(stage.ctx as never, {});
      expect(stage.routes['modsearch-config']).toBeDefined();
      stage.unload();
      expect(stage.routes['modsearch-config']).toBeUndefined();
      plugin.apply(stage.ctx as never, {});
      expect(stage.routes['modsearch-config']).toBeDefined();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('registers neither the route nor the namespace when the card is switched off', async () => {
    await withConfig(
      { engine: '' },
      async (handler, _file, stage) => {
        // No route means dsh answers 404, which is how the browser half knows
        // to stand down instead of rendering a broken card.
        expect(handler).toBeUndefined();
        expect(stage.namespaces).toEqual([]);
      },
      { settingsCard: false },
    );
  });
});

describe('the built-in web_search switch', () => {
  // dsh-tool-web shows its `web_search` to an Agent while ctx.web.searchReady()
  // answers true, and that asks the selected provider's ready(). The switch
  // is a top-level boolean in the shared config file, and the provider reads
  // it on every call, so the answer at agent/created is the file's.

  async function readyOf(stage: ReturnType<typeof house>, index = 0): Promise<boolean> {
    const provider = stage.providers[index];
    if (!provider?.ready) {
      throw new Error(`provider ${index} was not registered with a ready()`);
    }
    return await provider.ready();
  }

  it('leaves the built-in tool alone unless the file says otherwise', async () => {
    await withConfig({ engine: '' }, async (handler, _file, stage) => {
      const provider = stage.providers[0] as RegisteredProvider;
      // available() must stay true: an unavailable configured provider makes
      // the seam's selection throw, and tool-web reads that as ready.
      expect(provider.available()).toBe(true);
      await expect(readyOf(stage)).resolves.toBe(true);
      const summary = await callRoute(handler as RouteHandler, {
        method: 'GET',
        url: '/modsearch/config',
      });
      expect(summary.status).toBe(200);
      expect(summary.body.hideBuiltinWebSearch).toBe(false);
    });
  });

  it('takes the built-in tool off the Agents’ lists when the file says so', async () => {
    await withConfig({ engine: '', hideBuiltinWebSearch: true }, async (handler, _file, stage) => {
      expect(stage.providers[0]?.available()).toBe(true);
      await expect(readyOf(stage)).resolves.toBe(false);
      const summary = await callRoute(handler as RouteHandler, {
        method: 'GET',
        url: '/modsearch/config',
      });
      expect(summary.body.hideBuiltinWebSearch).toBe(true);
      // The plugin's own three tools are not what the switch touches.
      expect([...stage.tools.keys()].sort()).toEqual(['read_page', 'web_search_pro', 'x_search']);
    });
  });

  it('reads a hand-edited "true" the same way the CLI reads enabled', async () => {
    await withConfig({ engine: '', hideBuiltinWebSearch: 'true' }, async (_handler, _file, stage) => {
      await expect(readyOf(stage)).resolves.toBe(false);
    });
  });

  it('stores only an explicit true, and un-sets it on false', async () => {
    await withConfig({ engine: '' }, async (handler, file) => {
      const on = await callRoute(handler as RouteHandler, postOf({ hideBuiltinWebSearch: true }));
      expect(on.status).toBe(200);
      expect(on.body.hideBuiltinWebSearch).toBe(true);
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
        engine: '',
        hideBuiltinWebSearch: true,
      });

      const off = await callRoute(handler as RouteHandler, postOf({ hideBuiltinWebSearch: false }));
      expect(off.status).toBe(200);
      expect(off.body.hideBuiltinWebSearch).toBe(false);
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ engine: '' });
    });
  });

  it('leaves the key alone when a save does not mention it', async () => {
    await withConfig({ engine: '', hideBuiltinWebSearch: true }, async (handler, file) => {
      await callRoute(handler as RouteHandler, postOf({ engine: 'tavily' }));
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
        engine: 'tavily',
        hideBuiltinWebSearch: true,
      });
    });
  });

  it('re-registers the search provider when a save moves the switch, and only then', async () => {
    // The seam emits web/providers-changed on unregister and on register, and
    // every tool-web instance re-asks each Agent; that is the whole path by
    // which an Agent that already exists learns about the switch.
    await withConfig({ engine: '' }, async (handler, _file, stage) => {
      expect(stage.providers).toHaveLength(1);
      // A save that leaves the switch alone does not touch the registration.
      await callRoute(handler as RouteHandler, postOf({ engine: 'tavily' }));
      expect(stage.providers).toHaveLength(1);
      expect(stage.providerDisposals).toEqual([]);

      // On: the old registration goes, a new one comes, and it reads the file.
      await callRoute(handler as RouteHandler, postOf({ hideBuiltinWebSearch: true }));
      expect(stage.providers).toHaveLength(2);
      expect(stage.providerDisposals).toEqual([stage.providers[0]]);
      await expect(readyOf(stage, 1)).resolves.toBe(false);

      // Writing the value the file already holds is not a move.
      await callRoute(handler as RouteHandler, postOf({ hideBuiltinWebSearch: true }));
      expect(stage.providers).toHaveLength(2);

      // Off again: the same dance, and the new registration answers true.
      await callRoute(handler as RouteHandler, postOf({ hideBuiltinWebSearch: false }));
      expect(stage.providers).toHaveLength(3);
      expect(stage.providerDisposals).toEqual([stage.providers[0], stage.providers[1]]);
      await expect(readyOf(stage, 2)).resolves.toBe(true);
    });
  });

  it('survives a restart: a fresh plugin load answers with the file it kept', async () => {
    // @ts-expect-error untyped on purpose
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
    const restoreHome = isolateHome(home);
    try {
      const file = path.join(home, '.modsearch', 'config.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ engine: '' }));
      const before = house();
      plugin.apply(before.ctx as never, {});
      await callRoute(before.routes['modsearch-config'] as RouteHandler, {
        method: 'POST',
        url: '/modsearch/config',
        [Symbol.asyncIterator]: async function* () {
          yield Buffer.from(JSON.stringify({ hideBuiltinWebSearch: true }));
        },
      });
      before.unload();
      // Nothing about the switch is held in the plugin's memory: the second
      // load reads the same file and answers the same way.
      const after = house();
      plugin.apply(after.ctx as never, {});
      await expect(readyOf(after)).resolves.toBe(false);
      expect(JSON.parse(fs.readFileSync(file, 'utf-8')).hideBuiltinWebSearch).toBe(true);
    } finally {
      restoreHome();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('still answers the save when the seam refuses the re-registration', async () => {
    // The file is written before the provider is re-registered. A seam that
    // throws (a duplicate id, say) must not turn a saved switch into a 400:
    // the Agents created from here on still read the file.
    // @ts-expect-error untyped on purpose
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
    const restoreHome = isolateHome(home);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fs.mkdirSync(path.join(home, '.modsearch'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.modsearch', 'config.json'),
        JSON.stringify({ engine: '' }),
      );
      const stage = house();
      const register = stage.ctx.web.registerSearchProvider;
      let calls = 0;
      stage.ctx.web.registerSearchProvider = (provider: RegisteredProvider) => {
        calls += 1;
        if (calls > 1) {
          throw new Error('a web provider with id "modsearch" is already registered');
        }
        return register(provider);
      };
      plugin.apply(stage.ctx as never, {});
      const saved = await callRoute(stage.routes['modsearch-config'] as RouteHandler, {
        method: 'POST',
        url: '/modsearch/config',
        [Symbol.asyncIterator]: async function* () {
          yield Buffer.from(JSON.stringify({ hideBuiltinWebSearch: true }));
        },
      });
      expect(saved.status).toBe(200);
      expect(saved.body.hideBuiltinWebSearch).toBe(true);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(String(errors.mock.calls[0]?.[0])).toMatch(/search provider was not re-registered/);
    } finally {
      errors.mockRestore();
      restoreHome();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('no longer steers the model to the built-in tool it may not have', async () => {
    const { tools } = await load();
    const description = toolNamed(tools, 'web_search_pro').description as string;
    // The description used to end "Prefer the plain web_search for ordinary
    // lookups" — a pointer to a tool this switch may have taken off the list.
    expect(description).not.toMatch(/Prefer the plain web_search/);
    expect(description).toMatch(/whenever the host offers no web_search/);
  });
});

describe('dsh plugin config switches', () => {
  it('registers nothing when every surface is switched off', async () => {
    const { tools, providers } = await load({
      searchProvider: false,
      webSearchTool: false,
      xSearch: false,
      readPage: false,
    });
    expect(tools.size).toBe(0);
    expect(providers).toHaveLength(0);
  });

  it('stays a tools-only plugin when the web seam surface moved', async () => {
    // @ts-expect-error untyped on purpose
    const plugin = (await import('../dsh/index.js')) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => void;
    };
    const tools = new Map<string, RegisteredTool>();
    plugin.apply(
      {
        tools: {
          register: (definition: RegisteredTool) => {
            tools.set(definition.name, definition);
          },
        },
        web: {},
      } as never,
      {},
    );
    expect([...tools.keys()].sort()).toEqual(['read_page', 'web_search_pro', 'x_search']);
  });

  it('keeps search, x_search and read_page on a host with no scoped injects at all', async () => {
    // Headless profiles have neither webServer nor settings, and older hosts
    // have no ctx.inject to hang them on. The settings card is the only thing
    // that may go missing there.
    const { tools, providers } = await load();
    expect([...tools.keys()].sort()).toEqual(['read_page', 'web_search_pro', 'x_search']);
    expect(providers).toHaveLength(1);
  });
});


describe('a parameter the host ignored is said first, not last', () => {
  // A notice at the end of the result is easy to miss, and a model that
  // misses it may claim it searched with the engine it asked for — while the
  // chain answered instead.

  /**
   * The tool, running against a config whose AI switches are off. The
   * plugin reads the user's own config file, so the switches have to be off
   * there for the parameter to be ignored at all.
   */
  async function searchWith(args: Record<string, unknown>) {
    argvEchoCli();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
    const file = path.join(home, '.modsearch', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ engines: {} }));
    const restoreHome = isolateHome(home);
    try {
      const { tools } = await load();
      const tool = toolNamed(tools, 'web_search_pro') as RegisteredTool;
      return (await tool.execute({ query: 'q', ...args }, {})) as {
        summary: string;
        warnings: string[];
      };
    } finally {
      restoreHome();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it('leads the summary and the warnings when engines were ignored', async () => {
    const value = await searchWith({ engines: ['minimax'] });
    expect(value.summary.startsWith('engines was ignored')).toBe(true);
    expect(value.warnings[0]).toMatch(/engines was ignored/);
  });

  it('leads the summary when the parallel mode was ignored', async () => {
    const value = await searchWith({ mode: 'parallel' });
    expect(value.summary.startsWith('mode parallel was ignored')).toBe(true);
    expect(value.warnings[0]).toMatch(/mode parallel was ignored/);
  });
});

describe('the plugin and the CLI read one config the same way', () => {
  // The plugin reads the file verbatim and the CLI reads it through the
  // migration. After the migration stops dropping what it does not own, both
  // must read the same thing: the engine the user pinned, the AI switches,
  // and the engine settings.
  it('reads the pinned engine, the AI switches and the engine settings alike', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-home-'));
    const file = path.join(home, '.modsearch', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const contents = {
      engine: 'exa',
      ai: { allowEngines: true, allowParallel: true },
      engines: { exa: { apiKey: 'exa-a', priority: 2 }, tavily: { apiKey: 'tvly-a' } },
    };
    fs.writeFileSync(file, JSON.stringify(contents));
    const restoreHome = isolateHome(home);
    try {
      // The CLI's reading.
      const migrated = migrateLegacyConfig(
        JSON.parse(fs.readFileSync(file, 'utf-8')) as never,
      );
      // The plugin's reading.
      const stage = house();
      // @ts-expect-error untyped on purpose
      const plugin = (await import('../dsh/index.js')) as {
        apply: (ctx: unknown, config?: Record<string, unknown>) => void;
      };
      plugin.apply(stage.ctx as never, {});
      const { body } = await callRoute(stage.routes['modsearch-config'], {
        method: 'GET',
        url: '/modsearch/config',
      });
      const summary = body as {
        engine: string;
        ai: { allowEngines: boolean; allowParallel: boolean };
        engines: Record<string, { apiKey?: string; priority?: number | null }>;
      };
      expect(summary.engine).toBe(migrated.engine);
      expect(summary.ai).toEqual(migrated.ai);
      // The plugin answers null where the CLI answers undefined for an
      // absent value; the numbers themselves must be the same.
      const priorityOf = (value: number | null | undefined) => value ?? undefined;
      expect(priorityOf(summary.engines.exa.priority)).toBe(
        priorityOf(migrated.engines?.exa?.priority),
      );
      expect(priorityOf(summary.engines.tavily.priority)).toBe(
        priorityOf(migrated.engines?.tavily?.priority),
      );
    } finally {
      restoreHome();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the card and the host name the same engines', () => {
  // The host half owns the engine lists (CARD_ENGINES, KEYLESS_ENGINES) and
  // sends them with every summary; the card keeps its own copies only so the
  // first paint, before any summary exists, shows the right rows. Two copies
  // drift the moment one is edited, and the card would then offer an engine
  // the host refuses, or hide one it accepts. This reads both literals out of
  // the shipped files and holds them equal.
  const literal = (source: string, name: string): string[] => {
    const match = new RegExp(`\\b${name}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(source);
    if (!match) {
      throw new Error(`no ${name} list in the shipped file`);
    }
    return [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
  };
  const host = fs.readFileSync(new URL('../dsh/index.js', import.meta.url), 'utf-8');
  const card = fs.readFileSync(new URL('../dsh/client.js', import.meta.url), 'utf-8');

  it('lists the same engines in the same order', () => {
    expect(literal(card, 'ENGINES')).toEqual(literal(host, 'CARD_ENGINES'));
  });

  it('agrees on which engines need no key', () => {
    expect(literal(card, 'KEYLESS_ENGINES')).toEqual(literal(host, 'KEYLESS_ENGINES'));
  });
});
