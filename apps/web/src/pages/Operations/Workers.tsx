/**
 * #/ops/workers (S17): every worker the API knows (its own capacity report, heartbeats, drains) and a
 * guarded Drain. The dialog lists affected calls, warns about draining the last worker, says there is
 * no undo, and needs the worker id typed. Drain is an admin write: disabled while you are on a call.
 */
import { useState } from 'react';
import { Badge, Button, CallLink, type Column, ConfirmDialog, DataTable, Icon, OnCallLockNote, Page, PageHeader, ShortId, StateBadge, StatusLine, TextField, useAnnouncer, useToast } from '../../components/index.ts';
import { drainWorker, listWorkers } from '../../lib/api.ts';
import { useOnCallLock } from '../../lib/callSession.tsx';
import { ageWords, plural, shortId, timeOfDay } from '../../lib/format.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import { useNow } from '../../lib/time.ts';
import type { WorkerInfo } from '../../lib/types.ts';
import { DRAIN_HOURS, loadShare, loadWords, othersTakingCalls, PRIVACY_NOTE, WORKER_STATE_WORDS, workerState } from './ops.ts';
import { AdminAccessState, ForgetTokenButton, LoadMeter, OpsNav } from './parts.tsx';
import { isAccessFailure, useAdminResource } from './useAdmin.ts';

const POLL_MS = 10_000;
const DRAIN_MS = DRAIN_HOURS * 3_600_000;

export default function WorkersView() {
  const workers = useAdminResource(listWorkers, POLL_MS);
  const lock = useOnCallLock();
  const [draining, setDraining] = useState<WorkerInfo | null>(null);
  const [done, setDone] = useState<{ id: string; since: string | null } | null>(null);
  const now = useNow(5000);
  const access = isAccessFailure(workers.failure) ? workers.failure : null;
  const list = workers.data;

  const columns: Column<WorkerInfo>[] = [
    { key: 'id', header: 'Worker', cell: (w) => <span className="mono ops-worker-id">{w.id}</span> },
    { key: 'role', header: 'Role', cell: (w) => <span className="ops-role">{w.role}</span> },
    { key: 'state', header: 'State', cell: (w) => <WorkerStateCell w={w} now={now} /> },
    { key: 'load', header: 'Load', cell: (w) => <LoadMeter share={loadShare(w)} words={loadWords(w)} />, width: 200 },
    { key: 'calls', header: 'Calls', cell: (w) => <WorkerCalls w={w} /> },
    {
      key: 'report',
      header: 'Last report',
      cell: (w) => (w.reportedAt ? <span className="mono">{ageWords(now - Date.parse(w.reportedAt))} ago</span> : <span className="muted">Heartbeats only</span>),
    },
    {
      key: 'action',
      header: <span className="visually-hidden">Actions</span>,
      align: 'right',
      cell: (w) => (
        <Button
          variant="outline"
          size="small"
          icon="deferred"
          onClick={() => setDraining(w)}
          disabled={lock.locked || !!w.drainingSince}
          disabledReason={w.drainingSince ? null : lock.locked ? 'On a call' : null}
          aria-label={`Drain ${w.id}`}
          title={w.drainingSince ? 'Already draining' : lock.locked ? lock.reason : undefined}
        >
          {w.drainingSince ? 'Draining' : 'Drain…'}
        </Button>
      ),
    },
  ];

  const total = list?.length ?? 0;
  const drainingCount = list?.filter((w) => w.drainingSince).length ?? 0;

  return (
    <Page className="ops-page">
      <PageHeader
        title="Workers"
        subtitle={list ? `${plural(total, 'worker')}, ${drainingCount} draining. Ids, capacity and call ids only.` : 'Which workers carry calls, how full they are, and which are draining.'}
        actions={
          <>
            <ForgetTokenButton onForget={() => void workers.reload()} />
            {!access && (
              <Button icon="retry" onClick={() => void workers.reload()} pending={workers.loading} pendingLabel="Refreshing…">
                Refresh
              </Button>
            )}
          </>
        }
      />
      <OpsNav current="ops.workers" />
      {lock.locked && <OnCallLockNote reason={`${lock.reason} Draining stays off until then.`} />}

      {access ? (
        <AdminAccessState failure={access} route="GET /admin/workers" onRetry={workers.reload} />
      ) : (
        <>
          {done && (
            <StatusLine tone="check">
              Worker <span className="mono">{done.id}</span>{' '}
              {done.since ? (
                <>
                  draining since <span className="mono">{timeOfDay(done.since)}</span>. The drain lapses at <span className="mono">{timeOfDay(Date.parse(done.since) + DRAIN_MS)}</span>.
                </>
              ) : (
                'was asked to drain, but the API did not confirm a start time. Refresh to check.'
              )}
            </StatusLine>
          )}
          {workers.failure && list && <StatusLine tone="check">Not updated: {workers.failure.error}</StatusLine>}
          <DataTable
            label="Workers"
            columns={columns}
            rows={list}
            rowKey={(w) => w.id}
            loading={workers.loading}
            error={workers.failure}
            missingRoute="GET /admin/workers"
            onRetry={() => void workers.reload()}
            keyboard={false}
            empty={
              <div className="state state-missing" role="status">
                <Icon name="workers" size={20} />
                <div>
                  <p className="state-title">No worker has reported.</p>
                  <p className="state-body">Interpreters report about every second while they run. With none, no interpreter can join a call: start them with pnpm dev.</p>
                </div>
              </div>
            }
            footer={list && list.length > 0 ? <span>Load is what each worker last reported to LiveKit: the larger of CPU and call slots in use.</span> : undefined}
          />
        </>
      )}

      <p className="ops-privacy" role="note">
        <Icon name="piiMasked" />
        <span>{PRIVACY_NOTE}</span>
      </p>

      {draining && list && (
        <DrainDialog
          worker={draining}
          workers={list}
          onCancel={() => setDraining(null)}
          onDrained={(since) => {
            setDone({ id: draining.id, since });
            setDraining(null);
            void workers.reload();
          }}
        />
      )}
    </Page>
  );
}

function WorkerStateCell({ w, now }: { w: WorkerInfo; now: number }) {
  const s = workerState(w);
  if (s === 'draining' && w.drainingSince) {
    const ends = Date.parse(w.drainingSince) + DRAIN_MS;
    return (
      <span className="ops-worker-state">
        <Badge tone="check" icon="deferred" outline>
          {WORKER_STATE_WORDS.draining}
        </Badge>
        <span className="muted">
          since <span className="mono">{timeOfDay(w.drainingSince)}</span>
          {ends > now ? (
            <>
              , lapses <span className="mono">{timeOfDay(ends)}</span>
            </>
          ) : null}
        </span>
      </span>
    );
  }
  if (s === 'full')
    return (
      <Badge tone="check" icon="alert" outline>
        {WORKER_STATE_WORDS.full}
      </Badge>
    );
  if (s === 'unreported')
    return (
      <Badge tone="stale" icon="dot" outline>
        {WORKER_STATE_WORDS.unreported}
      </Badge>
    );
  return (
    <Badge tone="live" icon="ok">
      {WORKER_STATE_WORDS.accepting}
    </Badge>
  );
}

function WorkerCalls({ w }: { w: WorkerInfo }) {
  if (!w.calls.length) return <span className="muted">None</span>;
  return (
    <ul className="ops-worker-calls">
      {w.calls.map((c) => (
        <li key={`${c.callId}:${c.attempt}:${c.role}`}>
          <CallLink callId={c.callId} aria-label={`Call ${shortId(c.callId)}: ${c.role === 'standby' ? 'standby for' : 'interpreting as'} interpreter ${c.attempt}`}>
            <ShortId id={c.callId} />
          </CallLink>
          <span className="muted">
            {c.role === 'standby' ? 'standby' : 'interpreter'} <span className="mono">#{c.attempt}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function DrainDialog({ worker, workers, onCancel, onDrained }: { worker: WorkerInfo; workers: WorkerInfo[]; onCancel: () => void; onDrained: (since: string | null) => void }) {
  const [typed, setTyped] = useState('');
  const toast = useToast();
  const announce = useAnnouncer();
  const stream = useDeskStream();
  const lock = useOnCallLock();
  const others = othersTakingCalls(workers, worker.id);
  const last = others.length === 0;
  const matches = typed.trim() === worker.id;
  const callCount = new Set(worker.calls.map((c) => c.callId)).size;

  return (
    <ConfirmDialog
      open
      variant="destructive"
      title={
        <>
          Drain worker <span className="mono">{worker.id}</span>?
        </>
      }
      confirmLabel="Drain worker"
      pendingLabel="Draining…"
      cancelLabel="Keep it running"
      confirmDisabled={!matches || lock.locked}
      confirmDisabledReason={lock.locked ? lock.reason : 'Type the worker id first.'}
      onCancel={onCancel}
      onConfirm={async () => {
        const r = await drainWorker(worker.id);
        if (!r.ok) return r.missing ? 'POST /admin/workers/:id/drain is not available on this API.' : r.error;
        const words = `Worker ${worker.id} is draining.`;
        toast.show(words, { tone: 'check' });
        announce(words);
        onDrained(r.data.drainingSince);
        return null;
      }}
    >
      <div className="ops-drain">
        <p>
          It stops taking calls. {callCount ? `Each of its ${plural(callCount, 'call')} hands over to another worker at the next pause, and the operator on it sees ` : 'It carries no calls right now. Calls that would have come to it go to other workers.'}
          {callCount ? <span className="ops-quote">Switching interpreter</span> : null}
          {callCount ? '.' : null}
        </p>

        {worker.calls.length > 0 && (
          <div>
            <h3 className="section-label">Affected calls</h3>
            <ul className="ops-drain-calls">
              {worker.calls.map((c) => {
                const call = stream.get(c.callId);
                return (
                  <li key={`${c.callId}:${c.attempt}:${c.role}`}>
                    <ShortId id={c.callId} />
                    <span>
                      {c.role === 'standby' ? 'Standby for' : 'Interpreting as'} interpreter <span className="mono">#{c.attempt}</span>
                    </span>
                    {call ? <StateBadge state={call.state} /> : <span className="muted">State not in the live list</span>}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {last ? (
          <div className="ops-drain-warning" role="alert">
            <Icon name="alert" size={20} />
            <div>
              <p className="ops-drain-warning-title">This is the last {worker.role} worker taking calls.</p>
              <p>
                After the drain, no {worker.role} can join a new call or replace a lost one
                {callCount ? ', and its calls have nowhere to hand over: those callers lose translation' : ''}. Start another worker first if you can.
              </p>
            </div>
          </div>
        ) : (
          <p className="muted">
            {plural(others.length, `other ${worker.role} worker`)} still taking calls: <span className="mono">{others.map((o) => o.id).join(', ')}</span>.
          </p>
        )}

        <p className="ops-drain-undo">
          <strong>No undo; the drain lasts {DRAIN_HOURS} hour.</strong>
        </p>

        <TextField
          label={
            <>
              Type <span className="mono">{worker.id}</span> to confirm
            </>
          }
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          mono
          help={typed && !matches ? 'Does not match the worker id yet.' : undefined}
        />
      </div>
    </ConfirmDialog>
  );
}
