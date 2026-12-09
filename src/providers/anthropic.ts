import Anthropic, { APIError } from '@anthropic-ai/sdk';
import {
  type AgentEvent,
  type AgentRequest,
  type AgentResponse,
  type AIProvider,
  type Money,
  type ModelDescriptor,
  ProviderError,
  type TokenUsage,
  type ToolSpec,
  type ToolRunner,
  type ToolLoopEvent,
  type Turn,
} from '@/types/provider';
import { costForUsage, modelsForProvider } from './pricing';

/** A Turn → Anthropic message. A USER turn with images becomes image blocks followed by its text;
 *  everything else stays plain string content (unchanged for every existing caller). */
export function toMessageParam(t: Turn): Anthropic.MessageParam {
  const hasImages = t.role === 'user' && !!t.images && t.images.length > 0;
  const hasDocs = t.role === 'user' && !!t.documents && t.documents.length > 0;
  if (!hasImages && !hasDocs) return { role: t.role, content: t.content };

  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const doc of t.documents ?? []) {
    blocks.push({
      type: 'document',
      source: { type: 'base64', media_type: doc.mediaType, data: doc.dataBase64 },
    });
  }
  for (const img of t.images ?? []) {
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType, data: img.dataBase64 },
    });
  }
  const fallback = hasDocs ? '(document attached)' : '(image attached)';
  blocks.push({ type: 'text', text: t.content.length > 0 ? t.content : fallback });
  return { role: 'user', content: blocks };
}

/** Parse a streamed tool-input JSON string; empty/partial → {} (never throws). */
function parseToolInput(json: string): unknown {
  const s = json.trim();
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

/** Output budget for the ONE tool-loop retry after a call hit its limit without saying anything: double, at least
 *  16,000, at most 32,000. */
export function toolLoopRetryOutputTokens(budget: number): number {
  return Math.min(32_000, Math.max(16_000, budget * 2));
}

/**
 * Anthropic adapter. Messages API.
 * The ONLY file that may import `@anthropic-ai/sdk`.
 */
export class AnthropicProvider implements AIProvider {
  readonly id = 'anthropic' as const;
  readonly authoritativeNotExecuted = { support: 'unsupported' } as const;
  private readonly client: Anthropic;
  /**
   * Models that rejected `temperature` as deprecated (Claude 5 family).
   * Learned adaptively: first request retries once without it, later requests
   * skip it up front. Process-lifetime cache only — cheap and self-healing.
   */
  private readonly noTemperatureModels = new Set<string>();
  /** Web search was refused by the account (turned off in the Anthropic Console) — stop offering it. Self-healing on restart. */
  private noWebSearch = false;

  constructor(apiKey: string) {
    // maxRetries: 0 — retry policy belongs to the engine, once, uniformly.
    this.client = new Anthropic({ apiKey, maxRetries: 0 });
  }

  async execute(request: AgentRequest): Promise<AgentResponse> {
    const startedAt = Date.now();
    try {
      const message = await this.createMessage(request);

      const text = message.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('');

      return {
        provider: 'anthropic',
        model: message.model,
        text,
        usage: {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
        },
        stopReason: (message.stop_reason ?? 'unknown').toLowerCase(),
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  private baseParams(request: AgentRequest, withTemperature: boolean) {
    return {
      model: request.model,
      system: request.system,
      messages: request.turns.map(toMessageParam),
      ...(withTemperature ? { temperature: request.temperature } : {}),
      max_tokens: request.maxOutputTokens,
    };
  }

  /** The account refused the web search tool (e.g. web search turned off for the organization). */
  private isWebSearchUnavailable(err: unknown): boolean {
    return err instanceof APIError && err.status === 400 && /web[_ ]search/i.test(err.message);
  }

  private isTemperatureDeprecated(err: unknown): boolean {
    return (
      err instanceof APIError && err.status === 400 && /temperature.*deprecated/i.test(err.message)
    );
  }

  /**
   * Sends the request, omitting `temperature` for models known to reject it.
   * On the first "temperature is deprecated" 400 for a model, records the
   * model and retries once without the parameter.
   */
  private async createMessage(request: AgentRequest): Promise<Anthropic.Message> {
    const send = (withTemperature: boolean) =>
      this.client.messages.create(
        { ...this.baseParams(request, withTemperature), stream: false },
        { timeout: request.timeoutMs, signal: request.signal },
      );

    if (this.noTemperatureModels.has(request.model)) {
      return send(false);
    }
    try {
      return await send(true);
    } catch (err) {
      if (this.isTemperatureDeprecated(err)) {
        this.noTemperatureModels.add(request.model);
        return send(false);
      }
      throw err;
    }
  }

  /**
   * Streaming variant: yields text deltas, then exactly one 'done' event whose
   * response matches what execute() would have returned. Usage comes from
   * message_start (input) and message_delta (output) events.
   */
  async *stream(request: AgentRequest): AsyncIterable<AgentEvent> {
    const startedAt = Date.now();
    try {
      const open = (withTemperature: boolean) =>
        this.client.messages.create(
          { ...this.baseParams(request, withTemperature), stream: true },
          { timeout: request.timeoutMs, signal: request.signal },
        );

      let stream: Awaited<ReturnType<typeof open>>;
      if (this.noTemperatureModels.has(request.model)) {
        stream = await open(false);
      } else {
        try {
          stream = await open(true);
        } catch (err) {
          if (this.isTemperatureDeprecated(err)) {
            this.noTemperatureModels.add(request.model);
            stream = await open(false);
          } else {
            throw err;
          }
        }
      }

      let text = '';
      let model = request.model;
      let inputTokens = 0;
      let outputTokens = 0;
      let stopReason = 'unknown';

      for await (const event of stream) {
        if (event.type === 'message_start') {
          model = event.message.model;
          inputTokens = event.message.usage.input_tokens;
        } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          text += event.delta.text;
          yield { kind: 'delta', text: event.delta.text };
        } else if (event.type === 'message_delta') {
          outputTokens = event.usage.output_tokens;
          if (event.delta.stop_reason) stopReason = event.delta.stop_reason.toLowerCase();
        }
      }

      yield {
        kind: 'done',
        response: {
          provider: 'anthropic',
          model,
          text,
          usage: { inputTokens, outputTokens },
          stopReason,
          latencyMs: Date.now() - startedAt,
        },
      };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  /**
   * Tool-use conversation loop (Ops Chat v2). The model may call the supplied
   * tools; `runTool` executes each and its string result is fed back until the
   * model returns a final text answer or `maxIterations` is reached. If tools ran
   * and the turn would otherwise end with no words (round cap, or an empty final
   * answer), one extra tools-disabled "wrap-up" call makes the model reply. All
   * Anthropic-specific message shapes (tool_use / tool_result blocks) stay
   * inside this file. Yields text deltas + tool-activity events, then one 'done'.
   */
  async *streamWithTools(
    request: AgentRequest,
    tools: readonly ToolSpec[],
    runTool: ToolRunner,
    maxIterations = 6,
  ): AsyncIterable<ToolLoopEvent> {
    try {
      const anthropicTools: Anthropic.Tool[] = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      }));
      const messages: Anthropic.MessageParam[] = request.turns.map(toMessageParam);
      // Web research (owner-approved 2026-10-23): Anthropic's server-side web search, capped per turn. Results are
      // untrusted page text the model reads — nothing is acted on without a confirm card. If the account has web
      // search turned off the API refuses the request; then the turn (and later ones) run without it.
      let webSearches = 0;
      const toolsFor = (): Anthropic.ToolUnion[] =>
        request.webSearch && !this.noWebSearch
          ? [
              ...anthropicTools,
              { type: 'web_search_20250305', name: 'web_search', max_uses: request.webSearch.maxUses } as Anthropic.WebSearchTool20250305,
            ]
          : anthropicTools;

      let inputTokens = 0;
      let outputTokens = 0;
      let stopReason = 'unknown';
      // A turn must never end on a tool result with nothing said after it (the owner sees the
      // conversation just stop). After tools have run, if the model hits the round cap or answers
      // with no text, make ONE more call with tools disabled and a nudge, so it replies in words.
      let usedTools = false;
      let wrapUp = false;
      // Output room (Hub prod 2026-10-23): the model thinks before it answers and thinking counts against max_tokens,
      // so a big turn could stop at the limit having said nothing — or mid tool call (a cut-off tool call is never
      // run). A call that hits the limit BEFORE any words reached the owner is retried ONCE with more room (nothing
      // was shown, so nothing is duplicated); a call cut off after words were shown, or cut off again, ends the turn
      // flagged `cutOff` so the caller can say so honestly.
      let budget = request.maxOutputTokens;
      let roomRetried = false;
      let cutOff = false;
      const nudge = (why: string) => {
        const last = messages[messages.length - 1];
        const text = `[${why}] Reply to the owner now in plain words, without calling any tools: say what you did, what was refused or failed and why (from the tool results above), and what you need from them next. Do not claim anything was created or sent unless a tool result says so.`;
        if (last && last.role === 'user' && Array.isArray(last.content)) last.content.push({ type: 'text', text });
        else messages.push({ role: 'user', content: text });
      };

      for (let iter = 0; iter <= maxIterations; iter++) {
        if (iter === maxIterations && !wrapUp) {
          // Round cap reached right after a tool round: wrap up instead of ending silently.
          // (If an empty-answer wrap-up is already pending, this iteration IS that call.)
          if (!usedTools) break;
          wrapUp = true;
          nudge('Tool-round limit reached');
        }
        const open = (withTemperature: boolean) =>
          this.client.messages.create(
            {
              model: request.model,
              system: request.system,
              messages,
              max_tokens: budget,
              tools: toolsFor(),
              ...(wrapUp ? { tool_choice: { type: 'none' as const } } : {}),
              ...(withTemperature ? { temperature: request.temperature } : {}),
              stream: true,
            },
            { timeout: request.timeoutMs, signal: request.signal },
          );

        const openAdaptive = async (): Promise<Awaited<ReturnType<typeof open>>> => {
          if (this.noTemperatureModels.has(request.model)) return open(false);
          try {
            return await open(true);
          } catch (err) {
            if (this.isTemperatureDeprecated(err)) {
              this.noTemperatureModels.add(request.model);
              return open(false);
            }
            throw err;
          }
        };
        let stream: Awaited<ReturnType<typeof open>>;
        try {
          stream = await openAdaptive();
        } catch (err) {
          if (request.webSearch && !this.noWebSearch && this.isWebSearchUnavailable(err)) {
            this.noWebSearch = true;
            stream = await openAdaptive();
          } else {
            throw err;
          }
        }

        // Accumulate assistant content blocks (by stream index) for this turn.
        type Block =
          | { type: 'text'; text: string }
          | { type: 'tool_use'; id: string; name: string; json: string }
          | { type: 'server_tool_use'; id: string; name: string; json: string }
          | { type: 'server_result'; block: Anthropic.ContentBlockParam };
        const blocks: Block[] = [];
        let curStop = 'unknown';

        for await (const event of stream) {
          if (event.type === 'message_start') {
            inputTokens += event.message.usage.input_tokens;
          } else if (event.type === 'content_block_start') {
            const cb = event.content_block;
            if (cb.type === 'text') blocks[event.index] = { type: 'text', text: '' };
            else if (cb.type === 'tool_use')
              blocks[event.index] = { type: 'tool_use', id: cb.id, name: cb.name, json: '' };
            else if (cb.type === 'server_tool_use') {
              blocks[event.index] = { type: 'server_tool_use', id: cb.id, name: cb.name, json: '' };
              yield { kind: 'tool_start', name: cb.name };
            } else if (cb.type === 'web_search_tool_result') {
              // Arrives complete; kept verbatim so a later round can send it back as the API requires.
              blocks[event.index] = { type: 'server_result', block: cb as unknown as Anthropic.ContentBlockParam };
              yield { kind: 'tool_end', name: 'web_search', ok: Array.isArray(cb.content) };
            }
          } else if (event.type === 'content_block_delta') {
            const b = blocks[event.index];
            if (event.delta.type === 'text_delta' && b?.type === 'text') {
              b.text += event.delta.text;
              yield { kind: 'delta', text: event.delta.text };
            } else if (event.delta.type === 'input_json_delta' && (b?.type === 'tool_use' || b?.type === 'server_tool_use')) {
              b.json += event.delta.partial_json;
            }
          } else if (event.type === 'message_delta') {
            outputTokens += event.usage.output_tokens;
            webSearches += (event.usage as { server_tool_use?: { web_search_requests?: number } | null }).server_tool_use?.web_search_requests ?? 0;
            if (event.delta.stop_reason) curStop = event.delta.stop_reason.toLowerCase();
          }
        }
        stopReason = curStop;

        const present = blocks.filter((b): b is Block => Boolean(b));
        const toParam = (b: Block): Anthropic.ContentBlockParam =>
          b.type === 'text'
            ? { type: 'text', text: b.text }
            : b.type === 'tool_use'
              ? { type: 'tool_use', id: b.id, name: b.name, input: parseToolInput(b.json) }
              : b.type === 'server_tool_use'
                ? ({ type: 'server_tool_use', id: b.id, name: b.name, input: parseToolInput(b.json) } as Anthropic.ContentBlockParam)
                : b.block;
        // A long server-side search turn can pause: send its content back as-is and let the model continue.
        if (curStop === 'pause_turn') {
          messages.push({ role: 'assistant', content: present.map(toParam) });
          continue;
        }
        if (curStop === 'max_tokens') {
          const spoke = present.some((b) => b.type === 'text' && b.text.trim().length > 0);
          if (!spoke && !roomRetried) {
            roomRetried = true;
            budget = toolLoopRetryOutputTokens(budget);
            iter -= 1; // the same round again, with more room — not an extra tool round
            continue;
          }
          cutOff = true;
          break;
        }
        const toolUses = present.filter(
          (b): b is { type: 'tool_use'; id: string; name: string; json: string } => b.type === 'tool_use',
        );

        // Final answer produced (no tool calls) — stop. But an EMPTY answer right after tools ran
        // is not an answer: ask once more (tools off) so the owner gets a reply.
        if (curStop !== 'tool_use' || toolUses.length === 0) {
          const said = present.some((b) => b.type === 'text' && b.text.trim().length > 0);
          if (!said && usedTools && !wrapUp) {
            wrapUp = true;
            nudge('Your last reply was empty');
            continue;
          }
          break;
        }
        // Tools are disabled on the wrap-up call; never run another round after it.
        if (wrapUp) break;
        usedTools = true;

        // Record the assistant's turn (text + tool_use), then run each tool and
        // feed the results back as a user turn.
        const assistantContent: Anthropic.ContentBlockParam[] = present.map(toParam);
        messages.push({ role: 'assistant', content: assistantContent });

        const toolResults: Anthropic.ContentBlockParam[] = [];
        for (const tu of toolUses) {
          yield { kind: 'tool_start', name: tu.name };
          let ok = true;
          let result: string;
          try {
            result = await runTool({ name: tu.name, input: parseToolInput(tu.json) });
          } catch (e) {
            ok = false;
            result = `ERROR: ${e instanceof Error ? e.message : 'tool failed'}`;
          }
          yield { kind: 'tool_end', name: tu.name, ok };
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: result,
            ...(ok ? {} : { is_error: true }),
          });
        }
        messages.push({ role: 'user', content: toolResults });
      }

      yield { kind: 'done', usage: { inputTokens, outputTokens }, stopReason, cutOff, roomRetried, webSearches };
    } catch (err) {
      throw this.mapError(err);
    }
  }

  estimateCost(model: string, usage: TokenUsage): Money {
    return costForUsage('anthropic', model, usage);
  }

  listModels(): readonly ModelDescriptor[] {
    return modelsForProvider('anthropic').map((m) => ({
      id: m.id,
      provider: 'anthropic',
      displayName: m.displayName,
      maxOutputTokens: m.maxOutputTokens,
    }));
  }

  /** Map SDK errors to the shared taxonomy. Never leak header contents. */
  private mapError(err: unknown): ProviderError {
    if (err instanceof ProviderError) return err;
    if (err instanceof APIError) {
      const status = err.status;
      if (status === 401 || status === 403) {
        return new ProviderError('anthropic', 'auth', 'Anthropic rejected the API key.');
      }
      if (status === 429) {
        return new ProviderError('anthropic', 'rate_limited', 'Anthropic rate limit hit.');
      }
      if (status === 529) {
        // 529 overloaded is a temporary-overload signal, but Anthropic does NOT guarantee the request was
        // rejected before the model ran — so it stays AMBIGUOUS (remoteOutcome defaults to 'unknown'): never
        // auto-retried, the run fails closed to reconciliation. Same treatment as a generic 5xx below.
        return new ProviderError('anthropic', 'overloaded', 'Anthropic is overloaded.');
      }
      if (status === 400 || status === 404 || status === 422) {
        // Anthropic reports an empty credit balance as a 400. Same treatment
        // as OpenAI's insufficient_quota: non-retryable, say what to do.
        if (/credit balance/i.test(err.message)) {
          return new ProviderError(
            'anthropic',
            'auth',
            'Anthropic account has no API credits. Add credits under console.anthropic.com Billing.',
          );
        }
        return new ProviderError(
          'anthropic',
          'invalid_request',
          `Anthropic invalid request: ${err.message}`,
        );
      }
      if (status != null && status >= 500) {
        return new ProviderError('anthropic', 'overloaded', `Anthropic server error (${status}).`);
      }
      return new ProviderError('anthropic', 'unknown', `Anthropic error: ${err.message}`);
    }
    if (err instanceof Error && (err.name === 'AbortError' || /timed? ?out/i.test(err.message))) {
      return new ProviderError('anthropic', 'timeout', 'Anthropic call timed out.');
    }
    return new ProviderError(
      'anthropic',
      'unknown',
      err instanceof Error ? err.message : 'Unknown Anthropic failure.',
    );
  }
}
