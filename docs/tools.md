# Tool registry

Design for Day 3; the intake is its first user, outbound calls and other agents follow. What the
agents SDK provides (agents-js 1.10.1, read 2026-11-26), and what this adds:

| Need | SDK | Registry adds |
|---|---|---|
| Typed tool with schema | `llm.tool({ name, description, parameters: zod, execute })` | One definition shape for every tool, with metadata below |
| Error the model sees as a failure | `llm.ToolError` | Every failure becomes one, with an actionable message |
| Only some tools at a time | `agent.updateTools()` | Tools declare their phases; the registry builds each phase's set |
| Hook after tools run | `function_tools_executed` session event | Hooks before and after each call, per tool and registry-wide |
| Hook before a tool runs | none | Precondition and policy hooks wrapped around `execute` |

## A tool

```ts
defineTool({
  name: 'request_person',
  description: 'Hand the call to a staff member when the caller asks for a person or needs clinical advice.',
  parameters: z.object({ reason: z.string(), language: z.enum(['en', 'es']), facts: z.array(z.string()) }),
  phases: ['intake'],                 // which agent phases may offer it
  effect: 'write',                    // read | write | handoff: decides which hooks apply
  timeoutMs: 3000,
  precondition: (call) => call.state === 'ai_active' ? undefined : 'already offered to a person',
  execute: async (args, ctx) => ({ offered: true, waitSeconds: 60 }),   // facts, not sentences
})
```

## A call through the registry

1. **Schema** (the SDK validates arguments against zod).
2. **Precondition**, from our own state, never from the model: is this allowed in the call's state?
3. **Policy hooks**, registry-wide: for example, an outbound dial only to allowlisted numbers, or no
   health details in a voicemail.
4. **Duplicate guard** for `write` tools: an idempotency key from the arguments and call id, so a
   repeated tool call does not repeat the effect.
5. **Execute**, with a timeout and an abort signal tied to the call.
6. **After hooks**: an audit event in `call_events` (tool, arguments with health details redacted,
   outcome), a trace span (Day 4), timing.
7. **Errors** become `ToolError("… could not be done: <reason>")`, so the model is told plainly that
   nothing happened. It must never say something succeeded unless a tool said so.

A refused precondition or policy is returned to the model as a failure with the reason; the tool's
effect never runs.

## Phases keep context small

Each agent phase (greeting, intake, waiting for a person, callback) gets only the tools it can use,
through `updateTools()`. Fewer tools means a shorter prompt, faster first tokens, and fewer wrong picks.
The model benchmark (`eval/models/tools.ts`) runs five tools at once; production phases should offer
two or three.

## Extending it

A new tool is one module that calls `defineTool` and is listed in the registry. A deployment enables a
subset by name (for example, a clinic without scheduling leaves `lookup_appointment` out). The registry
checks at startup that every tool has a description, a schema, at least one phase, and an effect, and
that no two share a name.

## Testing

- Each tool: unit tests of its precondition and effect.
- The registry: hook order, a refused precondition never reaching `execute`, a duplicate `write`
  applied once, a timeout turned into a `ToolError`.
- The model: `eval/models/tools.ts` as a regression check whenever a tool description or the
  instructions change, since wording decides which tool the model picks.
