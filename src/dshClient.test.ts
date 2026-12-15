import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

// The browser half (dsh/client.js) is a hand-written script in the
// __ModuleLoader__ bundle protocol: no module exports, browser globals only.
// It is evaluated here with those globals handed in as parameters, which pins
// the contracts no host-route test can see: the card never mounts where its
// route is off, the key field is never a plain visible input, and the copy
// follows dsh's own interface language.
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');
const PACKAGE_NAME: string = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'),
).name;

interface CardDraft extends Record<string, unknown> {
  engine: string;
  apiKey: string;
  baseURL: string;
  model: string;
  enabled: Record<string, boolean>;
}

interface Card {
  nextDraft: (summary: unknown, engine: string) => CardDraft;
  selectEngine: (summary: unknown, draft: CardDraft, engine: string) => CardDraft;
  toggleEngine: (draft: CardDraft, engine: string, enabled: boolean) => CardDraft;
  dropInsertIndex: (fromIndex: number, hoverIndex: number, side: 'before' | 'after') => number;
  savePayload: (summary: unknown, draft: unknown) => Record<string, unknown>;
  secretFieldProps: () => Record<string, unknown>;
  ConfigCard: (react: unknown, ui: unknown, localeRef?: unknown) => () => unknown;
  enginesOf: (summary: unknown) => string[];
  keylessOf: (summary: unknown) => string[];
  chainOrder: (summary: unknown) => string[];
  chainEngines: (summary: unknown) => string[];
  notReadyEngines: (summary: unknown) => string[];
  readinessReason: (summary: unknown, engine: string) => string;
}

interface Definition {
  id: string;
  factory: (require: (id: string) => unknown) => {
    apply: (ctx: unknown) => void;
    inject?: string[];
    __card: Card;
  };
}

/** Evaluate client.js with stubbed browser globals and hand back its exports. */
function evaluate(globals: {
  lang?: string;
  css?: unknown;
  fetch?: (url: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;
  getComputedStyle?: (elt: unknown) => { color?: string };
  matchMedia?: (query: string) => { matches: boolean };
  /** What window.confirm answers; the browser default of "cancel" is `false`. */
  confirm?: () => boolean;
}): Definition {
  let loaded: Definition | undefined;
  const windowStub = {
    __ModuleLoader__: {
      load: (definition: Definition) => {
        loaded = definition;
      },
    },
    confirm: globals.confirm ?? (() => false),
  };
  const documentStub = {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelectorAll: () => [],
    documentElement: { lang: globals.lang ?? 'en' },
  };
  const fetchStub =
    globals.fetch ?? (() => Promise.resolve({ ok: true, status: 200, json: () => ({}) }));
  // Extra parameters shadow Node globals as undefined unless a test injects
  // them, so the card's theme probe is a no-op in every existing path.
  new Function(
    'window',
    'document',
    'CSS',
    'fetch',
    'navigator',
    'getComputedStyle',
    'matchMedia',
    SOURCE,
  )(
    windowStub,
    documentStub,
    globals.css,
    fetchStub,
    { language: globals.lang ?? 'en' },
    globals.getComputedStyle,
    globals.matchMedia,
  );
  if (!loaded) {
    throw new Error('client.js never called __ModuleLoader__.load');
  }
  return loaded;
}

/** A drained microtask queue: the card's fetch chains are promise-only. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

const SUMMARY = {
  engine: 'tavily',
  engines: {
    'antigravity-cli': {
      baseURL: '',
      model: 'gemini-3-pro',
      hasKey: false,
      keySource: null,
      enabled: true,
    },
    tavily: {
      baseURL: 'https://a.example',
      model: '',
      hasKey: true,
      keySource: 'file',
      enabled: true,
    },
    exa: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: false },
    firecrawl: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    keenable: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    minimax: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    'minimax-websearch': { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    zhipu: { baseURL: '', model: '', channel: 'auto', hasKey: false, keySource: null, enabled: true },
    youcom: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    'grok-cli': { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
    local: { baseURL: '', model: '', hasKey: false, keySource: null, enabled: true },
  },
  keyed: ['tavily', 'exa', 'firecrawl', 'keenable', 'minimax', 'minimax-websearch', 'zhipu'],
  models: ['antigravity-cli', 'minimax-websearch', 'zhipu'],
};

describe('the settings card mounts only where its route answers', () => {
  function loadCard(configStatus: number) {
    const slotSpecs: Array<Record<string, unknown>> = [];
    const definition = evaluate({
      fetch: (url: string) =>
        Promise.resolve({
          ok: configStatus >= 200 && configStatus < 300,
          status: url.startsWith('/modsearch/config') ? configStatus : 200,
          json: () => Promise.resolve({}),
        }),
    });
    const exports = definition.factory(() => ({
      createElement: () => null,
      useState: (initial: unknown) => [initial, () => {}],
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    }));
    // The restricted client ctx contract: declared services arrive as plain
    // properties, so apply receives ctx.slots (and ctx.locale) directly.
    exports.apply({
      slots: {
        inject: (_name: string, gen: () => Generator) => {
          for (const _entry of gen()) {
            // consuming the generator performs the registration
          }
        },
        register: (spec: Record<string, unknown>) => {
          slotSpecs.push(spec);
          return spec;
        },
      },
    });
    return { slotSpecs, declared: exports.inject, card: exports.__card, id: definition.id };
  }

  it('does not mount where the route is off, instead of rendering an error', async () => {
    // settingsCard: false removes the host route. A card that mounted anyway
    // would show a failure where the user asked for nothing.
    const off = loadCard(404);
    await settle();
    expect(off.slotSpecs).toEqual([]);
  });

  it('declares its services instead of waiting on the retired scoped inject', () => {
    // The restricted client ctx (dsh 0.2.2-rc.5 on) hands declared services
    // to apply as plain properties and no longer serves the scoped
    // ctx.inject(['slots'], ...) contract: a card waiting on it never
    // registers and never errors.
    const on = loadCard(200);
    expect(on.declared).toEqual(['slots', 'locale']);
  });

  it('registers on the Plugins page under both package names', async () => {
    // The page dispatches by the bundle's profile package name (pkg.name):
    // the profile installs this fork as @ciskonc/modsearch today, and the
    // pending rename makes it modsearch-plus. Both keys are registered, so
    // the card renders whichever name the page dispatches; the settings
    // slot of the pre-rc.5 Settings page is gone and stays gone.
    const on = loadCard(200);
    await settle();
    const specs = on.slotSpecs.filter((entry) => entry.name === 'plugins.bundle.config');
    expect(specs.map((entry) => entry.key).sort()).toEqual(
      [PACKAGE_NAME, '@ciskonc/modsearch'].sort(),
    );
    // The module id is the entry name dsh-client-modules pairs with the row.
    expect(on.id).toBe(PACKAGE_NAME);
  });
});

describe('on the Plugins page the card is a section of the page, not a block of its own', () => {
  // The Plugins page draws the bundle's title and description itself and
  // hands the entry `view: 'page'`. A collapsed card under that title would
  // make the user open the same thing twice.

  // `effects: false` renders as React does after the mount effect already ran
  // and its dependencies stayed put, which is where a failed load leaves it.
  function renderAs(props: Record<string, unknown>, states: unknown[], effects = true) {
    const urls: string[] = [];
    const definition = evaluate({
      lang: 'en',
      fetch: (url: string) => {
        urls.push(url);
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SUMMARY) });
      },
    });
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, nodeProps: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: nodeProps ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => [states[index++], () => {}],
      useEffect: (fn: () => void) => {
        if (effects) {
          fn();
        }
      },
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    const Card = definition.factory(() => ({})).__card.ConfigCard(react, { Input }) as (
      props?: Record<string, unknown>,
    ) => unknown;
    return { out: Card(props), nodes, urls };
  }

  it('renders the form open, with no collapse toggle of its own', () => {
    const draft = evaluate({})
      .factory(() => ({}))
      .__card.nextDraft(SUMMARY, 'tavily');
    const { nodes } = renderAs({ view: 'page' }, [false, SUMMARY, draft, '']);
    expect(nodes.some((node) => 'aria-expanded' in node.props)).toBe(false);
    expect(nodes.some((node) => node.type === 'select')).toBe(true);
    expect(nodes.some((node) => node.type === 'h4' && node.kids.includes('Engine settings'))).toBe(
      true,
    );
  });

  it('loads as soon as the page shows it, without waiting for a click', () => {
    const { urls } = renderAs({ view: 'page' }, [false, null, null, '']);
    expect(urls).toEqual(['/modsearch/config?doctor=1']);
  });

  it('answers a summary view with its one-liner and loads nothing', () => {
    const { out, urls } = renderAs({ view: 'summary' }, [false, null, null, '']);
    expect(out).toBe('Search engine provider configuration.');
    expect(urls).toEqual([]);
  });

  it('offers a retry after a failed load, since the page never collapses to retry', () => {
    // The collapsible card retried on the next expand. On the page the form
    // is always open, so the load effect never fires again on its own.
    const failed = renderAs({ view: 'page' }, [false, null, null, 'load failed'], false);
    expect(failed.urls).toEqual([]);
    const retry = failed.nodes.find(
      (node) => node.type === 'button' && node.kids.includes('Retry'),
    );
    if (!retry) {
      throw new Error('no retry button');
    }
    (retry.props.onClick as () => void)();
    expect(failed.urls).toEqual(['/modsearch/config?doctor=1']);
  });

  it('shows no retry while the first load is still on its way', () => {
    const { nodes } = renderAs({ view: 'page' }, [false, null, null, '']);
    expect(nodes.some((node) => node.type === 'button' && node.kids.includes('Retry'))).toBe(false);
  });

  it('keeps the collapsible card where the host passes no view', () => {
    const { nodes, urls } = renderAs({}, [false, null, null, '']);
    expect(nodes.some((node) => node.props['aria-expanded'] === false)).toBe(true);
    expect(urls).toEqual([]);
  });
});

describe('a save carries only what the save is about', () => {
  const card = () => evaluate({}).factory(() => ({})).__card;

  it('sends the pin only when the select moved, and the fields only when edited', () => {
    const { nextDraft, savePayload } = card();
    const untouched = nextDraft(SUMMARY, 'tavily');
    expect(savePayload(SUMMARY, untouched)).toEqual({});

    const edited = savePayload(SUMMARY, { ...untouched, apiKey: 'tvly-new' });
    expect(edited.target).toBe('tavily');
    expect(edited.apiKey).toBe('tvly-new');
    expect(edited.engine).toBeUndefined();

    const repinned = savePayload(SUMMARY, nextDraft(SUMMARY, ''));
    expect(repinned.engine).toBe('');
    expect(repinned.target).toBeUndefined();
  });

  it('never sends a key or an endpoint for an engine that has nowhere to put one', () => {
    // The host refuses those, and a card that sent them would turn a harmless
    // engine switch into a failed save.
    const { nextDraft, savePayload } = card();
    const draft = { ...nextDraft(SUMMARY, 'grok-cli'), apiKey: 'xai-leftover' };
    const payload = savePayload(SUMMARY, draft);
    expect(payload.apiKey).toBeUndefined();
    expect(payload.baseURL).toBeUndefined();
    expect(payload.engine).toBe('grok-cli');
  });

  it('sends a model only for the engine that reads one', () => {
    const { nextDraft, savePayload } = card();
    const agy = savePayload(SUMMARY, {
      ...nextDraft(SUMMARY, 'antigravity-cli'),
      model: 'gemini-3-flash',
    });
    expect(agy.target).toBe('antigravity-cli');
    expect(agy.model).toBe('gemini-3-flash');
    expect(agy.apiKey).toBeUndefined();

    const exa = savePayload(SUMMARY, { ...nextDraft(SUMMARY, 'exa'), apiKey: 'exa-1' });
    expect(exa.model).toBeUndefined();
    expect(exa.apiKey).toBe('exa-1');
  });

  it('seeds the draft from the engine it switched to, never the one before it', () => {
    const { nextDraft } = card();
    const next = nextDraft(SUMMARY, 'antigravity-cli');
    expect(next).toEqual({
      engine: 'antigravity-cli',
      apiKey: '',
      baseURL: '',
      model: 'gemini-3-pro',
      enabled: {
        'antigravity-cli': true,
        tavily: true,
        exa: false,
        firecrawl: true,
        keenable: true,
        minimax: true,
        'minimax-websearch': true,
        zhipu: true,
        youcom: true,
        'grok-cli': true,
        local: true,
      },
      ai: { allowEngines: false, allowParallel: false },
      hideBuiltinWebSearch: false,
      // The zhipu billing-channel mode rides in the draft: the engine has one
      // channel, and the row's select edits it.
      channel: 'auto',
      order: CHAIN_ENGINES_ORDER,
      parallel: Object.fromEntries(
        CHAIN_ENGINES_ORDER.map((name) => [name, false]),
      ),
    });
  });

  it('sends only engine checkboxes that changed', () => {
    const { nextDraft, savePayload } = card();
    const draft = nextDraft(SUMMARY, 'tavily');
    draft.enabled.tavily = false;
    draft.enabled.exa = true;
    expect(savePayload(SUMMARY, draft).enabled).toEqual({ tavily: false, exa: true });
  });

  it('carries the zhipu channel as its own field, not as an engine edit', () => {
    // The channel belongs to the zhipu engine, not to whichever engine the
    // card happens to be editing, so it cannot ride along with `target`.
    const { nextDraft, savePayload } = card();
    const draft = nextDraft(SUMMARY, 'tavily');
    expect(savePayload(SUMMARY, draft).channel).toBeUndefined();

    draft.channel = 'coding';
    const payload = savePayload(SUMMARY, draft);
    expect(payload.channel).toBe('coding');
    expect(payload.target).toBeUndefined();
  });

  it('sends the channel back to auto as a change when the mode is reset', () => {
    const { nextDraft, savePayload } = card();
    const summary = { ...SUMMARY, engines: { ...SUMMARY.engines, zhipu: { ...SUMMARY.engines.zhipu, channel: 'coding' } } };
    const draft = nextDraft(summary, 'tavily');
    expect(draft.channel).toBe('coding');
    expect(savePayload(summary, draft).channel).toBeUndefined();

    draft.channel = 'auto';
    expect(savePayload(summary, draft).channel).toBe('auto');
  });

  it('leaves the file alone when a preference is switched away and back', () => {
    // The chain shows no row for `local`, so nothing on screen says it is
    // switched off. Selecting it back as the preference used to tick it
    // silently, and the save then deleted an override the user never saw.
    const { nextDraft, selectEngine, savePayload } = card();
    const summary = {
      ...SUMMARY,
      engine: 'local',
      engines: { ...SUMMARY.engines, local: { ...SUMMARY.engines.local, enabled: false } },
    };
    let draft = nextDraft(summary, 'local');
    draft = selectEngine(summary, draft, 'tavily');
    draft = selectEngine(summary, draft, 'local');
    expect(savePayload(summary, draft)).toEqual({});
  });

  it('pins an engine the chain cannot show without switching it on behind the user', () => {
    // exa is not ready here, so it has no checkbox. Pinning it is a decision
    // about preference, not about the override the user cannot see.
    const { nextDraft, selectEngine, savePayload } = card();
    const summary = {
      ...SUMMARY,
      engines: { ...SUMMARY.engines, exa: { ...SUMMARY.engines.exa, enabled: false } },
      readiness: READINESS,
    };
    const draft = selectEngine(summary, nextDraft(summary, 'tavily'), 'exa');
    expect(savePayload(summary, draft)).toEqual({ engine: 'exa' });
  });

  it('keeps pending checkboxes coherent when the preferred engine changes', () => {
    const { nextDraft, selectEngine, toggleEngine } = card();
    let draft = nextDraft(SUMMARY, 'tavily');
    draft = toggleEngine(draft, 'exa', true);
    draft = selectEngine(SUMMARY, draft, 'antigravity-cli');
    expect(draft.enabled.exa).toBe(true);
    expect(draft.enabled['antigravity-cli']).toBe(true);

    draft = toggleEngine(draft, 'antigravity-cli', false);
    expect(draft.engine).toBe('');

    draft = selectEngine(SUMMARY, draft, 'exa');
    expect(draft.engine).toBe('exa');
    expect(draft.enabled.exa).toBe(true);
  });

  it('keeps an unsaved reorder when the preferred engine changes', () => {
    // The L5115 e2e run dragged keenable ahead of youcom and then changed
    // the preferred engine: the draft was rebuilt from the doctor chain, and
    // the drag vanished without a word. The switch is a decision about
    // preference, not about the order; the order the user made on screen
    // stays, and the save that follows carries it.
    const { ConfigCard } = card();
    const summary = { ...SUMMARY, readiness: READINESS };
    const initial = card().nextDraft(summary, SUMMARY.engine);
    const draft = { ...initial, order: ['youcom', 'keenable', 'firecrawl', 'tavily'] };
    const nodes: Node[] = [];
    let index = 0;
    const slots: Array<{ value: unknown }> = [];
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        if (!slots[slot]) {
          slots[slot] = { value: [true, summary, draft, '', '', null][slot] };
        }
        return [
          slots[slot].value,
          (value: unknown) => {
            slots[slot].value =
              typeof value === 'function' ? (value as (prev: unknown) => unknown)(slots[slot].value) : value;
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    const render = () => {
      index = 0;
      nodes.length = 0;
      return ConfigCard(react, { Input })();
    };
    render();
    const select = nodes.find((node) => node.type === 'select' && node.props['aria-label'] === 'Preferred engine');
    if (!select) {
      throw new Error('no engine select');
    }
    (select.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'tavily' } });
    render();
    const after = slots[2].value as { engine: string; order: string[] };
    expect(after.engine).toBe('tavily');
    expect(after.order).toEqual(['youcom', 'keenable', 'firecrawl', 'tavily']);
  });
});

describe('the API key field is masked without being a password field', () => {
  // Safari's iCloud Keychain offers to enable autofill for any site with a
  // password input, then pops its bubble on every focus, for a field that is
  // always empty here: the key lives in the config file and the host sends
  // only whether one is stored.
  function secretProps(css: unknown): Record<string, unknown> {
    return evaluate({ css })
      .factory(() => ({}))
      .__card.secretFieldProps();
  }

  it('explains key rotation and its separators in both interface languages', () => {
    expect(
      render(SUMMARY).texts.some((text) =>
        /separate multiple keys with commas, spaces, or line breaks/i.test(text),
      ),
    ).toBe(true);
    expect(
      render(SUMMARY, 'zh-CN').texts.some((text) =>
        text.includes('多个密钥用英文逗号、空格或换行分隔'),
      ),
    ).toBe(true);
  });

  it('masks with text-security where the browser supports it', () => {
    const props = secretProps({ supports: (name: string) => name === '-webkit-text-security' });
    expect(props.type).toBe('text');
    expect((props.style as Record<string, unknown>).WebkitTextSecurity).toBe('disc');
    expect(props.autoComplete).toBe('off');
  });

  it('falls back to a password field rather than showing the key', () => {
    expect(secretProps({ supports: () => false }).type).toBe('password');
    expect(secretProps(undefined).type).toBe('password');
  });

  it('never renders the key field as a plain visible input', () => {
    // Pinning the field the card actually builds, not just the helper: a call
    // site asking for a plain text field would leave every helper test green
    // while the key rendered in clear text.
    for (const css of [{ supports: () => true }, { supports: () => false }, undefined]) {
      const built: Array<{ type: unknown; props: Record<string, unknown> }> = [];
      const draft = { engine: 'tavily', apiKey: '', baseURL: '', model: '' };
      const states = [true, SUMMARY, draft, '', '', null];
      let index = 0;
      const react = {
        createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
          built.push({ type, props: props ?? {} });
          return { type, props, kids };
        },
        useState: () => [states[index++ % states.length], () => {}],
        useEffect: () => {},
        useCallback: (fn: unknown) => fn,
      };
      const Input = function Input() {
        return null;
      };
      evaluate({ css })
        .factory(() => ({}))
        .__card.ConfigCard(react, { Input })();
      const field = built
        .filter((node) => node.type === Input)
        .find((node) => String(node.props.placeholder ?? '').match(/留空|leave empty/));
      expect(field).toBeDefined();
      const masked =
        field?.props.type === 'password' ||
        (field?.props.style as Record<string, unknown> | undefined)?.WebkitTextSecurity === 'disc';
      expect(masked).toBe(true);
    }
  });
});

interface Node {
  type: unknown;
  props: Record<string, unknown>;
  kids: unknown[];
}

/** One row of the engine chain: what it reads as, and what it is set to. */
interface ChainRow {
  label: string;
  checked: unknown;
  title: unknown;
  text: string;
}

interface Rendered {
  card: Card;
  draft: CardDraft;
  nodes: Node[];
  /** The card's notes to the reader, in the order it set them. */
  notes: string[];
  chain: ChainRow[];
  /** The read-only rows after the live ones: engines not ready on this machine. */
  notReady: Array<{ engine: string; badge: string; title: unknown; text: string }>;
  /** Every button on the card: its accessible name, text, disabled state, handler. */
  buttons: Array<{ label: unknown; text: string; disabled: unknown; onClick: () => void }>;
  /** Every select's explicit aria-label, in document order. */
  selectLabels: unknown[];
  options: Array<{ value: unknown; label: string }>;
  texts: string[];
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'kids' in value;
}

/** Every string under a node, in reading order: what the row says out loud. */
function textOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(textOf).join(' ');
  }
  return isNode(value) ? textOf(value.kids) : '';
}

/** One expanded card, rendered in English, with the parts tests ask about. */
function render(
  summary: Record<string, unknown>,
  lang = 'en',
  probes?: {
    getComputedStyle?: (elt: unknown) => { color?: string };
    matchMedia?: (query: string) => { matches: boolean };
    fetch?: (url: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;
    confirm?: () => boolean;
  },
  // The draft the card should already hold. Left out, the draft is the one a
  // fresh load builds from the summary, which has no pending change.
  draftOverride?: CardDraft,
): Rendered {
  const card = evaluate({ lang, ...probes }).factory(() => ({})).__card;
  const draft = draftOverride ?? card.nextDraft(summary, String(summary.engine ?? ''));
  // open, summary, draft, note, probe — the card's five useState slots, in
  // order of first call; the probe label is empty when nothing is in flight.
  const states = [true, summary, draft, '', ''];
  const built: Node[] = [];
  const notes: string[] = [];
  let index = 0;
  const react = {
    createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
      const node = { type, props: props ?? {}, kids };
      built.push(node);
      return node;
    },
    useState: () => {
      const slot = index++ % states.length;
      return [
        states[slot],
        (value: unknown) => {
          // Whatever the card last said to the reader, in the order it said it.
          if (slot === 3) {
            notes.push(String(value));
          }
        },
      ];
    },
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
  };
  const Input = function Input() {
    return null;
  };
  card.ConfigCard(react, { Input })();
  const boxOf = (node: Node): Node | undefined =>
    node.kids.find((kid) => isNode(kid) && kid.props.type === 'checkbox') as Node | undefined;
  return {
    card,
    draft,
    notes,
    nodes: built,
    chain: built
      .filter(
        (node) =>
          node.type === 'div' &&
          node.kids.some(
            (kid) =>
              isNode(kid) && kid.props.role === 'img' && typeof kid.props['aria-label'] === 'string',
          ),
      )
      .map((node) => {
        const light = node.kids.find(
          (kid) =>
            isNode(kid) && kid.props.role === 'img' && typeof kid.props['aria-label'] === 'string',
        ) as Node;
        const boxes: Node[] = [];
        const walk = (value: unknown) => {
          if (isNode(value)) {
            if (value.props.type === 'checkbox') {
              boxes.push(value);
            }
            value.kids.forEach(walk);
          }
        };
        walk(node);
        const failover = boxes.find(
          (box) =>
            typeof box.props['aria-label'] === 'string' &&
            box.props['aria-label'].endsWith('failover'),
        );
        const label =
          typeof failover?.props['aria-label'] === 'string'
            ? failover.props['aria-label'].replace(/ failover$/, '')
            : (textOf(node.kids).match(/[a-z-]+/)?.[0] ?? '');
        return {
          label,
          checked: failover?.props.checked,
          title: light.props.title,
          text: textOf(node.kids),
        };
      }),
    notReady: built
      .filter((node) => node.type === 'div' && node.props['data-ready'] === 'false')
      .map((node) => {
        // The badge sits inside the span that names the engine, one level down.
        let badge: Node | undefined;
        const walk = (value: unknown) => {
          if (isNode(value)) {
            if (value.props['data-role'] === 'not-ready-badge') {
              badge = value;
            }
            value.kids.forEach(walk);
          }
        };
        walk(node);
        return {
          engine: String(node.props['data-engine']),
          badge: badge ? textOf(badge.kids) : '',
          title: badge?.props.title,
          text: textOf(node.kids),
        };
      }),
    buttons: built
      .filter((node) => node.type === 'button')
      .map((node) => ({
        label: node.props['aria-label'],
        text: textOf(node.kids),
        disabled: node.props.disabled,
        onClick: node.props.onClick as () => void,
      })),
    selectLabels: built
      .filter((node) => node.type === 'select')
      .map((node) => node.props['aria-label']),
    options: (() => {
      // Two selects render (GLM channel, preference); select kids arrive as
      // one nested array (h passes the mapped options unspread), so walk
      // recursively. The preference tests read the select whose first option
      // is the automatic entry (value ''), which only that select has.
      type VNode = { type: unknown; props: Record<string, unknown>; kids?: unknown[] };
      const isNode = (value: unknown): value is VNode =>
        typeof value === 'object' && value !== null && 'props' in value;
      const flatten = (value: unknown): VNode[] => {
        if (Array.isArray(value)) {
          return value.flatMap(flatten);
        }
        return isNode(value) ? [value] : [];
      };
      const selects = built.filter((node) => node.type === 'select');
      const preference = selects.find((node) => {
        const kids = flatten(node.kids).filter((kid) => kid.type === 'option');
        return kids.some((kid) => kid.props.value === '');
      });
      return flatten(preference?.kids)
        .filter((kid) => kid.type === 'option')
        .map((node) => ({
          value: node.props.value,
          label: ((node.kids ?? []) as unknown[]).filter((kid) => typeof kid === 'string').join(''),
        }));
    })(),
    texts: built
      .flatMap((node) => node.kids)
      .filter((kid): kid is string => typeof kid === 'string'),
  };
}

const CHAIN_ENGINES_ORDER = [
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
];

const READINESS = [
  { engine: 'antigravity-cli', ready: false, reason: 'binary "agy" not found', keySource: null },
  { engine: 'tavily', ready: true, reason: 'API key present', keySource: 'file' },
  { engine: 'exa', ready: false, reason: 'no API key', keySource: null },
  { engine: 'firecrawl', ready: true, reason: 'keyless', keySource: null },
  { engine: 'grok-cli', ready: false, reason: 'binary "grok" not found', keySource: null },
  { engine: 'local', ready: true, reason: 'built in', keySource: null },
];

describe('the automatic engine chain lists what this machine can actually search with', () => {
  // The chain's live rows are checkboxes, one per search engine the machine is
  // ready to run, in priority order. An engine doctor says cannot run here
  // gets a read-only row after them — no ticks, no arrows, a badge with
  // doctor's reason — because an engine missing from the card reads as "not
  // supported" and a fix to how it is probed is then invisible. `local`, which
  // fetches pages and never searches, has no row at all.

  it('lays the chain out as one column, so priority reads top to bottom', () => {
    // A wrapped row of pills hides the order: the reader counts rows to learn
    // which engine is tried first. One column with a number per row says it.
    const view = render({ ...SUMMARY, readiness: READINESS });
    const flatten = (value: unknown): Node[] => {
      if (Array.isArray(value)) {
        return value.flatMap(flatten);
      }
      return isNode(value) ? [value] : [];
    };
    const container = view.nodes.find((node) => {
      if (node.type !== 'div') {
        return false;
      }
      const style = node.props.style as Record<string, unknown> | undefined;
      return (
        style?.flexDirection === 'column' &&
        flatten(node.kids).some((kid) => kid.props.draggable === true)
      );
    });
    expect(container).toBeDefined();
  });
  it('numbers the rows and gives each a drag handle', () => {
    const view = render({ ...SUMMARY, readiness: READINESS });
    const rows = view.nodes.filter(
      (node) => node.type === 'div' && node.props.draggable === true,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      // The handle is the only drag arm: a drag started anywhere else would
      // fight the tick boxes in the same row.
      const handles = row.kids.filter(
        (kid) => isNode(kid) && kid.props.draggable === true && kid.props['aria-hidden'] === true,
      );
      expect(handles.length).toBe(1);
    }
    // The number rides in the row as its own child, so the first row reads 1.
    const first = rows[0];
    const numbers = first.kids
      .flatMap((kid) => (isNode(kid) ? kid.kids : []))
      .filter((kid) => typeof kid === 'number');
    expect(numbers).toContain(1);
  });

  it('orders the rows by the chain the doctor reports, not by the built-in list', () => {
    // The doctor's candidate list is the order a run walks (the pinned engine
    // first, then the rest by priority). A priority number alone is not that
    // order, so the card reads the chain rather than sorting numbers.
    const summary = {
      ...SUMMARY,
      readiness: [
        { engine: 'exa', ready: true },
        { engine: 'tavily', ready: true },
      ],
      engines: {
        ...SUMMARY.engines,
        tavily: { ...SUMMARY.engines.tavily, priority: 1 },
        exa: { ...SUMMARY.engines.exa, priority: 2 },
      },
    };
    const view = render(summary);
    // exa is first in the chain, so it is the first row even though the
    // built-in list and the priority numbers put tavily first.
    expect(view.chain.map((row) => row.label)).toEqual(['exa', 'tavily']);
  });

  it('saves the whole chain, so the engines that are not ready keep their slots', () => {
    // The host numbers the engines it is given from 1 and drops the priority
    // of any engine that is not in the list. Sending only the rows on screen
    // would renumber the chain and silently drop the slots of the engines
    // this machine cannot run yet.
    const summary = {
      ...SUMMARY,
      readiness: [
        { engine: 'tavily', ready: true },
        { engine: 'keenable', ready: false },
        { engine: 'exa', ready: true },
      ],
      engines: {
        ...SUMMARY.engines,
        tavily: { ...SUMMARY.engines.tavily, priority: 1 },
        exa: { ...SUMMARY.engines.exa, priority: 2 },
        keenable: { ...SUMMARY.engines.keenable, priority: 3 },
      },
    };
    const { nextDraft, savePayload } = evaluate({}).factory(() => ({})).__card;
    const draft = nextDraft(summary, 'tavily');
    // The visible order is the ready engines, in chain order.
    expect(draft.order).toEqual(['tavily', 'exa']);
    draft.order = ['exa', 'tavily'];
    const payload = savePayload(summary, draft);
    const order = payload.order as string[];
    // Every chain engine is in the payload, and keenable (not ready here)
    // keeps the slot it held: second.
    expect(order).toContain('keenable');
    expect(order.indexOf('keenable')).toBe(1);
    expect(order.indexOf('exa')).toBe(0);
    expect(order.indexOf('tavily')).toBe(2);
  });

  it('derives the order from the chain the save answered with', () => {
    // The save answers with the summary the host just wrote, and the fresh
    // doctor run that follows tells the card the order a run takes now.
    // Reading the order from that is what makes a reordered chain show up
    // without waiting for a page refresh.
    const { nextDraft } = evaluate({}).factory(() => ({})).__card;
    const saved = {
      ...SUMMARY,
      readiness: [
        { engine: 'exa', ready: true },
        { engine: 'tavily', ready: true },
      ],
    };
    expect(nextDraft(saved, 'tavily').order).toEqual(['exa', 'tavily']);
  });

  it('keeps the engines doctor cannot run here as read-only rows after the live ones', () => {
    const view = render({ ...SUMMARY, readiness: READINESS });
    expect(view.chain.map((row) => row.label)).toEqual(['tavily', 'firecrawl']);
    // The live rows say nothing about status: a row reading "tavily ready"
    // passes an exact-match check for "ready" and still shows the word.
    expect(view.chain.map((row) => row.label).join(' ')).not.toMatch(
      /ready|not installed|API key|keyless/i,
    );
    // Every engine the doctor named and refused is still on the card, in the
    // chain's order, after the live rows — and `local` is not among them,
    // since it is not a search engine. A machine without grok-cli used to show
    // no grok-cli row at all, so a fix to how grok-cli is probed could not be
    // seen where it mattered.
    expect(view.notReady.map((row) => row.engine)).toEqual([
      'antigravity-cli',
      'exa',
      'grok-cli',
    ]);
    expect(view.notReady.map((row) => row.badge)).toEqual([
      'not ready here',
      'not ready here',
      'not ready here',
    ]);
    // A read-only row carries no control: no tick, no arrow, no handle, no
    // light. It is a statement, not a decision.
    for (const row of view.notReady) {
      const node = view.nodes.find(
        (candidate) =>
          candidate.type === 'div' && candidate.props['data-engine'] === row.engine,
      ) as Node;
      const controls: Node[] = [];
      const walk = (value: unknown) => {
        if (isNode(value)) {
          if (
            ['checkbox', 'button'].includes(String(value.props.type)) ||
            value.props.role === 'img'
          ) {
            controls.push(value);
          }
          value.kids.forEach(walk);
        }
      };
      walk(node);
      expect(controls).toEqual([]);
      expect(node.props.draggable).toBeUndefined();
    }
  });

  it('lists no not-ready row before the doctor has answered', () => {
    // Without doctor's answer every engine is a live row, so there is nothing
    // to put in a read-only row; the section's note says the answer is missing.
    const view = render(SUMMARY);
    expect(view.notReady).toEqual([]);
    expect(view.chain).toHaveLength(10);
  });

  it('carries the doctor reason only on the not-ready badge, never on a live row', () => {
    // The reasons are English strings from the CLI. A live row said its piece
    // by existing and keeps saying only that: its one title is its light's
    // verdict. A not-ready row exists to answer "why is this engine not
    // answering", and the honest answer is doctor's own words on the badge's
    // title, untranslated like every server error.
    const view = render({ ...SUMMARY, readiness: READINESS });
    expect(view.chain.map((row) => row.title)).toEqual([
    expect.stringContaining('never called'),
    expect.stringContaining('never called'),
  ]);
    expect(view.chain.map((row) => row.title).join(' ')).not.toContain('API key present');
    expect(view.notReady.map((row) => row.title)).toEqual([
      'binary "agy" not found',
      'no API key',
      'binary "grok" not found',
    ]);
    // The ready engine's reason is the one that must travel nowhere: it
    // describes an engine that is already on the card as a live row.
    expect(
      view.nodes.some(
        (node) =>
          typeof node.props.title === 'string' && node.props.title.includes('API key present'),
      ),
    ).toBe(false);
  });

  it('leaves the page fetcher out of a row of search engines', () => {
    // `local` reads a URL it is handed. It is in no search chain, so a tickbox
    // among the search engines would only invite a decision that does nothing.
    const view = render({ ...SUMMARY, readiness: READINESS });
    expect(view.chain.map((row) => row.label).join(' ')).not.toContain('local');
  });

  describe('the probe buttons', () => {
    type Call = { url: string; method: string | undefined; body: unknown };
    type Reply = () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
    const ok: Reply = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ results: [], health: {} }),
    });
    function mount(reply: Reply, confirmed = true): { view: Rendered; calls: Call[] } {
      const calls: Call[] = [];
      const view = render({ ...SUMMARY, readiness: READINESS }, 'en', {
        confirm: () => confirmed,
        fetch: (url, init) => {
          calls.push({
            url,
            method: init?.method,
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          });
          return reply();
        },
      });
      return { view, calls };
    }
    function buttonFor(view: Rendered, label: string): Rendered['buttons'][number] {
      const button = view.buttons.find((entry) => entry.label === label);
      if (!button) {
        throw new Error(`no button labelled ${label}`);
      }
      return button;
    }

    it('puts a test button on every live row and one for the whole chain', () => {
      // The chain-level button probes every enabled engine at once, paid ones
      // included. A reader who only wants to know why one light is red had no
      // way to ask about that one engine, and so either paid for the whole
      // chain or asked nothing.
      const { view } = mount(ok);
      expect(view.buttons.map((entry) => entry.label)).toEqual(
        expect.arrayContaining(['tavily test', 'firecrawl test']),
      );
      expect(buttonFor(view, 'tavily test').text).toBe('test');
      expect(view.buttons.some((entry) => entry.text === 'Test now')).toBe(true);
      // A read-only row has nothing to test: that engine cannot run here.
      expect(view.buttons.map((entry) => entry.label)).not.toContain('exa test');
    });

    it('asks before it calls, and names only its own engine', async () => {
      // One row's button is a real search on that one engine, billed like any
      // other, so it is confirmed like the chain-level one — and the request
      // names exactly that engine, never its neighbours.
      const declined = mount(ok, false);
      buttonFor(declined.view, 'tavily test').onClick();
      await settle();
      expect(declined.calls).toEqual([]);

      const accepted = mount(ok);
      buttonFor(accepted.view, 'tavily test').onClick();
      await settle();
      expect(accepted.calls).toEqual([
        { url: '/modsearch/probe', method: 'POST', body: { engines: ['tavily'] } },
      ]);
    });

    it('sends the chain’s enabled engines when the whole chain is tested', async () => {
      const { view, calls } = mount(ok);
      view.buttons.find((entry) => entry.text === 'Test now')?.onClick();
      await settle();
      expect(calls).toEqual([
        { url: '/modsearch/probe', method: 'POST', body: { engines: ['tavily', 'firecrawl'] } },
      ]);
    });

    it('says the lights were updated when the probe succeeds', async () => {
      // The lights move, but a reader who is not looking at them — or cannot
      // see them — had no word that anything happened.
      const { view } = mount(ok);
      buttonFor(view, 'tavily test').onClick();
      await settle();
      expect(view.notes.at(-1)).toBe('lights updated');
    });

    it('says the test failed, with the server’s words, when it fails', async () => {
      const said = mount(async () => ({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Every engine for the x source failed.' }),
      }));
      buttonFor(said.view, 'tavily test').onClick();
      await settle();
      expect(said.view.notes.at(-1)).toBe('Every engine for the x source failed.');

      // A failure with no words of its own is still a failed test. It used to
      // fall back to "save failed", which was false: nothing was saved.
      const silent = mount(async () => ({ ok: false, status: 500, json: async () => ({}) }));
      buttonFor(silent.view, 'tavily test').onClick();
      await settle();
      expect(silent.view.notes.at(-1)).toBe('test failed');
    });
  });

  describe('the card’s own picture of the engines', () => {
    it('takes the engine list from the host, and keeps its own only until the host answers', () => {
      // Two lists that have to agree — the host's card engines and the card's —
      // were two literals in two files. Now the host states its list in the
      // summary and the card reads it; the literal is what the card shows
      // before the first summary lands.
      const view = render(SUMMARY);
      expect(view.card.enginesOf({ cardEngines: ['zhipu', 'local'] })).toEqual(['zhipu', 'local']);
      expect(view.card.keylessOf({ keyless: ['keenable'] })).toEqual(['keenable']);
      const before = render({ ...SUMMARY, cardEngines: undefined, keyless: undefined });
      expect(view.card.enginesOf({})).toEqual(
        view.card.chainOrder({ readiness: [] }).concat('local'),
      );
      expect(before.card.chainOrder({ cardEngines: ['zhipu', 'local'], readiness: [] })).toEqual([
        'zhipu',
      ]);
      expect(view.card.chainOrder({ cardEngines: ['zhipu', 'local'], readiness: [] })).toEqual([
        'zhipu',
      ]);
    });

    it('names the preferred-engine select for assistive technology', () => {
      // A select with no accessible name is announced as "popup button" and
      // nothing else; its meaning lived only in the text next to it.
      const view = render(SUMMARY);
      expect(view.selectLabels).toContain('Preferred engine');
    });

    it('keeps the whole of a red light’s reason, up to what the host sends', async () => {
      // The host clips a probe error at 300 characters. The card clipped at
      // 140, so the end of a real diagnostic — the part that names the fix —
      // was cut twice.
      const error = `${'x'.repeat(200)} Fix: modsearch config set firecrawl.apiKey <key>`;
      const view = render({
        ...SUMMARY,
        readiness: READINESS,
        health: { firecrawl: { ok: false, error, at: '2026-12-01T00:00:00Z' } },
      });
      const row = view.chain.find((entry) => entry.label === 'firecrawl');
      expect(String(row?.title)).toContain('Fix: modsearch config set firecrawl.apiKey <key>');
    });
  });

  it('marks grok-cli as the one that only searches X, where a reader hears it', () => {
    // grok-cli serves the social role alone: it never joins web-search
    // failover, and an unmarked tickbox in this row would promise it does. The
    // note rides inside the label that names the checkbox, so it is announced
    // rather than painted: an aria-label of just the engine name would hide it.
    const view = render({
      ...SUMMARY,
      readiness: READINESS.map((entry) =>
        entry.engine === 'grok-cli' ? { ...entry, ready: true } : entry,
      ),
    });
    expect(view.chain.map((row) => row.label)).toContain('grok-cli');
    expect(view.chain.find((row) => row.label === 'grok-cli')?.text).toContain('X search only');
    // The failover checkbox the row does carry names the engine plainly; the
    // X-only aside rides in the row's visible text, which a screen reader on
    // any control in the row can reach.
    const box = view.nodes.find(
      (node) =>
        node.props.type === 'checkbox' && node.props['aria-label'] === 'grok-cli failover',
    );
    expect(box?.props['aria-label']).toBe('grok-cli failover');
  });

  it('keeps a ready engine on screen after it was switched off', () => {
    // Hiding an unchecked engine would be a one-way door: the checkbox is the
    // only way back on, and dsh web users have no terminal to undo it with.
    const view = render({
      ...SUMMARY,
      engines: { ...SUMMARY.engines, firecrawl: { ...SUMMARY.engines.firecrawl, enabled: false } },
      readiness: READINESS,
    });
    expect(view.chain.find((row) => row.label === 'firecrawl')?.checked).toBe(false);
  });

  it('never writes over a hidden engine’s stored override when the card saves', () => {
    // exa is not ready here and `local` is never in this row at all, so neither
    // has a checkbox. Gone from the screen must not mean gone from the file:
    // their `enabled: false` is not this save's business, and a payload naming
    // them would delete the override.
    const summary = {
      ...SUMMARY,
      engines: { ...SUMMARY.engines, local: { ...SUMMARY.engines.local, enabled: false } },
      readiness: READINESS,
    };
    const view = render(summary);
    const draft = view.card.toggleEngine(view.draft, 'firecrawl', false);
    const payload = view.card.savePayload(summary, draft);
    expect(payload.enabled).toEqual({ firecrawl: false });
  });

  it('says the machine has nothing ready rather than showing an empty chain', () => {
    const view = render({ ...SUMMARY, readiness: [] });
    expect(view.chain).toHaveLength(0);
    expect(view.texts.some((text) => /No engine is ready/i.test(text))).toBe(true);
  });

  it('lists every search engine when doctor’s answer never arrived', () => {
    // A failed probe is not a verdict of "nothing works here". Hiding the whole
    // chain then would take away controls over a fact the card does not know.
    const view = render(SUMMARY);
    expect(view.chain.map((row) => row.label)).toEqual([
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
    ]);
    expect(view.chain.at(-1)?.text).toContain('X search only');
    expect(view.texts.some((text) => /status is unavailable/i.test(text))).toBe(true);
  });

  it('speaks its own asides in Chinese under a Chinese card', () => {
    // Four lines that only ever appear in this section. An English string
    // leaking into a Chinese card is invisible to every test that renders in
    // English, which is every other test here.
    const zh = (summary: Record<string, unknown>): string[] => render(summary, 'zh-CN').texts;
    expect(zh({ ...SUMMARY, readiness: READINESS.map((e) => ({ ...e, ready: true })) })).toContain(
      '仅 X 搜索',
    );
    expect(zh({ ...SUMMARY, readiness: [] })).toContain('本机暂无就绪的引擎。');
    expect(zh(SUMMARY)).toContain('暂时读不到引擎状态，所以列出全部引擎。');
    expect(zh({ ...SUMMARY, engine: 'firecrawl', readiness: READINESS })).toContain(
      '默认使用免注册的免费额度，填入密钥可提高配额。',
    );
  });

  it('says firecrawl needs no key, until one is stored', () => {
    // The default engine works with no signup at all. Silence there reads as a
    // key being required, which is the one thing this engine does not need.
    // Matched on the whole sentence: the same words label the select option,
    // which is there whether or not a key is stored.
    const note = /Runs on the keyless free tier/i;
    const keyless = render({ ...SUMMARY, engine: 'firecrawl', readiness: READINESS });
    expect(keyless.texts.some((text) => note.test(text))).toBe(true);

    const keyed = render({
      ...SUMMARY,
      engine: 'firecrawl',
      engines: { ...SUMMARY.engines, firecrawl: { ...SUMMARY.engines.firecrawl, hasKey: true } },
      readiness: READINESS,
    });
    expect(keyed.texts.some((text) => note.test(text))).toBe(false);
  });

  it('says youcom needs no key and offers no key field', () => {
    // You.com runs keyless only, so the card has no key to ask for and must
    // not promise that a key raises the quota.
    const view = render({ ...SUMMARY, engine: 'youcom', readiness: READINESS });
    expect(view.texts.some((text) => /100 searches a day per IP/.test(text))).toBe(true);
    expect(view.texts.some((text) => /Runs on the keyless free tier/i.test(text))).toBe(false);
    expect(view.texts.some((text) => /local command-line tool/.test(text))).toBe(false);
    expect(view.options.find((option) => option.value === 'youcom')?.label).toBe(
      'youcom (keyless free tier)',
    );
    expect(render({ ...SUMMARY, engine: 'youcom' }, 'zh-CN').texts).toContain(
      '走 You.com 免注册免费额度（每个 IP 每天 100 次），无需密钥和接口地址。',
    );
  });
});

describe('a save re-reads what the machine can do now', () => {
  it('asks doctor again after saving, so a key that just landed grows a checkbox', async () => {
    // Readiness was read once, when the card was expanded. Saving the very key
    // that makes an engine ready would otherwise leave its checkbox missing
    // until the whole card was closed and opened again.
    const urls: string[] = [];
    const fresh = [
      { engine: 'tavily', ready: true, reason: 'API key present', keySource: 'file' },
      { engine: 'exa', ready: true, reason: 'API key present', keySource: 'file' },
    ];
    const stale = [{ engine: 'tavily', ready: true, reason: 'API key present', keySource: 'file' }];
    const definition = evaluate({
      lang: 'en',
      fetch: (url: string, init?: { method?: string }) => {
        urls.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve(
              init?.method === 'POST' ? { ...SUMMARY } : { ...SUMMARY, readiness: fresh },
            ),
        });
      },
    });
    const card = definition.factory(() => ({})).__card;
    const summary = { ...SUMMARY, readiness: stale };
    const draft = { ...card.nextDraft(summary, 'exa'), apiKey: 'exa-new' };
    const summaries: Array<Record<string, unknown>> = [];
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        return [
          [true, summary, draft, '', '', null][slot],
          (value: unknown) => {
            if (slot === 1) {
              summaries.push(value as Record<string, unknown>);
            }
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    card.ConfigCard(react, { Input })();
    const save = nodes.find((node) => node.type === 'button' && node.kids.includes('Save'));
    if (!save) {
      throw new Error('no save button');
    }
    (save.props.onClick as () => void)();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }

    expect(urls.filter((url) => url.includes('doctor'))).toHaveLength(1);
    expect(summaries[summaries.length - 1]?.readiness).toEqual(fresh);
  });

  it('keeps the saved note when the fresh readiness read fails', async () => {
    // The save landed. A follow-up probe that did not is no reason to tell the
    // user their save failed.
    const notes: string[] = [];
    const definition = evaluate({
      lang: 'en',
      fetch: (_url: string, init?: { method?: string }) =>
        init?.method === 'POST'
          ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SUMMARY }) })
          : Promise.reject(new Error('offline')),
    });
    const card = definition.factory(() => ({})).__card;
    const draft = { ...card.nextDraft(SUMMARY, 'tavily'), apiKey: 'tvly-new' };
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        return [
          [true, SUMMARY, draft, '', '', null][slot],
          (value: unknown) => {
            if (slot === 3) {
              notes.push(String(value));
            }
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    card.ConfigCard(react, { Input })();
    const save = nodes.find((node) => node.type === 'button' && node.kids.includes('Save'));
    if (!save) {
      throw new Error('no save button');
    }
    (save.props.onClick as () => void)();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(notes).toEqual(['saving...', 'saved']);
  });

  it('does not let discard undo a save that already landed', async () => {
    // Between "saved" and the fresh doctor answer, the on-screen order is still
    // the one the save sent, which differs from the doctor order the summary
    // still carries. Discard in that window used to rebuild the draft from the
    // stale summary, putting the order the save replaced back on screen while
    // the file held the new one.
    const fresh = [
      { engine: 'tavily', ready: true, reason: 'API key present', keySource: 'file' },
      { engine: 'exa', ready: true, reason: 'API key present', keySource: 'file' },
    ];
    const stale = [{ engine: 'exa', ready: true, reason: 'API key present', keySource: 'file' }];
    let doctorAnswered = false;
    const definition = evaluate({
      lang: 'en',
      fetch: (url: string, init?: { method?: string }) => {
        if (init?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SUMMARY }) });
        }
        // The doctor answer stays pending until the test releases it, so the
        // discard below lands inside the saved-but-not-yet-refreshed window.
        return new Promise((resolve) => {
          setTimeout(() => {
            doctorAnswered = true;
            resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SUMMARY, readiness: fresh }) });
          }, 50);
        });
      },
    });
    const card = definition.factory(() => ({})).__card;
    const summary = { ...SUMMARY, readiness: stale };
    // The user moved tavily ahead of exa; the draft holds that order.
    const draft = {
      ...card.nextDraft(summary, 'exa'),
      apiKey: 'exa-new',
      order: ['tavily', 'exa'],
    };
    const drafts: Array<Record<string, unknown>> = [];
    const nodes: Node[] = [];
    // One slot table per hook position across renders: a render reads what the
    // previous render's setters wrote, as React would.
    const slots: Array<{ value: unknown }> = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        if (!slots[slot]) {
          slots[slot] = { value: [true, summary, draft, '', '', null][slot] };
        }
        return [
          slots[slot].value,
          (value: unknown) => {
            slots[slot].value =
              typeof value === 'function' ? (value as (prev: unknown) => unknown)(slots[slot].value) : value;
            if (slot === 2) {
              drafts.push(slots[slot].value as Record<string, unknown>);
            }
          },
        ];
      },
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    const render = () => {
      index = 0;
      return card.ConfigCard(react, { Input })();
    };
    const buttonNamed = (label: string) => {
      nodes.length = 0;
      render();
      return nodes.find((node) => node.type === 'button' && node.kids.includes(label)) as
        | { props: { disabled?: boolean; onClick: () => void } }
        | undefined;
    };
    const expectButtonsDisabled = (stage: string) => {
      const pair = { save: buttonNamed('Save'), discard: buttonNamed('Discard') };
      if (!pair.save || !pair.discard) {
        throw new Error(`no save/discard button at ${stage}`);
      }
      expect(pair.save.props.disabled, `${stage}: save`).toBe(true);
      expect(pair.discard.props.disabled, `${stage}: discard`).toBe(true);
    };
    render();
    const save = buttonNamed('Save');
    if (!save) {
      throw new Error('no save button');
    }
    expect(save.props.disabled).toBe(false);
    save.props.onClick();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(doctorAnswered).toBe(false);
    // The save kept the user's order on screen.
    const afterSave = drafts[drafts.length - 1] as { order?: string[] };
    expect(afterSave.order).toEqual(['tavily', 'exa']);
    // Inside the window the saved order is the file's, so nothing is pending:
    // both buttons are disabled, exactly as after the read comes back. They
    // used to stay live here, because the on-screen order was measured against
    // the stale doctor order and so counted as a pending change.
    expectButtonsDisabled('inside the window');

    // Discard inside the window: the on-screen order must not go back to the
    // stale doctor order while the file holds the saved one.
    buttonNamed('Discard')?.props.onClick();
    const afterDiscard = drafts[drafts.length - 1] as { order?: string[] };
    expect(afterDiscard.order).toEqual(['tavily', 'exa']);
    expectButtonsDisabled('after discard inside the window');

    // Once the fresh read lands, the summary carries the saved order and the
    // window closes: still nothing pending.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(doctorAnswered).toBe(true);
    expectButtonsDisabled('after the fresh read');
  });
});

describe('the preference list offers only engines a preference can mean', () => {
  const values = (view: Rendered): unknown[] => view.options.map((option) => option.value);

  it('leaves the page fetcher out of the list', () => {
    // Pinning `local` would pin the page fetcher as the search engine, which
    // searches nothing. The option was an invitation to break search.
    expect(values(render(SUMMARY))).toEqual([
      '',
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
    ]);
  });

  it('keeps the page fetcher listed while the config still pins it', () => {
    // A CLI-set `engine: local` is the state of the file. Dropping the option
    // would leave the select showing some other engine as the preference, which
    // is the card lying about what is configured.
    const view = render({ ...SUMMARY, engine: 'local' });
    expect(values(view)).toContain('local');
    expect(view.draft.engine).toBe('local');
  });

  it('marks firecrawl as the one that needs no signup', () => {
    const view = render(SUMMARY);
    expect(view.options.find((option) => option.value === 'firecrawl')?.label).toBe(
      'firecrawl (keyless free tier)',
    );
    expect(view.options.find((option) => option.value === 'tavily')?.label).toBe('tavily');
  });

  it('says it in Chinese under a Chinese card', () => {
    const view = render({ ...SUMMARY, engine: '' }, 'zh-CN');
    expect(view.options.find((option) => option.value === 'firecrawl')?.label).toBe(
      'firecrawl（免注册免费）',
    );
  });
});

describe('the preferred-engine menu stays readable in the host theme', () => {
  // Native popups ignore inherit color. On a dark card they would otherwise
  // paint as white-on-white, which is a list nobody can read.
  const LIGHT_OPTION = { color: '#23262a', background: '#f2f2f2' };
  const DARK_OPTION = { color: '#f2f2f2', background: '#23262a' };

  function flattenNodes(value: unknown): Node[] {
    if (Array.isArray(value)) {
      return value.flatMap(flattenNodes);
    }
    return isNode(value) ? [value] : [];
  }

  function menuOf(view: Rendered): { select: Node | undefined; options: Node[] } {
    // Two selects render now; the readability contract is about the
    // preference menu, identified by its automatic entry (value ''). Select
    // kids arrive as a nested array (h passes the mapped options unspread),
    // so flatten before matching.
    const selects = view.nodes.filter((node) => node.type === 'select');
    const preference = selects.find((node) =>
      flattenNodes(node.kids).some(
        (kid) => kid.type === 'option' && kid.props.value === '',
      ),
    );
    return {
      select: preference,
      options: flattenNodes(preference?.kids).filter((kid) => kid.type === 'option'),
    };
  }

  function schemeOf(select: Node | undefined): unknown {
    return (select?.props.style as Record<string, unknown> | undefined)?.colorScheme;
  }

  it('keeps the native light look when the card theme cannot be read', () => {
    expect(() => render(SUMMARY)).not.toThrow();
    const { select, options } = menuOf(render(SUMMARY));
    expect(schemeOf(select)).toBe('light');
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option.props.style).toEqual(LIGHT_OPTION);
    }
  });

  it('paints a dark popup when the card text is light', () => {
    const { select, options } = menuOf(
      render(SUMMARY, 'en', {
        getComputedStyle: () => ({ color: 'rgb(242, 242, 242)' }),
      }),
    );
    expect(schemeOf(select)).toBe('dark');
    for (const option of options) {
      expect(option.props.style).toEqual(DARK_OPTION);
    }
  });

  it('keeps a light popup when the card text is dark, even if the OS prefers dark', () => {
    const { select, options } = menuOf(
      render(SUMMARY, 'en', {
        getComputedStyle: () => ({ color: 'rgb(35, 38, 42)' }),
        matchMedia: () => ({ matches: true }),
      }),
    );
    expect(schemeOf(select)).toBe('light');
    for (const option of options) {
      expect(option.props.style).toEqual(LIGHT_OPTION);
    }
  });

  it('follows an OS dark preference when the card color cannot be read', () => {
    const { select, options } = menuOf(
      render(SUMMARY, 'en', {
        matchMedia: (query) => ({ matches: query === '(prefers-color-scheme: dark)' }),
      }),
    );
    expect(schemeOf(select)).toBe('dark');
    for (const option of options) {
      expect(option.props.style).toEqual(DARK_OPTION);
    }
  });
});

describe('a failed load or save speaks the reader’s language', () => {
  // The footer note lands in a role="status" region, so it is read aloud.
  // A hard-coded English fallback would put "load failed" under a Chinese
  // card. What the server said still travels untranslated: that is the
  // diagnosis, not the card's copy.
  interface Node {
    type: unknown;
    props: Record<string, unknown>;
    kids: unknown[];
  }

  function render(options: { lang: string; states: unknown[]; detail?: string }): {
    notes: string[];
    nodes: Node[];
  } {
    const definition = evaluate({
      lang: options.lang,
      fetch: () =>
        Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.resolve(options.detail ? { error: options.detail } : {}),
        }),
    });
    const notes: string[] = [];
    const nodes: Node[] = [];
    let index = 0;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        const node = { type, props: props ?? {}, kids };
        nodes.push(node);
        return node;
      },
      useState: () => {
        const slot = index++;
        return [
          // The probe label (slot 4) defaults to "nothing in flight"; the
          // states below name only the four slots they are about.
          slot === 4 ? (options.states[4] ?? '') : options.states[slot],
          (value: unknown) => {
            // The note is the fourth useState, after open, summary and draft.
            if (slot === 3) {
              notes.push(String(value));
            }
          },
        ];
      },
      useEffect: (fn: () => void) => {
        fn();
      },
      useCallback: (fn: unknown) => fn,
    };
    const Input = function Input() {
      return null;
    };
    definition.factory(() => ({})).__card.ConfigCard(react, { Input })();
    return { notes, nodes };
  }

  /** Expanded with nothing loaded yet: the effect fires the load, which fails. */
  const loadStates = (): unknown[] => [true, null, null, ''];
  /** Expanded with a summary whose draft was edited, so save is enabled. */
  const saveStates = (): unknown[] => [
    true,
    SUMMARY,
    { engine: 'tavily', apiKey: 'tvly-new', baseURL: 'https://a.example', model: '' },
    '',
  ];

  function clickSave(nodes: Node[], label: string): void {
    const button = nodes.find((node) => node.type === 'button' && node.kids.includes(label));
    if (!button) {
      throw new Error(`no save button labelled ${label}`);
    }
    (button.props.onClick as () => void)();
  }

  it('falls back to a localized line when the server said nothing', async () => {
    const zh = render({ lang: 'zh-CN', states: loadStates() });
    await settle();
    expect(zh.notes).toEqual(['加载失败']);

    const en = render({ lang: 'en', states: loadStates() });
    await settle();
    expect(en.notes).toEqual(['load failed']);
  });

  it('says so in the reader’s language when a save fails', async () => {
    const zh = render({ lang: 'zh-CN', states: saveStates() });
    clickSave(zh.nodes, '保存');
    await settle();
    expect(zh.notes).toEqual(['保存中…', '保存失败']);

    const en = render({ lang: 'en', states: saveStates() });
    clickSave(en.nodes, 'Save');
    await settle();
    expect(en.notes).toEqual(['saving...', 'save failed']);
  });

  it('shows what the server said rather than translating it', async () => {
    // 'unknown engine: x' and path errors are the diagnosis. Mapping them to
    // error codes would buy a translation table for a dozen strings.
    const zh = render({ lang: 'zh-CN', states: loadStates(), detail: 'unknown engine: x' });
    await settle();
    expect(zh.notes).toEqual(['unknown engine: x']);
  });
});

describe('the card follows dsh’s own interface language', () => {
  // dsh ships `<html lang="zh-CN">` frozen into the built index.html and never
  // rewrites it, so a user whose dsh is set to English still got a Chinese
  // card. The locale service knows the real answer, so it is asked first and
  // the page language is only the fallback.
  class FakeLocale {
    private snapshot: { active: string; locales: unknown[]; revision: number };
    private readonly listeners = new Set<() => void>();
    public subscribeCalls = 0;

    constructor(active: string) {
      this.snapshot = { active, locales: [], revision: 1 };
    }

    getSnapshot(): { active: string; locales: unknown[]; revision: number } {
      return this.snapshot;
    }

    subscribe(fn: () => void): () => void {
      this.subscribeCalls += 1;
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }

    setLocale(active: string): void {
      this.snapshot = { active, locales: [], revision: this.snapshot.revision + 1 };
      for (const fn of this.listeners) {
        fn();
      }
    }
  }

  interface Mounted {
    texts: string[];
    renders: number;
  }

  function mount(options: { lang: string; locale?: FakeLocale }): Mounted {
    const definition = evaluate({ lang: options.lang });
    const state: Mounted = { texts: [], renders: 0 };
    let subscribed = false;
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
        for (const kid of kids) {
          if (typeof kid === 'string') {
            state.texts.push(kid);
          }
        }
        return { type, props: props ?? {}, kids };
      },
      useState: (initial: unknown) => [initial, () => {}],
      useEffect: () => {},
      useCallback: (fn: unknown) => fn,
      useSyncExternalStore: (
        subscribe: (onChange: () => void) => () => void,
        getSnapshot: () => unknown,
      ) => {
        // React subscribes once per mount and re-renders on notice.
        if (!subscribed) {
          subscribed = true;
          subscribe(() => {
            state.renders += 1;
            state.texts = [];
            Card();
          });
        }
        return getSnapshot();
      },
    };
    const Input = function Input() {
      return null;
    };
    const Card = definition
      .factory(() => ({}))
      .__card.ConfigCard(
        react,
        { Input },
        options.locale ? { current: options.locale } : undefined,
      );
    Card();
    return state;
  }

  // Not "网页搜索": dsh ships its own "网页搜索（DeepSeek 搜索提供方）" card in
  // the same list, and two cards whose names start alike is a list nobody can
  // read. This name pairs with the sibling plugin's 视觉引擎（ModLens）.
  const ZH_TITLE = '搜索引擎（ModSearch）';
  const EN_TITLE = 'Search engine (ModSearch)';

  it('speaks English where dsh is set to English under a zh-CN page', () => {
    const card = mount({ lang: 'zh-CN', locale: new FakeLocale('en') });
    expect(card.texts).toContain(EN_TITLE);
    expect(card.texts).not.toContain(ZH_TITLE);
  });

  it('speaks Chinese where dsh is set to Chinese under an English page', () => {
    const card = mount({ lang: 'en-US', locale: new FakeLocale('zh') });
    expect(card.texts).toContain(ZH_TITLE);
    expect(card.texts).not.toContain(EN_TITLE);
  });

  it('falls back to the page language where the host serves no locale service', () => {
    expect(mount({ lang: 'zh-CN' }).texts).toContain(ZH_TITLE);
    expect(mount({ lang: 'en-US' }).texts).toContain(EN_TITLE);
  });

  it('switches copy when the user switches language mid-session', () => {
    const locale = new FakeLocale('zh');
    const card = mount({ lang: 'zh-CN', locale });
    expect(card.texts).toContain(ZH_TITLE);
    expect(locale.subscribeCalls).toBe(1);

    locale.setLocale('en');
    expect(card.renders).toBe(1);
    expect(card.texts).toContain(EN_TITLE);
    expect(card.texts).not.toContain(ZH_TITLE);
  });
});

describe('the chain rows are legible and can be hit', () => {
  // Reported from live use (2026-12-09): the parallel tick was one character
  // wide on a row with room to spare, and the move arrows were a 10px glyph in
  // a 12px strip that a pointer kept missing.
  function tickText(run: Rendered, engine: string, word: string): string | undefined {
    const input = run.nodes.find(
      (node) => node.type === 'input' && node.props['aria-label'] === `${engine} ${word}`,
    );
    if (!input) {
      return undefined;
    }
    const label = run.nodes.find(
      (node) => node.type === 'label' && node.kids.includes(input as Node),
    ) as Node | undefined;
    return label ? textOf(label.kids.filter((kid) => kid !== input)) || undefined : undefined;
  }

  it('spells out the parallel tick instead of one character', () => {
    for (const [lang, word] of [
      ['en', 'Parallel'],
      ['zh-CN', '并行'],
    ] as const) {
      const run = render(SUMMARY, lang);
      // grok-cli searches X, not the web, so its row carries no parallel tick.
      const first = run.chain.find((row) => row.label !== 'grok-cli')?.label ?? '';
      expect(first).not.toBe('');
      expect(tickText(run, first, word)).toBe(word);
    }
    // The old single-letter label is gone, so an assistive tool never hears it.
    expect(
      render(SUMMARY).nodes.some(
        (node) => node.type === 'input' && /^[a-z-]+ P$/.test(String(node.props['aria-label'])),
      ),
    ).toBe(false);
  });

  it('gives every move arrow a 24px square target', () => {
    const arrows = render(SUMMARY).nodes.filter(
      (node) => node.type === 'button' && typeof node.props['data-dsh-modsearch-arrow'] === 'string',
    );
    expect(arrows.length).toBeGreaterThan(1);
    for (const arrow of arrows) {
      const style = arrow.props.style as Record<string, unknown>;
      expect(style.width).toBe('24px');
      expect(style.height).toBe('24px');
    }
    // Both arrows of every chain row are present: up and down.
    const kinds = new Set(arrows.map((arrow) => arrow.props['data-dsh-modsearch-arrow']));
    expect([...kinds].sort()).toEqual(['down', 'up']);
  });
});

describe('a dragged row lands on the edge it is held over', () => {
  // The chain is a list of four; the numbers are indexes into it.
  const { dropInsertIndex } = evaluate({}).factory(() => ({})).__card;

  it('drops before the row when held over its upper half', () => {
    expect(dropInsertIndex(3, 1, 'before')).toBe(1);
    expect(dropInsertIndex(0, 2, 'before')).toBe(1);
  });

  it('drops after the row when held over its lower half', () => {
    expect(dropInsertIndex(0, 2, 'after')).toBe(2);
    expect(dropInsertIndex(3, 1, 'after')).toBe(2);
  });

  it('leaves the row where it was when that is where it landed', () => {
    expect(dropInsertIndex(2, 2, 'before')).toBe(2);
    expect(dropInsertIndex(2, 1, 'after')).toBe(2);
    expect(dropInsertIndex(2, 3, 'before')).toBe(2);
  });
});

describe('the save button says what it will save', () => {
  // Reported from live use: a long card with several ruled-off sections left
  // one button at the bottom that did not say which of them it wrote.
  const summary = { ...SUMMARY, engine: 'zhipu', ai: { allowEngines: false, allowParallel: false } };
  const fresh = evaluate({}).factory(() => ({})).__card.nextDraft(summary, 'zhipu');
  const edited: CardDraft = {
    ...fresh,
    engine: 'tavily',
    apiKey: 'a-new-key',
    ai: { allowEngines: true, allowParallel: false },
  };

  function unsavedList(run: Rendered): Node | undefined {
    return run.nodes.find((node) => node.props['data-dsh-modsearch-unsaved'] === 'true');
  }

  it('lists the pending changes beside the button, and only while there are some', () => {
    expect(unsavedList(render(summary, 'en', undefined, fresh))).toBeUndefined();

    const en = render(summary, 'en', undefined, edited);
    expect(textOf(unsavedList(en)?.kids)).toBe(
      'Not saved yet: preferred engine, tavily key or base URL, AI permissions. Save writes all of them.',
    );
    // The reader's live region is still there and still carries only notes.
    expect(en.nodes.some((node) => node.props.role === 'status')).toBe(true);

    const zh = render(summary, 'zh-CN', undefined, edited);
    expect(textOf(unsavedList(zh)?.kids)).toBe(
      '未保存：首选引擎、tavily 的密钥或接口地址、AI 权限。点「保存」一并写入。',
    );
  });

  it('names its scope on the save button itself', () => {
    const save = render(SUMMARY).nodes.find(
      (node) => node.type === 'button' && node.props['data-dsh-modsearch-save'] === 'true',
    );
    expect(save?.props.title).toBe('Save every unsaved change on this card');
    expect(
      render(SUMMARY, 'zh-CN').nodes.find(
        (node) => node.type === 'button' && node.props['data-dsh-modsearch-save'] === 'true',
      )?.props.title,
    ).toBe('保存这张卡片上的全部未保存修改');
  });
});

describe('the built-in web_search switch', () => {
  // One checkbox in a section of its own, after the AI permissions: it is not
  // a permission to grant the AI but a tool to take off its list.
  const HIDDEN = { ...SUMMARY, hideBuiltinWebSearch: true };

  function box(run: Rendered): Node | undefined {
    return run.nodes.find(
      (node) =>
        node.type === 'input' && node.props['data-dsh-modsearch-hide-builtin'] === 'true',
    );
  }

  it('renders the switch from the file: off by default, on when the file hides the tool', () => {
    expect(box(render(SUMMARY))?.props.checked).toBe(false);
    expect(box(render(HIDDEN))?.props.checked).toBe(true);
  });

  it('speaks the reader’s language', () => {
    const en = render(SUMMARY, 'en');
    const enGroup = en.nodes.find((node) => node.props['aria-label'] === 'Built-in search tool');
    expect(enGroup).toBeDefined();
    expect(textOf(enGroup?.kids)).toContain(
      'Hide the built-in web_search so the AI uses web_search_pro',
    );
    expect(textOf(en.nodes)).toContain(
      "Off by default: dsh's built-in web_search stays on the AI's tool list",
    );

    const zh = render(SUMMARY, 'zh-CN');
    const zhGroup = zh.nodes.find((node) => node.props['aria-label'] === '内置搜索工具');
    expect(zhGroup).toBeDefined();
    expect(textOf(zhGroup?.kids)).toContain('隐藏内置的 web_search，让 AI 改用 web_search_pro');
    expect(textOf(zh.nodes)).toContain('默认关闭：dsh 内置的 web_search 留在 AI 的工具清单里');
  });

  it('sits after the AI permissions and before the footer', () => {
    const { nodes } = render(SUMMARY);
    const ai = nodes.findIndex((node) => node.props['aria-label'] === 'AI permissions');
    const builtin = nodes.findIndex(
      (node) => node.props['data-dsh-modsearch-hide-builtin'] === 'true',
    );
    const footer = nodes.findIndex((node) => node.props.key === 'footer');
    expect(ai).toBeGreaterThan(-1);
    expect(builtin).toBeGreaterThan(ai);
    expect(footer).toBeGreaterThan(builtin);
  });

  it('carries the switch only when it moved, both ways', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    const fresh = card.nextDraft(SUMMARY, 'tavily');
    expect(card.savePayload(SUMMARY, fresh)).toEqual({});
    expect(card.savePayload(SUMMARY, { ...fresh, hideBuiltinWebSearch: true })).toEqual({
      hideBuiltinWebSearch: true,
    });
    const fromHidden = card.nextDraft(HIDDEN, 'tavily');
    expect(card.savePayload(HIDDEN, fromHidden)).toEqual({});
    expect(card.savePayload(HIDDEN, { ...fromHidden, hideBuiltinWebSearch: false })).toEqual({
      hideBuiltinWebSearch: false,
    });
  });

  it('seeds the draft with what the file holds', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    expect(card.nextDraft(SUMMARY, 'tavily').hideBuiltinWebSearch).toBe(false);
    expect(card.nextDraft(HIDDEN, 'tavily').hideBuiltinWebSearch).toBe(true);
  });

  it('moves the draft when the box is ticked, and nothing else on it', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    const draft = card.nextDraft(SUMMARY, 'tavily');
    const writes: Array<Record<string, unknown>> = [];
    const states: unknown[] = [true, SUMMARY, draft, '', ''];
    let slot = 0;
    const built: Node[] = [];
    card.ConfigCard(
      {
        createElement: (type: unknown, props: Record<string, unknown> | null, ...kids: unknown[]) => {
          const node = { type, props: props ?? {}, kids };
          built.push(node);
          return node;
        },
        useState: () => {
          const index = slot++ % states.length;
          return [
            states[index],
            (value: unknown) => {
              if (index === 2) writes.push(value as Record<string, unknown>);
            },
          ];
        },
        useEffect: () => {},
        useCallback: (fn: unknown) => fn,
      },
      {
        Input: function Input() {
          return null;
        },
      },
    )();
    const tick = built.find(
      (node) => node.props['data-dsh-modsearch-hide-builtin'] === 'true',
    ) as Node;
    (tick.props.onChange as (event: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    expect(writes).toEqual([{ ...draft, hideBuiltinWebSearch: true }]);
  });

  it('lists the switch among the pending changes when it is ticked', () => {
    const card = evaluate({}).factory(() => ({})).__card;
    const fresh = card.nextDraft(SUMMARY, 'tavily');
    const pending = (run: Rendered) =>
      run.nodes.find((node) => node.props['data-dsh-modsearch-unsaved'] === 'true');
    expect(
      textOf(pending(render(SUMMARY, 'en', undefined, { ...fresh, hideBuiltinWebSearch: true }))?.kids),
    ).toBe('Not saved yet: built-in web_search. Save writes all of them.');
    expect(
      textOf(
        pending(render(SUMMARY, 'zh-CN', undefined, { ...fresh, hideBuiltinWebSearch: true }))?.kids,
      ),
    ).toBe('未保存：内置 web_search。点「保存」一并写入。');
  });
});
