/**
 * #/ops (S17): 'is the desk safe to run right now', with counts and states only. Readiness checklist
 * (POST /admin/preflight), Inference, tiles (GET /admin/health and the live event stream), metrics.
 */
import { Badge, Button, Icon, LinkButton, LoadingState, Page, PageHeader, Panel, StateBadge, StatusLine } from '../../components/index.ts';
import { useDeskAlerts } from '../../lib/alerts.tsx';
import { getAdminHealth, runPreflight } from '../../lib/api.ts';
import type { BadgeState } from '../../lib/derive.ts';
import { ageWords, plural, timeOfDay } from '../../lib/format.ts';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import type { AdminHealth, HealthCheck, PreflightResult } from '../../lib/types.ts';
import { useNow } from '../../lib/time.ts';
import { GROUP_HELP, GROUP_TITLES, groupChecks, inferenceView, type InferenceView, PRIVACY_NOTE, READINESS_WORDS, type ReadinessSummary, summarize, TELEMETRY_OFF } from './ops.ts';
import { AdminAccessState, CheckMark, ForgetTokenButton, GrafanaLink, OpsNav, Tile } from './parts.tsx';
import { isAccessFailure, useAdminResource } from './useAdmin.ts';

const HEALTH_POLL_MS = 15_000;
const PREFLIGHT_POLL_MS = 60_000;

export default function HealthView() {
  const health = useAdminResource(getAdminHealth, HEALTH_POLL_MS);
  const preflight = useAdminResource(runPreflight, PREFLIGHT_POLL_MS);
  const alerts = useDeskAlerts();
  const accessFailure = isAccessFailure(health.failure) ? health.failure : isAccessFailure(preflight.failure) ? preflight.failure : null;
  const reloadAll = async () => {
    await Promise.all([health.reload(), preflight.reload()]);
  };
  const checkedAt = preflight.data?.checkedAt ?? health.data?.checkedAt ?? null;

  return (
    <Page className="ops-page">
      <PageHeader
        title="Health"
        subtitle="Whether the desk is safe to run right now. Counts, states and presence only."
        actions={
          <>
            <ForgetTokenButton onForget={() => void reloadAll()} />
            <GrafanaLink telemetryOff={health.data?.services.telemetry.status === 'off'} />
            {!accessFailure && (
              <Button
                icon="retry"
                onClick={() => {
                  void reloadAll().then(() => alerts.refresh());
                }}
                pending={health.loading || preflight.loading}
                pendingLabel="Checking…"
              >
                Check again
              </Button>
            )}
          </>
        }
      />
      <OpsNav current="ops" />

      {accessFailure ? (
        <AdminAccessState failure={accessFailure} route={health.failure?.missing ? 'GET /admin/health' : 'POST /admin/preflight'} onRetry={reloadAll} />
      ) : (
        <>
          <ReadinessHeader summary={summarize(preflight.data)} preflight={preflight.data} loading={preflight.loading && !preflight.data} checkedAt={checkedAt} />
          {preflight.failure && preflight.data && <StatusLine tone="check">Checks not updated: {preflight.failure.error} Showing the result from {timeOfDay(preflight.data.checkedAt, { seconds: true })}.</StatusLine>}
          {health.failure && <StatusLine tone="check">Health not updated: {health.failure.error}</StatusLine>}

          {!health.data && !preflight.data && (health.loading || preflight.loading) ? (
            <LoadingState label="Checking Inference" />
          ) : (
            <InferencePanel view={inferenceView(health.data, preflight.data)} />
          )}

          <Tiles health={health.data} loading={health.loading && !health.data} />

          {preflight.data ? <Checklist checks={preflight.data.checks} /> : preflight.loading ? <LoadingState rows={6} label="Running readiness checks" /> : null}

          <MetricsPanel health={health.data} />
        </>
      )}

      <p className="ops-privacy" role="note">
        <Icon name="piiMasked" />
        <span>{PRIVACY_NOTE}</span>
      </p>
    </Page>
  );
}

// ---- Readiness ----

const VERDICT_STATUS = { ready: 'ok', warnings: 'warn', blocking: 'block', unknown: 'unchecked' } as const;

function ReadinessHeader({ summary, preflight, loading, checkedAt }: { summary: ReadinessSummary; preflight: PreflightResult | null; loading: boolean; checkedAt: string | null }) {
  useNow(5000);
  const parts = [
    summary.blocking ? plural(summary.blocking, 'blocking check') : null,
    summary.warnings ? plural(summary.warnings, 'warning') : null,
    summary.unknown ? `${summary.unknown} unknown` : null,
    summary.ok ? `${summary.ok} OK` : null,
  ].filter(Boolean);
  return (
    <section className={`ops-verdict ops-verdict-${summary.verdict}`} aria-labelledby="ops-verdict-title" aria-busy={loading || undefined}>
      <div className="ops-verdict-main">
        <CheckMark status={VERDICT_STATUS[summary.verdict]}>{loading ? 'Checking…' : READINESS_WORDS[summary.verdict]}</CheckMark>
        <h2 id="ops-verdict-title" className="ops-verdict-title">
          {loading
            ? 'Running the readiness checks.'
            : summary.verdict === 'blocking'
              ? 'Fix the blocking checks before real callers use this desk.'
              : summary.verdict === 'warnings'
                ? 'The desk runs. Each warning lowers protection for callers or operators.'
                : summary.verdict === 'ready'
                  ? 'Every check passed.'
                  : 'No readiness checks yet.'}
        </h2>
      </div>
      <p className="ops-verdict-meta">
        {parts.length > 0 && <span>{parts.join(' · ')}</span>}
        {checkedAt && (
          <span>
            Checked <span className="mono">{timeOfDay(checkedAt, { seconds: true })}</span> ({ageWords(Date.now() - Date.parse(checkedAt))} ago)
          </span>
        )}
        {preflight && !preflight.ok && summary.verdict !== 'blocking' && <span>The API reports a problem.</span>}
      </p>
    </section>
  );
}

// ---- Inference ----

function InferencePanel({ view }: { view: InferenceView }) {
  const probe = view.lastProbeAt ? (
    <>
      Last probe <span className="mono">{timeOfDay(view.lastProbeAt)}</span>
      {view.lastResult ? (
        <>
          , result <span className="mono">"{view.lastResult}"</span>
        </>
      ) : null}
      .
    </>
  ) : (
    'No probe result on record.'
  );
  const probeButton = (
    <Button disabled disabledReason="Needs a probe route on the API. Run pnpm preflight in a terminal instead." icon="retry">
      Run probe (spends one request)
    </Button>
  );

  if (view.state === 'exhausted')
    return (
      <section className="ops-inference ops-inference-alarm" aria-labelledby="ops-inference-title">
        <header className="ops-inference-head">
          <Icon name="alert" size={20} />
          <h2 id="ops-inference-title" className="ops-inference-title">
            A model provider is out of credits or quota: calls cannot be interpreted.
          </h2>
          <Badge tone="alarm" filled icon="error">
            Credits used up
          </Badge>
        </header>
        <div className="ops-inference-body">
          <p className="ops-inference-lead">The AI intake and the interpreters both run on LiveKit Inference. Until credits are added:</p>
          <ul className="ops-consequences">
            <li>New callers get no AI answer and no brief. Rooms the intake never answers show under Unanswered rooms.</li>
            <li>
              Interpreters cannot translate. If you join a call, you hear the caller's original voice untranslated, and the caller hears no translation of you. Expect the band{' '}
              <span className="ops-quote">Interpreter lost</span>.
            </li>
            <li>Outbound calls that reach a person get no AI to talk to them.</li>
          </ul>
          <p className="ops-inference-meta">{probe}</p>
          <p className="ops-fix">
            <span className="section-label">Next step</span>
            <span>{view.fix ? `${sentence(view.fix)}.` : 'Add credits in LiveKit Cloud, then run pnpm preflight to spend one request on a probe.'}</span>
          </p>
          <div className="ops-inference-actions">{probeButton}</div>
        </div>
      </section>
    );

  if (view.state === 'refused')
    return (
      <Panel title="Inference" className="ops-inference ops-inference-check">
        <p className="ops-inference-line">
          <CheckMark status="warn">Refused</CheckMark>
          <span>{view.message ?? 'The last probe was refused.'} Calls may not be interpreted.</span>
        </p>
        <p className="ops-inference-meta">{probe}</p>
        {view.fix && (
          <p className="ops-fix">
            <span className="section-label">Next step</span>
            <span>{sentence(view.fix)}.</span>
          </p>
        )}
        <div className="ops-inference-actions">{probeButton}</div>
      </Panel>
    );

  if (view.state === 'ok')
    return (
      <Panel title="Inference" className="ops-inference">
        <p className="ops-inference-line">
          <CheckMark status="ok">Answered</CheckMark>
          <span>The last probe got an answer. That says nothing about requests since then.</span>
        </p>
        <p className="ops-inference-meta">{probe}</p>
      </Panel>
    );

  return (
    <Panel title="Inference" className="ops-inference is-unknown">
      <p className="ops-inference-line">
        <CheckMark status="unchecked">Unknown</CheckMark>
        <span>Not probed from here. {view.message ? `The API says: ${view.message}.` : ''} The API never spends a model request on its own.</span>
      </p>
      <p className="ops-inference-meta">{probe}</p>
      <p className="ops-fix">
        <span className="section-label">To find out</span>
        <span>{view.fix ? `${sentence(view.fix)}.` : 'Run pnpm preflight in a terminal to spend one request on a probe.'}</span>
      </p>
      <div className="ops-inference-actions">{probeButton}</div>
    </Panel>
  );
}

// ---- Tiles ----

const STATE_ORDER: BadgeState[] = ['offered', 'degraded', 'live', 'bridging', 'claimed', 'ai_active', 'dialing', 'queued'];

function Tiles({ health, loading }: { health: AdminHealth | null; loading: boolean }) {
  const stream = useDeskStream();
  const degradedNow = stream.calls.filter((c) => c.state === 'degraded').length;
  const streamOk = stream.hasSnapshot && !stream.stale;
  const byState = health?.calls?.byState ?? null;
  const services = health?.services;
  const down = services ? (['postgres', 'redis', 'livekit'] as const).filter((k) => services[k].status === 'down') : [];

  if (loading) return <LoadingState rows={2} label="Loading health" />;
  return (
    <div className="ops-tiles" role="group" aria-label="Right now">
      <Tile label="Open calls" icon="calls" {...(health?.calls ? { value: health.calls.open } : { unknown: 'The API could not list open calls.' })}>
        {byState && Object.keys(byState).length > 0 && (
          <ul className="ops-bystate" aria-label="Open calls by state">
            {STATE_ORDER.filter((s) => (byState[s] ?? 0) > 0).map((s) => (
              <li key={s}>
                <StateBadge state={s} />
                <span className="mono">{byState[s]}</span>
              </li>
            ))}
          </ul>
        )}
      </Tile>

      <Tile
        label="Interpreter lost now"
        icon="interpreterLost"
        {...(stream.hasSnapshot ? { value: degradedNow } : { unknown: 'Waiting for the live event stream.' })}
        {...(degradedNow > 0 ? { tone: 'alarm' as const } : {})}
        detail={streamOk ? 'From the live event stream.' : 'Not live: this may be out of date.'}
      >
        {degradedNow > 0 && (
          <a className="ops-tile-link" href={href.desk()}>
            Open the desk
          </a>
        )}
      </Tile>

      <Tile
        label="Unanswered rooms"
        icon="calls"
        {...(health && health.unansweredRooms !== null ? { value: health.unansweredRooms } : { unknown: 'The API could not list LiveKit rooms.' })}
        {...(health?.unansweredRooms ? { tone: 'alarm' as const } : {})}
        detail="Rooms with a caller that the desk has no call for: the AI intake never answered."
      />

      <Tile label="Inference refusals" icon="alert" unknown="Not recorded by the API yet." />

      <Tile
        label="Workers"
        icon="workers"
        {...(health?.workers ? { value: health.workers.count } : { unknown: 'The API could not list workers.' })}
        {...(health?.workers && health.workers.draining > 0 ? { tone: 'check' as const } : {})}
        detail={health?.workers ? (health.workers.draining ? `${health.workers.draining} draining` : 'None draining') : undefined}
      >
        <a className="ops-tile-link" href={href.opsWorkers()}>
          Open workers
        </a>
      </Tile>

      <Tile
        label="Services"
        icon="health"
        {...(services ? { value: down.length ? `${down.length} down` : '3 of 3', unit: down.length ? undefined : 'answering' } : { unknown: 'No health answer yet.' })}
        {...(down.length ? { tone: 'alarm' as const } : {})}
      >
        {services && (
          <ul className="ops-services" aria-label="Services">
            {(['postgres', 'redis', 'livekit'] as const).map((k) => (
              <li key={k}>
                <CheckMark status={services[k].status === 'up' ? 'ok' : 'block'}>{services[k].status === 'up' ? 'Up' : 'Down'}</CheckMark>
                <span>{SERVICE_NAMES[k]}</span>
                <span className="mono muted">
                  {services[k].ms} ms{k === 'livekit' && livekitRooms(services.livekit) !== null ? ` · ${plural(livekitRooms(services.livekit) ?? 0, 'room')}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Tile>
    </div>
  );
}

const SERVICE_NAMES = { postgres: 'Postgres', redis: 'Redis', livekit: 'LiveKit' } as const;
/** The LiveKit probe counts call rooms when LiveKit answered (apps/api/src/desk.ts probe). */
const livekitRooms = (p: AdminHealth['services']['livekit']): number | null => (typeof p.rooms === 'number' ? p.rooms : null);

// ---- Checklist ----

function Checklist({ checks }: { checks: HealthCheck[] }) {
  // Inference has its own panel above.
  const groups = groupChecks(checks).filter((g) => g.group !== 'models');
  return (
    <div className="ops-checklist">
      {groups.map(({ group, checks: list }) => {
        const bad = list.filter((c) => c.status === 'block' || c.status === 'warn').length;
        return (
          <Panel
            key={group}
            className="ops-group"
            title={GROUP_TITLES[group]}
            actions={<span className="muted ops-group-count">{bad ? `${plural(bad, 'problem')} of ${list.length}` : `${list.length} of ${list.length} OK`}</span>}
          >
            <p className="ops-group-help muted">{GROUP_HELP[group]}</p>
            <ul className="ops-checks">
              {list.map((c) => (
                <li key={`${c.group}:${c.name}`} className={`ops-check ops-check-${c.status}`}>
                  <CheckMark status={c.status} />
                  <div className="ops-check-text">
                    <p>
                      <code className="mono ops-check-name">{c.name}</code>
                      <span className="ops-check-message">{c.group === 'services' && c.name === 'telemetry' && c.status !== 'ok' ? TELEMETRY_OFF : checkMessage(c)}</span>
                    </p>
                    {c.fix && c.status !== 'ok' && (
                      <p className="ops-check-fix">
                        <span className="section-label">Fix</span> <span>{sentence(c.fix)}</span>
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </Panel>
        );
      })}
    </div>
  );
}

/** API messages are lower-case fragments ('noise isolation on'): start them with a capital. */
const sentence = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** 'SIM_DIAL off' under the name SIM_DIAL reads 'Off'; 'postgres answering (3 ms)' reads 'Answering (3 ms)'. */
const checkMessage = (c: HealthCheck) => {
  const m = c.message.toLowerCase().startsWith(`${c.name.toLowerCase()} `) ? c.message.slice(c.name.length + 1) : c.message;
  return sentence(m);
};

// ---- Metrics ----

function MetricsPanel({ health }: { health: AdminHealth | null }) {
  const off = health?.services.telemetry.status === 'off';
  return (
    <Panel title="Metrics" className={['ops-metrics', off && 'is-off'].filter(Boolean).join(' ')} actions={<GrafanaLink telemetryOff={off} />}>
      {!health ? (
        <p className="muted">Unknown until the API answers.</p>
      ) : off ? (
        <p className="ops-metrics-line">
          <CheckMark status="warn">Telemetry off</CheckMark>
          <span>{TELEMETRY_OFF}. Grafana shows nothing new until OTEL_EXPORTER_OTLP_ENDPOINT is set and pnpm otel:up runs.</span>
        </p>
      ) : (
        <p className="ops-metrics-line">
          <CheckMark status="ok">Telemetry configured</CheckMark>
          <span>Call, latency and guard metrics go to Grafana. Per-call speed is also on Quality.</span>
        </p>
      )}
      <p className="muted">
        Speed by stage and guard decisions: <LinkButton href={href.opsQuality()} variant="link">Open quality</LinkButton>
      </p>
    </Panel>
  );
}
