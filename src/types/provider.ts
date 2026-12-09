/**
 * Provider-neutral contract between the orchestration engine and the model
 * vendors. Nothing in this file may reference an SDK type — the adapters in
 * `src/providers` translate to and from these shapes.
 */

export const PROVIDER_IDS = ['openai', 'anthropic', 'google', 'deepseek'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** A provider choice as the user expresses it on a task. */
export const PROVIDER_SELECTIONS = ['openai', 'anthropic', 'google', 'deepseek', 'both'] as const;
export type ProviderSelection = (typeof PROVIDER_SELECTIONS)[number];

export interface ModelDescriptor {
  readonly id: string;
  readonly provider: ProviderId;
  readonly displayName: string;
  /** Hard cap the adapter will enforce on max_output_tokens. */
  readonly maxOutputTokens: number;
}

export type TurnRole = 'user' | 'assistant';

/** An image the owner attached to a user turn (Ops Chat). Raster types only — never SVG. */
export interface TurnImage {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  readonly dataBase64: string;
}

/** A PDF document the owner attached to a user turn (Ops Chat). Sent natively to adapters that support PDFs (Anthropic). */
export interface TurnDocument {
  readonly filename?: string;
  readonly mediaType: 'application/pdf';
  readonly dataBase64: string;
}

export interface Turn {
  readonly role: TurnRole;
  readonly content: string;
  /** Optional images for a USER turn. Only adapters that support image input map them (Anthropic);
   *  `content` stays the authoritative text, so run hashing and text-only adapters are unaffected. */
  readonly images?: readonly TurnImage[];
  /** Optional PDF documents for a USER turn. Mapped by adapters that support native PDF input (Anthropic). */
  readonly documents?: readonly TurnDocument[];
}

export interface AgentRequest {
  readonly model: string;
  readonly system: string;
  readonly turns: readonly Turn[];
  readonly temperature: number;
  readonly maxOutputTokens: number;
  /** Per-call wall clock budget, ms. The adapter must enforce it. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Tool loop only: let the model search the web (provider-side), at most `maxUses` searches per turn. */
  readonly webSearch?: { readonly maxUses: number };
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Integer USD micros. 1_000_000 micros = $1.00. Never a float. */
export interface Money {
  readonly usdMicros: bigint;
}

export interface AgentResponse {
  readonly provider: ProviderId;
  readonly model: string;
  readonly text: string;
  readonly usage: TokenUsage;
  /** Vendor's own stop reason, normalized to lowercase, for the audit record. */
  readonly stopReason: string;
  readonly latencyMs: number;
}

export type AgentEvent =
  | { readonly kind: 'delta'; readonly text: string }
  | { readonly kind: 'done'; readonly response: AgentResponse };

/**
 * A tool the model may call during a tool-use conversation. Provider-neutral:
 * `inputSchema` is a JSON Schema object the adapter translates to the vendor's
 * tool format. (Used by Ops Chat v2; not part of the run engine.)
 */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/** Executes one tool call and returns its result as a string (JSON or text). */
export type ToolRunner = (call: { readonly name: string; readonly input: unknown }) => Promise<string>;

/** Events emitted by a tool-use conversation loop (AIProvider.streamWithTools). */
export type ToolLoopEvent =
  | { readonly kind: 'delta'; readonly text: string }
  | { readonly kind: 'tool_start'; readonly name: string }
  | { readonly kind: 'tool_end'; readonly name: string; readonly ok: boolean }
  | {
      readonly kind: 'done';
      readonly usage: TokenUsage;
      readonly stopReason: string;
      /** A call hit its output limit before it finished, even after the one retry with more room. */
      readonly cutOff?: boolean;
      /** A call hit its output limit before saying anything and was retried once with more room. */
      readonly roomRetried?: boolean;
      /** Web searches the provider ran during the turn. */
      readonly webSearches?: number;
    };

export const PROVIDER_ERROR_KINDS = [
  'rate_limited',
  'timeout',
  'invalid_request',
  'auth',
  'overloaded',
  'unknown',
] as const;
export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set([
  'rate_limited',
  'overloaded',
  'timeout',
]);

/**
 * Hub P1d — whether a provider error PROVES the request was not remotely executed.
 *   * `not_executed` — the request was rejected BEFORE the model ran (auth/validation/rate rejection). No
 *     model execution, no charge; it is a KNOWN failure that may follow fail-safe/bounded-retry policy.
 *   * `unknown` — the remote outcome is AMBIGUOUS: the request may have been received, processed, and
 *     charged (timeout after transmission, transport/connection loss, a generic 5xx that could post-date
 *     execution, a truncated/partial response, or any error we cannot reason about). Fail closed.
 */
export type RemoteOutcome = 'not_executed' | 'unknown';

/**
 * Machine-enforced provider capability for authoritative non-execution proof.
 * A status/error mapping alone is never a guarantee. Production adapters must
 * declare `unsupported` until the provider contract documents that the listed
 * errors prove the request was rejected before any remote execution or charge.
 */
export type AuthoritativeNotExecutedGuarantee =
  | { readonly support: 'unsupported' }
  | {
      readonly support: 'error_kinds';
      readonly errorKinds: ReadonlySet<ProviderErrorKind>;
      /** Stable provider-contract reference; never inferred from response text. */
      readonly basis: string;
    };

/** Complete execution assessment vocabulary used at the reliability boundary. */
export type RemoteExecutionAssessment =
  | { readonly status: 'executed' }
  | { readonly status: 'not_executed'; readonly basis: string }
  | {
      readonly status: 'unknown';
      readonly reason: 'ambiguous_outcome' | 'unsupported_non_execution_proof' | 'provider_mismatch';
    };

/**
 * Kinds that PROVE non-execution (rejected before the model ran). Everything else — timeout, overloaded (a
 * generic 5xx is lumped here and may post-date execution), unknown — defaults to `unknown` (fail closed).
 * An adapter that KNOWS a specific error is a clean pre-processing rejection (e.g. Anthropic 529) passes
 * `remoteOutcome: 'not_executed'` explicitly.
 */
const NOT_EXECUTED_KINDS: ReadonlySet<ProviderErrorKind> = new Set([
  'auth',
  'rate_limited',
  'invalid_request',
]);

/**
 * The single error type the engine sees from any provider. Adapters map SDK
 * errors onto this taxonomy so retry policy is vendor-agnostic.
 */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly provider: ProviderId;
  readonly retryable: boolean;
  /** Hub P1d — whether the request is PROVABLY not remotely executed. Ambiguous outcomes ('unknown') must
   *  never be silently retried or reported as a clean zero-charge failure. Defaults fail-closed to 'unknown'
   *  unless the kind proves non-execution or the adapter overrides. */
  readonly remoteOutcome: RemoteOutcome;

  constructor(provider: ProviderId, kind: ProviderErrorKind, message: string, remoteOutcome?: RemoteOutcome) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.kind = kind;
    this.retryable = RETRYABLE.has(kind);
    this.remoteOutcome = remoteOutcome ?? (NOT_EXECUTED_KINDS.has(kind) ? 'not_executed' : 'unknown');
  }
}

/**
 * Convert an adapter's claimed outcome into the only assessment the retry and
 * reconciliation layers may trust. Unsupported, mismatched, malformed, timeout,
 * transport, cancellation, partial, and generic server-failure claims all fail
 * closed to `unknown`.
 */
export function assessProviderErrorOutcome(provider: AIProvider, error: ProviderError): RemoteExecutionAssessment {
  if (error.provider !== provider.id) return { status: 'unknown', reason: 'provider_mismatch' };
  if (error.remoteOutcome !== 'not_executed') return { status: 'unknown', reason: 'ambiguous_outcome' };
  const guarantee = provider.authoritativeNotExecuted;
  if (guarantee.support !== 'error_kinds' || !guarantee.errorKinds.has(error.kind)) {
    return { status: 'unknown', reason: 'unsupported_non_execution_proof' };
  }
  return { status: 'not_executed', basis: guarantee.basis };
}

export interface AIProvider {
  readonly id: ProviderId;
  readonly authoritativeNotExecuted: AuthoritativeNotExecutedGuarantee;
  execute(request: AgentRequest): Promise<AgentResponse>;
  stream?(request: AgentRequest): AsyncIterable<AgentEvent>;
  /**
   * Multi-turn tool-use loop: the model may call the supplied `tools`; `runTool`
   * executes each call and its string result is fed back until the model returns
   * a final text answer. Yields text deltas plus tool-activity events. Bounded by
   * `maxIterations`. Optional capability (Anthropic implements it) — callers must
   * feature-detect. Used by Ops Chat v2; the run engine does not use it.
   */
  streamWithTools?(
    request: AgentRequest,
    tools: readonly ToolSpec[],
    runTool: ToolRunner,
    maxIterations?: number,
  ): AsyncIterable<ToolLoopEvent>;
  estimateCost?(model: string, usage: TokenUsage): Money;
  listModels(): readonly ModelDescriptor[];
}
