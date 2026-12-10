/** Parse the API-key setting shared by file and environment configuration. */
export function splitApiKeys(value: string | undefined | null): string[] {
  if (typeof value !== 'string') {
    return [];
  }
  // No supported engine issues a key with whitespace inside it, so a space, a
  // tab or a line break separates two keys as well as a comma does. Keys pasted
  // one per line, or copied side by side with a space between, used to arrive
  // here as one malformed key.
  return value.split(/[,\s]+/).filter((key) => key.length > 0);
}

/** An authentication, rate-limit, or quota failure tied to the selected key. */
export class ApiKeyFailureError extends Error {
  /**
   * Which kind of failure it was, where the caller knows: 'auth' is a key the
   * vendor refused, 'quota' is a key that ran out of credit, 'rate' is a
   * request that was refused for being too many. The kinds differ in what
   * helps next: a spent credit can be answered from another pool, a refused
   * key cannot.
   */
  readonly kind?: 'auth' | 'quota' | 'rate';

  /**
   * When the spent credit comes back, as an epoch timestamp. The vendor says
   * so (Firecrawl answers with `resets_at`), and a cooldown that ends before
   * that only buys another refused request.
   */
  readonly resetAt?: number;

  constructor(message: string, kind?: 'auth' | 'quota' | 'rate', resetAt?: number) {
    super(message);
    this.name = 'ApiKeyFailureError';
    this.kind = kind;
    this.resetAt = resetAt;
  }
}

export function isApiKeyFailure(error: unknown): error is ApiKeyFailureError {
  return error instanceof ApiKeyFailureError;
}

const QUOTA_FAILURE_PATTERNS = [
  /\bquota\b/i,
  /\bpayment required\b/i,
  /\b(?:out of|insufficient|not enough)\s+(?:account\s+)?(?:balance|credits?)\b/i,
  /\b(?:balance|credits?)\s+(?:is\s+)?(?:insufficient|exhausted|depleted|empty|too low|used up)\b/i,
  /\b(?:credit|usage)\s+(?:limit|cap)\s+(?:reached|exceeded)\b/i,
  // Zhipu answers in Chinese: an empty balance ("余额不足或无可用资源包") and
  // a plan whose usage cap is reached ("已达到 7 天使用上限"). Only Zhipu's
  // wording is listed — MiniMax's plan-cap message ("用量上限") stays a
  // transient rate limit for that engine.
  /余额不足|无可用资源包|欠费/,
  /(?:额度|配额)(?:已)?(?:不足|用完|用尽|耗尽)/,
];

// A usage cap the message says was reached. Chinese, and Zhipu's shape.
const CAP_REACHED = /(?:达到|超过|超出)[^。；;\n]{0,24}使用上限/;

// Words that announce a cap the account has NOT reached yet. They are looked
// for anywhere in the clause before the verb: a lookbehind only sees the
// characters next to the verb, so a list of adverbs there let "预计明日达到
// 使用上限" through, while "将要达到" had "要" next to the verb and needed a
// rule of its own. A time phrase AFTER the verb ("…使用上限，明日 18:00 后
// 可继续使用") says when a reached cap lifts, and is not a warning.
const CAP_APPROACHING =
  /(?:即将|将要|快要|快到|接近|马上|可能|就要|或将|预计|明日|将会|很快|不久|尚未|未|将)[^。；;\n]{0,12}(?:达到|超过|超出)/;

/** Whether a message says a usage cap was reached, not merely approached. */
export function isReachedUsageCap(message: string): boolean {
  return CAP_REACHED.test(message) && !CAP_APPROACHING.test(message);
}

/** Whether foreign response text specifically describes an exhausted quota. */
export function isQuotaFailureMessage(message: string): boolean {
  return QUOTA_FAILURE_PATTERNS.some((pattern) => pattern.test(message)) || isReachedUsageCap(message);
}
