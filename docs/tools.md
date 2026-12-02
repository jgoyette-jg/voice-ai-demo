# Tool registry

Designed on Day 3 for the intake; since decision 14 the tools themselves are pack data (see "Extending it"). What the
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
effect never runs. Two refusals that a prompt alone did not hold (decision 16):
- `request_person` on an outbound call, before the patient has spoken twice after the opening. The
  refusal says what to do instead: say why the clinic called and let them answer. Hiding the tool was
  tried first and was worse: the model promised a nurse and hung up.
- When `request_person` fails (nobody can take the call), the error tells the model to offer the
  callback, not to have the caller ring back later.

## Phases keep context small

Each agent phase (greeting, intake, waiting for a person, callback) gets only the tools it can use,
through `updateTools()`. Fewer tools means a shorter prompt, faster first tokens, and fewer wrong picks.
The model benchmark (`eval/models/tools.ts`) runs five tools at once; production phases offer three:
`intake` request_person, schedule_callback, end_call; `waiting` add_details, schedule_callback,
end_call. What code can decide is not a tool: the call's language is settled in code before each
reply from what speech-to-text heard (`apps/intake/src/language.ts`), where a `set_language` tool
cost every phase a slot and a Spanish caller's first reply a wait for the model to call it.

## Extending it

Tools are declared in the call's pack (versioned data in Postgres, schema in `packages/packs/src/schema.ts`; decision 14): name, description, JSON Schema
parameters, phases, effect, timeout, enabled, and a handler. Published in the Packs screen, a change
reaches the next call without a deploy; a call keeps the version it started with. A handler is one of:
- **Built-in**, by name (`request_person`, `add_details`, `schedule_callback`, `end_call`, and
  `set_language` for pack versions from before 2026-12-02): its behavior is code (`apps/intake/src/tools.ts`), its wording and schema are the pack's,
  and the pack is checked against each built-in's contract when published.
- **Webhook**: a POST to an allowlisted host (`WEBHOOK_ALLOWED_HOSTS`, checked at publish and again by
  the worker), signed with HMAC (`sha256=` over `<timestamp>.<body>`) or a bearer token, using a secret
  named in the pack and stored encrypted (decision 15). Redirects are refused and replies are capped at
  16 KB. A pack naming a secret that does not exist is refused.

Validation at publish: a description, a schema, at least one phase and an effect for every tool, no two
sharing a name.

## Testing

- Each tool: unit tests of its precondition and effect.
- The registry: hook order, a refused precondition never reaching `execute`, a duplicate `write`
  applied once, a timeout turned into a `ToolError`.
- The model: `eval/models/tools.ts` as a regression check whenever a tool description or the
  instructions change, since wording decides which tool the model picks.

## Pack-specific details in the brief

A pack may name brief fields (`brief.fields`: key, label, description, required). They join
`request_person`'s arguments as an optional `details` object, each described in the pack's words, so
the claims pack's intake is asked for a policy number and the clinic's is not. The handler keeps only
the fields the pack named, labels them as the pack did at that moment, and turns a required field the
caller never gave into an open question: a missing detail never blocks the handoff. On an older pack
version that still has `set_language`, a call for a language the pack does not serve fails with a reason
the model can say (decision 19).

