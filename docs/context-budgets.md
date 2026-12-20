# Context and agent-loop budgets

All provider adapters run a preflight guard before sending model-generation requests (`backend/contextGuard.ts`). Limits are deliberately fail-closed:

| Budget | Limit |
| --- | ---: |
| Estimated request context | 12,000 tokens (`serialized chars / 4`, approximate) |
| Serialized tool declarations | 6,000 characters |
| Tool result passed back to a model | 1,500 characters, retaining head and tail |
| Model-generation steps per execution | 12 |
| Provider polling requests per execution | 30 |
| Raw serialized prompt accepted for history parsing | 48,000 characters |
| Conversation snapshot | Latest 8 messages |
| Browser transcript retained in memory | Latest 100 messages |

The Gemini adapter does not reuse the prior interaction ID across separate user turns. It reconstructs each request from the latest bounded conversation snapshot instead. Tool follow-ups within one request may use provider interaction IDs, but are bounded by the same step, context, tool-output, and polling budgets.

Oversized context, schemas, tool arguments, or loops stop with a budget error before another model-generation request. Limits are configuration constants, not prompt instructions. Character-based token estimation is approximate; provider-reported usage remains authoritative. The audit and unit tests run with:

```sh
npm run audit:context
npm run test:context
```
