/**
 * Transcript tab: what was said on the call. First the conversation with the AI intake, one row per
 * turn (caption ids `intake:${job}:${n}`). Then the interpreted part, one row per sentence: every kept
 * line sharing a caption id (`${attempt}:${n}`), so what was heard, what was spoken in the other
 * language, and any guard note (held back, or spoken but flagged).
 */
import { useState } from 'react';
import { ApiMissingState, Badge, Button, ConfirmDialog, EmptyState, ErrorState, LoadingState, Mono } from '../../components/index.ts';
import { type ApiResult, deleteCallTranscript, getTranscriptAccess } from '../../lib/api.ts';
import { languageLabel } from '../../lib/derive.ts';
import { timeOfDay } from '../../lib/format.ts';
import type { TranscriptAccess, TranscriptLine } from '../../lib/types.ts';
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

const isIntake = (l: TranscriptLine) => l.captionId.startsWith('intake:');

/** The conversation with the AI intake, in order: one turn per line. */
export function intakeTurnsOf(lines: TranscriptLine[]): TranscriptLine[] {
  return lines.filter(isIntake);
}

/** Groups the interpreted lines by caption id, in the order each sentence was first heard. */
export function sentencesOf(lines: TranscriptLine[]): Sentence[] {
  const byId = new Map<string, Sentence>();
  for (const l of lines) {
    if (isIntake(l)) continue;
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
  const turns = intakeTurnsOf(result.data);
  if (!sentences.length && !turns.length)
    return (
      <EmptyState icon="history" title={NO_TRANSCRIPT}>
        Lines are kept from the moment the AI answers. Calls before this was added have none, and none is
        kept once the org's retention period has passed.
      </EmptyState>
    );
  const attempts = new Set(sentences.map((s) => s.attempt));
  const held = sentences.filter((s) => s.blocked.length).length;
  return (
    <div className="hx-stack">
      {turns.length > 0 && <IntakeTurns turns={turns} />}
      {sentences.length > 0 && <h3 className="hx-small">Interpreted</h3>}
      {sentences.length > 0 && <p className="hx-note muted">
        {sentences.length} {sentences.length === 1 ? 'sentence' : 'sentences'}
        {held ? `, ${held} held back by the guard` : ''}
        {attempts.size > 1 ? `, across ${attempts.size} interpreters` : ''}.
      </p>}
      {sentences.length > 0 && <div className="table-wrap">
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
      </div>}
    </div>
  );
}

function IntakeTurns({ turns }: { turns: TranscriptLine[] }) {
  return (
    <>
      <h3 className="hx-small">Before the handoff: with the AI</h3>
      <div className="table-wrap">
        <table className="table" aria-label="Conversation with the AI">
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Who</th>
              <th scope="col">Said</th>
            </tr>
          </thead>
          <tbody>
            {turns.map((t) => (
              <tr key={t.captionId}>
                <td className="mono">{timeOfDay(t.recordedAt, { seconds: true })}</td>
                <td>{t.speaker === 'ai' ? 'AI' : 'Caller'}</td>
                <td lang={t.language}>{t.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

const ACTION_WORDS: Record<TranscriptAccess['action'], string> = { read: 'Read', deleted: 'Deleted', expired: 'Deleted at the end of retention' };

/**
 * Admins only: delete this call's transcript on request, and see who read it. The API refuses both
 * to anyone else (403); the deletion itself goes in the log.
 */
export function TranscriptAdmin({ callId, hasLines, onDeleted }: { callId: string; hasLines: boolean; onDeleted: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [log, setLog] = useState<ApiResult<TranscriptAccess[]> | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);
  const showLog = async () => {
    setLoadingLog(true);
    setLog(await getTranscriptAccess(callId));
    setLoadingLog(false);
  };
  return (
    <div className="hx-stack">
      <div className="row">
        {hasLines && (
          <Button variant="secondary" icon="close" onClick={() => setConfirming(true)}>
            Delete transcript
          </Button>
        )}
        <Button variant="secondary" onClick={() => void showLog()} disabled={loadingLog}>
          {log ? 'Refresh who read it' : 'Who read it'}
        </Button>
      </div>
      {log && !log.ok && <ErrorState title="Could not load the access log." reason={log.error} onRetry={() => void showLog()} />}
      {log?.ok && (
        <div className="table-wrap">
          <table className="table" aria-label="Transcript access log">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">What</th>
                <th scope="col">Lines</th>
              </tr>
            </thead>
            <tbody>
              {log.data.map((a, i) => (
                <tr key={i}>
                  <td className="mono">{timeOfDay(a.at, { seconds: true })}</td>
                  <td>{a.actor === 'retention' ? 'Retention rule' : <Mono>{a.actor}</Mono>}</td>
                  <td>{ACTION_WORDS[a.action]}</td>
                  <td className="mono">{a.lines}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        onCancel={() => setConfirming(false)}
        title="Delete this call's transcript?"
        confirmLabel="Delete transcript"
        pendingLabel="Deleting…"
        variant="destructive"
        onConfirm={async () => {
          const r = await deleteCallTranscript(callId);
          if (!r.ok) return r.error;
          setConfirming(false);
          onDeleted();
          if (log) void showLog();
          return null;
        }}
      >
        Every line of what was said is deleted, the conversation with the AI and the interpreted part. It
        cannot be undone. The deletion is logged with your name.
      </ConfirmDialog>
    </div>
  );
}
