import type { GenerationFailureCategory } from '../core/types';

/**
 * Classifying provider failures.
 *
 * The platform must never respond to an LLM failure by quietly generating
 * scenarios some other way — a QA engineer reading "85 of 91 specifications
 * were model-authored" has to be able to trust it. That makes the failure
 * itself a first-class result, and a failure is only actionable if it says
 * which kind it is: an expired key needs a configuration change, a 429 needs
 * patience, and an exhausted daily quota needs tomorrow.
 *
 * Getting the category wrong is worse than not categorising at all, because it
 * sends someone to fix the wrong thing. Where the provider's message does not
 * clearly indicate a cause, this reports UNKNOWN_PROVIDER_ERROR rather than
 * guessing at the most likely one.
 */

export interface FailureClassification {
  category: GenerationFailureCategory;
  /** Whether retrying the same request could plausibly succeed. */
  retryable: boolean;
  /**
   * True when the cause is configuration or entitlement, so retrying cannot
   * help however long the caller waits. These must not be retried in a loop.
   */
  permanent: boolean;
  /** What QA should do about it. Never speculative about the cause. */
  guidance: string;
}

/**
 * Strip anything credential-shaped out of a provider message.
 *
 * Provider errors routinely echo the request, and the request carries an API
 * key. These messages reach the UI and the run reports, so redaction happens
 * here rather than at each display site — one missed site leaks the key.
 */
export function redactProviderMessage(message: string): string {
  return (
    message
      // Common vendor key shapes.
      .replace(/\b(sk|rk|gsk|xai|pk)-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
      .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, '[redacted-key]')
      // Bearer tokens and explicit key fields in echoed JSON or query strings.
      .replace(/\b[Bb]earer\s+[A-Za-z0-9._-]{8,}/g, 'Bearer [redacted]')
      .replace(/(["']?(?:api[-_]?key|access[-_]?token|authorization)["']?\s*[:=]\s*["']?)[^"'&,\s}]{8,}/gi, '$1[redacted]')
      .replace(/([?&](?:key|api_key|access_token)=)[^&\s]+/gi, '$1[redacted]')
      // Any remaining long opaque token.
      .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
      .slice(0, 600)
  );
}

interface Rule {
  category: GenerationFailureCategory;
  test: RegExp;
  retryable: boolean;
  permanent: boolean;
  guidance: string;
}

/**
 * Order matters. The specific causes are tested before the generic ones,
 * because provider messages frequently contain several signals at once — a
 * quota rejection is also an HTTP 429, and reporting it as a rate limit would
 * send someone to wait sixty seconds for something that resets tomorrow.
 */
const RULES: Rule[] = [
  {
    category: 'INVALID_API_KEY',
    test: /api[- ]?key not valid|invalid[_ -]?api[_ -]?key|incorrect api key|api key expired|no api key|API_KEY_INVALID/i,
    retryable: false,
    permanent: true,
    guidance:
      'The configured API key was rejected. Check the key in your .env file, confirm it belongs to the selected provider, and run `doctor` to verify it is being picked up.',
  },
  {
    category: 'AUTHENTICATION_FAILED',
    test: /\b401\b|unauthorized|unauthenticated|permission denied|forbidden|\b403\b|PERMISSION_DENIED/i,
    retryable: false,
    permanent: true,
    guidance:
      'The provider refused the request as unauthenticated or unauthorised. Confirm the key has access to this model and that any required billing or project setup is complete.',
  },
  {
    category: 'QUOTA_EXHAUSTED',
    test: /quota|billing|insufficient[_ ]?quota|credit|free tier|per day|daily limit|RESOURCE_EXHAUSTED/i,
    retryable: false,
    permanent: false,
    guidance:
      'The account quota for this model is exhausted. Daily quotas reset on the provider\'s schedule; until then, either select a different model or provider, or generate deterministically.',
  },
  {
    category: 'RATE_LIMIT_EXCEEDED',
    test: /\b429\b|rate.?limit|too many requests|requests per minute|tokens per minute/i,
    retryable: true,
    permanent: false,
    guidance:
      'The provider is rate limiting this run. Retrying after a pause usually succeeds; a model with a higher per-minute allowance avoids it entirely.',
  },
  {
    category: 'MODEL_UNAVAILABLE',
    // "model <name> not found" and "model not found" both occur in the wild,
    // so the model word and the not-found phrase are matched independently
    // rather than as one literal.
    test: /model\b[^.]{0,60}\b(?:not found|does not exist|is not available|unsupported|decommissioned|deprecated)|\b404\b|NOT_FOUND|not supported for this model/i,
    retryable: false,
    permanent: true,
    guidance:
      'The selected model is not available to this account. Choose another model for this provider — retrying will not help, and the platform will not substitute one for you.',
  },
  {
    category: 'NETWORK_TIMEOUT',
    test: /timeout|timed out|etimedout|abort|deadline exceeded/i,
    retryable: true,
    permanent: false,
    guidance:
      'The request did not complete within the configured timeout. Retry, or raise `llm.requestTimeoutMs` if the model is simply slow for packets this size.',
  },
  {
    category: 'PROVIDER_UNAVAILABLE',
    test: /\b50[0234]\b|overloaded|unavailable|high demand|service is currently|temporarily/i,
    retryable: true,
    permanent: false,
    guidance: 'The provider reported a temporary outage or capacity problem. Retry shortly.',
  },
  {
    category: 'NETWORK_ERROR',
    test: /econnreset|econnrefused|enotfound|socket|network|dns|tls|certificate|fetch failed/i,
    retryable: true,
    permanent: false,
    guidance:
      'The request did not reach the provider. Check connectivity and any proxy or firewall between this machine and the provider.',
  },
];

/**
 * Map a thrown provider error onto an actionable category.
 *
 * `hint` lets a caller name a cause the message cannot reveal — budget
 * ceilings are enforced inside this process, so no provider message mentions
 * them.
 */
export function classifyLlmFailure(
  error: unknown,
  hint?: Extract<
    GenerationFailureCategory,
    'TOKEN_BUDGET_EXHAUSTED' | 'COST_BUDGET_EXHAUSTED' | 'SCHEMA_VALIDATION_FAILED' | 'RETRY_LIMIT_EXCEEDED'
  >,
): FailureClassification {
  if (hint) return forHint(hint);

  const name = (error as Error)?.name ?? '';
  const message = (error as Error)?.message ?? String(error ?? '');

  // The client surfaces an already-classified category for failures it knows
  // retrying cannot fix.
  const category = (error as { category?: GenerationFailureCategory })?.category;
  if (name === 'LlmProviderError' && category) {
    const rule = RULES.find((r) => r.category === category);
    return {
      category,
      retryable: rule?.retryable ?? false,
      permanent: rule?.permanent ?? true,
      guidance: rule?.guidance ?? 'The provider rejected this request on grounds that retrying will not change.',
    };
  }

  // A schema error is where every exhausted retry loop ends up, including ones
  // that ended in a rejected key or a dead socket. Treating the error's *name*
  // as the cause reports those as "the model did not follow the output
  // contract", which sends someone to change models when the real fix is an
  // API key. So the underlying detail is examined first, and
  // SCHEMA_VALIDATION_FAILED is the conclusion only when nothing else fits.
  const underlying = (error as { underlying?: string })?.underlying;
  const searchable = underlying ?? message;

  // A JSON parse failure is a different problem from a well-formed response
  // that failed validation: the first is a malformed reply, the second is a
  // reply that disagrees with the contract.
  if (/unexpected token|not valid json|json parse|(?:no|parseable) json object/i.test(searchable)) {
    return {
      category: 'INVALID_JSON_RESPONSE',
      retryable: true,
      permanent: false,
      guidance:
        'The model returned something that is not JSON. This is usually transient; if it persists the model is a poor fit for structured output and another should be selected.',
    };
  }

  for (const rule of RULES) {
    if (rule.test.test(searchable)) {
      return {
        category: rule.category,
        retryable: rule.retryable,
        permanent: rule.permanent,
        guidance: rule.guidance,
      };
    }
  }

  // Nothing matched, and the error came from the structured-output loop: the
  // response really was unusable.
  if (name === 'LlmSchemaError') return forHint('SCHEMA_VALIDATION_FAILED');

  // A truncation is not retryable in the usual sense: the same request will be
  // cut at the same place until a limit moves, so retrying only spends quota
  // to reproduce it. The guidance names the setting rather than the symptom.
  if (name === 'LlmTruncationError') {
    const clippedEvidence = /evidence was cut/i.test(message);
    return {
      category: clippedEvidence ? 'EVIDENCE_TRUNCATED' : 'RESPONSE_TRUNCATED',
      retryable: false,
      permanent: false,
      guidance: clippedEvidence
        ? 'The server read only part of the evidence that was sent, so anything it produced would be based on ' +
          'an incomplete picture. Increase the context window the server allows — on Ollama that is num_ctx, ' +
          'which defaults to 4,096 tokens no matter how large a context the model itself supports.'
        : 'The model stopped at its answer limit rather than finishing, so the result is incomplete. Raise ' +
          'llm.maxOutputTokens, or pick a model that does not spend part of its answer budget reasoning first.',
    };
  }

  return {
    category: 'UNKNOWN_PROVIDER_ERROR',
    retryable: true,
    permanent: false,
    guidance:
      'The provider reported an error the platform does not recognise. The provider message is shown verbatim (with credentials removed) because guessing at a cause would send you to fix the wrong thing.',
  };
}

function forHint(
  hint: Extract<
    GenerationFailureCategory,
    'TOKEN_BUDGET_EXHAUSTED' | 'COST_BUDGET_EXHAUSTED' | 'SCHEMA_VALIDATION_FAILED' | 'RETRY_LIMIT_EXCEEDED'
  >,
): FailureClassification {
  switch (hint) {
    case 'TOKEN_BUDGET_EXHAUSTED':
      return {
        category: 'TOKEN_BUDGET_EXHAUSTED',
        retryable: false,
        permanent: false,
        guidance:
          'This run reached its configured token ceiling (`llm.maxTotalTokens`). Raise the ceiling and re-run, or generate the remaining features deterministically.',
      };
    case 'COST_BUDGET_EXHAUSTED':
      return {
        category: 'COST_BUDGET_EXHAUSTED',
        retryable: false,
        permanent: false,
        guidance:
          'This run reached its configured spend ceiling (`--max-cost`). Raise the ceiling and re-run, or generate the remaining features deterministically.',
      };
    case 'SCHEMA_VALIDATION_FAILED':
      return {
        category: 'SCHEMA_VALIDATION_FAILED',
        retryable: true,
        permanent: false,
        guidance:
          'The model\'s response did not match the required structure, and the bounded repair attempts did not recover it. Retrying may succeed; a model that follows structured-output instructions more reliably will succeed more often.',
      };
    case 'RETRY_LIMIT_EXCEEDED':
      return {
        category: 'RETRY_LIMIT_EXCEEDED',
        retryable: false,
        permanent: false,
        guidance:
          'Every permitted attempt failed. Inspect the underlying provider error recorded against the final attempt before retrying.',
      };
  }
}

/** One-line summary for logs and list views. */
export function describeFailure(category: GenerationFailureCategory): string {
  return FAILURE_TITLES[category];
}

const FAILURE_TITLES: Record<GenerationFailureCategory, string> = {
  RATE_LIMIT_EXCEEDED: 'Rate limited by provider',
  QUOTA_EXHAUSTED: 'Account quota exhausted',
  INVALID_API_KEY: 'API key rejected',
  AUTHENTICATION_FAILED: 'Authentication failed',
  MODEL_UNAVAILABLE: 'Model unavailable',
  NETWORK_TIMEOUT: 'Request timed out',
  NETWORK_ERROR: 'Network error',
  PROVIDER_UNAVAILABLE: 'Provider temporarily unavailable',
  INVALID_JSON_RESPONSE: 'Response was not valid JSON',
  SCHEMA_VALIDATION_FAILED: 'Response did not match the required structure',
  RETRY_LIMIT_EXCEEDED: 'All retry attempts exhausted',
  TOKEN_BUDGET_EXHAUSTED: 'Run token budget exhausted',
  COST_BUDGET_EXHAUSTED: 'Run cost budget exhausted',
  // Written for whoever reads the report, who may be a QA or a client rather
  // than the person who configured the run: what happened, in their terms.
  RESPONSE_TRUNCATED: 'The answer was cut off before it finished',
  EVIDENCE_TRUNCATED: 'Evidence was cut before the model could read it',
  UNKNOWN_PROVIDER_ERROR: 'Unrecognised provider error',
};
