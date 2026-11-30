/**
 * One-off: publish a new version of each built-in pack on the running desk whose live glossary is
 * still an any-language list, giving every term its built-in per-language forms (docs/evals.md: the
 * MQM judge found "el metformin" passing the guard). Everything else in the live version is kept,
 * with the fields added since filled in as the editor would. Validation is the API's, as for any
 * publish.
 *   tsx --env-file=.env scripts/packGlossaryByLanguage.ts
 */
import { signInAs } from '../eval/sim/session.ts';
import { BUILT_IN, type Pack, withCurrentFields } from '../packages/packs/src/index.ts';

const api = process.env.API_URL ?? 'http://127.0.0.1:8787';
// Each pack is its org's: published by that org's admin (docs/decisions.md, 21).
const ADMIN: Record<string, string> = { clinic: 'riverside-admin', claims: 'bayview-admin' };
for (const [id, builtIn] of Object.entries(BUILT_IN)) {
  await signInAs(ADMIN[id] ?? 'riverside-admin');
  const live = (await (await fetch(`${api}/api/packs/${id}`)).json()) as Pack;
  const anyLanguage = Object.values(live.body.glossary).some((e) => Array.isArray(e));
  if (!anyLanguage) {
    console.log(`${id}@${live.version}: forms already per language`);
    continue;
  }
  const body = withCurrentFields(live.body);
  // Terms the built-in pack knows get its per-language forms; any other term keeps every form in every language.
  for (const term of Object.keys(body.glossary)) {
    const known = builtIn.glossary[term];
    if (known && !Array.isArray(known)) body.glossary[term] = known;
  }
  const res = await fetch(`${api}/api/packs/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body, baseVersion: live.version, note: 'glossary forms per language (eval found "el metformin")' }),
  });
  console.log(`${id}@${live.version}: ${res.status} ${await res.text()}`);
}
