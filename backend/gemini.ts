import { GoogleGenAI } from '@google/genai';
import { NeuralCoreAdapter, WrappedPrompt, NeuralCoreResponse } from '../src/types';
import { boundedConversationHistory, ContextBudgetError, ContextGuard, CONTEXT_LIMITS, truncateToolOutput } from './contextGuard';
import { KrakenOrderExecutor } from './kraken';
import { resolveBearerToken } from './connect';

const AGENT = 'antigravity-preview-05-2026';
const MAX_COMMAND_CHARS = 1_000;
const MAX_MODEL_OUTPUT_CHARS = 12_000;
const POLL_INTERVAL_MS = 2_000;

const TOOL_DECLARATIONS = [{
  functionDeclarations: [{
    name: 'execute_kraken_command',
    description: 'Execute a raw command against the kraken CLI. You can use any subcommand of kraken-cli.',
    parameters: {
      type: 'OBJECT',
      properties: {
        command_args: {
          type: 'STRING',
          description: 'The arguments to pass to kraken CLI, e.g. "status" or "ticker XXBTZUSD"',
        },
      },
      required: ['command_args'],
    },
  }],
}];

export class GeminiCoreAdapter implements NeuralCoreAdapter {
  private ai: GoogleGenAI | null = null;
  private apiKey: string | undefined;
  private kraken: KrakenOrderExecutor;

  constructor() {
    this.kraken = new KrakenOrderExecutor();
  }

  private async client(): Promise<GoogleGenAI> {
    const apiKey = await resolveBearerToken({
      connectorUid: process.env.CONNECT_GEMINI,
      fallback: process.env.GEMINI_API_KEY,
    });
    if (!this.ai || this.apiKey !== apiKey) {
      this.apiKey = apiKey;
      this.ai = new GoogleGenAI({ apiKey });
    }
    return this.ai;
  }

  async execute(prompt: WrappedPrompt): Promise<NeuralCoreResponse> {
    const start = Date.now();
    try {
      const ai = await this.client();
      const guard = new ContextGuard();
      const finalMessage = conversationSnapshot(prompt.userPrompt);
      const initialMessages = [
        { role: 'system', content: prompt.systemPrompt || '' },
        { role: 'user', content: finalMessage },
      ];

      // Enforce context and schema budgets before the first provider call.
      const initialBudget = guard.checkAndRecord(initialMessages, TOOL_DECLARATIONS);
      let contextChars = initialBudget.payloadChars;
      const pollBudget = { used: 0 };
      const initialInteractionOptions: any = {
        agent: AGENT,
        environment: 'remote',
        background: true,
        input: finalMessage,
        config: {
          systemInstruction: prompt.systemPrompt,
          tools: TOOL_DECLARATIONS,
        },
      };
      let interaction: any = await ai.interactions.create(initialInteractionOptions);

      interaction = await this.pollToCompletion(ai, interaction, pollBudget);
      this.assertUsableInteraction(interaction);
      contextChars += collectModelOutput(interaction).length;

      // Each tool result creates a new model step in the provider-side interaction
      // chain. Keep this chain strictly bounded to prevent append-only context growth.
      while (interaction.status === 'completed' && this.hasFunctionCall(interaction)) {
        const toolCallStep: any = interaction.steps?.slice().reverse().find((step: any) => step.type === 'function_call');
        const calls = Array.isArray(toolCallStep?.content) ? toolCallStep.content : [];
        const call = calls.find((candidate: any) => candidate?.name === 'execute_kraken_command');
        if (!call) break;

        const args = call.args?.command_args;
        if (typeof args !== 'string' || args.length > MAX_COMMAND_CHARS) {
          throw new ContextBudgetError(`TOOL_ARGUMENT_INVALID: command_args must be a string of at most ${MAX_COMMAND_CHARS} characters`);
        }
        if (typeof call.id !== 'string' || call.id.length > 200) {
          throw new ContextBudgetError('TOOL_ARGUMENT_INVALID: function call id must be a string of at most 200 characters');
        }

        const budgetPlaceholder = [{
          functionResponse: {
            name: 'execute_kraken_command',
            response: String.fromCharCode(0).repeat(CONTEXT_LIMITS.maxToolOutputChars),
            id: call.id,
          },
        }];
        // Check the prospective follow-up before running a side-effect-capable tool.
        guard.preflight(budgetPlaceholder, TOOL_DECLARATIONS, contextChars);

        const rawResult = await this.kraken.executeCommand(args);
        const boundedResult = truncateToolOutput(rawResult);
        const followupInput = [{
          functionResponse: {
            name: 'execute_kraken_command',
            response: boundedResult,
            id: call.id,
          },
        }];
        const followupBudget = guard.checkAndRecord(
          followupInput,
          TOOL_DECLARATIONS,
          contextChars,
        );
        interaction = await ai.interactions.create({
          agent: AGENT,
          environment: 'remote',
          background: true,
          previous_interaction_id: interaction.id,
          input: followupInput as any,
        });
        interaction = await this.pollToCompletion(ai, interaction, pollBudget);
        this.assertUsableInteraction(interaction);
        contextChars = followupBudget.payloadChars + collectModelOutput(interaction).length;
      }

      const fullOutput = collectModelOutput(interaction);
      return {
        coreNodeId: 'antigravity-orchestrator',
        output: fullOutput ? truncateToolOutput(fullOutput, MAX_MODEL_OUTPUT_CHARS) : 'Directive executed successfully.',
        latencyMs: Date.now() - start,
        metadata: {
          model: AGENT,
          interactionId: interaction.id,
          is_complex: prompt.isComplex,
          context_steps: guard.steps,
        },
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        coreNodeId: 'antigravity-orchestrator',
        output: `Execution Error: ${message}`,
        latencyMs: Date.now() - start,
        metadata: {
          error: true,
          errorCode: error instanceof ContextBudgetError ? 'BUDGET_EXCEEDED' : undefined,
        },
      };
    }
  }

  private async pollToCompletion(ai: GoogleGenAI, initial: any, pollBudget: { used: number }): Promise<any> {
    let interaction = initial;
    while (interaction.status === 'in_progress') {
      if (pollBudget.used >= CONTEXT_LIMITS.maxPollsPerInteraction) {
        throw new ContextBudgetError(`POLL_BUDGET_EXCEEDED: max_polls=${CONTEXT_LIMITS.maxPollsPerInteraction}`);
      }
      pollBudget.used += 1;
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
      interaction = await ai.interactions.get(interaction.id);
    }
    return interaction;
  }

  private assertUsableInteraction(interaction: any): void {
    if (interaction.status === 'failed' || interaction.status === 'cancelled') {
      throw new Error(`Agent interaction ${interaction.status}`);
    }
    if (interaction.status !== 'completed') {
      throw new Error(`Unexpected agent interaction status: ${String(interaction.status)}`);
    }
  }

  private hasFunctionCall(interaction: any): boolean {
    if (!interaction.steps?.length) return false;
    const lastStep = interaction.steps[interaction.steps.length - 1];
    return lastStep?.type === 'function_call';
  }
}

function conversationSnapshot(userPrompt: string): string {
  const history = boundedConversationHistory(userPrompt);
  if (!history) return userPrompt;
  // Rebuild a bounded snapshot each request instead of chaining provider-side history IDs.
  return history
    .map(({ role, content }) => `${role.toUpperCase()}: ${content}`)
    .join('\n\n');
}

function collectModelOutput(interaction: any): string {
  if (!Array.isArray(interaction.steps)) return '';
  return interaction.steps
    .filter((step: any) => step?.type === 'model_output')
    .flatMap((step: any) => Array.isArray(step.content) ? step.content : [])
    .filter((content: any) => content?.type === 'text' && typeof content.text === 'string')
    .map((content: any) => content.text)
    .join('');
}
