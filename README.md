# Voice AI call desk + live interpreter

AI handles inbound and outbound calls, a person can take over in the browser, and an interpreter
translates between the two. LiveKit Agents for Node.js, Fastify, Postgres. Demo data is synthetic;
this is not a certified medical interpreter.

```
pnpm install
pnpm db:up && pnpm sfu:up     # Postgres, Redis and a local LiveKit server, in Docker
pnpm typecheck && pnpm test   # tests need Postgres
pnpm sip:setup                # trunks and dispatch rule, safe to re-run
```

Run the desk (four terminals):

```
pnpm api                      # control plane and reconciler on :8787
pnpm intake                   # answers calls (supervised: restarted if it can no longer launch jobs)
pnpm interpreter              # sent by the API when an operator claims (supervised)
pnpm web                      # operator screen on http://127.0.0.1:5173
```

Call the number, or `tsx --env-file=.env spikes/fakeCaller.ts` for a caller without a phone.
`tsx --env-file=.env spikes/desk.ts` runs the whole flow end to end, including killing the interpreter
(start the interpreter with `INTERPRETER_TEST=tone-steady` for it).

See `docs/decisions.md` for the reasoning and what is still unproven.
