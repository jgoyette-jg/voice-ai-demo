# Voice AI call desk + live interpreter

AI handles inbound and outbound calls, a person can take over in the browser, and an interpreter
translates between the two. LiveKit Agents for Node.js, Fastify, Postgres. Demo data is synthetic;
this is not a certified medical interpreter.

```
pnpm install
pnpm db:up && pnpm sfu:up     # Postgres and a local LiveKit server, in Docker
pnpm typecheck && pnpm test   # tests need Postgres
pnpm spike:rooms              # isolation proof, about 45 s
```

See `docs/decisions.md` for the reasoning and what is still unproven.
