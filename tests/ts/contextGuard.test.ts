import assert from 'node:assert/strict';
import test from 'node:test';

import {
  boundedConversationHistory,
  ContextBudgetError,
  ContextGuard,
  CONTEXT_LIMITS,
  truncateToolOutput,
} from '../../backend/contextGuard';

test('conversation history is reduced to the latest bounded snapshot', () => {
  const history = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `turn-${index}`,
  }));
  const bounded = boundedConversationHistory(JSON.stringify(history));
  assert.equal(bounded?.length, CONTEXT_LIMITS.maxConversationMessages);
  assert.equal(bounded?.[0].content, 'turn-12');
  assert.equal(bounded?.at(-1)?.content, 'turn-19');
});

test('invalid JSON falls back to a single-turn prompt, but oversized raw prompts fail closed', () => {
  assert.equal(boundedConversationHistory('plain text'), null);
  assert.throws(
    () => boundedConversationHistory('x'.repeat(CONTEXT_LIMITS.maxRawPromptChars + 1)),
    ContextBudgetError,
  );
});

test('context and tool-schema budgets reject before a request can be sent', () => {
  const guard = new ContextGuard();
  assert.throws(
    () => guard.checkAndRecord([{ role: 'user', content: 'x'.repeat(CONTEXT_LIMITS.maxInputTokens * 4 + 1) }]),
    /CONTEXT_BLOAT/,
  );
  assert.throws(
    () => guard.checkAndRecord([], { schema: 'x'.repeat(CONTEXT_LIMITS.maxToolSchemaChars + 1) }),
    /TOOL_SCHEMA_BUDGET_EXCEEDED/,
  );
});

test('provider-generation steps have a hard ceiling', () => {
  const guard = new ContextGuard();
  for (let step = 0; step < CONTEXT_LIMITS.maxSteps; step += 1) {
    guard.checkAndRecord([{ role: 'user', content: 'ok' }]);
  }
  assert.throws(() => guard.checkAndRecord([{ role: 'user', content: 'again' }]), /max_steps/);
});

test('tool output truncation preserves both the leading context and tail diagnostics', () => {
  const output = `ERROR_CODE=E42\n${'x'.repeat(4_000)}\nlast traceback line`;
  const bounded = truncateToolOutput(output);
  assert.ok(bounded.length <= CONTEXT_LIMITS.maxToolOutputChars);
  assert.ok(bounded.startsWith('ERROR_CODE=E42'));
  assert.ok(bounded.endsWith('last traceback line'));
  assert.ok(bounded.includes(`TRUNCATED: ${output.length} chars total`));
});
