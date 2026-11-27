/**
 * Scores a stored diarization run by aligning the transcript's words to the script in order (word
 * times drift against the script's timeline, so bucketing by time misattributes words between lines).
 * Per line: how many of its words were heard, and which speaker labels they carried.
 *   tsx eval/interp/diarizeScore.ts [eval/results/diarize-*.json]
 */
import { readdirSync, readFileSync } from 'node:fs';

const file = process.argv[2] ?? `eval/results/${readdirSync('eval/results').filter((f) => f.startsWith('diarize-')).sort().at(-1)}`;
const { script, results } = JSON.parse(readFileSync(file, 'utf8')) as {
  script: Array<{ who: string; text: string }>;
  results: Record<string, Record<string, { finals: Array<{ words: Array<{ w: string; speaker: string | null }> }> }>>;
};
const norm = (w: string) => w.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9ñ]/g, '');
const tokens = script.flatMap((l, line) => l.text.split(/\s+/).map((w) => ({ w: norm(w), line })).filter((t) => t.w));

console.log(`scored from ${file}`);
for (const [condition, byListener] of Object.entries(results)) {
  console.log(`\n=== ${condition}`);
  for (const [listener, { finals }] of Object.entries(byListener)) {
    const heard = finals.flatMap((f) => f.words).map((w) => ({ w: norm(w.w), speaker: w.speaker ?? '-' })).filter((w) => w.w);
    const matched = script.map(() => ({ hits: 0, labels: new Map<string, number>() }));
    let i = 0;
    for (const h of heard) {
      const j = tokens.slice(i, i + 4).findIndex((t) => t.w === h.w);
      if (j < 0) continue;
      const t = tokens[i + j]!;
      matched[t.line]!.hits++;
      matched[t.line]!.labels.set(h.speaker, (matched[t.line]!.labels.get(h.speaker) ?? 0) + 1);
      i += j + 1;
    }
    // A line's speaker is its majority label. Separation works if the two people get different ones.
    const major = matched.map((m) => [...m.labels.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '?');
    const who = (name: string) => [...new Set(script.map((l, k) => (l.who === name ? major[k] : null)).filter(Boolean))];
    const separated = who('patient').length === 1 && who('daughter').length === 1 && who('patient')[0] !== who('daughter')[0];
    console.log(`-- ${listener}: speakers ${separated ? 'SEPARATED' : 'not separated'} (patient ${who('patient').join('/')}, family ${who('daughter').join('/')})`);
    for (const [k, l] of script.entries()) {
      const total = tokens.filter((t) => t.line === k).length;
      const labels = [...matched[k]!.labels.entries()].map(([s, n]) => `${s}:${n}`).join(' ');
      console.log(`   line ${k + 1} ${l.who.padEnd(8)} heard ${matched[k]!.hits}/${total} words  labels ${labels}`);
    }
  }
}
