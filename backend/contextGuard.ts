/** Hard runtime limits for model context and agent/tool-call cycles.
 * Token counts are deliberately estimates (serialized UTF-16 chars / 4); provider
 * usage remains the source of truth for billing. These checks fail closed before
 * sending an oversized payload rather than relying on prompt instructions.
 */
export const CONTEXT_LIMITS = Object.freeze({
  maxInputTokens: 12_000,
  maxToolOutputChars: 1_500,
  maxSteps: 12,
  maxToolSchemaChars: 6_000,
  maxPollsPerInteraction: 30,
  maxRawPromptChars: 48_000,
  maxConversationMessages: 8,
});

export class ContextBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextBudgetError';
  }
}

export class ContextGuard {
  private stepsUsed = 0;

  get steps(): number {
    return this.stepsUsed;
  }

  /** Check a prospective next model call without consuming its step. */
  preflight(messages: unknown, tools: unknown = [], inheritedContextChars = 0): { estimatedTokens: number; payloadChars: number } {
    if (this.stepsUsed >= CONTEXT_LIMITS.maxSteps) {
      throw new ContextBudgetError(`BUDGET_EXCEEDED: max_steps=${CONTEXT_LIMITS.maxSteps}`);
    }

    const messageJson = JSON.stringify(messages);
    const toolJson = JSON.stringify(tools);
    const payloadChars = messageJson.length + toolJson.length + inheritedContextChars;
    const schemaChars = toolJson.length;
    if (schemaChars > CONTEXT_LIMITS.maxToolSchemaChars) {
      throw new ContextBudgetError(
        `TOOL_SCHEMA_BUDGET_EXCEEDED: ${schemaChars} > ${CONTEXT_LIMITS.maxToolSchemaChars} characters`,
      );
    }

    const estimatedTokens = Math.ceil(payloadChars / 4);
    if (estimatedTokens > CONTEXT_LIMITS.maxInputTokens) {
      throw new ContextBudgetError(
        `CONTEXT_BLOAT: est_tokens=${estimatedTokens} > ${CONTEXT_LIMITS.maxInputTokens} (payload_chars=${payloadChars})`,
      );
    }
    return { estimatedTokens, payloadChars };
  }

  /** Call immediately before each provider model-generation request. */
  checkAndRecord(messages: unknown, tools: unknown = [], inheritedContextChars = 0): { estimatedTokens: number; payloadChars: number } {
    const budget = this.preflight(messages, tools, inheritedContextChars);
    this.stepsUsed += 1;
    return budget;
  }
}

export interface ContextMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Parse only a bounded rolling window; callers may then serialize a state snapshot. */
export function boundedConversationHistory(raw: string): ContextMessage[] | null {
  if (raw.length > CONTEXT_LIMITS.maxRawPromptChars) {
    throw new ContextBudgetError(
      `RAW_PROMPT_BUDGET_EXCEEDED: ${raw.length} > ${CONTEXT_LIMITS.maxRawPromptChars} characters`,
    );
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const history = parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .filter((item) => typeof item.content === 'string' && ['system', 'user', 'assistant'].includes(String(item.role)))
      .slice(-CONTEXT_LIMITS.maxConversationMessages)
      .map((item) => ({
        role: item.role as ContextMessage['role'],
        content: item.content as string,
      }));
    return history.length > 0 ? history : null;
  } catch (error) {
    if (error instanceof ContextBudgetError) throw error;
    return null;
  }
}

/** Keep both the beginning and the ending: error codes and final trace lines often matter. */
export function truncateToolOutput(rawValue: unknown, limit: number = CONTEXT_LIMITS.maxToolOutputChars): string {
  const raw = typeof rawValue === 'string' ? rawValue : (JSON.stringify(rawValue) ?? String(rawValue));
  if (raw.length <= limit) return raw;
  if (limit < 80) throw new RangeError('Tool output limit must be at least 80 characters.');

  const marker = `\n...[TRUNCATED: ${raw.length} chars total]...\n`;
  const remaining = Math.max(0, limit - marker.length);
  const headLength = Math.ceil(remaining * 0.65);
  const tailLength = remaining - headLength;
  return `${raw.slice(0, headLength)}${marker}${tailLength > 0 ? raw.slice(-tailLength) : ''}`;
}
