import { readFile } from 'node:fs/promises';
import process from 'node:process';

const files = new Map();
for (const path of [
  'backend/contextGuard.ts',
  'backend/gemini.ts',
  'backend/lmStudio.ts',
  'backend/oneProvider.ts',
  'src/components/NeuralKonsole.tsx',
]) {
  files.set(path, await readFile(path, 'utf8'));
}

const failures = [];
const requireText = (path, pattern, explanation) => {
  if (!pattern.test(files.get(path))) failures.push(`${path}: ${explanation}`);
};

requireText('backend/contextGuard.ts', /maxInputTokens:\s*12_000/, 'missing hard input-token budget');
requireText('backend/contextGuard.ts', /maxToolOutputChars:\s*1_500/, 'missing tool-output cap');
requireText('backend/contextGuard.ts', /maxSteps:\s*12/, 'missing model-step ceiling');
requireText('backend/contextGuard.ts', /maxToolSchemaChars:\s*6_000/, 'missing tool-schema cap');
requireText('backend/contextGuard.ts', /maxConversationMessages:\s*8/, 'conversation snapshot is not bounded');

for (const path of ['backend/gemini.ts', 'backend/lmStudio.ts', 'backend/oneProvider.ts']) {
  requireText(path, /new ContextGuard\(\)|guard\.checkAndRecord\(/, 'provider call has no preflight context guard');
  requireText(path, /boundedConversationHistory\(/, 'provider does not reduce serialized history to a rolling snapshot');
}

requireText('backend/gemini.ts', /truncateToolOutput\(rawResult\)/, 'raw tool result reaches the next model step without truncation');
requireText('backend/gemini.ts', /pollBudget\.used\s*>=\s*CONTEXT_LIMITS\.maxPollsPerInteraction/, 'provider polling loop has no hard ceiling');
requireText('backend/gemini.ts', /guard\.preflight\(/, 'tool execution does not preflight its bounded follow-up call');
requireText('backend/gemini.ts', /guard\.checkAndRecord\(/, 'tool-call model requests are not budgeted');
requireText('backend/gemini.ts', /while\s*\(interaction\.status === 'completed' && this\.hasFunctionCall\(interaction\)\)/, 'agent tool loop is missing its explicit bounded loop guard');
if (/prompt\.previousInteractionId|previousInteractionId\s*\?/.test(files.get('backend/gemini.ts'))) {
  failures.push('backend/gemini.ts: persistent provider-side interaction chaining reintroduces append-only context');
}
requireText('src/components/NeuralKonsole.tsx', /slice\(-MAX_CONTEXT_MESSAGES\)/, 'UI submits an unbounded conversation transcript');
requireText('src/components/NeuralKonsole.tsx', /MAX_VISIBLE_MESSAGES\s*=\s*100/, 'browser transcript state is not a bounded ring window');
requireText('src/components/NeuralKonsole.tsx', /slice\(-MAX_VISIBLE_MESSAGES\)/, 'browser transcript appends without a storage ceiling');
if (/previousInteractionId:\s*interactionId/.test(files.get('src/components/NeuralKonsole.tsx'))) {
  failures.push('src/components/NeuralKonsole.tsx: sends a persistent interaction chain ID');
}

// Catch the most dangerous direct path: tool results being inserted into message
// history without going through the output truncation helper.
for (const [path, text] of files) {
  if (/messages\.(?:push|append)\([^\n]*(?:rawResult|rawToolOutput|toolOutput)\b/.test(text)) {
    failures.push(`${path}: raw tool output appears to be appended directly to model messages`);
  }
}

if (failures.length) {
  console.error('Context-budget audit failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log('Context-budget audit passed (rolling history, payload/schema caps, bounded tool/poll loops).');
}
