# Seeds, not the source of truth

Packs live in Postgres (`pack_versions`, `packs`), published from the Packs screen or
`POST /api/packs/:id`, and reach calls once their eval passes. These files are only:

- **version 1** of the clinic and claims packs, written by the API into a database that has none
  (`Packs.seed()` in `apps/api/src/packs.ts`); a database that already has the pack ignores them;
- a worker's **fallback** when the API has never answered (`builtIn()`, `packages/packs/src/index.ts`);
- the guard rules for clinic versions published before packs carried a guard (`guard.ts`).

Editing a file here changes nothing in a running desk. To change a pack, publish a new version.
