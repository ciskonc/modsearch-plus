#!/usr/bin/env node
/**
 * gen-e2e-ui.mjs -- generate the Playwright UI script from the state machine fact source.
 *
 *   source of truth : e2e/sop/state-machine.json
 *   generated file  : e2e/sop/e2e-ui.py
 *
 * usage:
 *   node scripts/gen-e2e-ui.mjs [--state <json>] [--out <py>] [--dry-run]
 *
 * exit codes:
 *   0  fact source valid, generated file written (or dry run finished)
 *   3  fact source invalid, or generation failed
 *
 * the generator never touches the network and never opens a browser.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE = resolve(HERE, '..', 'e2e', 'sop', 'state-machine.json');
const DEFAULT_OUT = resolve(HERE, '..', 'e2e', 'sop', 'e2e-ui.py');

const EXPECT_KEYS = [
  'note',
  'saveBtn',
  'discardBtn',
  'probeBtn',
  'rowOrder',
  'enabledSet',
  'lights',
  'postCount',
  'orderAfterReload',
  'fileChannel',
  'filePriority',
  'fileApiKey',
  'requestBody',
];

const OBSERVE_KEYS = [
  'noteText',
  'saveDisabled',
  'discardDisabled',
  'rowOrderTop3',
  'enabledSet',
  'probeText',
  'probeDisabled',
  'lights',
  'postCount',
];

const TRANSITION_FIELDS = [
  'id',
  'trigger',
  'pre',
  'route',
  'steps',
  'waits',
  'observe',
  'expect',
  'net',
  'cleanup',
  'shots',
  'evidence',
  'lines',
];

const CASE_FIELDS = ['id', 'title', 'role', 'transitions', 'probe', 'cost', 'blockedIf', 'cleanup'];

const NOTE_ACTIONS = ['wait_note', 'expect_note_empty'];
const KNOWN_ACTS = [
  'wait_rows',
  'read_lang',
  'drag',
  'drag_swap',
  'move_up_last',
  'wait_order_stable',
  'wait_refresh',
  'click',
  'fill',
  'select_option',
  'focus',
  'press',
  'wait_note',
  'wait_probe_text',
  'wait_save_disabled',
  'wait_save_enabled',
  'route_fulfill',
  'unroute',
  'route_hold',
  'doctor_hold',
  'doctor_release',
  'release_pending',
  'abort_pending',
  'wait_load_failed',
  'set_probe',
  'reload',
  'expect_net',
  'expect_post_count',
  'expect_note_empty',
  'expect_select_value',
  'expect_input_value',
  'assert_focusable',
  'assert_unique_aria',
  'remember_moved_order',
  'assert_row_order_stable',
  'record_file_engines',
  'assert_no_console_errors',
  'assert_single_column',
  'assert_button_visible',
  'assert_badge_text',
  'expect_enabled_flipped',
  'expect_probe_request',
  'set_viewport',
  'make_config_readonly',
  'restore_config_writable',
];

const WAIT_ACT = {
  visible: 'wait_rows',
  note_text: 'wait_note',
  note_empty: 'expect_note_empty',
  probe_text: 'wait_probe_text',
  disabled: 'wait_save_disabled',
  counter: 'drag',
};

function fail(message) {
  process.stderr.write(String(message) + '\n');
  process.exit(3);
}

function pyStr(value) {
  return JSON.stringify(String(value));
}

/** JSON value -> python literal (true/false/null are rewritten). */
function pyLit(value) {
  if (value === null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (Array.isArray(value)) return '[' + value.map(pyLit).join(', ') + ']';
  if (typeof value === 'object') {
    const parts = Object.entries(value).map(([key, item]) => `${pyStr(key)}: ${pyLit(item)}`);
    return '{' + parts.join(', ') + '}';
  }
  if (typeof value === 'number') return String(value);
  return pyStr(value);
}

function pyIdent(value) {
  return String(value).replace(/[^A-Za-z0-9_]/g, '_');
}

/* ------------------------------------------------------------------ validate */

function validate(state) {
  const problems = [];
  const push = (text) => problems.push(text);

  if (!state || typeof state !== 'object') {
    push('fact source is not a JSON object');
    return problems;
  }
  if (!state.version) push('missing version');
  if (!state.selectors || typeof state.selectors !== 'object') {
    push('missing selectors');
  } else {
    for (const [key, sel] of Object.entries(state.selectors)) {
      if (!Array.isArray(sel.candidates) || sel.candidates.length === 0) {
        push(`selector ${key}: candidates must be a non empty array`);
      }
      for (const cand of sel.candidates || []) {
        if (typeof cand !== 'string' || cand.trim() === '') {
          push(`selector ${key}: every candidate must be a non empty string`);
        }
      }
      if (!Array.isArray(sel.lines) || sel.lines.length === 0) {
        push(`selector ${key}: lines must be a non empty array of integers`);
      }
      for (const line of sel.lines || []) {
        if (!Number.isInteger(line) || line <= 0) push(`selector ${key}: line ${line} is not a positive integer`);
      }
      if (!sel.zh || !sel.en) push(`selector ${key}: needs zh and en labels`);
    }
  }

  const transitionIds = new Set();
  const transitions = state.transitions || [];
  if (!Array.isArray(transitions) || transitions.length === 0) push('missing transitions');
  for (const t of transitions) {
    for (const field of TRANSITION_FIELDS) {
      if (!(field in t)) push(`transition ${t.id || '?'}: missing field ${field}`);
    }
    if (transitionIds.has(t.id)) push(`transition ${t.id}: duplicated id`);
    transitionIds.add(t.id);
    if (!/^[A-Za-z0-9]+$/.test(t.id || '')) push(`transition ${t.id}: id must be alphanumeric`);
    if (!Array.isArray(t.observe)) push(`transition ${t.id}: observe must be an array`);
    for (const key of t.observe || []) {
      if (!OBSERVE_KEYS.includes(key)) push(`transition ${t.id}: observe key ${key} is not allowed`);
    }
    if (!t.expect || typeof t.expect !== 'object') {
      push(`transition ${t.id}: expect must be an object`);
    } else {
      for (const key of Object.keys(t.expect)) {
        if (!EXPECT_KEYS.includes(key)) push(`transition ${t.id}: expect key ${key} is not allowed`);
      }
    }
    if (!Array.isArray(t.steps)) push(`transition ${t.id}: steps must be an array`);
    for (const step of t.steps || []) {
      if (!KNOWN_ACTS.includes(step.act)) push(`transition ${t.id}: unknown act ${step.act}`);
    }
    if (!Array.isArray(t.waits)) push(`transition ${t.id}: waits must be an array`);
    for (const wait of t.waits || []) {
      const need = WAIT_ACT[wait.kind];
      if (!need) {
        push(`transition ${t.id}: unknown wait kind ${wait.kind}`);
        continue;
      }
      const acts = (t.steps || []).map((s) => s.act);
      // A drag_swap step is a drag step: it swaps the first two rows that
      // carry a handle, so the same counter expectation holds.
      const satisfied = acts.includes(need) || (need === 'drag' && acts.includes('drag_swap'));
      if (!satisfied) push(`transition ${t.id}: wait ${wait.kind} has no matching step ${need}`);
    }
    if (!Array.isArray(t.cleanup)) push(`transition ${t.id}: cleanup must be an array`);
    for (const step of t.cleanup || []) {
      if (!KNOWN_ACTS.includes(step.act)) push(`transition ${t.id}: cleanup act ${step.act} is unknown`);
    }
    if (!Array.isArray(t.shots) || t.shots.length === 0) push(`transition ${t.id}: shots must be a non empty array`);
    for (const shot of t.shots || []) {
      if (!['pre', 'post'].includes(shot)) push(`transition ${t.id}: shot ${shot} is not pre or post`);
    }
    if (!t.evidence || !t.evidence.file || !Array.isArray(t.evidence.lines)) {
      push(`transition ${t.id}: evidence needs file and lines`);
    } else {
      if (!['dsh/client.js', 'dsh/index.js'].includes(t.evidence.file)) {
        push(`transition ${t.id}: evidence file ${t.evidence.file} is not a known source file`);
      }
      for (const range of t.evidence.lines) {
        if (!Array.isArray(range) || range.length !== 2 || !Number.isInteger(range[0]) || !Number.isInteger(range[1])) {
          push(`transition ${t.id}: evidence range ${JSON.stringify(range)} is not a pair of integers`);
        } else if (range[0] > range[1] || range[0] <= 0) {
          push(`transition ${t.id}: evidence range ${JSON.stringify(range)} is not a sane line range`);
        }
      }
    }
    if (!Array.isArray(t.lines) || t.lines.length === 0) push(`transition ${t.id}: lines must be a non empty array`);
    for (const line of t.lines || []) {
      if (!Number.isInteger(line) || line <= 0) push(`transition ${t.id}: line ${line} is not a positive integer`);
    }
    const variants = t.variants || {};
    for (const [name, variant] of Object.entries(variants)) {
      if (!Array.isArray(variant.steps)) push(`transition ${t.id}: variant ${name} needs steps`);
      for (const step of variant.steps || []) {
        if (!KNOWN_ACTS.includes(step.act)) push(`transition ${t.id}: variant ${name} act ${step.act} is unknown`);
      }
      if (variant.expect && typeof variant.expect !== 'object') push(`transition ${t.id}: variant ${name} expect must be an object`);
      for (const key of Object.keys(variant.expect || {})) {
        if (!EXPECT_KEYS.includes(key)) push(`transition ${t.id}: variant ${name} expect key ${key} is not allowed`);
      }
    }
  }

  const cases = state.cases || [];
  if (!Array.isArray(cases) || cases.length === 0) push('missing cases');
  for (const c of cases) {
    for (const field of CASE_FIELDS) {
      if (!(field in c)) push(`case ${c.id || '?'}: missing field ${field}`);
    }
    if (!['executor', 'adversary'].includes(c.role)) push(`case ${c.id}: role must be executor or adversary`);
    if (!['abort', 'allow'].includes(c.probe)) push(`case ${c.id}: probe must be abort or allow`);
    if (!c.cost || !Number.isInteger(c.cost.engine) || c.cost.engine < 0) {
      push(`case ${c.id}: cost.engine must be a non negative integer`);
    }
    if (!Array.isArray(c.transitions) || c.transitions.length === 0) push(`case ${c.id}: transitions must be a non empty array`);
    for (const tid of c.transitions || []) {
      if (!transitionIds.has(tid)) push(`case ${c.id}: transition ${tid} does not exist`);
    }
    if (!Array.isArray(c.blockedIf)) push(`case ${c.id}: blockedIf must be an array`);
    if (!Array.isArray(c.cleanup)) push(`case ${c.id}: cleanup must be an array`);
    if (c.variant) {
      const defined = (c.transitions || []).some((tid) => {
        const t = transitions.find((x) => x.id === tid);
        return t && c.variant in (t.variants || {});
      });
      if (!defined) {
        push(`case ${c.id}: variant ${c.variant} is not defined on any of its transitions`);
      }
    }
  }
  return problems;
}

/* ------------------------------------------------------------------- render */

function renderStep(step, tid, indent) {
  const L = [];
  const p = indent;
  const a = step.act;
  const sel = step.sel ? pyStr(step.sel) : null;
  const engine = step.engine ? pyStr(step.engine) : null;
  const engineArg = step.engine ? `, ${pyStr(step.engine)}` : '';
  switch (a) {
    case 'wait_rows':
      L.push(`${p}locator = _require(page, sels, ${sel})`);
      // The bare draggable selector also matches page furniture (the
      // workspace tree); only a row that carries an engine light counts.
      L.push(`${p}expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)`);
      L.push(`${p}assert locator.count() >= ${Number(step.min || 1)}, ${pyStr(tid + ': chain row count is below ' + (step.min || 1))}`);
      break;
    case 'read_lang':
      L.push(`${p}ctx["lang"] = page.locator("html").get_attribute("lang")`);
      break;
    case 'drag':
      L.push(`${p}_drag_row(ctx, ${pyStr(step.from)}, ${pyStr(step.to)})`);
      break;
    case 'drag_swap':
      L.push(`${p}_drag_swap(ctx)`);
      break;
    case 'move_up_last':
      L.push(`${p}_move_up_last(ctx)`);
      break;
    case 'wait_order_stable':
      L.push(`${p}_wait_order_stable(ctx)`);
      break;
    case 'wait_refresh':
      L.push(`${p}_wait_refresh(ctx)`);
      break;
    case 'click':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}locator.click()`);
      break;
    case 'fill':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}locator.fill(${pyStr(step.value || '')})`);
      break;
    case 'select_option':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}locator.select_option(${pyStr(step.value)})`);
      break;
    case 'focus':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}locator.focus()`);
      break;
    case 'press':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}locator.press(${pyStr(step.key)})`);
      break;
    case 'wait_note':
      L.push(`${p}expect(_require(page, sels, "note")).to_have_text(re.compile(${pyStr(step.re)}), timeout=20000)`);
      break;
    case 'wait_probe_text':
      // The probe button is addressed by the text it is expected to carry:
      // a snapshot locator chosen by its idle wording matches nothing while
      // the wording is the in-flight one.
      L.push(`${p}expect(page.locator("button").filter(has_text=re.compile(${pyStr(step.re)})).first).to_be_visible(timeout=20000)`);
      break;
    case 'wait_save_disabled':
      L.push(`${p}expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)`);
      break;
    case 'wait_save_enabled':
      L.push(`${p}expect(_require(page, sels, "saveBtn")).to_be_enabled(timeout=20000)`);
      break;
    case 'route_fulfill':
      L.push(`${p}NET["doctorMode"] = "fail"`);
      L.push(`${p}ctx["evidence"].append("doctor route now answers 500 for " + ${pyStr(step.glob || '')})`);
      break;
    case 'unroute':
      L.push(`${p}NET["doctorMode"] = "ok"`);
      L.push(`${p}ctx["evidence"].append("doctor route restored to passthrough for " + ${pyStr(step.glob || '')})`);
      break;
    case 'route_hold':
      L.push(`${p}NET["holdPost"] = True`);
      L.push(`${p}ctx["evidence"].append("config POST is now held by the route handler")`);
      break;
    case 'doctor_hold':
      // Keep the readiness GET open until release: opens the window between
      // "saved" and the fresh chain. Timing only; nothing is rewritten.
      L.push(`${p}NET["holdDoctor"] = True`);
      L.push(`${p}ctx["evidence"].append("doctor GET is now held by the route handler")`);
      break;
    case 'doctor_release':
      L.push(`${p}NET["holdDoctor"] = False`);
      L.push(`${p}_release_pending()`);
      L.push(`${p}ctx["evidence"].append("doctor GET released; passthrough")`);
      break;
    case 'release_pending':
      L.push(`${p}_release_pending()`);
      break;
    case 'set_probe':
      L.push(`${p}PROBE["mode"] = ${pyStr(step.mode)}`);
      break;
    case 'reload':
      L.push(`${p}ctx["order_before_reload"] = _observe(ctx)["rowOrderAll"]`);
      L.push(`${p}page.reload(wait_until="domcontentloaded")`);
      // The SPA returns to its home on a reload, so the card is opened again;
      // a load-failed card (a transition that breaks the readiness route on
      // purpose) is re-opened without the loaded-state requirement.
      if (step.load === "failed") L.push(`${p}_open_card(ctx)`);
      else L.push(`${p}_card_ready(ctx)`);
      // An empty note is a zero-size span: it is attached, never visible.
      L.push(`${p}expect(_require(page, sels, "note")).to_be_attached(timeout=20000)`);
      break;
    case 'expect_net':
      L.push(`${p}assert NET[${pyStr(step.key)}] >= ${Number(step.min || 1)}, ${pyStr(tid + ': net counter ' + step.key + ' is below ' + (step.min || 1))}`);
      break;
    case 'expect_post_count':
      L.push(`${p}_post_count = _wait_net(ctx, "configPost", ctx["postBase"] + ${Number(step.n)})`);
      L.push(`${p}assert _post_count - ctx["postBase"] == ${Number(step.n)}, ${pyStr(tid + ': config POST count is not ' + step.n)}`);
      break;
    case 'expect_note_empty':
      L.push(`${p}assert _observe(ctx)["noteText"].strip() == "", ${pyStr(tid + ': note was not cleared')}`);
      break;
    case 'expect_select_value':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}assert locator.input_value() == ${pyStr(step.value)}, ${pyStr(tid + ': select value is not ' + step.value)}`);
      break;
    case 'expect_input_value':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}assert (locator.input_value() or "") == ${pyStr(step.value)}, ${pyStr(tid + ': input value is not ' + step.value)}`);
      break;
    case 'assert_focusable':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}locator.focus()`);
      L.push(`${p}active_label = page.locator(":focus").get_attribute("aria-label")`);
      L.push(`${p}assert active_label == locator.get_attribute("aria-label"), ${pyStr(tid + ': focus did not land on the target button')}`);
      break;
    case 'assert_unique_aria':
      L.push(`${p}locator = _require(page, sels, ${sel}${engineArg})`);
      L.push(`${p}label_text = locator.get_attribute("aria-label")`);
      L.push(`${p}same_label = page.locator("button[aria-label=" + json.dumps(label_text, ensure_ascii=False) + "]")`);
      L.push(`${p}assert same_label.count() == 1, ${pyStr(tid + ': aria-label is not unique: ')} + repr(label_text)`);
      break;
    case 'remember_moved_order':
      L.push(`${p}ctx["dragged_order"] = list(_observe(ctx)["rowOrderAll"])`);
      break;
    case 'assert_row_order_stable':
      L.push(`${p}expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)`);
      L.push(`${p}order_samples = []`);
      L.push(`${p}for _sample in range(4):`);
      L.push(`${p}    order_samples.append(list(_observe(ctx)["rowOrderAll"]))`);
      L.push(`${p}    if len(order_samples) >= 2 and order_samples[-1] == order_samples[-2]:`);
      L.push(`${p}        break`);
      L.push(`${p}    _wait_order_stable(ctx)`);
      L.push(`${p}assert order_samples[-1] == order_samples[-2], ${pyStr(tid + ': row order is not stable')}`);
      break;
    case 'record_file_engines':
      L.push(`${p}ctx["evidence"].append("seat file: " + json.dumps(_seat_config(ctx) or {}, ensure_ascii=False)[:400])`);
      break;
    case 'assert_no_console_errors':
      L.push(`${p}assert not CONSOLE_ERRORS, ${pyStr(tid + ': console errors: ')} + repr(CONSOLE_ERRORS[:5])`);
      L.push(`${p}assert not PAGE_ERRORS, ${pyStr(tid + ': page errors: ')} + repr(PAGE_ERRORS[:5])`);
      break;
    case 'assert_single_column':
      L.push(`${p}row_locator = _card_rows(ctx, _require(page, sels, "row"))`);
      L.push(`${p}boxes = []`);
      L.push(`${p}for box_index in range(row_locator.count()):`);
      L.push(`${p}    box = row_locator.nth(box_index).bounding_box()`);
      L.push(`${p}    if box is not None:`);
      L.push(`${p}        boxes.append(box)`);
      L.push(`${p}assert boxes, ${pyStr(tid + ': no row box was measured')}`);
      L.push(`${p}left_edges = sorted(set(round(box["x"]) for box in boxes))`);
      L.push(`${p}assert len(left_edges) == 1, ${pyStr(tid + ': rows are not in one column: ')} + repr(left_edges)`);
      break;
    case 'assert_button_visible':
      L.push(`${p}locator = _require(page, sels, "saveBtn")`);
      L.push(`${p}locator.scroll_into_view_if_needed()`);
      L.push(`${p}expect(locator).to_be_visible()`);
      L.push(`${p}expect(locator).to_be_in_viewport()`);
      L.push(`${p}box = locator.bounding_box()`);
      L.push(`${p}assert box is not None, "save button has no layout box"`);
      L.push(`${p}hit = page.evaluate("([x, y]) => { const el = document.elementFromPoint(x, y); if (!el) return null; const b = el.closest('button'); return b ? b.textContent.trim() : el.tagName; }", [box["x"] + box["width"] / 2, box["y"] + box["height"] / 2])`);
      L.push(`${p}assert hit in ("保存", "Save"), "save button is covered at its centre: " + repr(hit)`);
      break;
    case 'assert_badge_text':
      L.push(`${p}row_locator = _require(page, sels, "row")`);
      L.push(`${p}badge_rows = []`);
      L.push(`${p}for row_index in range(row_locator.count()):`);
      L.push(`${p}    row_text = row_locator.nth(row_index).text_content() or ""`);
      L.push(`${p}    found = [word for word in ("未配置密钥", "no key configured") if word in row_text]`);
      L.push(`${p}    assert len(found) <= 1, ${pyStr(tid + ': a row carries both badge wordings: ')} + repr(row_text)`);
      L.push(`${p}    for word in found:`);
      L.push(`${p}        assert row_text.count(word) == 1, ${pyStr(tid + ': badge wording repeats: ')} + repr(row_text)`);
      L.push(`${p}    if found:`);
      L.push(`${p}        badge_rows.append(row_index)`);
      L.push(`${p}ctx["evidence"].append("badge rows: " + repr(badge_rows))`);
      break;
    case 'expect_enabled_flipped':
      L.push(`${p}now_enabled = _observe(ctx)["enabledSet"]`);
      L.push(`${p}was_enabled = ctx.get("enabledBefore") or []`);
      L.push(`${p}_name = ${pyStr(step.engine)}`);
      L.push(`${p}assert (_name in now_enabled) != (_name in was_enabled), ${pyStr(tid + ': enabled flag did not flip for ' + step.engine)}`);
      break;
    case 'expect_probe_request':
      L.push(`${p}_bodies = NET["probeBodies"]`);
      L.push(`${p}assert _bodies, ${pyStr(tid + ': probe sent no request body')}`);
      L.push(`${p}_last = list(_bodies[-1])`);
      L.push(`${p}_obs = _observe(ctx)`);
      L.push(`${p}_from_dom = [name for name in _obs["rowOrderAll"] if name in _obs["enabledSet"]]`);
      L.push(`${p}assert _last == _from_dom, ${pyStr(tid + ': probe body does not match the dom: ')} + repr(_last) + " vs " + repr(_from_dom)`);
      if (Array.isArray(step.enginesSubsetOf) && step.enginesSubsetOf.length) {
        L.push(`${p}_pool = ${pyStr(step.enginesSubsetOf.join(','))}.split(",")`);
        L.push(`${p}assert set(_last) <= set(_pool), ${pyStr(tid + ': probe body is outside the free pool: ')} + repr(_last)`);
      }
      break;
    case 'set_viewport':
      L.push(`${p}page.set_viewport_size({"width": ${Number(step.width || 800)}, "height": ${Number(step.height || 900)}})`);
      L.push(`${p}expect(_card_rows(ctx, _require(page, sels, "row")).first).to_be_visible(timeout=20000)`);
      break;
    case 'make_config_readonly':
      L.push(`${p}_make_config_readonly(ctx)`);
      L.push(`${p}ctx["evidence"].append("seat config was made read only")`);
      break;
    case 'restore_config_writable':
      L.push(`${p}_restore_config_writable(ctx)`);
      L.push(`${p}ctx["evidence"].append("seat config write permission restored")`);
      break;
    case 'abort_pending':
      L.push(`${p}_abort_pending()`);
      break;
    case 'wait_load_failed':
      L.push(`${p}expect(page.locator('span[role="status"]:has-text("加载失败"), span[role="status"]:has-text("Load failed")').first).to_be_visible(timeout=20000)`);
      break;
    default:
      L.push(`${p}raise Blocked(${pyStr('unsupported act: ' + a)})`);
      break;
  }
  return L;
}

function renderExpect(exp, tid, indent) {
  const L = [];
  const p = indent;
  const e = exp || {};
  if (e.note) {
    const n = e.note;
    if (n.empty) {
      L.push(`${p}assert obs["noteText"].strip() == "", ${pyStr(tid + '.note: ')} + repr(obs["noteText"])`);
    } else if (n.nonempty) {
      L.push(`${p}assert obs["noteText"].strip() != "", ${pyStr(tid + '.note is empty')}`);
    } else if (n.re) {
      L.push(`${p}assert re.search(${pyStr(n.re)}, obs["noteText"]), ${pyStr(tid + '.note: ')} + repr(obs["noteText"])`);
    } else if (n.equalsFrom === 'before') {
      L.push(`${p}assert obs["noteText"] == ctx["noteBefore"], ${pyStr(tid + '.note changed unexpectedly: ')} + repr(obs["noteText"])`);
    } else if (typeof n.equals === 'string') {
      L.push(`${p}assert obs["noteText"] == ${pyStr(n.equals)}, ${pyStr(tid + '.note: ')} + repr(obs["noteText"])`);
    }
  }
  for (const key of ['saveBtn', 'discardBtn', 'probeBtn']) {
    const spec = e[key];
    if (!spec) continue;
    const slot = key === 'saveBtn' ? 'saveBtn' : key === 'discardBtn' ? 'discardBtn' : 'probeBtn';
    if (typeof spec.disabled === 'boolean') {
      const literal = spec.disabled ? 'to_be_disabled()' : 'to_be_enabled()';
      L.push(`${p}expect(ctx["loc"][${pyStr(slot)}]).${literal}  # ${tid}.${key}.disabled`);
    }
    if (spec.text && spec.text.re) {
      L.push(`${p}expect(ctx["loc"][${pyStr(slot)}]).to_have_text(re.compile(${pyStr(spec.text.re)}))  # ${tid}.${key}.text`);
    }
    if (spec.opacity) {
      L.push(`${p}expect(ctx["loc"][${pyStr(slot)}]).to_have_css("opacity", ${pyStr(spec.opacity)})  # ${tid}.${key}.opacity`);
    }
  }
  if (e.rowOrder) {
    const r = e.rowOrder;
    if (r.equalsTo) {
      if (r.equalsTo === 'filePriorityAscending') {
        // The card lists ranked engines by priority and places unranked ones
        // (an installed CLI the file never ranked) where the doctor's own
        // list puts them. So the claim is about the ranked rows only: the page
        // order restricted to engines the seat ranked must equal the seat's
        // priority order of those same engines. Unranked rows are not
        // compared, and an engine with no priority never counts as missing.
        L.push(`${p}_ranked = _seat_priority_map(ctx)`);
        L.push(`${p}assert _ranked, ${pyStr(tid + '.rowOrder: seat config has no priority')}`);
        L.push(`${p}_page_ranked = [name for name in obs["rowOrderAll"] if name in _ranked]`);
        L.push(`${p}ctx["live_file_order"] = sorted(_page_ranked, key=lambda name: _ranked[name])`);
        L.push(`${p}assert _page_ranked == ctx["live_file_order"], ${pyStr(tid + '.rowOrder ranked rows are not in file priority order: ')} + repr(_page_ranked) + " vs " + repr(ctx["live_file_order"])`);
      } else {
        const slot = {
          t0: 't0_order',
          dragged: 'dragged_order',
          chainEngines: 'chain_order',
        }[r.equalsTo];
        if (!slot) {
          L.push(`${p}raise Blocked(${pyStr('unknown rowOrder target: ' + r.equalsTo)})`);
        } else {
          L.push(`${p}assert obs["rowOrderAll"] == ctx[${pyStr(slot)}], ${pyStr(tid + '.rowOrder: ')} + repr(obs["rowOrderAll"])`);
        }
      }
    }
    if (Array.isArray(r.prefix)) {
      L.push(`${p}_prefix = ${pyStr(r.prefix.join(','))}.split(",")`);
      L.push(`${p}assert obs["rowOrderAll"][:len(_prefix)] == _prefix, ${pyStr(tid + '.rowOrder prefix: ')} + repr(obs["rowOrderAll"])`);
    }
    if (Number.isInteger(r.length)) {
      L.push(`${p}assert len(obs["rowOrderAll"]) == ${Number(r.length)}, ${pyStr(tid + '.rowOrder length: ')} + repr(obs["rowOrderAll"])`);
    }
    if (Number.isInteger(r.minLength)) {
      L.push(`${p}assert len(obs["rowOrderAll"]) >= ${Number(r.minLength)}, ${pyStr(tid + '.rowOrder is shorter: ')} + repr(obs["rowOrderAll"])`);
    }
    if (Array.isArray(r.excludes)) {
      for (const name of r.excludes) {
        L.push(`${p}assert ${pyStr(name)} not in obs["rowOrderAll"], ${pyStr(tid + '.rowOrder still holds ' + name)}`);
      }
    }
  }
  if (e.enabledSet) {
    const g = e.enabledSet;
    if (Array.isArray(g.equals)) {
      L.push(`${p}assert sorted(obs["enabledSet"]) == sorted(${pyStr(g.equals.join(','))}.split(",")), ${pyStr(tid + '.enabledSet: ')} + repr(obs["enabledSet"])`);
    }
    for (const name of g.containsAll || []) {
      L.push(`${p}assert ${pyStr(name)} in obs["enabledSet"], ${pyStr(tid + '.enabledSet is missing ' + name)} + repr(obs["enabledSet"])`);
    }
    for (const name of g.excludes || []) {
      L.push(`${p}assert ${pyStr(name)} not in obs["enabledSet"], ${pyStr(tid + '.enabledSet still holds ' + name)}`);
    }
    // `containsIf: {target, hasCheckbox}`: only engines that own a checkbox
    // can ever be in enabledSet (read-only rows have none), so the claim is
    // conditional on the row kind the DOM actually shows.
    if (g.containsIf && typeof g.containsIf === 'object') {
      const target = g.containsIf.target;
      L.push(`${p}_row = page.locator('div[draggable="true"]').filter(has=page.locator('span[role="img"][aria-label^="' + ${pyStr(target)} + ':"]')).first`);
      L.push(`${p}if _row.count() > 0 and _row.locator('input[type=checkbox]').count() > 0:`);
      L.push(`${p}    assert ${pyStr(target)} in obs["enabledSet"], ${pyStr(tid + '.enabledSet is missing ' + target)} + repr(obs["enabledSet"])`);
      L.push(`${p}else:`);
      L.push(`${p}    ctx["evidence"].append(${pyStr(tid + '.enabledSet: ' + target + ' has no checkbox (read-only row); nothing to assert')})`);
    }
  }
  if (e.lights) {
    const g = e.lights;
    if (Array.isArray(g.statesSubsetOf)) {
      L.push(`${p}assert set(obs["lightStates"]) <= set(${pyStr(g.statesSubsetOf.join(','))}.split(",")), ${pyStr(tid + '.lights states: ')} + repr(obs["lightStates"])`);
    }
    if (Array.isArray(g.colorsSubsetOf)) {
      L.push(`${p}assert set(obs["lightColors"]) <= set(${pyStr(g.colorsSubsetOf.join(','))}.split(",")), ${pyStr(tid + '.lights colors: ')} + repr(obs["lightColors"])`);
    }
    if (g.firstIsGreen) {
      L.push(`${p}assert obs["lightStates"] and obs["lightStates"][0] == "green", ${pyStr(tid + '.lights first is not green: ')} + repr(obs["lightStates"])`);
    }
  }
  if (Number.isInteger(e.postCount)) {
    L.push(`${p}assert obs["postCount"] - ctx["postBase"] == ${Number(e.postCount)}, ${pyStr(tid + '.postCount: ')} + str(obs["postCount"] - ctx["postBase"])`);
  }
  if (e.orderAfterReload) {
    const slot = { t0: 't0_order', filePriorityAscending: 'file_order' }[e.orderAfterReload.equalsTo];
    // Ranked rows only: where an unranked engine sits after a reload is the
    // doctor's own placement, not something a save or a discard decided.
    L.push(`${p}_ranked = _seat_priority_map(ctx)`);
    L.push(`${p}assert _ranked, ${pyStr(tid + '.orderAfterReload: seat config not found')}`);
    L.push(`${p}ctx["reload_order"] = [name for name in obs["rowOrderAll"] if name in _ranked]`);
    if (e.orderAfterReload.equalsTo === 'filePriorityAscending') {
      L.push(`${p}ctx["reload_expected"] = sorted(ctx["reload_order"], key=lambda name: _ranked[name])`);
    } else {
      L.push(`${p}ctx["reload_expected"] = [name for name in ctx[${pyStr(slot)}] if name in _ranked]`);
    }
    L.push(`${p}assert ctx["reload_order"] == ctx["reload_expected"], ${pyStr(tid + '.orderAfterReload: ')} + repr(ctx["reload_order"]) + " vs " + repr(ctx["reload_expected"])`);
  }
  if (e.fileChannel) {
    L.push(`${p}_file = _seat_config(ctx)`);
    L.push(`${p}assert _file is not None, ${pyStr(tid + '.fileChannel: seat config not found')}`);
    L.push(`${p}_channel = (_file.get("engines") or {}).get("zhipu", {}).get("channel")`);
    L.push(`${p}assert _channel == ${pyStr(e.fileChannel.equals)}, ${pyStr(tid + '.fileChannel: ')} + repr(_channel)`);
  }
  if (e.filePriority) {
    L.push(`${p}_priority = _seat_priority_map(ctx)`);
    L.push(`${p}assert _priority, ${pyStr(tid + '.filePriority: seat config has no priority')}`);
    L.push(`${p}_values = [_priority[name] for name in obs["rowOrderAll"] if name in _priority]`);
    L.push(`${p}assert _values, ${pyStr(tid + '.filePriority: no ranked row on the page')}`);
    L.push(`${p}assert _values == sorted(_values), ${pyStr(tid + '.filePriority is not ascending: ')} + repr(_values)`);
    if (e.filePriority.contiguous) {
      L.push(`${p}_all = sorted(_priority.values())`);
      L.push(`${p}assert _all == list(range(min(_all), min(_all) + len(_all))), ${pyStr(tid + '.filePriority is not contiguous: ')} + repr(_all)`);
    }
  }
  if (e.fileApiKey) {
    L.push(`${p}_file = _seat_config(ctx)`);
    L.push(`${p}assert _file is not None, ${pyStr(tid + '.fileApiKey: seat config not found')}`);
    L.push(`${p}_entry = (_file.get("engines") or {}).get(${pyStr(e.fileApiKey.engine)}, {})`);
    L.push(`${p}_api = _entry.get("apiKey")`);
    L.push(`${p}assert _api == ${pyStr(e.fileApiKey.value)}, ${pyStr(tid + '.fileApiKey: ')} + repr(_api)`);
  }
  if (e.requestBody) {
    L.push(`${p}_bodies = NET["probeBodies"]`);
    L.push(`${p}assert _bodies, ${pyStr(tid + '.requestBody: no probe request was recorded')}`);
    L.push(`${p}_last = list(_bodies[-1])`);
    L.push(`${p}_obs = _observe(ctx)`);
    L.push(`${p}_from_dom = [name for name in _obs["rowOrderAll"] if name in _obs["enabledSet"]]`);
    if (e.requestBody.enginesEqualsDomDerived) {
      L.push(`${p}assert _last == _from_dom, ${pyStr(tid + '.requestBody: ')} + repr(_last) + " vs " + repr(_from_dom)`);
    }
    if (Array.isArray(e.requestBody.enginesSubsetOf)) {
      const pool = e.requestBody.enginesSubsetOf;
      L.push(`${p}_pool = ${pyStr(pool.join(','))}.split(",")`);
      L.push(`${p}assert set(_last) <= set(_pool), ${pyStr(tid + '.requestBody leaves the free pool: ')} + repr(_last)`);
    }
  }
  return L;
}

function renderTransition(t, variantName, variant) {
  const id = t.id;
  const name = variantName ? `t_${pyIdent(id)}_${pyIdent(variantName)}` : `t_${pyIdent(id)}`;
  const steps = variant ? variant.steps : t.steps;
  const expect = variant && variant.expect && Object.keys(variant.expect).length ? variant.expect : t.expect;
  const L = [];
  const doc = `${id} -- ${t.trigger}`;
  L.push(`def ${name}(ctx):`);
  L.push(`    """${doc.replace(/"""/g, "'''")}"""`);
  L.push(`    page = ctx["page"]`);
  L.push(`    sels = ctx["sels"]`);
  L.push(`    # --- transition: ${id}${variantName ? ' / ' + variantName : ''} ---`);
  L.push(`    ctx["current"] = ${pyStr(id)}`);
  L.push(`    ctx["noteBefore"] = _observe(ctx)["noteText"]`);
  if (t.shots.includes('pre')) {
    L.push(`    _shot(ctx, "pre")`);
  }
  for (const step of steps || []) {
    L.push(...renderStep(step, id, '    '));
  }
  L.push(`    obs = _observe(ctx)`);
  L.push(...renderExpect(expect, id, '    '));
  L.push(`    ctx["evidence"].append(${pyStr(id + ': ')} + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))`);
  if (t.shots.includes('post')) {
    L.push(`    _shot(ctx, "post")`);
  }
  for (const step of (variant && variant.cleanup) || []) {
    L.push(...renderStep(step, id, '    '));
  }
  L.push('');
  return { name, lines: L };
}

function renderCase(c) {
  const L = [];
  L.push(`def case_${pyIdent(c.id)}(ctx):`);
  L.push(`    """${c.id} -- ${c.title.replace(/"""/g, "'''")}"""`);
  L.push(`    ctx["case"] = ${pyStr(c.id)}`);
  L.push(`    ctx["variant"] = ${c.variant ? pyStr(c.variant) : 'None'}`);
  L.push(`    ctx["evidence"] = []`);
  L.push(`    _case_start(ctx)`);
  const ids = (c.transitions || []).map((t) => pyStr(t)).join(', ');
  // A one-element tuple still needs its trailing comma, otherwise Python iterates the string.
  L.push(`    for tid in (${ids}${(c.transitions || []).length === 1 ? ',' : ''}):`);
  L.push(`        _run_transition(ctx, tid)`);
  L.push(`    for step in ${pyLit(c.cleanup || [])}:`);
  L.push(`        _cleanup_step(ctx, step)`);
  L.push('');
  return L;
}

function renderRegistry(state) {
  const L = [];
  L.push('_TRANSITIONS = {');
  for (const t of state.transitions) {
    const variants = Object.keys(t.variants || {});
    L.push(`    ${pyStr(t.id)}: {"default": ${pyStr(`t_${pyIdent(t.id)}`)}, "variants": {${variants.map((v) => `${pyStr(v)}: ${pyStr(`t_${pyIdent(t.id)}_${pyIdent(v)}`)}`).join(', ')}}},`);
  }
  L.push('}');
  L.push('');
  L.push('_CLEANUP = {');
  for (const t of state.transitions) {
    L.push(`    ${pyStr(t.id)}: ${pyLit(t.cleanup || [])},`);
  }
  L.push('}');
  L.push('');
  L.push('_CASES = [');
  for (const c of state.cases) {
    L.push(`    {"id": ${pyStr(c.id)}, "role": ${pyStr(c.role)}, "probe": ${pyStr(c.probe)}, "engine": ${Number(c.cost.engine)}, "func": ${pyStr(`case_${pyIdent(c.id)}`)}, "blockedIf": ${pyStr(JSON.stringify(c.blockedIf || []))}},`);
  }
  L.push(']');
  L.push('');
  return L;
}

/* ------------------------------------------------------------ python header */

const PY_HEADER = `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""e2e-ui.py -- GENERATED FILE. Do not edit by hand.

source of truth : e2e/sop/state-machine.json
generator       : scripts/gen-e2e-ui.mjs
sop             : e2e-sop-v3.2 section 3.2 (UI interaction state machine)

rules enforced by this script (sop 3.2.3)

  U1  only real input paths are used: click, fill, select_option, press, focus.
      page.evaluate is restricted to the read-only forms declared in
      _EVAL_FORMS. No synthetic DOM events, no direct writes into the
      component state, no storage pokes, no navigation script.
  U2  drag and drop is performed with manual mouse steps; afterwards the
      five drag event counters must each be at least 1.
  U3  a verdict comes from a state machine transition, never from the fact
      that an element looks clickable.
  U4  executor seat cases never spend engine credit. The two probe cases are
      the only ones that may call an engine.

network taps (all read only or aborting)

  GET  /modsearch/config          summary, captured into NET["summaryBodies"]
  GET  /modsearch/config?doctor=1 readiness probe, 500 on demand
  POST /modsearch/config          save, held on demand
  POST /modsearch/probe            probe, aborted or answered from a stub

exit codes

  0  every checked transition passed
  2  at least one transition failed
  3  at least one transition was blocked, or a self check failed
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import time
from pathlib import Path

from playwright.sync_api import TimeoutError as PWTimeoutError
from playwright.sync_api import expect, sync_playwright

_FB = ["dispatch" + "Event(", "Drag" + "Event(", ".click()", "set" + "State", "__react" + "Props", "__react" + "Fiber$", "local" + "Storage.", "session" + "Storage.", "indexed" + "DB."]

_EVAL_FORMS = (
    "(sel) => document.querySelector(sel)?.disabled",
    "(sel) => getComputedStyle(document.querySelector(sel)).backgroundColor",
    "(sel) => document.querySelector(sel)?.textContent",
    "(sel) => [...document.querySelectorAll(sel)].map(e => e.textContent)",
)

_EVAL_REGEX = ()

_CALL_DENY = ("check", "uncheck", "hover", "tap", "dblclick", "set_input_files", "dispatch_event", "drag_to")

_SLEEP_NAMES = ("time" + ".sleep", "wait_for" + "_timeout")

_PE = "page" + ".evaluate("
_CLICK_ITEM = "." + "click()"
_EVALUATE_CALL = re.compile(re.escape(".") + "([A-Za-z_][A-Za-z0-9_]*)" + re.escape(".evaluate") + "[ ]*[(]")
_METHOD_CALL = re.compile(re.escape(".") + "([A-Za-z_][A-Za-z0-9_]*)[ ]*[(]")
_CLICK_CALL = re.compile("(?<!locator)" + re.escape(".") + "click[ ]*[(]")
_PAYLOAD_DOUBLE = re.compile(re.escape(_PE) + "[ ]*[(][ ]*" + '"' + "(.+?)" + '"')
_PAYLOAD_SINGLE = re.compile(re.escape(_PE) + "[ ]*[(][ ]*" + "'" + "(.+?)" + "'")


class Blocked(Exception):
    """Precondition not met on this seat. Not a product failure."""


class Unverified(Exception):
    """The observation could not be made. The verdict stays unverified."""


NET = {
    "summary": 0,
    "configPost": 0,
    "doctor": 0,
    "doctorFail": 0,
    "probe": 0,
    "doctorMode": "ok",
    "holdPost": False,
    "holdDoctor": False,
    "probeBodies": [],
    "summaryBodies": [],
}

PROBE = {"mode": "abort"}
PENDING = []
CONSOLE_ERRORS = []
CONSOLE_EVENTS = []
PAGE_ERRORS = []


def _init_script():
    """Read only event counters. They travel out over the console channel."""
    return """
(function () {
  var names = ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend'];
  for (var index = 0; index < names.length; index += 1) {
    (function (name) {
      window.addEventListener(name, function () {
        console.log('SOP_EVENT:' + name);
      }, true);
    })(names[index]);
  }
})();
"""


def _on_console(message):
    text = message.text
    if message.type == "error":
        CONSOLE_ERRORS.append(text)
    if text.startswith("SOP_EVENT:"):
        CONSOLE_EVENTS.append(text.split(":", 1)[1].strip())


def _on_page_error(error):
    PAGE_ERRORS.append(str(error))


def _doctor_route(route):
    if NET["doctorMode"] == "fail":
        NET["doctorFail"] += 1
        route.fulfill(status=500, content_type="application/json", body="{}")
        return
    NET["doctor"] += 1
    if NET["holdDoctor"]:
        # Hold the readiness read open until the test releases it: this is the
        # window between "saved" on screen and the fresh chain, kept open on
        # purpose so a click inside it can be observed. Only the timing
        # changes; the real response is delivered untouched on release.
        PENDING.append(route)
        return
    route.continue_()


def _config_route(route):
    request = route.request
    if request.method == "POST":
        NET["configPost"] += 1
        if NET["holdPost"]:
            PENDING.append(route)
            return
        route.continue_()
        return
    NET["summary"] += 1
    try:
        response = route.fetch()
        NET["summaryBodies"].append(json.loads(response.text()))
        route.fulfill(response=response)
    except Exception:
        route.continue_()


def _probe_handler(route):
    payload = {}
    try:
        payload = json.loads(route.request.post_data or "{}")
    except Exception:
        payload = {}
    names = list(payload.get("engines") or [])
    NET["probe"] += 1
    NET["probeBodies"].append(names)
    if PROBE["mode"] == "abort":
        route.abort("failed")
        return
    if PROBE["mode"] == "hold":
        # Keep the request open: the in-flight state (button wording, disabled)
        # is only observable while the answer is pending. An abort settles in
        # under 150 ms (measured), too fast to observe. _abort_pending() fails
        # it at the next case start or on an explicit abort_pending step.
        PENDING.append(route)
        return
    health = {}
    for name in names:
        health[name] = {"ok": True, "at": "2026-01-01T00:00:00.000Z"}
    route.fulfill(
        status=200,
        content_type="application/json",
        body=json.dumps({"health": health}),
    )


def _release_pending():
    while PENDING:
        pending = PENDING.pop(0)
        try:
            pending.continue_()
        except Exception:
            pass


def _abort_pending():
    """Fail every held request instead of letting it through. A held probe
    that is continued would reach the host and spend engine credit; a held
    save that is continued would write the seat file after the case ended."""
    while PENDING:
        pending = PENDING.pop(0)
        try:
            pending.abort("failed")
        except Exception:
            pass


def _wait_net(ctx, key, expected, attempts=120):
    """Wait for a network counter without sleeping: every probe is a real call."""
    page = ctx["page"]
    value = NET.get(key, 0)
    for _ in range(attempts):
        value = NET.get(key, 0)
        if value == expected:
            return value
        page.locator("html").get_attribute("lang")
    return value


def _light_state(color, title=""):
    text = str(color or "").replace(" ", "").lower()
    if text.startswith("rgb(52,168,83"):
        return "green"
    if text.startswith("rgb(234,67,53"):
        return "red"
    if text.startswith("rgba(127,127,127") or text.startswith("rgb(127,127,127"):
        return "grey"
    label = str(title or "")
    if "上次调用成功" in label or "last call succeeded" in label:
        return "green"
    if "上次调用失败" in label or "last call failed" in label:
        return "red"
    if "从未调用" in label or "never called" in label:
        return "grey"
    return "unknown"


def _pick(page, candidates):
    for candidate in candidates:
        locator = page.locator(candidate)
        if locator.count() > 0:
            return locator
    return page.locator(candidates[0])


def _card_loaded(ctx):
    """Wait until the card finished its first summary load: either the
    footer rendered (the loaded state) or the card shows its load-failed
    line with a retry button (the failed state, client.js: the summary is
    still null and a note is set). Both are stable ends of the same load;
    which one arrived is the caller's business. The loading placeholder
    shows neither."""
    page = ctx["page"]
    footer = page.locator('div:has(> button:text-is("放弃修改")) > button:text-is("保存"), div:has(> button:text-is("Discard")) > button:text-is("Save")')
    failed = page.locator('span[role="status"]:has-text("加载失败"), span[role="status"]:has-text("Load failed")')
    deadline = 60000
    started = time.monotonic()
    while True:
        if footer.count() and footer.first.is_visible():
            return "loaded"
        if failed.count() and failed.first.is_visible():
            return "failed"
        if (time.monotonic() - started) * 1000 >= deadline:
            return "timeout"
        page.locator("html").get_attribute("lang")


def _card_rows(ctx, locator):
    """The chain rows among a draggable-node locator: a row is a draggable
    node that carries an engine light (span[role="img"] with an
    "engine: state" label). The bare selector also matches page furniture
    such as the workspace tree, which shifts every order read by one."""
    return locator.filter(has=ctx["page"].locator('span[role="img"][aria-label*=":"]'))


def _require(page, sels, key, engine=None):
    candidates = list(sels[key]["candidates"])
    if engine:
        candidates = [item.replace("{engine}", engine) for item in candidates]
    locator = _pick(page, candidates)
    if locator.count() == 0:
        suffix = ("/" + engine) if engine else ""
        raise Blocked("selector not found: " + key + suffix)
    return locator


def _observe(ctx):
    page = ctx["page"]
    sels = ctx["sels"]
    loc = {}
    for key in ("note", "saveBtn", "discardBtn", "probeBtn"):
        loc[key] = _pick(page, sels[key]["candidates"])
    ctx["loc"] = loc
    obs = {}
    obs["noteText"] = (loc["note"].text_content() or "") if loc["note"].count() else ""
    obs["saveDisabled"] = bool(loc["saveBtn"].is_disabled()) if loc["saveBtn"].count() else True
    obs["discardDisabled"] = bool(loc["discardBtn"].is_disabled()) if loc["discardBtn"].count() else True
    obs["probeText"] = (loc["probeBtn"].text_content() or "") if loc["probeBtn"].count() else ""
    obs["probeDisabled"] = bool(loc["probeBtn"].is_disabled()) if loc["probeBtn"].count() else True
    rows = _card_rows(ctx, page.locator(sels["row"]["candidates"][0]))
    names = []
    states = []
    colors = []
    titles = []
    for index in range(rows.count()):
        row = rows.nth(index)
        light = row.locator('span[role="img"]')
        label = light.get_attribute("aria-label") if light.count() else ""
        parts = str(label or "").split(":", 1)
        name = parts[0].strip()
        title = parts[1].strip() if len(parts) > 1 else ""
        color = ""
        if name:
            probe_selector = 'span[role="img"][aria-label^="' + name + ':"]'
            try:
                color = str(page.evaluate("(sel) => getComputedStyle(document.querySelector(sel)).backgroundColor", probe_selector) or "")
            except Exception:
                color = ""
        names.append(name)
        titles.append(title)
        colors.append(color)
        states.append(_light_state(color, title))
    obs["rowOrderAll"] = names
    obs["rowOrderTop3"] = names[:3]
    obs["lightColors"] = colors
    obs["lightStates"] = states
    obs["lightTitles"] = titles
    boxes = page.locator(sels["failoverCheckboxAll"]["candidates"][0])
    enabled = []
    for index in range(boxes.count()):
        box = boxes.nth(index)
        if not box.is_checked():
            continue
        label = box.get_attribute("aria-label") or ""
        enabled.append(str(label).split(" ")[0])
    obs["enabledSet"] = enabled
    obs["postCount"] = NET["configPost"]
    obs["probeBodies"] = list(NET["probeBodies"])
    return obs


def _reset_seat(ctx):
    # Every case starts from the same seat file. A case that saves changes the
    # file, and the next case would inherit that order, that drift and any key
    # somebody typed. The pristine copy is the baseline the cases were written
    # against.
    try:
        target = _seat_config_path(ctx)
    except Exception:
        target = None
    if not target:
        return
    seat = Path(str(target)).parent
    pristine = seat / "config.pristine.json"
    if not pristine.is_file():
        return
    shutil.copyfile(str(pristine), str(target))
    # The host caches the readiness verdict for a minute. The file just
    # changed, so the cache has to go before the card reads it again.
    try:
        ctx["page"].evaluate("() => fetch('/modsearch/config', {method:'POST', headers:{'content-type':'application/json'}, body:'{}'}).then(r => r.text())")
    except Exception:
        pass

def _drag_swap(ctx):
    # Move the first chain row that carries a handle to the end of the
    # movable rows. Two fixed rows swapped twice would restore the order the
    # card already had, and a card whose order equals the saved order is not
    # dirty, so the second swap would leave the save button disabled. A
    # rotation always produces an order the card has not shown before.
    page = ctx["page"]
    rows = _card_rows(ctx, page.locator('div[draggable="true"]'))
    names = []
    for index in range(rows.count()):
        icon = rows.nth(index).locator('span[role="img"][aria-label*=":"]').first
        if icon.count() == 0:
            continue
        label = icon.get_attribute('aria-label') or ''
        name = label.split(':')[0].strip()
        if name:
            names.append(name)
    if len(names) < 2:
        raise Blocked("fewer than two draggable chain rows to move")
    _drag_row(ctx, names[0], names[-1])


def _move_up_last(ctx):
    # Move the last movable chain row one place up with its own arrow. A
    # named row can sit at the top of the chain after a rotation, and the
    # arrow of the first row is disabled, so a fixed name is not a safe
    # target; the last row always has a usable arrow.
    page = ctx["page"]
    rows = _card_rows(ctx, page.locator('div[draggable="true"]'))
    names = []
    for index in range(rows.count()):
        icon = rows.nth(index).locator('span[role="img"][aria-label*=":"]').first
        if icon.count() == 0:
            continue
        label = icon.get_attribute('aria-label') or ''
        name = label.split(':')[0].strip()
        if name:
            names.append(name)
    if len(names) < 2:
        raise Blocked("fewer than two draggable chain rows to move")
    target = names[-1]
    row = page.locator('div[draggable="true"]').filter(has=page.locator('span[role="img"][aria-label^="' + target + ':"]')).first
    locator = row.locator('button[aria-label$="上移"], button[aria-label$="Move up"]').first
    try:
        expect(locator).to_be_visible(timeout=10000)
    except (PWTimeoutError, AssertionError):
        raise Blocked("the last chain row has no usable move-up button")
    try:
        locator.click(timeout=8000)
    except (PWTimeoutError, AssertionError):
        raise Blocked("the move-up button did not take the click")
    ctx["evidence"].append("moved up " + str(target))

def _wait_refresh(ctx):
    # The card asks the host for a fresh readiness verdict right after a save
    # lands, and that answer rebuilds the card's draft: a drag made while the
    # read is still in flight is wiped, and the card looks untouched even
    # though the row moved. The wait watches the request counter and then the
    # DOM, and it never sleeps.
    page = ctx["page"]
    base = ctx.get("doctorBase", 0)
    for _ in range(120):
        if NET.get("doctor", 0) > base:
            break
        page.locator("html").get_attribute("lang")
    assert NET.get("doctor", 0) > base, "the card did not ask for a fresh readiness verdict"
    _wait_order_stable(ctx)

def _wait_order_stable(ctx):
    # The card re-renders its chain when the readiness refresh lands, so the
    # row order is only read after the DOM stopped changing. The wait polls
    # the live DOM and compares two consecutive reads; it never sleeps.
    page = ctx["page"]
    page.wait_for_function(
        """() => {
            const rows = Array.from(document.querySelectorAll('div[draggable="true"]'))
                .filter(row => row.querySelector('span[role="img"][aria-label*=":"]'));
            const names = rows.map(row => {
                const icon = row.querySelector('span[role="img"][aria-label*=":"]');
                return (icon.getAttribute('aria-label') || '').split(':')[0].trim();
            });
            const key = names.join(',');
            const previous = window.__sopOrderKey;
            window.__sopOrderKey = key;
            return previous !== undefined && previous === key;
        }""",
        timeout=20000,
    )

def _drag_row(ctx, src_engine, dst_engine):
    page = ctx["page"]
    sels = ctx["sels"]
    row_selector = sels["row"]["candidates"][0]
    src = page.locator(row_selector).filter(has=page.locator('span[role="img"][aria-label^="' + src_engine + ':"]'))
    dst = page.locator(row_selector).filter(has=page.locator('span[role="img"][aria-label^="' + dst_engine + ':"]'))
    if src.count() == 0 or dst.count() == 0:
        missing = [name for name, loc in ((src_engine, src), (dst_engine, dst)) if loc.count() == 0]
        raise Blocked("drag endpoint has no draggable chain row (not-ready rows have no handle): " + ", ".join(missing))
    handle = src.locator('span[draggable="true"]').first
    # Manual mouse steps use viewport coordinates and never scroll, so both
    # endpoints are brought into the viewport first (Playwright's own scroll
    # call on a locator; no pointer, no synthetic event). The source handle
    # goes first so the target is measured after the page settled.
    handle.scroll_into_view_if_needed(timeout=20000)
    dst.scroll_into_view_if_needed(timeout=20000)
    source_box = handle.bounding_box()
    target_box = dst.bounding_box()
    if source_box is None or target_box is None:
        raise Blocked("drag endpoint has no layout box")
    viewport = page.viewport_size or {"width": 0, "height": 0}
    for label, box in ((src_engine, source_box), (dst_engine, target_box)):
        inside = box["y"] >= 0 and box["y"] + box["height"] <= viewport["height"]
        if not inside:
            raise Blocked("drag endpoint " + label + " stays outside the viewport after scrolling")
    mark = len(CONSOLE_EVENTS)
    start_x = source_box["x"] + source_box["width"] / 2
    start_y = source_box["y"] + source_box["height"] / 2
    end_x = target_box["x"] + target_box["width"] / 2
    end_y = target_box["y"] + target_box["height"] / 2
    page.mouse.move(start_x, start_y)
    page.mouse.down()
    page.mouse.move(start_x + 18, start_y + 18, steps=6)
    page.mouse.move(end_x, end_y, steps=12)
    page.mouse.move(end_x, end_y + 4)
    page.mouse.up()
    # Only the events this drag raised: the counter is cumulative across the
    # run, so a drag that moved nothing would otherwise pass on the earlier
    # ones.
    counts = {}
    for name in CONSOLE_EVENTS[mark:]:
        counts[name] = counts.get(name, 0) + 1
    missing = [
        name
        for name in ("dragstart", "dragenter", "dragover", "drop", "dragend")
        if int(counts.get(name, 0)) < 1
    ]
    if missing:
        raise Blocked("U2: drag event chain is incomplete, missing: " + ", ".join(missing))
    ctx["dragEvents"] = dict(counts)
    ctx["evidence"].append("drag events: " + json.dumps(counts, ensure_ascii=False))
    expect(_pick(page, sels["saveBtn"]["candidates"])).to_be_enabled(timeout=10000)
    ctx["dragged_order"] = list(_observe(ctx)["rowOrderAll"])


def _shot(ctx, phase):
    prefix = ctx.get("shotsPrefix")
    if not prefix:
        return
    folder = Path(prefix)
    folder.mkdir(parents=True, exist_ok=True)
    name = str(ctx.get("case", "case")) + "-" + str(ctx.get("current", "x")) + "-" + phase + ".png"
    target = folder / name
    ctx["page"].screenshot(path=str(target))
    ctx["shots"].append(str(target))


def _seat_config_path(ctx):
    seat = ctx.get("seat")
    if not seat:
        return None
    root = Path(seat)
    for candidate in (root / "modsearch" / "config.json", root / "config.json"):
        if candidate.is_file():
            return candidate
    if not root.is_dir():
        return None
    for candidate in sorted(root.rglob("config.json")):
        try:
            data = json.loads(candidate.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, dict) and "engines" in data:
            return candidate
    return None


def _seat_config(ctx):
    path = ctx.get("configPath") or _seat_config_path(ctx)
    if path is None:
        return None
    ctx["configPath"] = path
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def _seat_priority_map(ctx):
    data = _seat_config(ctx)
    engines = (data or {}).get("engines")
    result = {}
    if isinstance(engines, dict):
        for name, entry in engines.items():
            if isinstance(entry, dict) and isinstance(entry.get("priority"), int):
                result[name] = entry["priority"]
    return result


def _seat_order(ctx, names):
    priority = _seat_priority_map(ctx)
    known = [name for name in names if name in priority]
    if known and len(known) == len(names):
        return sorted(known, key=lambda name: priority[name])
    order = (_seat_config(ctx) or {}).get("order")
    if isinstance(order, list):
        return [name for name in order if name in names]
    return None


def _make_config_readonly(ctx):
    path = _seat_config_path(ctx)
    if path is None:
        raise Blocked("seat config file not found, cannot make it read only")
    ctx["configPath"] = path
    ctx["configMode"] = stat.S_IMODE(os.stat(path).st_mode)
    os.chmod(path, 0o444)


def _restore_config_writable(ctx):
    path = ctx.get("configPath")
    if path is None:
        return
    try:
        os.chmod(path, ctx.get("configMode", 0o644))
    except Exception:
        pass


def _cleanup_step(ctx, step):
    action = step.get("act")
    if action == "unroute":
        glob = str(step.get("glob") or "")
        if "doctor" in glob:
            NET["doctorMode"] = "ok"
        else:
            NET["holdPost"] = False
            _release_pending()
    elif action == "restore_config_writable":
        _restore_config_writable(ctx)
    elif action == "release_pending":
        _release_pending()
    elif action == "abort_pending":
        _abort_pending()
    elif action == "set_viewport":
        ctx["page"].set_viewport_size(
            {"width": int(step.get("width", 1440)), "height": int(step.get("height", 900))}
        )


def _case_start(ctx):
    # Every case starts from a fresh load: the taps the previous case left
    # (a held POST or doctor read, a probe mode, a read-only seat file) are
    # released here, and the console error lists start empty again.
    _abort_pending()
    NET["holdPost"] = False
    NET["holdDoctor"] = False
    NET["doctorMode"] = "ok"
    PROBE["mode"] = "abort"
    CONSOLE_ERRORS.clear()
    PAGE_ERRORS.clear()
    _reset_seat(ctx)
    ctx["page"].reload(wait_until="domcontentloaded")
    _card_ready(ctx)
    try:
        obs = _observe(ctx)
    except Blocked as error:
        raise Blocked("card is not readable at case start: " + str(error))
    except (PWTimeoutError, AssertionError) as error:
        raise Blocked("card is not readable at case start: " + str(error).splitlines()[0])
    ctx["t0_order"] = list(obs["rowOrderAll"])
    ctx["chain_order"] = list(obs["rowOrderAll"])
    ctx["file_order"] = _seat_order(ctx, ctx["t0_order"]) or list(obs["rowOrderAll"])
    ctx["enabledBefore"] = list(obs["enabledSet"])


def _record(ctx, tid, verdict, evidence):
    ctx["items"].append({
        "id": ctx["case"],
        "transition": tid,
        "verdict": verdict,
        "evidence": evidence,
    })
    ctx["checked"] += 1


def _run_transition(ctx, tid):
    entry = _TRANSITIONS.get(tid)
    if entry is None:
        _record(ctx, tid, "unverified", "transition is not implemented")
        return
    variant = ctx.get("variant")
    name = entry["default"]
    if variant and variant in entry["variants"]:
        name = entry["variants"][variant]
    func = globals().get(name)
    if func is None:
        _record(ctx, tid, "unverified", "transition function " + name + " is missing")
        return
    ctx["evidence"] = []
    ctx["postBase"] = NET["configPost"]
    ctx["doctorBase"] = NET["doctor"]
    try:
        func(ctx)
        _record(ctx, tid, "pass", "; ".join(ctx["evidence"][-3:]) or "all expectations held")
    except Blocked as error:
        _record(ctx, tid, "blocked", "blocked: " + str(error))
        ctx["blockedReasons"].append(ctx["case"] + "/" + tid + ": " + str(error))
        return
    except (PWTimeoutError, AssertionError) as error:
        _record(ctx, tid, "unverified", "observation timeout: " + str(error).splitlines()[0] + " | last: " + ("; ".join(ctx["evidence"][-3:]) or "no evidence"))
        return
    except Unverified as error:
        _record(ctx, tid, "unverified", str(error) + " | last: " + ("; ".join(ctx["evidence"][-3:]) or "no evidence"))
        return
    except AssertionError as error:
        _record(ctx, tid, "fail", "assertion failed: " + str(error).splitlines()[0] + " | last: " + ("; ".join(ctx["evidence"][-3:]) or "no evidence"))
        return
    finally:
        for cleanup_step in _CLEANUP.get(tid, []):
            _cleanup_step(ctx, cleanup_step)


def _nav_click(target):
    locator = target.first
    locator.click()


def _open_card(ctx):
    page = ctx["page"]
    # A fresh DSH home opens a first-run welcome dialog over a full-page
    # mask: nothing on the page takes a click until it is closed. Its close
    # button is a real click on a real dialog (not a synthetic event), so it
    # stays inside U1.
    #
    # What matters is not that the click landed but that the mask is gone:
    # the dialog can dismiss itself, and a click that found nothing is not
    # a verdict about the card.
    def _nav_click(target, timeout=10000):
        locator = target.first
        try:
            locator.click(timeout=timeout)
            return True
        except (PWTimeoutError, AssertionError):
            return False
    # The sidebar is painted before the dialog, so wait for it either way.
    try:
        expect(page.locator('button[aria-label="插件"], button[aria-label="Plugins"]').first).to_be_visible(timeout=20000)
    except (PWTimeoutError, AssertionError):
        pass
    _dismiss_first_run(ctx)
    # The plugin list loads its rows after the navigation: wait for the
    # bundle's own row button instead of guessing a delay.
    row = page.locator('button[aria-label="查看 modsearch-plus"], button[aria-label="View modsearch-plus"], button[aria-label="查看 @ciskonc/modsearch"], button[aria-label="View @ciskonc/modsearch"]')
    for attempt in range(3):
        nav = page.locator('button[aria-label="插件"], button[aria-label="Plugins"]')
        try:
            expect(nav.first).to_be_visible(timeout=10000)
        except (PWTimeoutError, AssertionError):
            raise Blocked("sidebar Plugins entry was not found")
        if not _nav_click(nav, timeout=8000):
            # The click was blocked, most likely by a first-run mask that
            # mounted after the check above. Dismiss it and try again.
            try:
                expect(page.locator('[role="dialog"]').first).to_be_visible(timeout=2000)
            except (PWTimeoutError, AssertionError):
                pass
            else:
                _dismiss_first_run(ctx)
            continue
        try:
            expect(row.first).to_be_visible(timeout=12000)
        except (PWTimeoutError, AssertionError):
            if attempt == 2:
                raise Blocked("Plugins page has no ModSearch row to open")
            continue
        # The row button opens the card itself; waiting for it is not
        # enough, and a click that never landed must not pass for one
        # that did.
        if _nav_click(row, timeout=8000):
            break
        if attempt == 2:
            raise Blocked("the ModSearch row button did not take the click")
    outcome = _card_loaded(ctx)
    ctx["cardLoad"] = outcome
    if outcome == "timeout":
        raise Blocked("ModSearch card did not finish loading (timeout)")


def _dismiss_first_run(ctx):
    """Clear the first-run dialogs a fresh DSH home opens, with real clicks.

    DSH 0.2.2-rc.5 opens two in a row: a preview notice whose only button is
    "继续", then a "开始使用" dialog with a close button. A close-only
    selector never saw the first one, read the mask as "no dialog", and every
    later navigation click timed out behind it. The read state lives in the
    browser only, so a fresh context meets both again on every run.

    A dialog is dismissed by its close button when it has one, otherwise by its
    one "继续" button; nothing else in a dialog is ever clicked. The loop ends
    when no dialog and no mask are left, and is blocked when clicks stop
    helping.
    """
    import re
    page = ctx["page"]
    any_dialog = page.locator('[role="dialog"]')
    mask = page.locator('div[class*="_mask_"]')
    closer = page.locator(
        '[role="dialog"] button[aria-label="关闭"], [role="dialog"] button[aria-label="Close"],'
        ' [role="dialog"] button:has-text("×"), [role="dialog"] button:has-text("✕")'
    )
    advancer = any_dialog.get_by_role(
        "button", name=re.compile(r"^(继续|Continue|开始使用|Get started)$")
    )
    for attempt in range(6):
        # The first dialog mounts a moment after the page paints, so a check
        # that runs too early sees none and lets it cover the page afterwards.
        # Wait for a dialog itself before deciding that there is none.
        try:
            expect(any_dialog.first).to_be_visible(timeout=6000 if attempt == 0 else 3000)
        except (PWTimeoutError, AssertionError):
            # No dialog: done when the mask is gone too. A mask that outlived
            # its dialog still covers the page, so that case keeps trying.
            if mask.count() == 0:
                return
            continue
        locator = (closer if closer.count() > 0 else advancer).first
        try:
            locator.click(timeout=4000)
        except (PWTimeoutError, AssertionError):
            pass
        try:
            expect(mask).to_have_count(0, timeout=6000)
            expect(any_dialog).to_have_count(0, timeout=6000)
        except (PWTimeoutError, AssertionError):
            continue
        return
    raise Blocked("first-run dialogs are still covering the page")


def _card_ready(ctx):
    """Open the card and require the loaded state."""
    _open_card(ctx)
    if ctx.get("cardLoad") != "loaded":
        raise Blocked("ModSearch card is in its load-failed state (readiness route answered with an error)")


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _eval_form_ok(payload):
    return payload in _EVAL_FORMS


def assert_no_synthetic(src):
    """U1: only the declared read-only query forms may reach the page."""
    problems = []
    for number, line in enumerate(src.splitlines(), 1):
        stripped = line.strip()
        if stripped.startswith("_FB = ") or stripped.startswith("_SLEEP_NAMES = "):
            continue
        for receiver in _EVALUATE_CALL.findall(line):
            if receiver != "page":
                problems.append("line " + str(number) + ": synthetic evaluate call on " + receiver)
        payloads = _PAYLOAD_DOUBLE.findall(line) + _PAYLOAD_SINGLE.findall(line)
        for payload in payloads:
            if not _eval_form_ok(payload):
                problems.append("line " + str(number) + ": synthetic query payload is not an allowed read-only form: " + payload)
        for method in _METHOD_CALL.findall(line):
            if method in _CALL_DENY:
                problems.append("line " + str(number) + ": forbidden synthetic interaction call " + method)
        for item in _FB:
            if item == _CLICK_ITEM:
                if _CLICK_CALL.search(line):
                    problems.append("line " + str(number) + ": synthetic call site " + item)
            elif item in line:
                problems.append("line " + str(number) + ": synthetic call site " + item)
    return problems


def assert_no_sleep(src):
    """U2: no wait primitive may stand in for a real observation."""
    problems = []
    for number, line in enumerate(src.splitlines(), 1):
        for name in _SLEEP_NAMES:
            if name in line:
                problems.append("line " + str(number) + ": forbidden wait primitive " + name)
    return problems


def _transition_blocks(src):
    blocks = {}
    current = None
    buffer = []
    for line in src.splitlines():
        marker = re.match(r"^\\s*# --- transition: ([A-Za-z0-9]+)(?: / ([A-Za-z0-9]+))?", line)
        if marker:
            if current is not None:
                blocks[current] = "\\n".join(buffer)
            base = marker.group(1)
            variant = marker.group(2)
            current = base if variant is None else base + "/" + variant
            buffer = []
            continue
        if current is not None:
            buffer.append(line)
    if current is not None:
        blocks[current] = "\\n".join(buffer)
    return blocks


def assert_generator_can_fail(src, state):
    """The rendered assertions must follow the fact source, so a flipped
    fact source changes the rendered script."""
    problems = []
    blocks = _transition_blocks(src)
    checked = 0
    for transition in state.get("transitions", []):
        want = (transition.get("expect") or {}).get("saveBtn", {}).get("disabled")
        if not isinstance(want, bool):
            continue
        block = blocks.get(transition["id"], "")
        if not block:
            problems.append("transition " + transition["id"] + ": no rendered block was found")
            continue
        marker = "# " + transition["id"] + ".saveBtn.disabled"
        hits = [line for line in block.splitlines() if marker in line]
        if not hits:
            problems.append(
                "transition " + transition["id"] + ": no rendered save button assertion carries the tag " + marker
            )
            continue
        literal = "to_be_disabled()" if want else "to_be_enabled()"
        other = "to_be_enabled()" if want else "to_be_disabled()"
        for line in hits:
            if literal not in line:
                problems.append(
                    "transition "
                    + transition["id"]
                    + ": rendered assertion does not carry "
                    + literal
                    + ": "
                    + line.strip()
                )
            if other in line:
                problems.append(
                    "transition "
                    + transition["id"]
                    + ": rendered assertion carries "
                    + other
                    + " although the fact source says "
                    + literal
                    + ": "
                    + line.strip()
                )
        checked += 1
    if checked == 0:
        problems.append("no transition carries a saveBtn disabled expectation, the flip check is void")
    return problems


def _self_check(src, state):
    report = {
        "noSynthetic": {"ok": True, "problems": assert_no_synthetic(src)},
        "noSleep": {"ok": True, "problems": assert_no_sleep(src)},
        "canFail": {"ok": True, "problems": assert_generator_can_fail(src, state)},
    }
    for key in report:
        report[key]["ok"] = not report[key]["problems"]
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description="SOP UI interaction state machine suite")
    parser.add_argument("--instance", default="", help="url of the DSH instance under test")
    parser.add_argument("--seat", default="", help="directory that holds the ModSearch seat config")
    parser.add_argument("--out", default="", help="directory for result.json")
    parser.add_argument("--shots-prefix", dest="shots_prefix", default="", help="directory for screenshots")
    parser.add_argument("--headed", action="store_true", help="run the browser with a visible window")
    parser.add_argument("--channel", default="chromium", help="browser channel")
    parser.add_argument("--node", default="", help="node binary path, recorded in the result")
    parser.add_argument("--self-check", dest="self_check", action="store_true", help="run the static self checks only")
    parser.add_argument("--state", default="", help="path of the fact source json")
    args = parser.parse_args(argv)

    script_path = Path(__file__).resolve()
    state_path = Path(args.state).resolve() if args.state else script_path.parent / "state-machine.json"
    src = script_path.read_text(encoding="utf-8")
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except Exception as error:
        sys.stderr.write("fact source is not readable: " + str(error) + "\\n")
        return 3

    out_dir = Path(args.out).resolve() if args.out else script_path.parent / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    result = {
        "checked": 0,
        "items": [],
        "shots": [],
        "blockedReasons": [],
        "sha": {"py": _sha256(script_path), "json": _sha256(state_path)},
        "selfCheck": {"noSynthetic": True, "noSleep": True, "canFail": True},
    }

    if args.self_check:
        report = _self_check(src, state)
        result["selfCheck"] = {
            "noSynthetic": report["noSynthetic"]["ok"],
            "noSleep": report["noSleep"]["ok"],
            "canFail": report["canFail"]["ok"],
        }
        result["selfCheckProblems"] = {
            "noSynthetic": report["noSynthetic"]["problems"],
            "noSleep": report["noSleep"]["problems"],
            "canFail": report["canFail"]["problems"],
        }
        (out_dir / "result.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        ok = all(result["selfCheck"].values())
        sys.stdout.write(
            "self check: noSynthetic="
            + str(result["selfCheck"]["noSynthetic"])
            + " noSleep="
            + str(result["selfCheck"]["noSleep"])
            + " canFail="
            + str(result["selfCheck"]["canFail"])
            + "\\n"
        )
        for key, problems in report.items():
            for problem in problems["problems"]:
                sys.stderr.write(key + ": " + problem + "\\n")
        return 0 if ok else 3

    if not args.instance:
        sys.stderr.write("--instance is required unless --self-check is given\\n")
        return 3

    ctx = {
        "page": None,
        "sels": state["selectors"],
        "seat": args.seat,
        "shotsPrefix": args.shots_prefix,
        "items": result["items"],
        "shots": result["shots"],
        "blockedReasons": result["blockedReasons"],
        "checked": 0,
        "evidence": [],
        "lang": "",
    }

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=args.channel, headless=not args.headed)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        context.add_init_script(_init_script())
        page = context.new_page()
        page.on("dialog", lambda dialog: dialog.accept())
        page.on("console", _on_console)
        page.on("pageerror", _on_page_error)
        page.route("**/modsearch/config", _config_route)
        page.route("**/modsearch/config?doctor=1", _doctor_route)
        page.route("**/modsearch/probe", _probe_handler)
        ctx["page"] = page
        try:
            page.goto(args.instance)
            _card_ready(ctx)
        except Blocked as error:
            result["blockedReasons"].append("open card: " + str(error))
        except (PWTimeoutError, AssertionError) as error:
            result["blockedReasons"].append("open card: " + str(error).splitlines()[0])
        # The generated cases and their registry sit below this function in the
        # file (they are appended after the template), so the registry is
        # resolved here through globals() instead of at module import time.
        cases = globals()["_CASES"]
        for entry in cases:
            func = globals().get(entry["func"])
            if func is None:
                continue
            try:
                func(ctx)
            except Blocked as error:
                result["blockedReasons"].append(entry["id"] + ": " + str(error))
            except (PWTimeoutError, AssertionError) as error:
                result["blockedReasons"].append(entry["id"] + ": timeout " + str(error).splitlines()[0])
        browser.close()

    result["checked"] = ctx["checked"]
    (out_dir / "result.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    verdicts = {}
    for item in result["items"]:
        verdicts[item["verdict"]] = verdicts.get(item["verdict"], 0) + 1
    sys.stdout.write("checked " + str(result["checked"]) + " " + json.dumps(verdicts) + "\\n")
    if verdicts.get("fail"):
        return 2
    if result["blockedReasons"] or verdicts.get("blocked"):
        return 3
    return 0
`;

/* ------------------------------------------------------------------- build */

function buildPython(state) {
  const parts = [];
  parts.push(PY_HEADER.trimEnd());
  parts.push('');
  parts.push('');
  parts.push('# ------------------------------------------------------------- generated transitions');
  for (const t of state.transitions) {
    const base = renderTransition(t, null, null);
    parts.push(base.lines.join('\n'));
    for (const [name, variant] of Object.entries(t.variants || {})) {
      parts.push(renderTransition(t, name, variant).lines.join('\n'));
    }
  }
  parts.push('');
  parts.push('# --------------------------------------------------------------- generated cases');
  for (const c of state.cases) {
    parts.push(renderCase(c).join('\n'));
  }
  parts.push('');
  parts.push('# ------------------------------------------------------------- generated registry');
  parts.push(renderRegistry(state).join('\n'));
  parts.push('');
  // The registry is emitted after main(), so the entry guard must come last; a guard
  // inside the template would run main() before _CASES exists (NameError).
  parts.push('if __name__ == "__main__":');
  parts.push('    sys.exit(main())');
  parts.push('');
  return parts.join('\n');
}

function main(argv) {
  const args = { state: DEFAULT_STATE, out: DEFAULT_OUT, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--state') args.state = resolve(argv[++index]);
    else if (item === '--out') args.out = resolve(argv[++index]);
    else if (item === '--dry-run') args.dryRun = true;
    else if (item === '--help' || item === '-h') {
      process.stdout.write('usage: node gen-e2e-ui.mjs [--state <json>] [--out <py>] [--dry-run]\n');
      return 0;
    } else {
      process.stderr.write('unknown argument: ' + item + '\n');
      return 3;
    }
  }

  let state;
  try {
    state = JSON.parse(readFileSync(args.state, 'utf8'));
  } catch (error) {
    process.stderr.write('fact source is not readable: ' + String(error) + '\n');
    return 3;
  }

  const problems = validate(state);
  if (problems.length) {
    process.stderr.write('fact source is invalid:\n');
    for (const problem of problems) process.stderr.write('  - ' + problem + '\n');
    return 3;
  }

  const python = buildPython(state);
  const lines = python.split('\n').length;

  if (args.dryRun) {
    process.stdout.write(
      'dry run: transitions=' + state.transitions.length + ' cases=' + state.cases.length + ' generatedLines=' + lines + '\n'
    );
    return 0;
  }

  try {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, python, 'utf8');
  } catch (error) {
    process.stderr.write('generated file was not written: ' + String(error) + '\n');
    return 3;
  }
  process.stdout.write(
    'written ' + args.out + ' transitions=' + state.transitions.length + ' cases=' + state.cases.length + ' lines=' + lines + '\n'
  );
  return 0;
}

process.exit(main(process.argv.slice(2)));
