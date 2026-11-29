/**
 * S10 Outbound jobs: every reminder or lab-results job, with blocked, deferred and retry-scheduled kept
 * apart. Polls GET /api/outbound every 5 s while visible. The phone column never exists.
 */
import { useMemo } from 'react';
import {
  type Column,
  CallLink,
  ConfigMissingState,
  DataTable,
  Drawer,
  EmptyState,
  Icon,
  LinkButton,
  Page,
  PageHeader,
  SimModeChip,
  StateBadge,
} from '../../components/index.ts';
import { getOutboundJob, listOutboundJobs } from '../../lib/api.ts';
import { useConfig } from '../../lib/config.tsx';
import { deriveOutboundStatus, OUTBOUND_REASON_WORDS, type OutboundStatus } from '../../lib/derive.ts';
import { ageWords, shortId } from '../../lib/format.ts';
import { setHashQuery } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import { useNow } from '../../lib/time.ts';
import type { OutboundJob, OutboundJobDetail, OutboundStatusCode } from '../../lib/types.ts';
import { JobDetail } from './JobDetail.tsx';
import { isStatusCode, NextTryCell, OutboundStatusBadge, STATUS_FILTERS, STATUS_ICON } from './status.tsx';
import { usePoll } from './usePoll.ts';

export const POLL_MS = 5000;

interface Row {
  job: OutboundJob;
  status: OutboundStatus;
}

/** 'Updated 3 s ago', or the reason polling stopped. */
function Freshness({ updatedAt, error, onRetry }: { updatedAt: number | null; error: string | null; onRetry: () => void }) {
  useNow(1000);
  if (error)
    return (
      <span className="ob-fresh is-failed">
        <Icon name="disconnected" size={16} />
        <span>
          {/* The reason is live; the ticking age beside it is not, or it would be announced every second. */}
          <span role="status">Not updating: {error}.</span>
          {updatedAt !== null && <span> Showing what was loaded {ageWords(Date.now() - updatedAt)} ago.</span>}
        </span>
        <button type="button" className="btn btn-link" onClick={onRetry}>
          Try again
        </button>
      </span>
    );
  if (updatedAt === null) return null;
  return (
    <span className="ob-fresh" role="status" aria-live="off">
      Updated <span className="mono">{ageWords(Date.now() - updatedAt)}</span> ago · checks every 5 s
    </span>
  );
}

function CallCell({ job }: { job: OutboundJob }) {
  const { get } = useDeskStream();
  if (!job.callId) return <span className="muted" aria-label="No call">–</span>;
  const state = get(job.callId)?.state ?? job.callState;
  return (
    <span className="ob-call">
      {state && <StateBadge state={state} />}
      <CallLink className="mono" callId={job.callId} title="Call id (first 8 characters): opens the call's summary">
        {shortId(job.callId)}
      </CallLink>
    </span>
  );
}

export function JobsPage({ openJobId, statusFilter }: { openJobId: string | null; statusFilter: string | undefined }) {
  const { config } = useConfig();
  const list = usePoll(listOutboundJobs, POLL_MS, 'outbound-jobs');
  const filterRaw = statusFilter;
  const filter: OutboundStatusCode | null = isStatusCode(filterRaw) ? filterRaw : null;
  const detail = usePoll<OutboundJobDetail>(openJobId ? () => getOutboundJob(openJobId) : null, POLL_MS, `job:${openJobId ?? ''}`);

  const rows = useMemo<Row[] | null>(() => list.data?.map((job) => ({ job, status: deriveOutboundStatus(job) })) ?? null, [list.data]);
  const counts = useMemo(() => {
    const c: Partial<Record<OutboundStatusCode, number>> = {};
    for (const r of rows ?? []) c[r.status.code] = (c[r.status.code] ?? 0) + 1;
    return c;
  }, [rows]);
  const shown = useMemo(() => (rows && filter ? rows.filter((r) => r.status.code === filter) : rows), [rows, filter]);

  const notConfigured = config?.outboundConfigured === false;
  const open = (id: string | null) => setHashQuery({ job: id });
  const index = shown && openJobId ? shown.findIndex((r) => r.job.id === openJobId) : -1;
  const step = (d: number) => {
    if (!shown?.length) return;
    const next = shown[(index + d + shown.length) % shown.length];
    if (next) open(next.job.id);
  };
  const openRow = rows?.find((r) => r.job.id === openJobId)?.job ?? null;

  const columns: Column<Row>[] = [
    {
      key: 'label',
      header: 'Patient',
      cell: (r) => (
        <span className="ob-label">
          <span className="ob-label-name">{r.job.label}</span> <span className="muted">(synthetic)</span>
        </span>
      ),
    },
    { key: 'status', header: 'Status', cell: (r) => <OutboundStatusBadge status={r.status} /> },
    { key: 'reason', header: 'Reason', cell: (r) => (r.job.reason ? (OUTBOUND_REASON_WORDS[r.job.reason] ?? r.job.reason) : <span className="muted">–</span>) },
    {
      key: 'attempts',
      header: 'Attempts',
      className: 'mono',
      cell: (r) => (
        <span>
          {r.job.attempts} of {r.job.maxAttempts ?? 3}
        </span>
      ),
    },
    { key: 'next', header: 'Next try', cell: (r) => <NextTryCell job={r.job} status={r.status} /> },
    { key: 'outcome', header: 'Last outcome', cell: (r) => r.status.outcome ?? <span className="muted">None yet</span> },
    { key: 'call', header: 'Call', cell: (r) => <CallCell job={r.job} /> },
  ];

  const empty = filter ? (
    <EmptyState title={`No jobs are ${STATUS_FILTERS.find((f) => f.code === filter)?.label.toLowerCase()} right now.`} action={<button type="button" className="btn btn-secondary" onClick={() => setHashQuery({ status: null })}>Show all jobs</button>} />
  ) : notConfigured ? (
    <ConfigMissingState title="Outbound calling is not set up on this API.">
      <p>The API was started without the outbound queue, so it lists no jobs and cannot queue one.</p>
    </ConfigMissingState>
  ) : (
    <EmptyState
      icon="outbound"
      title="No outbound calls yet. Queue one to a simulated 212-555-01xx number."
      action={
        <LinkButton variant="primary" href={href.outboundNew()} icon="outbound">
          New outbound call
        </LinkButton>
      }
    />
  );

  return (
    <Page className="ob-page">
      <PageHeader
        title="Outbound jobs"
        subtitle="Reminder and lab-results calls the clinic places. Blocked, deferred and retry-scheduled jobs are kept apart."
        actions={
          <>
            <SimModeChip simDial={config?.simDial ?? null} />
            <LinkButton variant="primary" href={href.outboundNew()} icon="outbound">
              New outbound call
            </LinkButton>
          </>
        }
      />

      <div className="ob-toolbar">
        <div className="ob-filters" role="group" aria-label="Filter by status">
          <button type="button" className={['ob-filter', !filter && 'is-on'].filter(Boolean).join(' ')} aria-pressed={!filter} onClick={() => setHashQuery({ status: null })}>
            <span>All</span>
            <span className="mono">{rows?.length ?? '–'}</span>
          </button>
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.code}
              type="button"
              className={['ob-filter', filter === f.code && 'is-on', !counts[f.code] && 'is-zero'].filter(Boolean).join(' ')}
              aria-pressed={filter === f.code}
              onClick={() => setHashQuery({ status: filter === f.code ? null : f.code })}
            >
              <Icon name={STATUS_ICON[f.kind]} size={16} />
              <span>{f.label}</span>
              <span className="mono">{rows ? (counts[f.code] ?? 0) : '–'}</span>
            </button>
          ))}
        </div>
        <Freshness updatedAt={list.updatedAt} error={list.error ? list.error.error : null} onRetry={list.refresh} />
      </div>

      <DataTable<Row>
        label="Outbound jobs"
        columns={columns}
        rows={shown}
        rowKey={(r) => r.job.id}
        loading={list.loading}
        error={list.error}
        missingRoute="GET /api/outbound"
        onRetry={list.refresh}
        onOpen={(r) => open(r.job.id)}
        selectedKey={openJobId}
        stale={!!list.error && !!list.data}
        staleText="Not updating: these may be out of date."
        empty={empty}
        footer={<span className="muted">Showing the 50 most recently updated (API limit).</span>}
      />

      <Drawer
        open={openJobId !== null}
        onClose={() => open(null)}
        title={openRow?.label ?? detail.data?.label ?? 'Outbound job'}
        {...(shown && shown.length > 1 && index >= 0 ? { onPrev: () => step(-1), onNext: () => step(1) } : {})}
        footer={
          openJobId && (
            <LinkButton variant="link" href={href.outboundJob(openJobId)} icon="external">
              Open as a page
            </LinkButton>
          )
        }
      >
        {openJobId && <JobDetail jobId={openJobId} row={openRow} detail={detail} />}
      </Drawer>
    </Page>
  );
}
