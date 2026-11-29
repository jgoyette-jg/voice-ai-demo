/**
 * #/ops/quality: interpretation quality as counts and milliseconds.
 *   - Guard decisions: the 'guard' topic reaches only the operator on the call and the API does not
 *     record it, so this shows your current (or last) call from the call room: counts and reason kinds,
 *     never the words.
 *   - Stage medians over recent calls: GET /api/calls?include=ended, then GET /api/calls/:id/stages
 *     per call, pooled over every recorded sentence.
 */
import { useCallback, useEffect, useState } from 'react';
import { ApiMissingState, Badge, Button, CallLink, type Column, DataTable, EmptyState, ErrorState, Icon, LinkButton, LoadingState, Page, PageHeader, Panel, ShortId, StatusLine } from '../../components/index.ts';
import { getCallStages, listCallHistory } from '../../lib/api.ts';
import type { AttentionItem, GuardCounts } from '../../lib/callRoom.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { directionLabel, REASON_WORDS, SENT_TO_INTERPRETER } from '../../lib/derive.ts';
import { formatMs, packPin, plural, shortDate, shortId, timeOfDay } from '../../lib/format.ts';
import { href } from '../../lib/routes.ts';
import type { CallSummary, Speaker, StageRow } from '../../lib/types.ts';
import { aggregateStages, mapLimited, PRIVACY_NOTE, STAGE_ORDER, STAGE_WORDS, type StageStat } from './ops.ts';
import { GrafanaLink, OpsNav } from './parts.tsx';
import type { AdminFailure } from './useAdmin.ts';

const RECENT_CALLS = 20;
const DIRECTIONS: Speaker[] = ['caller', 'operator'];

export default function QualityView() {
  const recent = useRecentStages();
  return (
    <Page className="ops-page">
      <PageHeader
        title="Quality"
        subtitle="Guard decisions and how long each stage of interpretation takes. Counts and milliseconds only."
        actions={
          <>
            <GrafanaLink />
            <Button icon="retry" onClick={() => void recent.reload()} pending={recent.loading} pendingLabel="Loading…">
              Refresh
            </Button>
          </>
        }
      />
      <OpsNav current="ops.quality" />
      <GuardPanel />
      <RecentStagesPanel state={recent} />
      <p className="ops-privacy" role="note">
        <Icon name="piiMasked" />
        <span>{PRIVACY_NOTE}</span>
      </p>
    </Page>
  );
}

// ---- Guard decisions ----

function GuardPanel() {
  const session = useCallSession();
  const live = session.isJoined && session.room.callId;
  const last = !live ? session.lastLeave : null;
  const source = live
    ? { callId: session.room.callId as string, guard: session.room.guard, attention: session.room.attention, language: session.room.session?.callerLanguage ?? session.call?.brief?.language ?? null, timings: session.room.timings }
    : last
      ? { callId: last.callId, guard: last.room.guard, attention: last.room.attention, language: last.call?.brief?.language ?? null, timings: [] }
      : null;

  if (!source)
    return (
      <Panel title="Guard decisions">
        <div className="state state-missing" role="status">
          <Icon name="lock" size={20} />
          <div>
            <p className="state-title">No call in this tab yet.</p>
            <p className="state-body">
              The dose check's decisions reach only the operator on the call. The API does not record them, so there is no desk-wide history here. Join a call and its counts show here, and stay after you leave it.
            </p>
            <p className="state-who">Desk-wide guard counts are in Grafana when telemetry is on.</p>
          </div>
        </div>
      </Panel>
    );

  const timingRows: StageRow[] = source.timings.flatMap((t) =>
    (STAGE_ORDER as readonly string[]).map((stage) => ({ direction: t.direction, stage, ms: (t as unknown as Record<string, number>)[stage] ?? Number.NaN, recordedAt: String(t.at) })),
  );
  const stats = aggregateStages(timingRows);

  return (
    <Panel
      title={live ? 'Guard decisions: your current call' : 'Guard decisions: your last call'}
      actions={
        live ? (
          <LinkButton href={href.liveCall(source.callId)} variant="outline" icon="back">
            Back to call
          </LinkButton>
        ) : (
          <LinkButton href={href.historyCall(source.callId)} variant="link">
            Open the record
          </LinkButton>
        )
      }
    >
      <p className="muted">
        Call <ShortId id={source.callId} />. {live ? 'Counted in this tab since you joined.' : 'As counted in this tab while you were on it.'} The check compares the transcript with the translation. It cannot catch a misheard number.
      </p>
      <GuardTable guard={source.guard} language={source.language} />
      <HeldList items={source.attention} language={source.language} />
      {live && stats.length > 0 && (
        <div>
          <h3 className="section-label">Speed on this call</h3>
          <StageTable stats={stats} language={source.language} />
        </div>
      )}
    </Panel>
  );
}

function GuardTable({ guard, language }: { guard: Record<Speaker, GuardCounts>; language: string | null }) {
  return (
    <div className="table-wrap">
      <table className="table ops-guard-table">
        <caption className="visually-hidden">Guard decisions by direction</caption>
        <thead>
          <tr>
            <th scope="col">Direction</th>
            <th scope="col" className="ops-num">
              Passed: {SENT_TO_INTERPRETER.toLowerCase()}
            </th>
            <th scope="col" className="ops-num">
              Retried
            </th>
            <th scope="col" className="ops-num">
              Held back: not spoken
            </th>
          </tr>
        </thead>
        <tbody>
          {DIRECTIONS.map((d) => {
            const g = guard[d];
            return (
              <tr key={d}>
                <th scope="row">{directionLabel(d, language)}</th>
                <td className="mono ops-num">{g.voiced}</td>
                <td className="mono ops-num">{g.retried}</td>
                <td className="mono ops-num">
                  {g.held > 0 ? (
                    <span className="ops-held-count">
                      <Icon name="held" size={16} />
                      {g.held}
                    </span>
                  ) : (
                    g.held
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function HeldList({ items, language }: { items: AttentionItem[]; language: string | null }) {
  if (!items.length) return <p className="muted">Nothing was held back or left without a translation.</p>;
  return (
    <div>
      <h3 className="section-label">Held back and no translation, newest first</h3>
      <ul className="ops-held-list">
        {items.slice(0, 20).map((a) => {
          const kinds = [...new Set(a.held.reasons.map((r) => REASON_WORDS[r.kind]))];
          return (
            <li key={a.key}>
              <span className="mono">{timeOfDay(a.at, { seconds: true })}</span>
              <Badge tone={a.kind === 'held' ? 'held' : 'service'} icon={a.kind === 'held' ? 'held' : 'noTranslation'} outline>
                {a.kind === 'held' ? 'Not spoken' : 'No translation'}
              </Badge>
              <span>{directionLabel(a.speaker, language)}</span>
              <span className="muted">{kinds.join(', ')}</span>
              <span className="ops-ack">{a.ack ? (a.ack.how === 'read_back' ? 'Marked read back' : 'Asked to repeat') : 'Not acknowledged'}</span>
            </li>
          );
        })}
      </ul>
      {items.length > 20 && <p className="muted">And {plural(items.length - 20, 'older item')}.</p>}
    </div>
  );
}

// ---- Stage medians over recent calls ----

interface CallTimings {
  call: CallSummary;
  rows: StageRow[];
  failed: boolean;
}
interface RecentState {
  loading: boolean;
  failure: AdminFailure | null;
  calls: CallTimings[] | null;
  stagesMissing: boolean;
  reload(): Promise<void>;
}

function useRecentStages(): RecentState {
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<AdminFailure | null>(null);
  const [calls, setCalls] = useState<CallTimings[] | null>(null);
  const [stagesMissing, setStagesMissing] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [waiters, setWaiters] = useState<Array<() => void>>([]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void (async () => {
      const page = await listCallHistory({ limit: RECENT_CALLS });
      if (!live) return;
      if (!page.ok) {
        setFailure(page);
        setLoading(false);
        return;
      }
      let missing = false;
      const results = await mapLimited(page.data.calls, 5, async (call): Promise<CallTimings> => {
        const r = await getCallStages(call.id);
        if (!r.ok && r.missing) missing = true;
        return { call, rows: r.ok ? r.data.rows : [], failed: !r.ok };
      });
      if (!live) return;
      setFailure(null);
      setStagesMissing(missing);
      setCalls(results);
      setLoading(false);
    })();
    return () => {
      live = false;
    };
  }, [nonce]);

  useEffect(() => {
    if (!loading && waiters.length) {
      waiters.forEach((w) => w());
      setWaiters([]);
    }
  }, [loading, waiters]);

  const reload = useCallback(
    () =>
      new Promise<void>((resolve) => {
        setWaiters((w) => [...w, resolve]);
        setNonce((n) => n + 1);
      }),
    [],
  );
  return { loading, failure, calls, stagesMissing, reload };
}

function RecentStagesPanel({ state }: { state: RecentState }) {
  const { loading, failure, calls, stagesMissing } = state;
  let body;
  if (failure && !calls) {
    body = failure.missing ? (
      <ApiMissingState route="GET /api/calls?include=ended" what="Without call history there are no recent calls to pool timings from." />
    ) : (
      <ErrorState title="Could not load recent calls." reason={failure.error} onRetry={() => void state.reload()} />
    );
  } else if (!calls) {
    body = <LoadingState rows={6} label="Loading timings from recent calls" />;
  } else if (stagesMissing) {
    body = <ApiMissingState route="GET /api/calls/:id/stages" what="Per-sentence timings are not available on this API, so there are no medians to show." />;
  } else {
    const all = calls.flatMap((c) => c.rows);
    const withData = calls.filter((c) => c.rows.length > 0);
    const failed = calls.filter((c) => c.failed).length;
    const stats = aggregateStages(all);
    const oldest = calls[calls.length - 1]?.call.createdAt;
    body = (
      <>
        <p className="muted">
          {calls.length === 0
            ? 'No calls yet.'
            : `${plural(withData.length, 'call')} with timings, of the ${plural(calls.length, 'most recent call')}${oldest ? ` (since ${shortDate(oldest, { time: true })})` : ''}. Medians pool every recorded sentence. Timings come from the cascade engine only.`}
        </p>
        {failed > 0 && <StatusLine tone="check">{plural(failed, 'call')} did not return timings and are left out.</StatusLine>}
        {stats.length === 0 ? (
          <EmptyState icon="latency" title="No timings recorded yet.">
            Timings appear after an interpreted call. Calls that only reached the AI, and speech-to-speech calls, record none.
          </EmptyState>
        ) : (
          <StageTable stats={stats} language="pooled" />
        )}
        {withData.length > 0 && <PerCallTable calls={withData} />}
      </>
    );
  }
  return (
    <Panel title="Speed by stage: recent calls" className="ops-stages" actions={loading && calls ? <span className="muted">Refreshing…</span> : undefined}>
      {body}
    </Panel>
  );
}

const POOLED_LABELS: Record<Speaker, string> = { caller: 'Caller to you', operator: 'You to caller' };

function StageTable({ stats, language }: { stats: StageStat[]; language: string | null | 'pooled' }) {
  const label = (d: Speaker) => (language === 'pooled' ? POOLED_LABELS[d] : directionLabel(d, language));
  const stages = [...new Set(stats.map((s) => s.stage))];
  const find = (stage: string, d: Speaker) => stats.find((s) => s.stage === stage && s.direction === d);
  return (
    <div className="table-wrap">
      <table className="table ops-stage-table">
        <caption className="visually-hidden">Median and 95th percentile milliseconds per stage and direction</caption>
        <thead>
          <tr>
            <th scope="col" rowSpan={2}>
              Stage
            </th>
            {DIRECTIONS.map((d) => (
              <th key={d} scope="colgroup" colSpan={2}>
                {label(d)}
              </th>
            ))}
          </tr>
          <tr>
            {DIRECTIONS.map((d) => [
              <th key={`${d}-m`} scope="col" className="ops-num">
                Median
              </th>,
              <th key={`${d}-p`} scope="col" className="ops-num">
                95th pct
              </th>,
            ])}
          </tr>
        </thead>
        <tbody>
          {stages.map((stage) => {
            const words = STAGE_WORDS[stage] ?? { label: stage, help: '' };
            return (
              <tr key={stage} className={stage === 'total' ? 'ops-total-row' : undefined}>
                <th scope="row">
                  <span className="ops-stage-label">{words.label}</span>
                  {words.help && <span className="ops-stage-help muted">{words.help}</span>}
                </th>
                {DIRECTIONS.map((d) => {
                  const s = find(stage, d);
                  return [
                    <td key={`${d}-m`} className="mono ops-num" title={s ? `${plural(s.n, 'sentence')}` : 'No sentences'}>
                      {formatMs(s?.median)}
                    </td>,
                    <td key={`${d}-p`} className="mono ops-num">
                      {formatMs(s?.p95)}
                    </td>,
                  ];
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PerCallTable({ calls }: { calls: CallTimings[] }) {
  const rows = calls.map((c) => {
    const stats = aggregateStages(c.rows);
    const total = (d: Speaker) => stats.find((s) => s.stage === 'total' && s.direction === d) ?? null;
    return { ...c, caller: total('caller'), operator: total('operator') };
  });
  const columns: Column<(typeof rows)[number]>[] = [
    {
      key: 'id',
      header: 'Call',
      cell: (r) => (
        <CallLink callId={r.call.id} aria-label={`Call ${shortId(r.call.id)}: open its summary`}>
          <ShortId id={r.call.id} />
        </CallLink>
      ),
    },
    { key: 'when', header: 'Started', cell: (r) => <span className="mono">{shortDate(r.call.createdAt, { time: true })}</span> },
    { key: 'pack', header: 'Pack', cell: (r) => <span className="mono">{packPin(r.call.pack)}</span> },
    { key: 'caller', header: 'Caller to you, total median', align: 'right', cell: (r) => <span className="mono">{formatMs(r.caller?.median)}</span> },
    { key: 'operator', header: 'You to caller, total median', align: 'right', cell: (r) => <span className="mono">{formatMs(r.operator?.median)}</span> },
    { key: 'n', header: 'Sentences', align: 'right', cell: (r) => <span className="mono">{(r.caller?.n ?? 0) + (r.operator?.n ?? 0)}</span> },
  ];
  return (
    <div>
      <h3 className="section-label ops-subhead">Per call</h3>
      <DataTable label="Per-call timings" columns={columns} rows={rows} rowKey={(r) => r.call.id} keyboard={false} />
    </div>
  );
}
