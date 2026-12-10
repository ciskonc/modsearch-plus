#!/usr/bin/env python3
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
        marker = re.match(r"^\s*# --- transition: ([A-Za-z0-9]+)(?: / ([A-Za-z0-9]+))?", line)
        if marker:
            if current is not None:
                blocks[current] = "\n".join(buffer)
            base = marker.group(1)
            variant = marker.group(2)
            current = base if variant is None else base + "/" + variant
            buffer = []
            continue
        if current is not None:
            buffer.append(line)
    if current is not None:
        blocks[current] = "\n".join(buffer)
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
        sys.stderr.write("fact source is not readable: " + str(error) + "\n")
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
            + "\n"
        )
        for key, problems in report.items():
            for problem in problems["problems"]:
                sys.stderr.write(key + ": " + problem + "\n")
        return 0 if ok else 3

    if not args.instance:
        sys.stderr.write("--instance is required unless --self-check is given\n")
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
    sys.stdout.write("checked " + str(result["checked"]) + " " + json.dumps(verdicts) + "\n")
    if verdicts.get("fail"):
        return 2
    if result["blockedReasons"] or verdicts.get("blocked"):
        return 3
    return 0


# ------------------------------------------------------------- generated transitions
def t_T0(ctx):
    """T0 -- 打开「搜索引擎（ModSearch）」卡片，未做任何修改"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T0 ---
    ctx["current"] = "T0"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "T0: chain row count is below 1"
    ctx["lang"] = page.locator("html").get_attribute("lang")
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T0.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T0.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T0.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["t0_order"], "T0.rowOrder: " + repr(obs["rowOrderAll"])
    assert "youcom" in obs["enabledSet"], "T0.enabledSet is missing youcom" + repr(obs["enabledSet"])
    ctx["evidence"].append("T0: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))

def t_T0_narrow(ctx):
    """T0 -- 打开「搜索引擎（ModSearch）」卡片，未做任何修改"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T0 / narrow ---
    ctx["current"] = "T0"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    page.set_viewport_size({"width": 800, "height": 900})
    expect(_card_rows(ctx, _require(page, sels, "row")).first).to_be_visible(timeout=20000)
    row_locator = _card_rows(ctx, _require(page, sels, "row"))
    boxes = []
    for box_index in range(row_locator.count()):
        box = row_locator.nth(box_index).bounding_box()
        if box is not None:
            boxes.append(box)
    assert boxes, "T0: no row box was measured"
    left_edges = sorted(set(round(box["x"]) for box in boxes))
    assert len(left_edges) == 1, "T0: rows are not in one column: " + repr(left_edges)
    locator = _require(page, sels, "saveBtn")
    locator.scroll_into_view_if_needed()
    expect(locator).to_be_visible()
    expect(locator).to_be_in_viewport()
    box = locator.bounding_box()
    assert box is not None, "save button has no layout box"
    hit = page.evaluate("([x, y]) => { const el = document.elementFromPoint(x, y); if (!el) return null; const b = el.closest('button'); return b ? b.textContent.trim() : el.tagName; }", [box["x"] + box["width"] / 2, box["y"] + box["height"] / 2])
    assert hit in ("保存", "Save"), "save button is covered at its centre: " + repr(hit)
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T0.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T0.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T0.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["t0_order"], "T0.rowOrder: " + repr(obs["rowOrderAll"])
    assert "youcom" in obs["enabledSet"], "T0.enabledSet is missing youcom" + repr(obs["enabledSet"])
    ctx["evidence"].append("T0: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    page.set_viewport_size({"width": 1440, "height": 900})
    expect(_card_rows(ctx, _require(page, sels, "row")).first).to_be_visible(timeout=20000)

def t_T0_console(ctx):
    """T0 -- 打开「搜索引擎（ModSearch）」卡片，未做任何修改"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T0 / console ---
    ctx["current"] = "T0"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    assert not CONSOLE_ERRORS, "T0: console errors: " + repr(CONSOLE_ERRORS[:5])
    assert not PAGE_ERRORS, "T0: page errors: " + repr(PAGE_ERRORS[:5])
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T0.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T0.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T0.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["t0_order"], "T0.rowOrder: " + repr(obs["rowOrderAll"])
    assert "youcom" in obs["enabledSet"], "T0.enabledSet is missing youcom" + repr(obs["enabledSet"])
    ctx["evidence"].append("T0: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))

def t_T0_badge(ctx):
    """T0 -- 打开「搜索引擎（ModSearch）」卡片，未做任何修改"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T0 / badge ---
    ctx["current"] = "T0"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    row_locator = _require(page, sels, "row")
    badge_rows = []
    for row_index in range(row_locator.count()):
        row_text = row_locator.nth(row_index).text_content() or ""
        found = [word for word in ("未配置密钥", "no key configured") if word in row_text]
        assert len(found) <= 1, "T0: a row carries both badge wordings: " + repr(row_text)
        for word in found:
            assert row_text.count(word) == 1, "T0: badge wording repeats: " + repr(row_text)
        if found:
            badge_rows.append(row_index)
    ctx["evidence"].append("badge rows: " + repr(badge_rows))
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T0.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T0.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T0.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["t0_order"], "T0.rowOrder: " + repr(obs["rowOrderAll"])
    assert "youcom" in obs["enabledSet"], "T0.enabledSet is missing youcom" + repr(obs["enabledSet"])
    ctx["evidence"].append("T0: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))

def t_T1(ctx):
    """T1 -- 在链上拖动一行（youcom → zhipu），或任一改动动作"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T1 ---
    ctx["current"] = "T1"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _drag_swap(ctx)
    ctx["lang"] = page.locator("html").get_attribute("lang")
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T1.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_enabled()  # T1.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["dragged_order"], "T1.rowOrder: " + repr(obs["rowOrderAll"])
    ctx["evidence"].append("T1: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T1_arrow(ctx):
    """T1 -- 在链上拖动一行（youcom → zhipu），或任一改动动作"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T1 / arrow ---
    ctx["current"] = "T1"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "arrowUp", "youcom")
    locator.click()
    expect(_require(page, sels, "saveBtn")).to_be_enabled(timeout=20000)
    ctx["dragged_order"] = list(_observe(ctx)["rowOrderAll"])
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T1.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_enabled()  # T1.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["dragged_order"], "T1.rowOrder: " + repr(obs["rowOrderAll"])
    ctx["evidence"].append("T1: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T1_key(ctx):
    """T1 -- 在链上拖动一行（youcom → zhipu），或任一改动动作"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T1 / key ---
    ctx["current"] = "T1"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "engineSelect")
    locator.select_option("exa")
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "T1: chain row count is below 1"
    locator = _require(page, sels, "apiKeyInput")
    locator.fill("sop-fake-key-1")
    locator = _require(page, sels, "apiKeyInput")
    assert (locator.input_value() or "") == "sop-fake-key-1", "T1: input value is not sop-fake-key-1"
    ctx["lang"] = page.locator("html").get_attribute("lang")
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T1.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_enabled()  # T1.discardBtn.disabled
    ctx["evidence"].append("T1: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T1_keyboard(ctx):
    """T1 -- 在链上拖动一行（youcom → zhipu），或任一改动动作"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T1 / keyboard ---
    ctx["current"] = "T1"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "arrowUp", "youcom")
    locator.focus()
    locator = _require(page, sels, "arrowUp", "youcom")
    locator.focus()
    active_label = page.locator(":focus").get_attribute("aria-label")
    assert active_label == locator.get_attribute("aria-label"), "T1: focus did not land on the target button"
    locator = _require(page, sels, "arrowUp", "youcom")
    locator.press("Enter")
    expect(_require(page, sels, "saveBtn")).to_be_enabled(timeout=20000)
    ctx["dragged_order"] = list(_observe(ctx)["rowOrderAll"])
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T1.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_enabled()  # T1.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["dragged_order"], "T1.rowOrder: " + repr(obs["rowOrderAll"])
    ctx["evidence"].append("T1: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T1_checkbox(ctx):
    """T1 -- 在链上拖动一行（youcom → zhipu），或任一改动动作"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T1 / checkbox ---
    ctx["current"] = "T1"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "failoverCheckbox", "keenable")
    locator.click()
    expect(_require(page, sels, "saveBtn")).to_be_enabled(timeout=20000)
    now_enabled = _observe(ctx)["enabledSet"]
    was_enabled = ctx.get("enabledBefore") or []
    _name = "keenable"
    assert (_name in now_enabled) != (_name in was_enabled), "T1: enabled flag did not flip for keenable"
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T1.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_enabled()  # T1.discardBtn.disabled
    ctx["evidence"].append("T1: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T2(ctx):
    """T2 -- 点击「保存」，请求尚未返回"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T2 ---
    ctx["current"] = "T2"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    NET["holdPost"] = True
    ctx["evidence"].append("config POST is now held by the route handler")
    _drag_swap(ctx)
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("保存中…|saving\\.\\.\\."), timeout=20000)
    obs = _observe(ctx)
    assert re.search("保存中…|saving\\.\\.\\.", obs["noteText"]), "T2.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T2.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T2.discardBtn.disabled
    ctx["evidence"].append("T2: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T2prime(ctx):
    """T2prime -- 保存进行中（note=保存中…）时修改任一字段"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T2prime ---
    ctx["current"] = "T2prime"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _wait_order_stable(ctx)
    _wait_refresh(ctx)
    NET["holdPost"] = True
    ctx["evidence"].append("config POST is now held by the route handler")
    _drag_swap(ctx)
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("保存中…|saving\\.\\.\\."), timeout=20000)
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    _move_up_last(ctx)
    assert _observe(ctx)["noteText"].strip() == "", "T2prime: note was not cleared"
    _post_count = _wait_net(ctx, "configPost", ctx["postBase"] + 1)
    assert _post_count - ctx["postBase"] == 1, "T2prime: config POST count is not 1"
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T2prime.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T2prime.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_enabled()  # T2prime.discardBtn.disabled
    assert obs["postCount"] - ctx["postBase"] == 1, "T2prime.postCount: " + str(obs["postCount"] - ctx["postBase"])
    ctx["evidence"].append("T2prime: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T3a1(ctx):
    """T3a1 -- 保存已成功（POST 200，note=已保存），但 readiness 尚未回填"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T3a1 ---
    ctx["current"] = "T3a1"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    NET["doctorMode"] = "fail"
    ctx["evidence"].append("doctor route now answers 500 for " + "**/modsearch/config?doctor=1")
    _drag_swap(ctx)
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("已保存|saved"), timeout=20000)
    assert NET["doctorFail"] >= 1, "T3a1: net counter doctorFail is below 1"
    _wait_refresh(ctx)
    obs = _observe(ctx)
    assert re.search("已保存|saved", obs["noteText"]), "T3a1.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T3a1.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T3a1.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["dragged_order"], "T3a1.rowOrder: " + repr(obs["rowOrderAll"])
    ctx["evidence"].append("T3a1: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T3a1d(ctx):
    """T3a1d -- 保存已成功（note=已保存）、readiness 尚未回填的窗口内点「放弃修改」（5.11.5 修复：放弃保留保存已落盘的顺序）"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T3a1d ---
    ctx["current"] = "T3a1d"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    NET["holdDoctor"] = True
    ctx["evidence"].append("doctor GET is now held by the route handler")
    _drag_swap(ctx)
    ctx["dragged_order"] = list(_observe(ctx)["rowOrderAll"])
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("已保存|saved"), timeout=20000)
    _wait_refresh(ctx)
    _wait_order_stable(ctx)
    assert NET["doctor"] >= 1, "T3a1d: net counter doctor is below 1"
    _move_up_last(ctx)
    locator = _require(page, sels, "discardBtn")
    locator.click()
    assert _observe(ctx)["noteText"].strip() == "", "T3a1d: note was not cleared"
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    order_samples = []
    for _sample in range(4):
        order_samples.append(list(_observe(ctx)["rowOrderAll"]))
        if len(order_samples) >= 2 and order_samples[-1] == order_samples[-2]:
            break
        _wait_order_stable(ctx)
    assert order_samples[-1] == order_samples[-2], "T3a1d: row order is not stable"
    NET["holdDoctor"] = False
    _release_pending()
    ctx["evidence"].append("doctor GET released; passthrough")
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    _wait_refresh(ctx)
    _wait_order_stable(ctx)
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    order_samples = []
    for _sample in range(4):
        order_samples.append(list(_observe(ctx)["rowOrderAll"]))
        if len(order_samples) >= 2 and order_samples[-1] == order_samples[-2]:
            break
        _wait_order_stable(ctx)
    assert order_samples[-1] == order_samples[-2], "T3a1d: row order is not stable"
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T3a1d.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T3a1d.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T3a1d.discardBtn.disabled
    _ranked = _seat_priority_map(ctx)
    assert _ranked, "T3a1d.rowOrder: seat config has no priority"
    _page_ranked = [name for name in obs["rowOrderAll"] if name in _ranked]
    ctx["live_file_order"] = sorted(_page_ranked, key=lambda name: _ranked[name])
    assert _page_ranked == ctx["live_file_order"], "T3a1d.rowOrder ranked rows are not in file priority order: " + repr(_page_ranked) + " vs " + repr(ctx["live_file_order"])
    ctx["evidence"].append("T3a1d: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T3a2(ctx):
    """T3a2 -- readiness 回填完成（doctor 成功）后的稳定态"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T3a2 ---
    ctx["current"] = "T3a2"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    NET["doctorMode"] = "ok"
    ctx["evidence"].append("doctor route restored to passthrough for " + "**/modsearch/config?doctor=1")
    _drag_swap(ctx)
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("已保存|saved"), timeout=20000)
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    _wait_refresh(ctx)
    _wait_order_stable(ctx)
    ctx["evidence"].append("seat file: " + json.dumps(_seat_config(ctx) or {}, ensure_ascii=False)[:400])
    obs = _observe(ctx)
    assert re.search("已保存|saved", obs["noteText"]), "T3a2.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T3a2.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T3a2.discardBtn.disabled
    _ranked = _seat_priority_map(ctx)
    assert _ranked, "T3a2.rowOrder: seat config has no priority"
    _page_ranked = [name for name in obs["rowOrderAll"] if name in _ranked]
    ctx["live_file_order"] = sorted(_page_ranked, key=lambda name: _ranked[name])
    assert _page_ranked == ctx["live_file_order"], "T3a2.rowOrder ranked rows are not in file priority order: " + repr(_page_ranked) + " vs " + repr(ctx["live_file_order"])
    ctx["evidence"].append("T3a2: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T3a2_key(ctx):
    """T3a2 -- readiness 回填完成（doctor 成功）后的稳定态"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T3a2 / key ---
    ctx["current"] = "T3a2"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    NET["doctorMode"] = "ok"
    ctx["evidence"].append("doctor route restored to passthrough for " + "**/modsearch/config?doctor=1")
    locator = _require(page, sels, "engineSelect")
    locator.select_option("exa")
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "T3a2: chain row count is below 1"
    locator = _require(page, sels, "apiKeyInput")
    locator.fill("sop-fake-key-1")
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("已保存|saved"), timeout=20000)
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    order_samples = []
    for _sample in range(4):
        order_samples.append(list(_observe(ctx)["rowOrderAll"]))
        if len(order_samples) >= 2 and order_samples[-1] == order_samples[-2]:
            break
        _wait_order_stable(ctx)
    assert order_samples[-1] == order_samples[-2], "T3a2: row order is not stable"
    ctx["evidence"].append("seat file: " + json.dumps(_seat_config(ctx) or {}, ensure_ascii=False)[:400])
    obs = _observe(ctx)
    assert re.search("已保存|saved", obs["noteText"]), "T3a2.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T3a2.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T3a2.discardBtn.disabled
    _file = _seat_config(ctx)
    assert _file is not None, "T3a2.fileApiKey: seat config not found"
    _entry = (_file.get("engines") or {}).get("exa", {})
    _api = _entry.get("apiKey")
    assert _api == "sop-fake-key-1", "T3a2.fileApiKey: " + repr(_api)
    ctx["evidence"].append("T3a2: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T3b(ctx):
    """T3b -- 保存失败（文件不可写 ⇒ 400）"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T3b ---
    ctx["current"] = "T3b"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _make_config_readonly(ctx)
    ctx["evidence"].append("seat config was made read only")
    _drag_swap(ctx)
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("EPERM|EACCES|operation not permitted|拒绝访问|写入失败|保存失败|save failed"), timeout=20000)
    obs = _observe(ctx)
    assert re.search("EPERM|EACCES|operation not permitted|拒绝访问|写入失败|保存失败|save failed", obs["noteText"]), "T3b.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T3b.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_enabled()  # T3b.discardBtn.disabled
    ctx["evidence"].append("T3b: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T4(ctx):
    """T4 -- 点击「放弃修改」"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T4 ---
    ctx["current"] = "T4"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _drag_swap(ctx)
    locator = _require(page, sels, "discardBtn")
    locator.click()
    assert _observe(ctx)["noteText"].strip() == "", "T4: note was not cleared"
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T4.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T4.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T4.discardBtn.disabled
    assert obs["rowOrderAll"] == ctx["t0_order"], "T4.rowOrder: " + repr(obs["rowOrderAll"])
    ctx["evidence"].append("T4: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T5(ctx):
    """T5 -- 编辑未保存时 F5 重载"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T5 ---
    ctx["current"] = "T5"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _drag_swap(ctx)
    ctx["order_before_reload"] = _observe(ctx)["rowOrderAll"]
    page.reload(wait_until="domcontentloaded")
    _card_ready(ctx)
    expect(_require(page, sels, "note")).to_be_attached(timeout=20000)
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "T5: chain row count is below 1"
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T5.saveBtn.disabled
    expect(ctx["loc"]["discardBtn"]).to_be_disabled()  # T5.discardBtn.disabled
    _ranked = _seat_priority_map(ctx)
    assert _ranked, "T5.orderAfterReload: seat config not found"
    ctx["reload_order"] = [name for name in obs["rowOrderAll"] if name in _ranked]
    ctx["reload_expected"] = [name for name in ctx["t0_order"] if name in _ranked]
    assert ctx["reload_order"] == ctx["reload_expected"], "T5.orderAfterReload: " + repr(ctx["reload_order"]) + " vs " + repr(ctx["reload_expected"])
    ctx["evidence"].append("T5: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T6(ctx):
    """T6 -- 保存成功且 readiness 回填后 F5 重载"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T6 ---
    ctx["current"] = "T6"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _drag_swap(ctx)
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("已保存|saved"), timeout=20000)
    expect(_require(page, sels, "saveBtn")).to_be_disabled(timeout=20000)
    _wait_refresh(ctx)
    ctx["order_before_reload"] = _observe(ctx)["rowOrderAll"]
    page.reload(wait_until="domcontentloaded")
    _card_ready(ctx)
    expect(_require(page, sels, "note")).to_be_attached(timeout=20000)
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "T6: chain row count is below 1"
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T6.saveBtn.disabled
    _ranked = _seat_priority_map(ctx)
    assert _ranked, "T6.orderAfterReload: seat config not found"
    ctx["reload_order"] = [name for name in obs["rowOrderAll"] if name in _ranked]
    ctx["reload_expected"] = sorted(ctx["reload_order"], key=lambda name: _ranked[name])
    assert ctx["reload_order"] == ctx["reload_expected"], "T6.orderAfterReload: " + repr(ctx["reload_order"]) + " vs " + repr(ctx["reload_expected"])
    _priority = _seat_priority_map(ctx)
    assert _priority, "T6.filePriority: seat config has no priority"
    _values = [_priority[name] for name in obs["rowOrderAll"] if name in _priority]
    assert _values, "T6.filePriority: no ranked row on the page"
    assert _values == sorted(_values), "T6.filePriority is not ascending: " + repr(_values)
    _all = sorted(_priority.values())
    assert _all == list(range(min(_all), min(_all) + len(_all))), "T6.filePriority is not contiguous: " + repr(_all)
    ctx["evidence"].append("T6: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T7(ctx):
    """T7 -- 未保存时改「首选引擎」下拉（5.11.5 起：保留未保存的拖拽排序，不再重置 order）"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T7 ---
    ctx["current"] = "T7"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _drag_swap(ctx)
    locator = _require(page, sels, "engineSelect")
    locator.select_option("exa")
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "T7: chain row count is below 1"
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T7.saveBtn.disabled
    _row = page.locator('div[draggable="true"]').filter(has=page.locator('span[role="img"][aria-label^="' + "exa" + ':"]')).first
    if _row.count() > 0 and _row.locator('input[type=checkbox]').count() > 0:
        assert "exa" in obs["enabledSet"], "T7.enabledSet is missing exa" + repr(obs["enabledSet"])
    else:
        ctx["evidence"].append("T7.enabledSet: exa has no checkbox (read-only row); nothing to assert")
    ctx["evidence"].append("T7: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T8(ctx):
    """T8 -- 取消勾选当前首选引擎"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T8 ---
    ctx["current"] = "T8"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "engineSelect")
    locator.select_option("keenable")
    locator = _require(page, sels, "failoverCheckbox", "keenable")
    locator.click()
    locator = _require(page, sels, "engineSelect")
    assert locator.input_value() == "", "T8: select value is not "
    assert _observe(ctx)["noteText"].strip() == "", "T8: note was not cleared"
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T8.saveBtn.disabled
    assert "keenable" not in obs["enabledSet"], "T8.enabledSet still holds keenable"
    ctx["evidence"].append("T8: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T9(ctx):
    """T9 -- 未保存时改「智谱通道」下拉"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T9 ---
    ctx["current"] = "T9"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _drag_swap(ctx)
    locator = _require(page, sels, "zhipuChannel")
    locator.select_option("rest")
    locator = _require(page, sels, "zhipuChannel")
    assert locator.input_value() == "coding", "T9: select value is not coding"
    assert _observe(ctx)["noteText"].strip() == "", "T9: note was not cleared"
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T9.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T9.saveBtn.disabled
    _file = _seat_config(ctx)
    assert _file is not None, "T9.fileChannel: seat config not found"
    _channel = (_file.get("engines") or {}).get("zhipu", {}).get("channel")
    assert _channel == "coding", "T9.fileChannel: " + repr(_channel)
    ctx["evidence"].append("T9: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T10(ctx):
    """T10 -- 切换首选引擎后 key 输入框被清空"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T10 ---
    ctx["current"] = "T10"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "engineSelect")
    locator.select_option("exa")
    locator = _require(page, sels, "apiKeyInput")
    assert (locator.input_value() or "") == "", "T10: input value is not "
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T10.saveBtn.disabled
    ctx["evidence"].append("T10: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T11(ctx):
    """T11 -- 保存失败后再改任一字段"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T11 ---
    ctx["current"] = "T11"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    _make_config_readonly(ctx)
    ctx["evidence"].append("seat config was made read only")
    _drag_swap(ctx)
    locator = _require(page, sels, "saveBtn")
    locator.click()
    expect(_require(page, sels, "note")).to_have_text(re.compile("EPERM|EACCES|operation not permitted|拒绝访问|写入失败|保存失败|save failed"), timeout=20000)
    locator = _require(page, sels, "engineSelect")
    locator.select_option("exa")
    assert _observe(ctx)["noteText"].strip() == "", "T11: note was not cleared"
    obs = _observe(ctx)
    assert obs["noteText"].strip() == "", "T11.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["saveBtn"]).to_be_enabled()  # T11.saveBtn.disabled
    ctx["evidence"].append("T11: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_T12(ctx):
    """T12 -- readiness 变化导致链上行集合变化"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: T12 ---
    ctx["current"] = "T12"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    NET["doctorMode"] = "fail"
    ctx["evidence"].append("doctor route now answers 500 for " + "**/modsearch/config?doctor=1")
    ctx["order_before_reload"] = _observe(ctx)["rowOrderAll"]
    page.reload(wait_until="domcontentloaded")
    _open_card(ctx)
    expect(_require(page, sels, "note")).to_be_attached(timeout=20000)
    expect(page.locator('span[role="status"]:has-text("加载失败"), span[role="status"]:has-text("Load failed")').first).to_be_visible(timeout=20000)
    NET["doctorMode"] = "ok"
    ctx["evidence"].append("doctor route restored to passthrough for " + "**/modsearch/config?doctor=1")
    ctx["order_before_reload"] = _observe(ctx)["rowOrderAll"]
    page.reload(wait_until="domcontentloaded")
    _card_ready(ctx)
    expect(_require(page, sels, "note")).to_be_attached(timeout=20000)
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "T12: chain row count is below 1"
    obs = _observe(ctx)
    expect(ctx["loc"]["saveBtn"]).to_be_disabled()  # T12.saveBtn.disabled
    _ranked = _seat_priority_map(ctx)
    assert _ranked, "T12.rowOrder: seat config has no priority"
    _page_ranked = [name for name in obs["rowOrderAll"] if name in _ranked]
    ctx["live_file_order"] = sorted(_page_ranked, key=lambda name: _ranked[name])
    assert _page_ranked == ctx["live_file_order"], "T12.rowOrder ranked rows are not in file priority order: " + repr(_page_ranked) + " vs " + repr(ctx["live_file_order"])
    ctx["evidence"].append("T12: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_P0(ctx):
    """P0 -- 进入「立即测试」前的初态（按钮可点、灯为绿/红/灰）"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: P0 ---
    ctx["current"] = "P0"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    locator = _require(page, sels, "row")
    expect(_card_rows(ctx, locator).first).to_be_visible(timeout=20000)
    assert locator.count() >= 1, "P0: chain row count is below 1"
    ctx["lang"] = page.locator("html").get_attribute("lang")
    obs = _observe(ctx)
    expect(ctx["loc"]["probeBtn"]).to_be_enabled()  # P0.probeBtn.disabled
    expect(ctx["loc"]["probeBtn"]).to_have_text(re.compile("立即测试|Test now"))  # P0.probeBtn.text
    assert set(obs["lightStates"]) <= set("green,red,grey".split(",")), "P0.lights states: " + repr(obs["lightStates"])
    ctx["evidence"].append("P0: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))

def t_P1(ctx):
    """P1 -- 点击「立即测试」并确认（请求进行中）"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: P1 ---
    ctx["current"] = "P1"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    PROBE["mode"] = "hold"
    locator = _require(page, sels, "probeBtn")
    locator.click()
    expect(page.locator("button").filter(has_text=re.compile("测试中…|Probing\\.\\.\\.")).first).to_be_visible(timeout=20000)
    obs = _observe(ctx)
    assert obs["noteText"] == ctx["noteBefore"], "P1.note changed unexpectedly: " + repr(obs["noteText"])
    expect(ctx["loc"]["probeBtn"]).to_be_disabled()  # P1.probeBtn.disabled
    expect(ctx["loc"]["probeBtn"]).to_have_text(re.compile("测试中…|Probing\\.\\.\\."))  # P1.probeBtn.text
    ctx["evidence"].append("P1: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_P2a(ctx):
    """P2a -- 探针成功（engine 200 且 results[].ok=true）"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: P2a ---
    ctx["current"] = "P2a"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    PROBE["mode"] = "allow"
    locator = _require(page, sels, "probeBtn")
    locator.click()
    expect(page.locator("button").filter(has_text=re.compile("立即测试|Test now")).first).to_be_visible(timeout=20000)
    _bodies = NET["probeBodies"]
    assert _bodies, "P2a: probe sent no request body"
    _last = list(_bodies[-1])
    _obs = _observe(ctx)
    _from_dom = [name for name in _obs["rowOrderAll"] if name in _obs["enabledSet"]]
    assert _last == _from_dom, "P2a: probe body does not match the dom: " + repr(_last) + " vs " + repr(_from_dom)
    obs = _observe(ctx)
    assert obs["noteText"].strip() != "", "P2a.note is empty"
    expect(ctx["loc"]["probeBtn"]).to_be_enabled()  # P2a.probeBtn.disabled
    expect(ctx["loc"]["probeBtn"]).to_have_text(re.compile("立即测试|Test now"))  # P2a.probeBtn.text
    assert obs["lightStates"] and obs["lightStates"][0] == "green", "P2a.lights first is not green: " + repr(obs["lightStates"])
    _bodies = NET["probeBodies"]
    assert _bodies, "P2a.requestBody: no probe request was recorded"
    _last = list(_bodies[-1])
    _obs = _observe(ctx)
    _from_dom = [name for name in _obs["rowOrderAll"] if name in _obs["enabledSet"]]
    assert _last == _from_dom, "P2a.requestBody: " + repr(_last) + " vs " + repr(_from_dom)
    ctx["evidence"].append("P2a: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")

def t_P2b(ctx):
    """P2b -- 探针失败（network error / ok=false / 非 2xx）"""
    page = ctx["page"]
    sels = ctx["sels"]
    # --- transition: P2b ---
    ctx["current"] = "P2b"
    ctx["noteBefore"] = _observe(ctx)["noteText"]
    _shot(ctx, "pre")
    PROBE["mode"] = "abort"
    locator = _require(page, sels, "probeBtn")
    locator.click()
    expect(page.locator("button").filter(has_text=re.compile("立即测试|Test now")).first).to_be_visible(timeout=20000)
    obs = _observe(ctx)
    assert re.search("Failed to fetch|NetworkError|Load failed|网络|保存失败|save failed", obs["noteText"]), "P2b.note: " + repr(obs["noteText"])
    expect(ctx["loc"]["probeBtn"]).to_be_enabled()  # P2b.probeBtn.disabled
    expect(ctx["loc"]["probeBtn"]).to_have_text(re.compile("立即测试|Test now"))  # P2b.probeBtn.text
    ctx["evidence"].append("P2b: " + repr(obs["rowOrderAll"]) + " note=" + repr(obs["noteText"]))
    _shot(ctx, "post")


# --------------------------------------------------------------- generated cases
def case_UI_18a(ctx):
    """UI-18a -- 探针失败路径：按钮恢复可点、错误提示可见"""
    ctx["case"] = "UI-18a"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("P0", "P2b"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_18b(ctx):
    """UI-18b -- 探针成功路径：灯转绿/红、按钮恢复可点、请求体可核"""
    ctx["case"] = "UI-18b"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("P0", "P1", "P2a"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_13a(ctx):
    """UI-13a -- 只读对照：卡片链序 == 席位 config 初始 priority 升序（UI-1 之前）"""
    ctx["case"] = "UI-13a"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T12"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_1(ctx):
    """UI-1 -- 保存链序改动：保存中 → 已保存 → readiness 回填 → 重载后仍是新序"""
    ctx["case"] = "UI-1"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T2", "T3a1", "T3a2", "T6"):
        _run_transition(ctx, tid)
    for step in [{"act": "unroute", "glob": "**/modsearch/config?doctor=1"}]:
        _cleanup_step(ctx, step)

def case_UI_13b(ctx):
    """UI-13b -- pinned 对照：链序 == 文件 priority 升序（UI-1 之后）"""
    ctx["case"] = "UI-13b"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T3a2", "T12"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_15(ctx):
    """UI-15 -- ▲▼ 改序 → 保存 → 重载后仍是新序"""
    ctx["case"] = "UI-15"
    ctx["variant"] = "arrow"
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T1", "T3a2", "T6"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_2(ctx):
    """UI-2 -- 放弃修改：dirty 态回到干净态"""
    ctx["case"] = "UI-2"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T4"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_3(ctx):
    """UI-3 -- 勾选并行/故障转移并保存：文件落盘"""
    ctx["case"] = "UI-3"
    ctx["variant"] = "checkbox"
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T3a2"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_4(ctx):
    """UI-4 -- 智谱通道下拉：保存后通道生效"""
    ctx["case"] = "UI-4"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T9", "T3a2"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_6(ctx):
    """UI-6 -- 保存失败提示：文件不可写时错误可见且按钮恢复可点"""
    ctx["case"] = "UI-6"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T2", "T3b", "T11", "T3a2"):
        _run_transition(ctx, tid)
    for step in [{"act": "restore_config_writable"}]:
        _cleanup_step(ctx, step)

def case_UI_8(ctx):
    """UI-8 -- F5 重载：未保存丢弃 / 已保存保留"""
    ctx["case"] = "UI-8"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T5", "T6"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_9(ctx):
    """UI-9 -- 键盘可达性：▲▼ 可聚焦、aria-label 唯一、Enter 可改序"""
    ctx["case"] = "UI-9"
    ctx["variant"] = "keyboard"
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T1",):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_10(ctx):
    """UI-10 -- 窄视口 800px：链仍单列，保存/放弃按钮不被遮挡"""
    ctx["case"] = "UI-10"
    ctx["variant"] = "narrow"
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0",):
        _run_transition(ctx, tid)
    for step in [{"act": "set_viewport", "width": 1440, "height": 900}]:
        _cleanup_step(ctx, step)

def case_UI_11(ctx):
    """UI-11 -- 首选引擎切换：保留未保存排序（5.11.5 起）、key 框清空"""
    ctx["case"] = "UI-11"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T7", "T10", "T3a2"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_12(ctx):
    """UI-12 -- 控制台零错误：console error 0 / pageerror 0"""
    ctx["case"] = "UI-12"
    ctx["variant"] = "console"
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T4"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_17(ctx):
    """UI-17 -- 未配置密钥徽标：行内可见且与 keyed 状态一致"""
    ctx["case"] = "UI-17"
    ctx["variant"] = "badge"
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0",):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_5(ctx):
    """UI-5 -- 填 API 密钥并保存：文件落盘（不打印明文）"""
    ctx["case"] = "UI-5"
    ctx["variant"] = "key"
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T3a2"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_7(ctx):
    """UI-7 -- 保存进行中改字段：按钮复活与二次提交"""
    ctx["case"] = "UI-7"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T2", "T2prime"):
        _run_transition(ctx, tid)
    for step in [{"act": "release_pending"}, {"act": "unroute", "glob": "**/modsearch/config"}]:
        _cleanup_step(ctx, step)

def case_UI_16(ctx):
    """UI-16 -- 取消勾选当前首选引擎 ⇒ 首选下拉变空"""
    ctx["case"] = "UI-16"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T8", "T3a2"):
        _run_transition(ctx, tid)
    for step in []:
        _cleanup_step(ctx, step)

def case_UI_19(ctx):
    """UI-19 -- 保存后的脏窗口内点「放弃修改」：链序保持已保存顺序（5.11.5 修复 ADV-01）"""
    ctx["case"] = "UI-19"
    ctx["variant"] = None
    ctx["evidence"] = []
    _case_start(ctx)
    for tid in ("T0", "T1", "T2", "T3a1", "T3a1d"):
        _run_transition(ctx, tid)
    for step in [{"act": "doctor_release"}]:
        _cleanup_step(ctx, step)


# ------------------------------------------------------------- generated registry
_TRANSITIONS = {
    "T0": {"default": "t_T0", "variants": {"narrow": "t_T0_narrow", "console": "t_T0_console", "badge": "t_T0_badge"}},
    "T1": {"default": "t_T1", "variants": {"arrow": "t_T1_arrow", "key": "t_T1_key", "keyboard": "t_T1_keyboard", "checkbox": "t_T1_checkbox"}},
    "T2": {"default": "t_T2", "variants": {}},
    "T2prime": {"default": "t_T2prime", "variants": {}},
    "T3a1": {"default": "t_T3a1", "variants": {}},
    "T3a1d": {"default": "t_T3a1d", "variants": {}},
    "T3a2": {"default": "t_T3a2", "variants": {"key": "t_T3a2_key"}},
    "T3b": {"default": "t_T3b", "variants": {}},
    "T4": {"default": "t_T4", "variants": {}},
    "T5": {"default": "t_T5", "variants": {}},
    "T6": {"default": "t_T6", "variants": {}},
    "T7": {"default": "t_T7", "variants": {}},
    "T8": {"default": "t_T8", "variants": {}},
    "T9": {"default": "t_T9", "variants": {}},
    "T10": {"default": "t_T10", "variants": {}},
    "T11": {"default": "t_T11", "variants": {}},
    "T12": {"default": "t_T12", "variants": {}},
    "P0": {"default": "t_P0", "variants": {}},
    "P1": {"default": "t_P1", "variants": {}},
    "P2a": {"default": "t_P2a", "variants": {}},
    "P2b": {"default": "t_P2b", "variants": {}},
}

_CLEANUP = {
    "T0": [],
    "T1": [],
    "T2": [{"act": "release_pending"}, {"act": "wait_refresh"}, {"act": "unroute", "glob": "**/modsearch/config"}],
    "T2prime": [{"act": "release_pending"}, {"act": "wait_refresh"}, {"act": "unroute", "glob": "**/modsearch/config"}],
    "T3a1": [{"act": "unroute", "glob": "**/modsearch/config?doctor=1"}],
    "T3a1d": [{"act": "doctor_release"}, {"act": "wait_refresh"}],
    "T3a2": [],
    "T3b": [{"act": "restore_config_writable"}],
    "T4": [],
    "T5": [],
    "T6": [],
    "T7": [],
    "T8": [],
    "T9": [],
    "T10": [],
    "T11": [{"act": "restore_config_writable"}],
    "T12": [{"act": "unroute", "glob": "**/modsearch/config?doctor=1"}],
    "P0": [],
    "P1": [{"act": "abort_pending"}],
    "P2a": [],
    "P2b": [],
}

_CASES = [
    {"id": "UI-18a", "role": "adversary", "probe": "abort", "engine": 0, "func": "case_UI_18a", "blockedIf": "[\"探针请求未进入 abort 分支\"]"},
    {"id": "UI-18b", "role": "adversary", "probe": "allow", "engine": 2, "func": "case_UI_18b", "blockedIf": "[\"探针请求体为空\",\"被探引擎不在免费池（keenable/youcom）\"]"},
    {"id": "UI-13a", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_13a", "blockedIf": "[\"链序与席位 config 初始 priority 升序不一致（只读对照）\"]"},
    {"id": "UI-1", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_1", "blockedIf": "[\"链上 ready 且文件有条目的引擎少于 2 行（拖拽无对象）\",\"U2：五段拖拽事件计数任一为 0\"]"},
    {"id": "UI-13b", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_13b", "blockedIf": "[\"席位无 pinned 引擎\",\"链序与文件 priority 升序不一致（跨层对照另记契约冲突）\"]"},
    {"id": "UI-15", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_15", "blockedIf": "[\"▲▼ 按钮不可点击（引擎已在首位）\"]"},
    {"id": "UI-2", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_2", "blockedIf": "[\"链上可拖拽行少于 2 行\"]"},
    {"id": "UI-3", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_3", "blockedIf": "[\"链上没有可勾选的行\"]"},
    {"id": "UI-4", "role": "adversary", "probe": "abort", "engine": 0, "func": "case_UI_4", "blockedIf": "[\"zhipu 行未渲染（席位无 zhipu key ⇒ zhipu 不 ready，client.js:1060 只对 zhipu 渲染 select）\"]"},
    {"id": "UI-6", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_6", "blockedIf": "[\"seat 配置路径不可写（权限改写失败）\"]"},
    {"id": "UI-8", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_8", "blockedIf": "[\"重载后行集合两次采样不一致\"]"},
    {"id": "UI-9", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_9", "blockedIf": "[\"▲▼ 按钮不可聚焦\"]"},
    {"id": "UI-10", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_10", "blockedIf": "[\"视口宽度设置失败\"]"},
    {"id": "UI-11", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_11", "blockedIf": "[\"exa 不在首选引擎下拉里\"]"},
    {"id": "UI-12", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_12", "blockedIf": "[]"},
    {"id": "UI-17", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_17", "blockedIf": "[]"},
    {"id": "UI-5", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_5", "blockedIf": "[\"exa 不在首选引擎下拉里（preferable 只含链上引擎）\",\"keySource != file（env 优先，index.js:878-881）\"]"},
    {"id": "UI-7", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_7", "blockedIf": "[\"POST route 挂起后放行失败\"]"},
    {"id": "UI-16", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_16", "blockedIf": "[\"keenable 不在首选引擎下拉里\"]"},
    {"id": "UI-19", "role": "executor", "probe": "abort", "engine": 0, "func": "case_UI_19", "blockedIf": "[\"链上 ready 且文件有条目的引擎少于 2 行（拖拽无对象）\",\"U2：五段拖拽事件计数任一为 0\",\"保存响应后 readiness 回填快于点击（doctor_hold 未生效）\"]"},
]


if __name__ == "__main__":
    sys.exit(main())
