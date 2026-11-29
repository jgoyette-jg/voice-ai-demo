/**
 * EventTimeline: call_events by seq. Each row shows its time, the type in words and the display label
 * the API builds from type and seq (never the raw event id, which for a callback carries the phone).
 * Accepted rows get a tick; refused rows are muted, not red, with the reason. Health details (brief,
 * facts, phone) stay behind a collapsed 'Contains health details' and load only when opened.
 */
import { useState } from 'react';
import { ApiMissingState, Chip, DoseText, EmptyState, ErrorState, Icon, InlineError, LoadingState, Mono, PiiMask, Switch } from '../../components/index.ts';
import { getCallEvents, type ApiResult } from '../../lib/api.ts';
import { AI_SUMMARY_LABEL, endReasonWords, languageLabel } from '../../lib/derive.ts';
import { plural, timeOfDay } from '../../lib/format.ts';
import type { Brief, CallEventRow } from '../../lib/types.ts';
import { eventWords, REFUSED_LEGEND, refusedWords } from './words.ts';

const DETAIL_KEYS = new Set(['brief', 'facts', 'phoneLast4', 'phone']);

const FIELD_LABEL: Record<string, string> = {
  attempt: 'Interpreter',
  operatorId: 'Operator',
  reason: 'Reason',
  when: 'When (as said to the AI)',
  factsCount: 'Facts',
};

function FieldValue({ name, value }: { name: string; value: unknown }) {
  if (name === 'attempt' && typeof value === 'number') return <Mono>#{value}</Mono>;
  if (name === 'reason' && typeof value === 'string')
    return (
      <span>
        {endReasonWords(value)} <Mono className="muted">({value})</Mono>
      </span>
    );
  if (name === 'when' && typeof value === 'string') return <span>“{value}”</span>;
  if (typeof value === 'number' || typeof value === 'boolean') return <Mono>{String(value)}</Mono>;
  if (typeof value === 'string') return <Mono>{value}</Mono>;
  return <Mono>{JSON.stringify(value)}</Mono>;
}

function Fields({ fields }: { fields: Record<string, unknown> }) {
  const entries = Object.entries(fields).filter(([k]) => !DETAIL_KEYS.has(k));
  if (!entries.length) return null;
  return (
    <dl className="hx-fields">
      {entries.map(([k, v]) => (
        <div key={k} className="hx-field">
          <dt>{FIELD_LABEL[k] ?? k}</dt>
          <dd>
            <FieldValue name={k} value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

const isBrief = (v: unknown): v is Brief => typeof v === 'object' && v !== null && typeof (v as Brief).reason === 'string';

function DetailBody({ fields }: { fields: Record<string, unknown> }) {
  const brief = isBrief(fields.brief) ? fields.brief : null;
  const facts = Array.isArray(fields.facts) ? fields.facts.filter((f): f is string => typeof f === 'string') : [];
  const phone = typeof fields.phoneLast4 === 'string' ? fields.phoneLast4 : null;
  if (!brief && !facts.length && !phone) return <p className="muted">The API sent no health details for this event.</p>;
  return (
    <div className="hx-detail-body">
      {brief && (
        <div>
          <p className="section-label">{AI_SUMMARY_LABEL}</p>
          <p>
            <DoseText text={brief.reason} />
          </p>
          <p className="muted">{languageLabel(brief.language)}</p>
          {brief.facts.length > 0 && (
            <ul className="hx-list">
              {brief.facts.map((f, i) => (
                <li key={i}>
                  <DoseText text={f} />
                </li>
              ))}
            </ul>
          )}
          {brief.openQuestions.length > 0 && (
            <>
              <p className="section-label">Open questions</p>
              <ul className="hx-list">
                {brief.openQuestions.map((q, i) => (
                  <li key={i}>{q}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {facts.length > 0 && (
        <div>
          <p className="section-label">Facts added ({AI_SUMMARY_LABEL.toLowerCase()})</p>
          <ul className="hx-list">
            {facts.map((f, i) => (
              <li key={i}>
                <DoseText text={f} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {phone && (
        <p>
          Phone: <PiiMask phone={phone} />
        </p>
      )}
    </div>
  );
}

/** Loaded once per call, the first time any 'Contains health details' opens. */
function useDetail(callId: string) {
  const [detail, setDetail] = useState<{ state: 'idle' | 'loading' | 'ok' | 'error'; bySeq: Map<number, Record<string, unknown>>; error?: string }>({ state: 'idle', bySeq: new Map() });
  const load = () => {
    if (detail.state === 'loading' || detail.state === 'ok') return;
    setDetail({ state: 'loading', bySeq: new Map() });
    void getCallEvents(callId, { detail: true }).then((r) => {
      if (r.ok) setDetail({ state: 'ok', bySeq: new Map(r.data.map((e) => [e.seq, e.fields])) });
      else setDetail({ state: 'error', bySeq: new Map(), error: r.error });
    });
  };
  return { detail, load };
}

function TimelineRow({ e, compact, detail, onOpenDetail }: { e: CallEventRow; compact: boolean; detail: ReturnType<typeof useDetail>['detail']; onOpenDetail: () => void }) {
  const detailFields = detail.bySeq.get(e.seq) ?? e.fields;
  return (
    <li className={['hx-tl-row', !e.accepted && 'is-refused', compact && 'is-compact'].filter(Boolean).join(' ')}>
      <span className="hx-tl-time mono" title={`Occurred ${new Date(e.occurredAt).toLocaleString()} · recorded ${new Date(e.recordedAt).toLocaleString()}`}>
        {timeOfDay(e.occurredAt, { seconds: true })}
      </span>
      <span className="hx-tl-mark">{e.accepted ? <Icon name="check" size={16} label="Accepted" /> : <Icon name="gateBlocked" size={16} label="Refused" />}</span>
      <div className="hx-tl-main">
        <p className="hx-tl-title">
          <span>{eventWords(e)}</span> <Chip mono className="hx-tl-label" title="Display label: event type and sequence number">{e.displayId}</Chip>
        </p>
        {!e.accepted && <p className="hx-tl-refused">{refusedWords(e.rejectReason)}</p>}
        <Fields fields={e.fields} />
        {e.hasDetail && (
          <details className="hx-detail" onToggle={(ev) => (ev.currentTarget as HTMLDetailsElement).open && onOpenDetail()}>
            <summary>
              <Icon name="lock" size={14} /> Contains health details
            </summary>
            {(detail.state === 'loading' || detail.state === 'idle') && <LoadingState label="Loading health details" />}
            {detail.state === 'error' && (
              <>
                <InlineError>Could not load the details: {detail.error}</InlineError>
                {typeof e.fields.phoneLast4 === 'string' && <DetailBody fields={e.fields} />}
              </>
            )}
            {detail.state === 'ok' && <DetailBody fields={detailFields} />}
          </details>
        )}
      </div>
    </li>
  );
}

export function EventTimeline({ callId, result, loading, onRetry, compact = false }: { callId: string; result: ApiResult<CallEventRow[]> | null; loading: boolean; onRetry: () => void; compact?: boolean }) {
  const [showRefused, setShowRefused] = useState(true);
  const { detail, load } = useDetail(callId);
  if (!result) return loading ? <LoadingState rows={compact ? 4 : 6} label="Loading the timeline" /> : null;
  if (!result.ok) {
    if (result.missing) return <ApiMissingState route="GET /api/calls/:id/events" what="The call's timeline is not available on this API yet." />;
    return <ErrorState title="Could not load the timeline." reason={result.error} onRetry={onRetry} />;
  }
  const rows = [...result.data].sort((a, b) => a.seq - b.seq);
  if (!rows.length) return <EmptyState icon="history" title="No events recorded for this call." />;
  const refused = rows.filter((e) => !e.accepted).length;
  const shown = showRefused ? rows : rows.filter((e) => e.accepted);
  return (
    <div className="hx-timeline">
      <div className="hx-tl-bar">
        <p className="hx-tl-legend">
          <Icon name="advisory" size={16} /> {REFUSED_LEGEND}
        </p>
        {refused > 0 && <Switch label={`Show refused events (${refused})`} checked={showRefused} onChange={setShowRefused} />}
      </div>
      <p className="visually-hidden" role="status">
        {plural(shown.length, 'event')} shown{refused ? `, ${plural(refused, 'refused event')} in total` : ''}.
      </p>
      <ol className="hx-tl" aria-label="Call events in order">
        {shown.map((e) => (
          <TimelineRow key={e.seq} e={e} compact={compact} detail={detail} onOpenDetail={load} />
        ))}
      </ol>
    </div>
  );
}
