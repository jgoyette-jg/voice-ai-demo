/**
 * S08 Call record and audit (#/history/:callId?tab=…): what happened, what was refused, tools, latency
 * and pack, for one call. Each tab loads on its own; a missing route locks only its tab's card. The
 * card saying what the record keeps is always on the page.
 */
import { Badge, Band, Button, Chip, EmptyState, ErrorState, ApiMissingState, IconButton, LinkButton, LoadingState, Mono, Page, PageHeader, Panel, PiiMask, Tabs, type TabDef, Icon, useToast } from '../../components/index.ts';
import { callTracesUrl } from '../../lib/grafana.ts';
import { getCall, getCallEvents, getCallStages, getCallToolCalls, getCallTranscript, getOutboundJob, listCallbacks, listOutboundJobs } from '../../lib/api.ts';
import { deriveOutboundStatus, languageLabel, languagePair, OUTBOUND_REASON_WORDS } from '../../lib/derive.ts';
import { shortId } from '../../lib/format.ts';
import { useHotkeys } from '../../lib/keyboard.ts';
import { useOperator } from '../../lib/operator.tsx';
import { setHashQuery } from '../../lib/router.ts';
import { HISTORY_TABS, type HistoryTab, href, type MatchedRoute } from '../../lib/routes.ts';
import { isOlder, useDeskStream } from '../../lib/stream.tsx';
import { useNow } from '../../lib/time.ts';
import type { CallEventRow, CallSummary } from '../../lib/types.ts';
import { attemptsOf, AttemptsStrip, BriefBlock, DirectionText, durationOf, KeyFacts, Outcome, PackLink, startedText } from './parts.tsx';
import { LatencyChart, ToolCallTable } from './Stats.tsx';
import { EventTimeline } from './Timeline.tsx';
import { TranscriptAdmin, TranscriptTable } from './Transcript.tsx';
import { useApi } from './useApi.ts';
import { attemptsStrip, callbackFromEvents, CALLBACK_CHECK_NOTE, NOT_STORED_BODY, NOT_STORED_TITLE, refusedWords, ROOM_NOTE } from './words.ts';

const TAB_WORDS: Record<HistoryTab, string> = { summary: 'Summary', transcript: 'Transcript', timeline: 'Timeline', tools: 'Tools', latency: 'Latency', outbound: 'Outbound' };

function NotStoredCard() {
  return (
    <aside className="hx-not-stored" aria-label="What this record holds">
      <Icon name="piiMasked" size={20} />
      <div>
        <p className="hx-not-stored-title">{NOT_STORED_TITLE}</p>
        <p className="muted">{NOT_STORED_BODY}</p>
      </div>
    </aside>
  );
}

function CallbackLine({ e, status }: { e: CallEventRow; status: 'open' | 'done' | null }) {
  const when = typeof e.fields.when === 'string' ? e.fields.when : null;
  const last4 = typeof e.fields.phoneLast4 === 'string' ? e.fields.phoneLast4 : null;
  return (
    <li className="hx-callback">
      <span>
        <Icon name="callbacks" size={16} /> Callback requested · phone <PiiMask phone={last4} />
        {when && (
          <>
            {' '}
            · when: “{when}” <span className="muted">(as said to the AI)</span>
          </>
        )}
      </span>
      {status && (
        <Badge tone={status === 'done' ? 'live' : 'accent'} icon={status === 'done' ? 'ok' : 'clock'} outline>
          {status === 'done' ? 'Done on the callbacks list' : 'Open on the callbacks list'}
        </Badge>
      )}
    </li>
  );
}

function SummaryTab({ call, events, eventsLoading }: { call: CallSummary; events: CallEventRow[] | null; eventsLoading: boolean }) {
  const cb = events ? callbackFromEvents(events) : null;
  const statuses = useApi(cb && cb.accepted.length ? `cb:${call.id}` : null, async () => {
    const [o, d] = await Promise.all([listCallbacks('open'), listCallbacks('done')]);
    if (!o.ok) return o;
    if (!d.ok) return d;
    return { ...o, data: [...o.data, ...d.data] };
  });
  const statusOf = (seq: number) => (statuses.result?.ok ? (statuses.result.data.find((c) => c.seq === seq)?.status ?? null) : null);
  const tokens = events ? attemptsStrip(events) : [];
  return (
    <div className="hx-summary">
      <section className="hx-section">
        <h2 className="section-label">Final brief</h2>
        <BriefBlock brief={call.brief} />
      </section>
      <section className="hx-section">
        <h2 className="section-label">Callback</h2>
        {eventsLoading && !events ? (
          <LoadingState label="Checking for a callback request" />
        ) : !events ? (
          <p className="muted">Callback requests show here once the call's timeline is available on this API.</p>
        ) : cb && (cb.accepted.length || cb.refused.length) ? (
          <>
            <ul className="hx-list hx-callbacks">
              {cb.accepted.map((e) => (
                <CallbackLine key={e.seq} e={e} status={statusOf(e.seq)} />
              ))}
              {cb.refused.map((e) => (
                <li key={e.seq} className="hx-callback is-refused">
                  <span>
                    <Icon name="gateBlocked" size={16} /> A callback request was not recorded. {refusedWords(e.rejectReason)}. It is not on the callbacks list.
                  </span>
                </li>
              ))}
            </ul>
            {cb.accepted.length > 0 && (
              <p className="muted hx-small">
                {CALLBACK_CHECK_NOTE} <a href={href.callbacks()}>Open callbacks</a>
              </p>
            )}
          </>
        ) : (
          <p className="muted">No callback was requested on this call.</p>
        )}
      </section>
      <section className="hx-section">
        <h2 className="section-label">Interpreter attempts</h2>
        {tokens.length ? (
          <AttemptsStrip tokens={tokens} />
        ) : attemptsOf(call) ? (
          <p>
            <Mono>{attemptsOf(call)}</Mono> {attemptsOf(call) === 1 ? 'attempt' : 'attempts'}. <span className="muted">The order of losses and handovers needs the timeline.</span>
          </p>
        ) : (
          <p className="muted">No interpreter joined this call.</p>
        )}
      </section>
    </div>
  );
}

function OutboundTab({ call }: { call: CallSummary }) {
  // The call names its job (Phase 2 field); otherwise find the job that points at this call.
  const job = useApi(`job:${call.id}:${call.outbound?.jobId ?? ''}`, async () => {
    if (call.outbound?.jobId) return getOutboundJob(call.outbound.jobId);
    const all = await listOutboundJobs();
    if (!all.ok) return all;
    const found = all.data.find((j) => j.callId === call.id);
    if (!found) return { ok: false as const, status: 404, error: 'No outbound job points at this call.', body: null, missing: false, serverDate: all.serverDate };
    return getOutboundJob(found.id);
  });
  if (!job.result) return <LoadingState rows={3} label="Loading the outbound job" />;
  if (!job.result.ok) {
    if (job.result.missing) return <ApiMissingState route="GET /api/outbound/:jobId" what="Outbound job details are not available on this API yet." />;
    if (job.result.status === 404)
      return (
        <EmptyState icon="outbound" title="No outbound job is linked to this call.">
          The job may be older than the 50 most recent, or it was removed.
        </EmptyState>
      );
    return <ErrorState title="Could not load the outbound job." reason={job.result.error} onRetry={job.reload} />;
  }
  const j = job.result.data;
  const s = deriveOutboundStatus(j);
  const attempt = call.outbound?.attempt ?? (j.calls?.findIndex((c) => c.id === call.id) ?? -1) + 1;
  return (
    <div className="hx-stack">
      <KeyFacts
        items={[
          { label: 'Job', value: <a href={href.outboundJob(j.id)}>{j.label}</a> },
          { label: 'Status', value: <Badge tone={s.tone}>{s.label}</Badge> },
          { label: 'Latest outcome', value: s.outcome ?? 'None yet' },
          { label: 'Reason', value: (j.reason && OUTBOUND_REASON_WORDS[j.reason]) ?? j.reason ?? 'Not recorded' },
          { label: 'Language', value: j.language ? languageLabel(j.language) : 'Not recorded' },
          { label: 'This call', value: attempt > 0 ? `Try ${attempt} of ${j.maxAttempts ?? call.outbound?.maxAttempts ?? 3}` : 'Not listed on the job', mono: attempt > 0 },
        ]}
      />
      <p>
        <LinkButton href={href.outboundJob(j.id)} icon="outbound">
          Open the job
        </LinkButton>
      </p>
    </div>
  );
}

function RecordHeader({ call, events }: { call: CallSummary; events: CallEventRow[] | null }) {
  const toast = useToast();
  const now = useNow();
  const d = durationOf(call, now);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(call.id);
      toast.show('Call id copied.', { tone: 'live' });
    } catch {
      toast.show('Could not copy: the browser did not allow it.', { tone: 'error' });
    }
  };
  return (
    <>
      <PageHeader
        back={{ href: href.history(), label: 'Call history' }}
        title={
          <span className="hx-title">
            Call <Mono>{shortId(call.id)}</Mono>
            <IconButton icon="copy" label="Copy the call id" onClick={() => void copy()} />
          </span>
        }
        subtitle={ROOM_NOTE}
        actions={
          <LinkButton href={callTracesUrl(call.id)} target="_blank" rel="noopener noreferrer" variant="outline" icon="external">
            Traces in Grafana<span className="visually-hidden"> (opens in a new tab)</span>
          </LinkButton>
        }
      />
      <Panel className="hx-head-panel">
        <KeyFacts
          items={[
            { label: 'Outcome', value: <Outcome call={call} events={events} /> },
            { label: 'Direction', value: <DirectionText direction={call.direction} /> },
            { label: 'Language', value: call.brief ? languagePair(call.brief.language) : 'Not recorded' },
            { label: 'Operator', value: call.operatorId ?? 'None', mono: !!call.operatorId },
            { label: 'Started', value: startedText(call.createdAt), mono: true },
            { label: 'Ended', value: call.state === 'ended' ? (call.endedAt ? startedText(call.endedAt) : 'Time not recorded') : 'Still open', mono: call.state === 'ended' && !!call.endedAt },
            { label: d.open ? 'Open for' : 'Duration', value: d.text, mono: true },
            { label: 'Pack', value: <PackLink pack={call.pack} /> },
          ]}
        />
      </Panel>
    </>
  );
}

export function CallRecord({ route }: { route: MatchedRoute }) {
  const id = route.params.callId ?? '';
  const q = route.query.tab;
  const fetched = useApi(`call:${id}`, () => getCall(id));
  const stream = useDeskStream();
  const seen = stream.lastSeen(id);
  const base = fetched.result?.ok ? fetched.result.data : null;
  const call = base && seen && !isOlder(seen, base) ? seen : base;
  const version = call ? `${call.version ?? call.updatedAt}` : '';
  const events = useApi(call ? `ev:${id}:${version}` : null, () => getCallEvents(id), { group: `ev:${id}` });
  const tab: HistoryTab = (HISTORY_TABS as readonly string[]).includes(q ?? '') ? (q as HistoryTab) : 'summary';
  const tools = useApi(call && tab === 'tools' ? `tools:${id}:${version}` : null, () => getCallToolCalls(id), { group: `tools:${id}` });
  const { me } = useOperator();
  const transcript = useApi(call && tab === 'transcript' ? `tx:${id}:${version}` : null, () => getCallTranscript(id), { group: `tx:${id}` });
  const stages = useApi(call && tab === 'latency' ? `stages:${id}:${version}` : null, () => getCallStages(id), { group: `stages:${id}` });

  const isOutbound = call?.direction === 'outbound';
  const visible = HISTORY_TABS.filter((t) => t !== 'outbound' || isOutbound);
  const setTab = (t: HistoryTab) => setHashQuery({ tab: t === 'summary' ? undefined : t });
  useHotkeys(Object.fromEntries(visible.map((t, i) => [String(i + 1), () => setTab(t)])), { enabled: !!call });

  if (!fetched.result)
    return (
      <Page>
        <PageHeader back={{ href: href.history(), label: 'Call history' }} title="Call record" />
        <LoadingState rows={6} label="Loading the call" />
      </Page>
    );
  if (!fetched.result.ok || !call) {
    const r = fetched.result.ok ? null : fetched.result;
    return (
      <Page>
        <PageHeader back={{ href: href.history(), label: 'Call history' }} title="Call record" />
        {r?.missing ? (
          <ApiMissingState route="GET /api/calls/:id" what="A single call's record is not available on this API yet." />
        ) : r?.status === 404 ? (
          <EmptyState icon="history" title="There is no call with this id." action={<LinkButton href={href.history()}>Go to call history</LinkButton>}>
            Check the link. Call ids are the full id, not the 8 characters shown in tables.
          </EmptyState>
        ) : (
          <ErrorState title="Could not load this call." reason={r?.error ?? null} onRetry={fetched.reload} />
        )}
        <NotStoredCard />
      </Page>
    );
  }

  const evRows = events.result?.ok ? events.result.data : null;
  const refused = evRows?.filter((e) => !e.accepted).length ?? 0;
  const tabs: TabDef<HistoryTab>[] = visible.map((t) => ({
    value: t,
    label: (
      <>
        {TAB_WORDS[t]} <kbd className="hx-tab-key" aria-hidden="true">{visible.indexOf(t) + 1}</kbd>
      </>
    ),
    ...(t === 'timeline' && evRows ? { count: evRows.length } : {}),
    ...(t === 'tools' && tools.result?.ok ? { count: tools.result.data.length } : {}),
  }));
  const shownTab = visible.includes(tab) ? tab : 'summary';

  return (
    <Page className="hx-page">
      <RecordHeader call={call} events={evRows} />
      {call.state !== 'ended' && (
        <Band
          tone="neutral"
          icon="live"
          title="This call is still open."
          detail="The record grows as the call goes on. Refused events and tools may still be added."
          actions={
            <LinkButton href={href.callPreview(call.id)} icon="calls">
              Open in the queue
            </LinkButton>
          }
        />
      )}
      {refused > 0 && shownTab !== 'timeline' && (
        <p className="hx-refused-note">
          <Chip icon="gateBlocked">
            <Mono>{refused}</Mono> refused {refused === 1 ? 'event' : 'events'}
          </Chip>{' '}
          <Button variant="link" onClick={() => setTab('timeline')}>
            See them in the timeline
          </Button>
        </p>
      )}
      <Tabs<HistoryTab> label="Call record" tabs={tabs} value={shownTab} onChange={setTab}>
        {shownTab === 'summary' && <SummaryTab call={call} events={evRows} eventsLoading={events.loading} />}
        {shownTab === 'transcript' && <TranscriptTable result={transcript.result} loading={transcript.loading} onRetry={transcript.reload} />}
        {shownTab === 'transcript' && me?.role === 'admin' && (
          <TranscriptAdmin callId={call.id} hasLines={Boolean(transcript.result?.ok && transcript.result.data.length)} onDeleted={transcript.reload} />
        )}
        {shownTab === 'timeline' && <EventTimeline callId={call.id} result={events.result} loading={events.loading} onRetry={events.reload} />}
        {shownTab === 'tools' && <ToolCallTable result={tools.result} loading={tools.loading} onRetry={tools.reload} />}
        {shownTab === 'latency' && <LatencyChart result={stages.result} loading={stages.loading} onRetry={stages.reload} callerLanguage={call.brief?.language} />}
        {shownTab === 'outbound' && <OutboundTab call={call} />}
      </Tabs>
      <NotStoredCard />
    </Page>
  );
}
