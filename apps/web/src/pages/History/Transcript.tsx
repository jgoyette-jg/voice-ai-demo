/**
 * Transcript tab: what was said on the interpreted part of the call, one row per sentence. A sentence
 * is every kept line sharing a caption id (`${attempt}:${n}`): what was heard, what was spoken in the
 * other language, and any guard note (held back, or spoken but flagged).
 */
import { ApiMissingState, Badge, EmptyState, ErrorState, LoadingState, Mono } from '../../components/index.ts';
import type { ApiResult } from '../../lib/api.ts';
import { languageLabel } from '../../lib/derive.ts';
import { timeOfDay } from '../../lib/format.ts';
import type { TranscriptLine } from '../../lib/types.ts';
import { NO_TRANSCRIPT } from './words.ts';

interface Sentence {
  id: string;
  attempt: string;
  speaker: TranscriptLine['speaker'];
  voice: number | null;
  at: string;
  heard?: TranscriptLine;
  spoken?: TranscriptLine;
  blocked: string[];
  flags: string[];
}

/** Groups lines by caption id, in the order each sentence was first heard. */
export function sentencesOf(lines: TranscriptLine[]): Sentence[] {
  const byId = new Map<string, Sentence>();
  for (const l of lines) {
    let s = byId.get(l.captionId);
    if (!s) {
      s = { id: l.captionId, attempt: l.captionId.split(':')[0] ?? '', speaker: l.speaker, voice: l.voice, at: l.recordedAt, blocked: [], flags: [] };
      byId.set(l.captionId, s);
    }
    if (l.kind === 'source') s.heard = l;
    else if (l.kind === 'translation') s.spoken = l;
    else if (l.kind === 'blocked') s.blocked.push(l.text);
    else s.flags.push(l.text);
    s.voice ??= l.voice;
  }
  return [...byId.values()];
}

export function TranscriptTable({ result, loading, onRetry }: { result: ApiResult<TranscriptLine[]> | null; loading: boolean; onRetry: () => void }) {
  if (!result) return loading ? <LoadingState rows={5} label="Loading the transcript" /> : null;
  if (!result.ok) {
    if (result.missing) return <ApiMissingState route="GET /api/calls/:id/transcript" what="Transcripts are not available on this API yet." />;
    return <ErrorState title="Could not load the transcript." reason={result.error} onRetry={onRetry} />;
  }
  const sentences = sentencesOf(result.data);
  if (!sentences.length)
    return (
      <EmptyState icon="history" title={NO_TRANSCRIPT}>
        Lines are kept from the moment the interpreter joins. Calls before this was added have none.
      </EmptyState>
    );
  const attempts = new Set(sentences.map((s) => s.attempt));
  const held = sentences.filter((s) => s.blocked.length).length;
  return (
    <div className="hx-stack">
      <p className="hx-note muted">
        {sentences.length} {sentences.length === 1 ? 'sentence' : 'sentences'}
        {held ? `, ${held} held back by the guard` : ''}
        {attempts.size > 1 ? `, across ${attempts.size} interpreters` : ''}.
      </p>
      <div className="table-wrap">
        <table className="table" aria-label="Transcript">
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Who</th>
              <th scope="col">Heard</th>
              <th scope="col">Spoken in translation</th>
            </tr>
          </thead>
          <tbody>
            {sentences.map((s) => (
              <tr key={s.id}>
                <td className="mono">{timeOfDay(s.at, { seconds: true })}</td>
                <td>
                  {s.speaker === 'caller' ? 'Caller' : 'Operator'}
                  {s.voice && s.voice > 1 ? <span className="muted"> · voice {s.voice}</span> : null}
                  {attempts.size > 1 && (
                    <div className="muted hx-small">
                      interpreter <Mono>{s.attempt}</Mono>
                    </div>
                  )}
                </td>
                <td lang={s.heard?.language}>
                  {s.heard ? s.heard.text : <span className="muted">Not kept</span>}
                  {s.heard && <div className="muted hx-small">{languageLabel(s.heard.language)}</div>}
                </td>
                <td lang={s.spoken?.language}>
                  {s.spoken ? s.spoken.text : !s.blocked.length && <span className="muted">Nothing spoken</span>}
                  {s.spoken && <div className="muted hx-small">{languageLabel(s.spoken.language)}</div>}
                  {s.blocked.map((b, i) => (
                    <div key={`b${i}`}>
                      <Badge tone="blocked" icon="gateBlocked">
                        {b}
                      </Badge>
                    </div>
                  ))}
                  {s.flags.map((f, i) => (
                    <div key={`f${i}`}>
                      <Badge tone="check" outline>
                        Check: {f}
                      </Badge>
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
