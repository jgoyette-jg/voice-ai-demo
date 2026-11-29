/**
 * ToolCallTable and LatencyChart for the call record. Tool audits carry argument names only; values
 * are never stored. Latency bars stack the stages with a pattern per stage as well as a color, and the
 * same numbers sit in a table beside them, so nothing depends on color.
 */
import { ApiMissingState, Badge, Chip, EmptyState, ErrorState, LoadingState, Mono } from '../../components/index.ts';
import type { ApiResult } from '../../lib/api.ts';
import { directionLabel } from '../../lib/derive.ts';
import { formatMs, timeOfDay } from '../../lib/format.ts';
import { type CallStages, type Speaker, STAGES, type StageMedians, type StageName, type ToolCallRow } from '../../lib/types.ts';
import { ARG_VALUES_NOTE, NO_STAGES, NO_TOOLS } from './words.ts';

export function ToolCallTable({ result, loading, onRetry }: { result: ApiResult<ToolCallRow[]> | null; loading: boolean; onRetry: () => void }) {
  if (!result) return loading ? <LoadingState rows={4} label="Loading tool calls" /> : null;
  if (!result.ok) {
    if (result.missing) return <ApiMissingState route="GET /api/calls/:id/tool-calls" what="The AI's tool calls are not available on this API yet." />;
    return <ErrorState title="Could not load the tool calls." reason={result.error} onRetry={onRetry} />;
  }
  if (!result.data.length) return <EmptyState icon="tools" title={NO_TOOLS} />;
  const failed = result.data.filter((t) => !t.ok).length;
  return (
    <div className="hx-stack">
      <p className="hx-note">
        <Chip icon="piiMasked">{ARG_VALUES_NOTE}</Chip>
        <span className="muted">
          {result.data.length} {result.data.length === 1 ? 'call' : 'calls'}
          {failed ? `, ${failed} failed` : ''}.
        </span>
      </p>
      <div className="table-wrap">
        <table className="table" aria-label="Tool calls">
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Tool</th>
              <th scope="col">Argument names</th>
              <th scope="col">Result</th>
              <th scope="col" style={{ textAlign: 'right' }}>
                Duration
              </th>
            </tr>
          </thead>
          <tbody>
            {result.data.map((t, i) => (
              <tr key={`${t.recordedAt}-${i}`}>
                <td className="mono">{timeOfDay(t.recordedAt, { seconds: true })}</td>
                <td className="mono">{t.tool}</td>
                <td>
                  {t.argNames.length ? (
                    <span className="hx-chips">
                      {t.argNames.map((a) => (
                        <Chip key={a} mono>
                          {a}
                        </Chip>
                      ))}
                    </span>
                  ) : (
                    <span className="muted">No arguments</span>
                  )}
                </td>
                <td>
                  {t.ok ? (
                    <Badge tone="live" icon="ok" outline>
                      OK
                    </Badge>
                  ) : (
                    <span className="hx-failed">
                      <Badge tone="held" icon="error" outline>
                        Failed
                      </Badge>
                      {t.reason && <span className="hx-failed-reason">{t.reason}</span>}
                    </span>
                  )}
                </td>
                <td className="mono" style={{ textAlign: 'right' }}>
                  {formatMs(t.durationMs)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export const STAGE_WORDS: Record<StageName, string> = {
  stt: 'Speech to text',
  commit: 'Waiting for the sentence end',
  llm: 'Translation',
  tts: 'Voice',
  queue: 'Queued behind speech',
};

const hasAny = (m: StageMedians | undefined) => !!m && Object.values(m).some((v) => v !== null && v !== undefined);

function StackedBar({ values, scale, label }: { values: StageMedians; scale: number; label: string }) {
  const sum = STAGES.reduce((s, k) => s + (values[k] ?? 0), 0);
  return (
    <div className="hx-bar-row">
      <span className="hx-bar-label">{label}</span>
      <div className="hx-bar" role="img" aria-label={`${label}: ${STAGES.map((k) => `${STAGE_WORDS[k]} ${formatMs(values[k])}`).join(', ')}`}>
        {STAGES.map((k) => {
          const v = values[k] ?? 0;
          if (!v) return null;
          return <span key={k} className={`hx-seg hx-stage-${k}`} style={{ width: `${(v / scale) * 100}%` }} title={`${STAGE_WORDS[k]}: ${formatMs(v)}`} />;
        })}
      </div>
      <Mono className="hx-bar-sum">{formatMs(sum)}</Mono>
    </div>
  );
}

function directionName(dir: string, callerLanguage: string | null | undefined) {
  return dir === 'caller' || dir === 'operator' ? directionLabel(dir as Speaker, callerLanguage) : dir;
}

export function LatencyChart({ result, loading, onRetry, callerLanguage }: { result: ApiResult<CallStages> | null; loading: boolean; onRetry: () => void; callerLanguage: string | null | undefined }) {
  if (!result) return loading ? <LoadingState rows={4} label="Loading stage timings" /> : null;
  if (!result.ok) {
    if (result.missing) return <ApiMissingState route="GET /api/calls/:id/stages" what="Stage timings are not available on this API yet." />;
    return <ErrorState title="Could not load the stage timings." reason={result.error} onRetry={onRetry} />;
  }
  const { medians = {}, p95 = {}, rows = [] } = result.data;
  const order = ['caller', 'operator', ...Object.keys(medians).filter((k) => k !== 'caller' && k !== 'operator')];
  const dirs = order.filter((d) => hasAny(medians[d]) || hasAny(p95[d]));
  if (!dirs.length) return <EmptyState icon="latency" title={NO_STAGES} />;
  const scale = Math.max(1, ...dirs.flatMap((d) => [medians[d], p95[d]].map((m) => (m ? STAGES.reduce((s, k) => s + (m[k] ?? 0), 0) : 0))));
  const empty: StageMedians = { stt: null, commit: null, llm: null, tts: null, queue: null, total: null };
  return (
    <div className="hx-stack">
      <ul className="hx-legend" aria-label="Stages">
        {STAGES.map((k) => (
          <li key={k}>
            <span className={`hx-swatch hx-stage-${k}`} aria-hidden="true" /> {STAGE_WORDS[k]} <Mono className="muted">({k})</Mono>
          </li>
        ))}
      </ul>
      {dirs.map((d) => {
        const m = medians[d] ?? empty;
        const p = p95[d] ?? empty;
        const samples = rows.filter((r) => r.direction === d && r.stage === 'stt').length;
        return (
          <section key={d} className="panel hx-latency">
            <header className="panel-head">
              <h3 className="hx-h3">{directionName(d, callerLanguage)}</h3>
              {samples > 0 && <span className="muted">{samples} {samples === 1 ? 'sentence' : 'sentences'} measured</span>}
            </header>
            <StackedBar values={m} scale={scale} label="Median (p50)" />
            <StackedBar values={p} scale={scale} label="Slowest 5% (p95)" />
            <table className="table hx-latency-table" aria-label={`Stage timings, ${directionName(d, callerLanguage)}`}>
              <thead>
                <tr>
                  <th scope="col">Stage</th>
                  <th scope="col" style={{ textAlign: 'right' }}>
                    p50
                  </th>
                  <th scope="col" style={{ textAlign: 'right' }}>
                    p95
                  </th>
                </tr>
              </thead>
              <tbody>
                {STAGES.map((k) => (
                  <tr key={k}>
                    <td>
                      <span className={`hx-swatch hx-stage-${k}`} aria-hidden="true" /> {STAGE_WORDS[k]}
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      {formatMs(m[k])}
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      {formatMs(p[k])}
                    </td>
                  </tr>
                ))}
                <tr className="hx-total">
                  <td>Recorded total</td>
                  <td className="mono" style={{ textAlign: 'right' }}>
                    {formatMs(m.total)}
                  </td>
                  <td className="mono" style={{ textAlign: 'right' }}>
                    {formatMs(p.total)}
                  </td>
                </tr>
              </tbody>
            </table>
          </section>
        );
      })}
      <p className="muted hx-small">Bars add up the stage values. The recorded total is measured end to end, so it can differ from the sum.</p>
    </div>
  );
}
