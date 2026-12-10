import { describe, expect, it } from 'vitest';
import { isQuotaFailureMessage, splitApiKeys } from './apiKeys.ts';

describe('splitApiKeys', () => {
  it('trims comma-separated keys, preserves order, and drops empty items', () => {
    expect(splitApiKeys(' first-key , , second-key,,third-key ')).toEqual([
      'first-key',
      'second-key',
      'third-key',
    ]);
    expect(splitApiKeys(', ,')).toEqual([]);
    expect(splitApiKeys(undefined)).toEqual([]);
  });

  // No supported engine issues a key with whitespace in it, so whitespace
  // separates as well as a comma does. Keys pasted one per line, or copied
  // side by side with a space between, used to arrive as one malformed key.
  it('splits on spaces, tabs, and line breaks as well as commas', () => {
    expect(splitApiKeys('first-key second-key')).toEqual(['first-key', 'second-key']);
    expect(splitApiKeys('first-key\nsecond-key\n\nthird-key')).toEqual([
      'first-key',
      'second-key',
      'third-key',
    ]);
    expect(splitApiKeys('first-key,\nsecond-key \t third-key')).toEqual([
      'first-key',
      'second-key',
      'third-key',
    ]);
    expect(splitApiKeys(' \t\n')).toEqual([]);
  });
});

describe('isQuotaFailureMessage', () => {
  it('reads the English quota wording', () => {
    expect(isQuotaFailureMessage('You have exceeded your credits limit.')).toBe(false);
    expect(isQuotaFailureMessage('insufficient balance')).toBe(true);
    expect(isQuotaFailureMessage('quota exceeded')).toBe(true);
  });

  // Zhipu answers in Chinese: the balance API says the account is empty, the
  // plan MCP says the plan's usage cap is reached. Neither was read as a
  // spent quota, so a spent key was neither cooled nor rotated past.
  it('reads the Chinese wording Zhipu answers with', () => {
    expect(isQuotaFailureMessage('余额不足或无可用资源包,请充值。')).toBe(true);
    expect(
      isQuotaFailureMessage('已达到 7 天使用上限，2026-12-10 18:17:32 后可继续使用。如需超限额按量付费使用，可联系管理员开启超额按量付费。'),
    ).toBe(true);
    expect(isQuotaFailureMessage('账户已欠费，请充值后重试。')).toBe(true);
  });

  // A cap the account merely has, not one it has reached, is a rate limit:
  // cooling a key for 45 minutes over "try again in a minute" would be wrong.
  it('does not read a usage cap that was not reached as a spent quota', () => {
    expect(isQuotaFailureMessage('该接口每日使用上限为 100 次，请稍后再试。')).toBe(false);
    // A warning about a cap the account is only approaching is not a refusal.
    for (const warning of [
      '即将达到使用上限，请合理安排用量。',
      // A lookbehind sees only the characters next to the verb: "将要达到"
      // has "要" there, so it needs an entry of its own next to "将".
      '将要达到使用上限。',
      '将要超过使用上限。',
      '您的用量快要达到使用上限。',
      '预计将超过使用上限。',
      '用量将超过使用上限。',
      '可能达到使用上限。',
      '眼看就要超过使用上限。',
      '或将超过使用上限。',
      // An adverb list next to the verb could not see these: the warning sits
      // a whole time phrase away, or is a plain negation.
      '预计明日达到使用上限。',
      '尚未达到使用上限。',
      '未达到使用上限。',
      // Still more ways to say "not yet".
      '不出意外明天就会达到使用上限。',
      '预料将达到使用上限。',
      '届时将超过使用上限。',
    ]) {
      expect(isQuotaFailureMessage(warning), warning).toBe(false);
    }
    for (const reached of [
      '已达到 7 天使用上限',
      '超出今日使用上限，请明日再试。',
      '已经超过使用上限',
      // A time phrase after the verb says when the cap lifts, not that it is
      // still ahead.
      '已达到 5 小时使用上限，2026-12-09 19:43:22 后可继续使用。',
      // A reached cap whose clause happens to hold a word from the warning
      // list before the "已": read by a window before the verb, each of these
      // was taken for a warning and the spent key stayed first in line
      // (found by an adversarial review of the first cut, 2026-12-10).
      '未充值账户已达到 7 天使用上限',
      '将按量计费，已超出使用上限',
      '接近上限后已达到使用上限',
      '账户未实名认证，已达到 7 天使用上限',
    ]) {
      expect(isQuotaFailureMessage(reached), reached).toBe(true);
    }
  });

  // MiniMax's plan-cap wording is deliberately left alone: that engine treats
  // it as a transient rate limit with one short retry, and this change must
  // not turn it into an hour-long cooldown.
  it('does not read the MiniMax plan-cap wording as a spent quota', () => {
    expect(
      isQuotaFailureMessage('已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)'),
    ).toBe(false);
  });
});
