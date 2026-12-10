// The default import is Node's fs, kept mutable for tests.
import fsDefault from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const fs = fsDefault;

// fs cannot be spied on through the ESM namespace (its properties are bound
// getters), so the write-failure injection is a module mock with a hoisted
// switch: transparent unless a test opens it.
const fsMockState = vi.hoisted(() => ({ failWrites: false }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const writeFileSync = (...args: Parameters<typeof actual.writeFileSync>) => {
    if (fsMockState.failWrites) {
      throw new Error('EACCES: permission denied');
    }
    return actual.writeFileSync(...args);
  };
  return { ...actual, writeFileSync, default: { ...actual, writeFileSync } };
});
import {
  buildCooldownController,
  classifyQuota,
  clearAllCooldowns,
  clearEngineCooldown,
  coolingEntry,
  cooldownStateKey,
  DEFAULT_COOLDOWN_MS,
  emptyCooldownState,
  isEngineCooling,
  loadCooldownState,
  MONTHLY_COOLDOWN_MS,
  parseResetDuration,
  recordQuotaCooldown,
} from './cooldown.ts';
import { agyQuotaEnvelope } from './fixtures/index.ts';
import { parseAntigravityOutput } from './providers/antigravity.ts';
import { cleanupTempDirs, expectPosixMode, tempDir } from './testing/helpers.ts';
import { ApiKeyFailureError } from './util/apiKeys.ts';

afterEach(() => cleanupTempDirs());

const statePath = () => path.join(tempDir('modsearch-state-'), 'state.json');
const at = (iso: string) => new Date(iso);

describe('cooldown state file', () => {
  it('reads a missing file as empty state, never throwing', () => {
    expect(loadCooldownState(statePath())).toEqual(emptyCooldownState());
  });

  it('treats a corrupt state file as empty, silently', () => {
    const p = statePath();
    fs.writeFileSync(p, '{not json at all');
    expect(loadCooldownState(p)).toEqual({ engineCooldowns: {} });
  });

  it('drops malformed entries but keeps well-formed ones', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          tavily: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'spent',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
          broken: { reason: 'no until' },
          alsoBroken: 42,
        },
      }),
    );
    const state = loadCooldownState(p);
    expect(Object.keys(state.engineCooldowns)).toEqual(['tavily']);
  });

  it('folds a legacy engine key (http) onto its canonical name (local) on read', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          http: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'x',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
          tavily: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'y',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );
    const state = loadCooldownState(p);
    expect(Object.keys(state.engineCooldowns).sort()).toEqual(['local', 'tavily']);
  });

  it('applies a legacy engine-level cooldown to every configured key without dropping it', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          exa: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'spent before per-key cooldowns existed',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );

    const state = loadCooldownState(p);
    const now = at('2026-08-06T00:00:00.000Z');
    expect(Object.keys(state.engineCooldowns)).toEqual(['exa']);
    expect(coolingEntry(state, 'exa', now, 0)).toBeDefined();
    expect(coolingEntry(state, 'exa', now, 1)).toBeDefined();
  });

  it('normalizes the engine portion of a per-key cooldown without losing its key index', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          'agy::key:1': {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'spent',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );

    const state = loadCooldownState(p);
    expect(Object.keys(state.engineCooldowns)).toEqual(['antigravity-cli::key:1']);
  });

  it('writes 0600 and round-trips through a record', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(
      state,
      'exa',
      new Error('out of credits'),
      at('2026-08-06T00:00:00.000Z'),
      p,
    );
    expectPosixMode(p, 0o600);
    const reloaded = loadCooldownState(p);
    expect(reloaded.engineCooldowns.exa.reason).toContain('out of credits');
  });
});

describe('parseResetDuration', () => {
  it('parses the agy full h/m/s form', () => {
    expect(parseResetDuration('Resets in 94h19m9s')).toBe((94 * 3600 + 19 * 60 + 9) * 1000);
  });

  it('parses partial forms', () => {
    expect(parseResetDuration('Resets in 45m')).toBe(45 * 60 * 1000);
    expect(parseResetDuration('resets in 2h')).toBe(2 * 3600 * 1000);
  });

  it('returns null when there is no reset clause', () => {
    expect(parseResetDuration('out of credits')).toBeNull();
  });
});

describe('classifyQuota', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('parses a precise reset from the real agy quota envelope', () => {
    let thrown: unknown;
    try {
      parseAntigravityOutput(agyQuotaEnvelope());
    } catch (error) {
      thrown = error;
    }
    const until = classifyQuota(thrown, now);
    expect(until).not.toBeNull();
    expect((until as Date).getTime() - now.getTime()).toBe((94 * 3600 + 19 * 60 + 9) * 1000);
  });

  it('falls back to a 45-minute TTL for a quota error with no reset time', () => {
    const until = classifyQuota(new Error('exa is out of credits: insufficient balance'), now);
    expect((until as Date).getTime() - now.getTime()).toBe(DEFAULT_COOLDOWN_MS);
  });

  it.each([432, 433])('holds a Tavily monthly-cap %i for 24 hours, not 45 minutes', (status) => {
    const until = classifyQuota(new Error(`tavily is out of monthly quota (HTTP ${status}).`), now);
    expect((until as Date).getTime() - now.getTime()).toBe(MONTHLY_COOLDOWN_MS);
  });

  it('holds an agy region lock for 24 hours (#33)', () => {
    const until = classifyQuota(
      new Error(
        'antigravity-cli engine failed with code 1. stderr: error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
      ),
      now,
    );
    expect((until as Date).getTime() - now.getTime()).toBe(MONTHLY_COOLDOWN_MS);
  });

  it('does not persist a per-second rate limit', () => {
    expect(
      classifyQuota(new Error('tavily returned 429 Too Many Requests: rate limit'), now),
    ).toBeNull();
  });

  it('ignores errors that are not about quota', () => {
    expect(classifyQuota(new Error('firecrawl rejected the API key (401)'), now)).toBeNull();
    expect(classifyQuota(new Error('request timed out after 1000 ms'), now)).toBeNull();
  });

  // Zhipu answers in Chinese, and its spent-plan wording carries the moment
  // the plan comes back. That is a better cooldown than any default window.
  it('holds a spent Zhipu plan until the time its message names', () => {
    const error = new Error(
      'zhipu (coding plan) ran out of plan quota (HTTP 429 已达到 7 天使用上限，2026-12-10 18:17:32 后可继续使用。如需超限额按量付费使用，可联系管理员开启超额按量付费。). The account has no coding-plan package left, or none at all.',
    );
    const until = classifyQuota(error, now);
    expect(until?.toISOString()).toBe('2026-12-10T10:17:32.000Z');
  });

  it('reads the 5-hour plan window the same way', () => {
    // Seen live on 2026-12-09: the plan also has a rolling 5-hour cap, worded
    // like the 7-day one, and the key was held until exactly the stated minute.
    const until = classifyQuota(
      new Error(
        'zhipu (coding plan) ran out of plan quota (HTTP 429 已达到 5 小时使用上限，2026-12-09 19:43:22 后可继续使用。). The account has no coding-plan package left, or none at all.',
      ),
      now,
    );
    expect(until?.toISOString()).toBe('2026-12-09T11:43:22.000Z');
  });

  it('holds an empty Zhipu balance for the default window', () => {
    const until = classifyQuota(
      new Error(
        'zhipu (REST) has no search balance (1113). {"error":{"code":"1113","message":"余额不足或无可用资源包,请充值。"}}',
      ),
      now,
    );
    expect(until?.getTime()).toBe(now.getTime() + DEFAULT_COOLDOWN_MS);
  });

  // Left alone on purpose: that engine reads its own plan cap as a transient
  // rate limit with one short retry, and the Chinese quota wording must not
  // turn it into an hour-long cooldown.
  it('keeps reading the MiniMax plan-cap wording as a transient rate limit', () => {
    expect(
      classifyQuota(
        new Error(
          'minimax-websearch returned 429 Too Many Requests. {"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"}}',
        ),
        now,
      ),
    ).toBeNull();
  });

  // A cap the account merely has, or is only approaching, is a rate limit:
  // the key is worth the very next request, so nothing is remembered.
  it('does not hold a key over a usage cap it has not reached', () => {
    expect(
      classifyQuota(
        new Error('zhipu returned 429. 该接口每日使用上限为 100 次，请稍后再试。'),
        now,
      ),
    ).toBeNull();
    expect(
      classifyQuota(new Error('zhipu returned 429. 即将达到使用上限，请稍后再试。'), now),
    ).toBeNull();
    expect(
      classifyQuota(new Error('zhipu returned 429. 您的用量快要达到使用上限。'), now),
    ).toBeNull();
    expect(
      classifyQuota(new Error('zhipu returned 429. 预计将超过使用上限。'), now),
    ).toBeNull();
    expect(
      classifyQuota(new Error('zhipu returned 429. 可能达到使用上限。'), now),
    ).toBeNull();
    expect(
      classifyQuota(new Error('zhipu returned 429. 预计明日达到使用上限。'), now),
    ).toBeNull();
    expect(
      classifyQuota(new Error('zhipu returned 429. 尚未达到使用上限。'), now),
    ).toBeNull();
    expect(
      classifyQuota(new Error('zhipu returned 429. 不出意外明天就会达到使用上限。'), now),
    ).toBeNull();
    // A reached cap is held even when its clause holds a warning word before
    // the "已": read as a warning, the spent key stayed first in line.
    expect(
      classifyQuota(
        new Error(
          'zhipu returned 429. 账户未实名认证，已达到 5 小时使用上限，2026-12-09 19:43:22 后可继续使用。',
        ),
        now,
      )?.toISOString(),
    ).toBe('2026-12-09T11:43:22.000Z');
  });

  it('skips a stated reset time that has already passed for the next one', () => {
    const until = classifyQuota(
      new Error(
        'zhipu (coding plan) ran out of plan quota (HTTP 429 已达到 7 天使用上限，2026-08-01 10:00:00 后可继续使用；本次 2026-08-10 18:17:32 后可继续使用。).',
      ),
      now,
    );
    expect(until?.toISOString()).toBe('2026-08-10T10:17:32.000Z');
  });
});

describe('cooling window', () => {
  it('is cooling while until is in the future and not once it passes', () => {
    const p = statePath();
    const state = emptyCooldownState();
    const now = at('2026-08-06T00:00:00.000Z');
    recordQuotaCooldown(state, 'tavily', new Error('out of credits'), now, p);

    // 45 minutes out: still cooling just before, recovered just after.
    expect(isEngineCooling(state, 'tavily', at('2026-08-06T00:30:00.000Z'))).toBe(true);
    expect(isEngineCooling(state, 'tavily', at('2026-08-06T01:00:00.001Z'))).toBe(false);
    expect(isEngineCooling(state, 'exa', now)).toBe(false);
    expect(coolingEntry(state, 'tavily', now)?.reason).toContain('out of credits');
  });
});

describe('recording and clearing', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('records only quota errors, returning the entry, and skips others', () => {
    const p = statePath();
    const state = emptyCooldownState();
    expect(recordQuotaCooldown(state, 'exa', new Error('timed out'), now, p)).toBeNull();
    expect(fs.existsSync(p)).toBe(false);

    const entry = recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p);
    expect(entry).not.toBeNull();
    expect(entry?.observedAt).toBe(now.toISOString());
    expect(fs.existsSync(p)).toBe(true);
  });

  it('clears one engine and reports whether anything changed', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p);
    expect(clearEngineCooldown(state, 'exa', p)).toBe(true);
    expect(state.engineCooldowns.exa).toBeUndefined();
    expect(loadCooldownState(p).engineCooldowns.exa).toBeUndefined();
    expect(clearEngineCooldown(state, 'exa', p)).toBe(false);
  });

  it('records and clears quota cooldowns independently by key index', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p, undefined, 0);
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p, undefined, 1);

    const first = cooldownStateKey('exa', 0);
    const second = cooldownStateKey('exa', 1);
    expect(Object.keys(state.engineCooldowns).sort()).toEqual([first, second]);
    expect(coolingEntry(state, 'exa', now, 0)).toBeDefined();
    expect(coolingEntry(state, 'exa', now, 1)).toBeDefined();

    expect(clearEngineCooldown(state, 'exa', p, undefined, 0)).toBe(true);
    expect(loadCooldownState(p).engineCooldowns[first]).toBeUndefined();
    expect(loadCooldownState(p).engineCooldowns[second]).toBeDefined();
  });

  it('wipes only the cooldowns and keeps the engine health history', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p);
    // The card renders this history; "clear the cooldowns" never promised to
    // take it, and deleting the whole file used to do exactly that.
    const onDisk = loadCooldownState(p);
    fs.writeFileSync(
      p,
      JSON.stringify({ ...onDisk, engineHealth: { exa: { ok: true, at: now.toISOString() } } }),
      'utf-8',
    );
    clearAllCooldowns(p);
    expect(fs.existsSync(p)).toBe(true);
    const cleared = loadCooldownState(p) as { engineCooldowns: Record<string, unknown>; engineHealth?: unknown };
    expect(cleared.engineCooldowns).toEqual({});
    expect(cleared.engineHealth).toEqual({ exa: { ok: true, at: now.toISOString() } });
  });
});

describe('concurrent writes merge instead of clobbering', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('keeps both engines when two processes record different ones', () => {
    const p = statePath();
    // Two independent in-memory snapshots, as two processes would each hold.
    const procA = emptyCooldownState();
    const procB = emptyCooldownState();
    recordQuotaCooldown(procA, 'exa', new Error('out of credits'), now, p);
    // procB's snapshot is still empty when it writes. The old whole-file write
    // put just {tavily} on disk, dropping exa. The merge keeps both.
    recordQuotaCooldown(procB, 'tavily', new Error('out of credits'), now, p);
    const disk = loadCooldownState(p);
    expect(Object.keys(disk.engineCooldowns).sort()).toEqual(['exa', 'tavily']);
  });

  it('keeps the later until when the same engine is recorded twice', () => {
    const p = statePath();
    recordQuotaCooldown(emptyCooldownState(), 'exa', new Error('out of credits'), now, p);
    const short = loadCooldownState(p).engineCooldowns.exa.until;
    // A fresh snapshot records a far-future reset for the same engine.
    recordQuotaCooldown(
      emptyCooldownState(),
      'exa',
      new Error('quota. Resets in 94h19m9s'),
      now,
      p,
    );
    const long = loadCooldownState(p).engineCooldowns.exa.until;
    expect(Date.parse(long)).toBeGreaterThan(Date.parse(short));
    // A later shorter record must not shorten the live cooldown.
    recordQuotaCooldown(emptyCooldownState(), 'exa', new Error('out of credits'), now, p);
    expect(loadCooldownState(p).engineCooldowns.exa.until).toBe(long);
  });

  it("clearing one engine leaves another process's record intact", () => {
    const p = statePath();
    const procA = emptyCooldownState();
    const procB = emptyCooldownState();
    recordQuotaCooldown(procA, 'exa', new Error('out of credits'), now, p);
    recordQuotaCooldown(procB, 'tavily', new Error('out of credits'), now, p);
    // procA only knows about exa, so clearing it must not wipe tavily off disk.
    expect(clearEngineCooldown(procA, 'exa', p)).toBe(true);
    expect(Object.keys(loadCooldownState(p).engineCooldowns)).toEqual(['tavily']);
  });
});

describe('buildCooldownController switch', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('returns nothing and touches no file when the switch is off', () => {
    const p = statePath();
    const controller = buildCooldownController({ cooldown: 'off' }, { now, statePath: p });
    expect(controller).toBeUndefined();
    expect(fs.existsSync(p)).toBe(false);
  });

  it('builds a working controller when the switch is on (the default)', () => {
    const p = statePath();
    const controller = buildCooldownController({}, { now, statePath: p });
    expect(controller).toBeDefined();
    const entry = controller?.record('exa', new Error('out of credits'));
    expect(entry).not.toBeNull();
    expect(loadCooldownState(p).engineCooldowns.exa).toBeDefined();
    controller?.clear('exa');
    expect(loadCooldownState(p).engineCooldowns.exa).toBeUndefined();
  });
});

describe('the cache never breaks the run, and clear always reaches the disk', () => {
  it('clears an on-disk cooldown this snapshot never saw (stale-snapshot clear)', () => {
    const p = statePath();
    // Run A starts while the disk is empty.
    const stale = loadCooldownState(p);
    // Run B records exa meanwhile.
    recordQuotaCooldown(
      emptyCooldownState(),
      'exa',
      new Error('out of credits'),
      at('2026-08-07T00:00:00Z'),
      p,
    );
    expect(loadCooldownState(p).engineCooldowns.exa).toBeDefined();
    // A's exa call succeeded, so A clears it, despite never having seen it:
    // the engine that just answered has earned the clear.
    clearEngineCooldown(stale, 'exa', p);
    expect(loadCooldownState(p).engineCooldowns.exa).toBeUndefined();
  });

  it('keeps the cooldown in memory and reports, instead of throwing, when the state cannot be written', () => {
    const dir = tempDir('modsearch-badstate-');
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'a plain file');
    // The parent of the state path is a file, so every mkdir/write fails.
    const p = path.join(blocker, 'nested', 'state.json');
    const state = emptyCooldownState();
    const persistErrors: unknown[] = [];
    const entry = recordQuotaCooldown(
      state,
      'exa',
      new Error('out of credits'),
      at('2026-08-07T00:00:00Z'),
      p,
      (persistError) => persistErrors.push(persistError),
    );
    expect(entry).not.toBeNull();
    expect(state.engineCooldowns.exa).toBeDefined();
    expect(persistErrors).toHaveLength(1);
  });

  // POSIX-only: Windows access control is ACL-based, so chmod 0o500 does not
  // make the directory unwritable there and the write goes through.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'clear survives an unwritable state dir: memory cleared, miss reported, no throw',
    () => {
      const dir = tempDir('modsearch-rostate-');
      const p = path.join(dir, 'state.json');
      recordQuotaCooldown(
        emptyCooldownState(),
        'exa',
        new Error('out of credits'),
        at('2026-08-07T00:00:00Z'),
        p,
      );
      const state = loadCooldownState(p);
      fs.chmodSync(dir, 0o500);
      try {
        const persistErrors: unknown[] = [];
        expect(() =>
          clearEngineCooldown(state, 'exa', p, (persistError) => persistErrors.push(persistError)),
        ).not.toThrow();
        expect(state.engineCooldowns.exa).toBeUndefined();
        expect(persistErrors).toHaveLength(1);
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    },
  );

  it('state clear surfaces a write that failed instead of pretending success', () => {
    const p = statePath();
    const state = emptyCooldownState();
    const now = new Date('2026-08-06T00:00:00.000Z');
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p);
    fsMockState.failWrites = true;
    try {
      // The clear must reach the disk (or honestly fail): a silent fake
      // success would leave the engine cooling for nothing.
      expect(() => clearAllCooldowns(p)).toThrow(/EACCES/);
    } finally {
      fsMockState.failWrites = false;
    }
  });

  it('skips the write when nothing changed, so a quiet clear touches no file', () => {
    const p = statePath();
    clearEngineCooldown(emptyCooldownState(), 'exa', p);
    expect(fs.existsSync(p)).toBe(false);
  });
});

describe('a stated reset time is the cooldown', () => {
  // The vendor says when the spent credit comes back (Firecrawl answers with
  // `resets_at`). A cooldown that ends before that only buys another refused
  // request, so the stated time wins over the default window.
  it('holds the engine until the reset the vendor named', () => {
    const now = new Date('2026-11-22T16:03:59.000Z');
    const resetAt = Date.parse('2026-11-24T04:12:20.711Z');
    const error = new ApiKeyFailureError(
      'firecrawl is out of credits: insufficient credits.',
      'quota',
      resetAt,
    );
    const until = classifyQuota(error, now);
    expect(until?.toISOString()).toBe('2026-11-24T04:12:20.711Z');
  });

  it('keeps the default window when the vendor names no time', () => {
    const now = new Date('2026-11-22T16:03:59.000Z');
    const error = new ApiKeyFailureError(
      'firecrawl is out of credits: insufficient credits.',
      'quota',
    );
    const until = classifyQuota(error, now);
    expect(until?.getTime()).toBe(now.getTime() + 45 * 60_000);
  });

  it('ignores a reset time in the past', () => {
    const now = new Date('2026-11-22T16:03:59.000Z');
    const error = new ApiKeyFailureError(
      'firecrawl is out of credits: insufficient credits.',
      'quota',
      Date.parse('2026-11-20T04:12:20.711Z'),
    );
    const until = classifyQuota(error, now);
    expect(until?.getTime()).toBe(now.getTime() + 45 * 60_000);
  });
});
