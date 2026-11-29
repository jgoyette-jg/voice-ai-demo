/**
 * One outbound job: why it is where it is (the gate reason), the gate rule by rule as of now, every
 * attempt it placed, and the latest dial outcome in words. Used by the S10 drawer and the job page.
 * Reads GET /api/outbound/:jobId; when that route is missing it falls back to the list row.
 */
import type { ReactNode } from 'react';
import { ApiMissingState, Button, CallLink, Chip, ErrorState, Icon, LinkButton, LoadingState, Mono, Panel, StateBadge } from '../../components/index.ts';
import { deriveOutboundStatus, endReasonWords, languageLabel, OUTBOUND_REASON_WORDS, outcomeWords } from '../../lib/derive.ts';
import { clock2, shortId, timeOfDay, weekdayTime } from '../../lib/format.ts';
import { href } from '../../lib/routes.ts';
import { useStreamCall } from '../../lib/stream.tsx';
import type { CallSummary, OutboundJob, OutboundJobDetail } from '../../lib/types.ts';
import { GATE_ORDER, GateRuleRow, nextTry, OutboundStatusBadge, usStateWords } from './status.tsx';
import type { Poll } from './usePoll.ts';

export const DNC_NOTE = 'Do-not-call is stored per queued call today: marking one does not protect another call to the same number.';


/** The sentence that says why the job is where it is. */
function gateReason(job: OutboundJob): { icon: 'gateBlocked' | 'deferred' | 'retry' | 'outbound' | 'ok' | 'error' | 'clock'; text: string } {
  const s = deriveOutboundStatus(job);
  const max = job.maxAttempts ?? 3;
  const t = nextTry(job, s);
  const when = t.primary ? `${t.primary}${t.callee ? ` (${t.callee})` : ''}` : null;
  switch (s.code) {
    case 'blocked':
      return { icon: 'gateBlocked', text: `${outcomeWords(job.outcome) ?? 'Blocked by the gate'}. Never dialed: the gate refused it before any call was placed, and it will not be tried again.` };
    case 'deferred':
      return { icon: 'deferred', text: `${outcomeWords(job.outcome) ?? 'Deferred'}. Next try ${when ?? 'at the next opening'}. The gate checks again then.` };
    case 'retry_scheduled':
      return { icon: 'retry', text: `${outcomeWords(job.outcome) ?? 'Not reached'} on attempt ${job.attempts} of ${max}. Next try ${when ?? 'soon'}.` };
    case 'dispatch_retrying':
      return { icon: 'retry', text: 'Could not start; retrying. The call service did not accept the dispatch, so the attempt was not counted.' };
    case 'calling':
      return {
        icon: 'outbound',
        text: job.dialedAt ? `Calling now: attempt ${job.attempts} of ${max}, dialed at ${timeOfDay(job.dialedAt)}.` : `Calling now: attempt ${job.attempts} of ${max}, waiting for the dialer.`,
      };
    case 'done':
      return { icon: 'ok', text: `Done: ${outcomeWords(job.outcome) ?? 'no outcome recorded'}.` };
    case 'failed':
      return { icon: 'error', text: `Not reached after ${max} tries. Last outcome: ${outcomeWords(job.outcome) ?? 'not recorded'}.` };
    default:
      return { icon: 'clock', text: 'Due now: the queue dials it next, after the gate checks it again.' };
  }
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function AttemptRow({ call, n, latest, outcome }: { call: CallSummary; n: number; latest: boolean; outcome: string | null }) {
  const live = useStreamCall(call.id);
  const c = live ?? call;
  return (
    <li className={['ob-attempt', latest && 'is-latest'].filter(Boolean).join(' ')}>
      <div className="ob-attempt-head">
        <span className="ob-attempt-n mono">#{c.outbound?.attempt ?? n}</span>
        <StateBadge state={c.state} />
        <CallLink className="mono" callId={c.id} title="Call id (first 8 characters): opens the call's summary">
          {shortId(c.id)}
        </CallLink>
        {latest && <Chip tone="neutral">Latest attempt</Chip>}
      </div>
      <p className="ob-attempt-body">
        <span className="mono">{weekdayTime(c.createdAt)}</span> your time
        {c.durationMs != null && (
          <>
            {' · '}
            <span className="mono">{clock2(c.durationMs)}</span>
          </>
        )}
        {c.state === 'ended' && <> · {endReasonWords(c.endReason)}</>}
      </p>
      {latest && outcome && <p className="ob-attempt-outcome">Dial outcome: {outcome}</p>}
      {c.identityConfirmed === true && <p className="ob-attempt-outcome">Identity confirmed on this call.</p>}
    </li>
  );
}

export function JobDetail({ jobId, row, detail }: { jobId: string; row: OutboundJob | null; detail: Poll<OutboundJobDetail> }) {
  const d = detail.data;
  const job: OutboundJob | null = d ?? row;
  const missing = detail.error?.missing === true;
  const notFound = detail.error?.status === 404 && !missing;

  if (!job) {
    if (notFound) return <ErrorState title="No such outbound job." reason="It may be older than the 50 most recently updated jobs, or the link is wrong." />;
    if (detail.error && !missing) return <ErrorState reason={detail.error.error} onRetry={detail.refresh} />;
    if (missing) return <ApiMissingState route="GET /api/outbound/:jobId" what="This job is not in the 50 most recently updated, and the job route is not on this API yet." />;
    return <LoadingState rows={4} label="Loading the job" />;
  }

  const status = deriveOutboundStatus(job);
  const reason = gateReason(job);
  const t = nextTry(job, status);
  const max = job.maxAttempts ?? 3;
  const calls = d?.calls ?? [];
  const latestOutcome = outcomeWords(job.outcome);

  return (
    <div className="ob-detail">
      <div className="ob-detail-status">
        <OutboundStatusBadge status={status} />
        <span className="muted">
          Job <Mono>{shortId(jobId)}</Mono>
        </span>
      </div>

      <section className={`ob-reason tone-${status.tone}`} aria-label="Why the job is here">
        <Icon name={reason.icon} size={18} />
        <p>{reason.text}</p>
      </section>

      <dl className="ob-facts">
        <Fact label="Patient">
          {job.label} <span className="muted">(synthetic)</span>
        </Fact>
        <Fact label="Reason">{job.reason ? (OUTBOUND_REASON_WORDS[job.reason] ?? job.reason) : <span className="muted">Not reported</span>}</Fact>
        <Fact label="Language">{job.language ? languageLabel(job.language) : <span className="muted">Not reported</span>}</Fact>
        <Fact label="State">{usStateWords(job.usState)}</Fact>
        <Fact label="Attempts">
          <Mono>
            {job.attempts} of {max}
          </Mono>
        </Fact>
        <Fact label="Next try">
          {t.primary ? (
            <>
              <Mono>{t.primary}</Mono>
              {t.callee && <span className="ob-next-callee mono muted"> {t.callee}</span>}
            </>
          ) : (
            <span className="muted">None</span>
          )}
        </Fact>
        <Fact label="Last outcome">{latestOutcome ?? <span className="muted">None yet</span>}</Fact>
        <Fact label="Phone">
          <span className="muted">Never shown on the desk</span>
        </Fact>
      </dl>

      <Panel title="Gate, as of now">
        {d ? (
          <>
            <ol className="ob-rules">
              {GATE_ORDER.map((r) => (
                <GateRuleRow key={r} rule={r} verdict={d.gate[r]} {...(r === 'timezone' && d.gate[r] === 'pass' && job.usState ? { detail: `Known: ${usStateWords(job.usState)}.` } : {})} />
              ))}
            </ol>
            <p className="field-help">The gate runs these in order and stops at the first that decides. It checks again each time the call is due.</p>
          </>
        ) : missing ? (
          <ApiMissingState route="GET /api/outbound/:jobId" what="The gate rule by rule and the attempt history are not available on this API yet." />
        ) : detail.error ? (
          <ErrorState reason={detail.error.error} onRetry={detail.refresh} />
        ) : (
          <LoadingState rows={3} label="Loading the gate" />
        )}
      </Panel>

      <Panel title="Attempts">
        {d ? (
          calls.length ? (
            <ol className="ob-attempts">
              {calls.map((c, i) => (
                <AttemptRow key={c.id} call={c} n={i + 1} latest={i === calls.length - 1} outcome={latestOutcome} />
              ))}
            </ol>
          ) : (
            <p className="muted">{status.code === 'blocked' ? 'No calls: it was never dialed.' : 'No calls placed yet.'}</p>
          )
        ) : job.callId ? (
          <p>
            Latest call{' '}
            <CallLink className="mono" callId={job.callId} title="Opens the call's summary">
              {shortId(job.callId)}
            </CallLink>
            {job.callState && (
              <>
                {' '}
                <StateBadge state={job.callState} />
              </>
            )}
          </p>
        ) : (
          <p className="muted">No call linked.</p>
        )}
      </Panel>

      <div className="ob-planned">
        <Button disabled disabledReason="Planned: needs a cancel route on the API">
          Cancel job
        </Button>
        <Button disabled icon="retry" disabledReason="Planned: needs a retry route on the API">
          Retry now
        </Button>
      </div>

      <p className="ob-note" role="note">
        <Icon name="advisory" size={16} />
        <span>{DNC_NOTE}</span>
      </p>

      {job.callId && (
        <LinkButton variant="link" href={href.historyCall(job.callId, 'outbound')} icon="external">
          Open the latest call record
        </LinkButton>
      )}
    </div>
  );
}
