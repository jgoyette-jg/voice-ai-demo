/**
 * S06 Wrap-up: why the operator left and what is unresolved. Headline by cause (wrapUpHeadline),
 * duration, interpreter attempts, held sentences and how many were marked read back, a warning for
 * each one that was not, unticked open questions, the callback decision, and 'Back to queue'.
 * Held sentences and read-back marks come from this tab's session (useCallSession().lastLeave); the
 * transcript itself is kept with the call record (Transcript tab).
 */
import { useEffect, useRef, useState } from 'react';
import { ApiMissingState, Button, Chip, EmptyState, Icon, InlineError, LinkButton, Mono, PiiMask, StateBadge, StatusLine } from '../../components/index.ts';
import { getCall, listCallbacks, setCallbackStatus } from '../../lib/api.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { useConfig } from '../../lib/config.tsx';
import { directionLabel, endReasonWords, isWithOperator, type LeaveCause, wrapUpHeadline } from '../../lib/derive.ts';
import { clock2, plural, shortId, timeOfDay } from '../../lib/format.ts';
import { useHotkeys } from '../../lib/keyboard.ts';
import { navigate } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import type { CallbackRequest, CallSummary } from '../../lib/types.ts';
import { flagSentence } from './Captions.tsx';
import { callerLanguageOf, readFlagAcks, readTicks } from './model.ts';

function useFinalCall(callId: string, known: CallSummary | undefined) {
  const [fetched, setFetched] = useState<CallSummary | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'missing' | 'error'>('loading');
  // Ask again whenever the stream shows a newer version: the end reason and duration land last.
  const version = known?.version ?? known?.updatedAt;
  useEffect(() => {
    let live = true;
    void getCall(callId).then((r) => {
      if (!live) return;
      if (r.ok) {
        setFetched(r.data);
        setStatus('ok');
      } else setStatus(r.missing ? 'missing' : 'error');
    });
    return () => {
      live = false;
    };
  }, [callId, version]);
  const newest = !fetched ? known : !known ? fetched : (fetched.version ?? 0) >= (known.version ?? 0) && fetched.updatedAt >= known.updatedAt ? fetched : known;
  return { call: newest, status };
}

function CallbackDecision({ callId, unresolved }: { callId: string; unresolved: number }) {
  const { feature, status: configStatus } = useConfig();
  const [rows, setRows] = useState<CallbackRequest[] | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'missing' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [rowError, setRowError] = useState<Record<number, string>>({});

  const load = async () => {
    setState('loading');
    const [open, done] = await Promise.all([listCallbacks('open'), listCallbacks('done')]);
    if (!open.ok) {
      setState(open.missing ? 'missing' : 'error');
      setError(open.error);
      return;
    }
    setRows([...open.data, ...(done.ok ? done.data : [])].filter((c) => c.callId === callId));
    setState('ok');
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callId]);

  const set = async (c: CallbackRequest, next: 'open' | 'done') => {
    setBusy(c.seq);
    const r = await setCallbackStatus(c.seq, next);
    setBusy(null);
    if (!r.ok) {
      setRowError((e) => ({ ...e, [c.seq]: r.status === 404 ? 'This callback request no longer exists.' : r.error }));
      return;
    }
    setRowError((e) => ({ ...e, [c.seq]: '' }));
    setRows((prev) => prev?.map((x) => (x.seq === c.seq ? { ...x, status: r.data.status, doneAt: r.data.doneAt } : x)) ?? null);
  };

  const planned = (
    <Button size="large" disabled disabledReason="Planned: the desk cannot schedule a callback yet. The AI records callback requests during the call.">
      Schedule callback
    </Button>
  );

  return (
    <section className="lc-wrap-section" aria-labelledby="lc-callback-heading">
      <h2 className="section-label" id="lc-callback-heading">
        Callback
      </h2>
      {state === 'missing' || (configStatus === 'ok' && !feature('callbacks')) ? (
        <ApiMissingState route="GET /api/callbacks" what="Callback requests for this call cannot be shown." />
      ) : state === 'loading' ? (
        <StatusLine>Checking for callback requests…</StatusLine>
      ) : state === 'error' ? (
        <>
          <InlineError>Could not load callback requests: {error}</InlineError>
          <Button onClick={() => void load()} icon="retry">
            Retry
          </Button>
        </>
      ) : rows && rows.length > 0 ? (
        <ul className="lc-callbacks">
          {rows.map((c) => (
            <li key={c.seq} className="lc-callback">
              <div>
                <p>
                  <strong>Callback requested</strong> at <Mono>{timeOfDay(c.requestedAt)}</Mono>: when “{c.when}”, <PiiMask phone={c.phoneLast4} />
                </p>
                <p className="muted lc-small">{c.status === 'done' ? <>Marked done at {c.doneAt ? <Mono>{timeOfDay(c.doneAt)}</Mono> : 'an unknown time'}</> : 'Open: shown on the Callbacks list until someone marks it done.'}</p>
                {rowError[c.seq] && <InlineError>{rowError[c.seq]}</InlineError>}
              </div>
              {c.status === 'open' ? (
                <Button size="large" variant="outline" pending={busy === c.seq} pendingLabel="Saving…" onClick={() => void set(c, 'done')}>
                  Mark done
                </Button>
              ) : (
                <Button size="large" variant="ghost" pending={busy === c.seq} pendingLabel="Saving…" onClick={() => void set(c, 'open')}>
                  Reopen
                </Button>
              )}
            </li>
          ))}
          <li className="lc-small">
            <a href={href.callbacks({ status: 'open' })}>Open the Callbacks list</a>
          </li>
        </ul>
      ) : (
        <>
          <p>The AI recorded no callback request on this call.</p>
          {unresolved > 0 && <p>If the caller needs a call back about the doses that were not read back, tell the clinic: the desk cannot schedule one yet.</p>}
          {planned}
        </>
      )}
    </section>
  );
}

export function WrapUp({ callId }: { callId: string }) {
  const session = useCallSession();
  const stream = useDeskStream();
  const { feature } = useConfig();
  const leave = session.lastLeave?.callId === callId ? session.lastLeave : null;
  const seen = leave?.call ?? stream.lastSeen(callId) ?? stream.get(callId);
  const { call, status } = useFinalCall(callId, seen);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);

  const waiting = stream.calls.filter((c) => c.state === 'offered').length;
  const goBack = () => navigate(href.desk());
  useHotkeys({ Enter: goBack });

  const cause: LeaveCause | null = leave?.cause ?? (call?.state === 'ended' ? { kind: 'ended', reason: call.endReason } : null);

  if (!leave && !call)
    return (
      <div className="page page-narrow lc-wrap">
        {status === 'loading' ? (
          <StatusLine>Loading the call…</StatusLine>
        ) : (
          <EmptyState icon="calls" title="This tab has no wrap-up for that call." action={<LinkButton href={href.desk()} variant="primary">Back to queue</LinkButton>}>
            <p>Wrap-up shows what happened on a call you were on in this tab. {status === 'error' ? 'The call could not be loaded.' : null}</p>
          </EmptyState>
        )}
      </div>
    );

  // Opened for a call that is still going and was never left here.
  if (!cause && call) {
    const mineElsewhere = session.joined?.callId === callId;
    return (
      <div className="page page-narrow lc-wrap">
        <EmptyState
          icon="calls"
          title={mineElsewhere ? 'You are still on this call.' : 'This call has not ended.'}
          action={
            mineElsewhere ? (
              <LinkButton href={href.liveCall(callId)} variant="primary">
                Back to call
              </LinkButton>
            ) : (
              <LinkButton href={href.callPreview(callId)} variant="primary">
                Open the call
              </LinkButton>
            )
          }
        >
          <p>
            It is <StateBadge state={call.state} />. Wrap-up appears once you leave a call.
          </p>
        </EmptyState>
      </div>
    );
  }

  const room = leave?.room;
  const attention = room?.attention ?? [];
  const held = attention.length;
  const readBack = attention.filter((a) => a.ack?.how === 'read_back').length;
  const askedRepeat = attention.filter((a) => a.ack?.how === 'asked_repeat').length;
  const unacked = attention.filter((a) => !a.ack).sort((a, b) => a.at - b.at);
  const captions = new Map((room?.captions ?? []).map((c) => [c.key, c]));
  const flagAcks = readFlagAcks(callId);
  const unackedFlags = (room?.captions ?? []).filter((c) => c.flag && c.flag.kind !== 'before' && !flagAcks[c.key]);
  const ticks = readTicks(callId);
  const unticked = (call?.brief?.openQuestions ?? []).filter((q) => !ticks[q]);
  const callerLanguage = callerLanguageOf(call ?? undefined);

  const ended = cause?.kind === 'ended';
  const durationMs = !ended || !call ? null : (call.durationMs ?? (call.endedAt ? Date.parse(call.endedAt) : (leave?.at ?? Date.parse(call.updatedAt))) - Date.parse(call.createdAt));
  const yourTimeMs = leave && room?.joinedAt ? leave.at - room.joinedAt : null;
  const attempts = call ? Math.max(call.bridgeAttempt, call.lastAttempt ?? 0) : null;
  const stillWithAi = call && !ended && (call.state === 'offered' || call.state === 'ai_active');

  return (
    <div className="page page-narrow lc-wrap">
      <article className="panel lc-wrap-card" aria-labelledby="lc-wrap-title">
        <header className="lc-wrap-head">
          <p className="section-label">Wrap-up</p>
          <h1 className="page-title" id="lc-wrap-title" ref={heading} tabIndex={-1}>
            {cause ? wrapUpHeadline(cause) : 'Call ended'}
          </h1>
          <p className="lc-wrap-sub">
            {ended ? <StateBadge state="ended" /> : call ? <StateBadge state={call.state} /> : null}
            {ended && call?.endReason && <span>{endReasonWords(call.endReason)}</span>}
            {cause?.kind === 'ended' && cause.reason === 'operator' && (
              // The hang-up event records the operator; this tab knows when it was this tab that sent it.
              <span className="muted">{leave?.cause.kind === 'ended' && leave.cause.reason === 'operator' ? 'You ended it.' : 'Ended from the desk: the call record shows who.'}</span>
            )}
            <Chip mono title="Call id (first 8 characters)">
              {shortId(callId)}
            </Chip>
            {call?.direction && (
              <span className="muted">
                <Icon name={call.direction === 'outbound' ? 'outbound' : 'inbound'} size={16} /> {call.direction === 'outbound' ? 'Outbound' : 'Inbound'}
              </span>
            )}
          </p>
        </header>

        {cause?.kind === 'released_by_me' && <p>The AI took the caller back and keeps them on the line until someone claims the call. Anyone on the desk, including you, can claim it again from the queue.</p>}
        {cause?.kind === 'released_by_reconciler' && <p>Your browser left the call room and did not come back within 15 s, so the call went back to the queue{stillWithAi ? ' and the AI has the caller again' : ''}.</p>}

        <dl className="lc-wrap-facts">
          {durationMs !== null && (
            <div>
              <dt>Duration</dt>
              <dd>
                <Mono>{clock2(durationMs)}</Mono>
              </dd>
            </div>
          )}
          {yourTimeMs !== null && (
            <div>
              <dt>You were on the call</dt>
              <dd>
                <Mono>{clock2(yourTimeMs)}</Mono>
              </dd>
            </div>
          )}
          {attempts !== null && (
            <div>
              <dt>Interpreters used</dt>
              <dd>
                <Mono>{attempts}</Mono>
              </dd>
            </div>
          )}
          <div>
            <dt>Held sentences</dt>
            <dd>
              {room ? (
                <>
                  <Mono>{held}</Mono>, marked read back <Mono>{readBack}</Mono>
                  {askedRepeat > 0 && (
                    <>
                      , asked to repeat <Mono>{askedRepeat}</Mono>
                    </>
                  )}
                </>
              ) : (
                <span className="muted">not known in this tab</span>
              )}
            </dd>
          </div>
        </dl>

        {unacked.length > 0 && (
          <div className="lc-wrap-warn" role="alert">
            <p className="lc-wrap-warn-head">
              <Icon name="held" size={20} />
              <span>
                {unacked.length === 1 ? '1 held sentence was' : `${unacked.length} held sentences were`} not marked read back:
              </span>
            </p>
            <ul>
              {unacked.map((a) => {
                const c = captions.get(a.captionKey);
                return (
                  <li key={a.key}>
                    {c?.source ? <>“{c.source}”</> : <span className="muted">sentence text not kept</span>} (<Mono>{timeOfDay(a.at, { seconds: true })}</Mono>) <span className="muted">· {a.kind === 'no_translation' ? 'no translation came back' : 'not spoken'} · {directionLabel(a.speaker, callerLanguage)}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {unackedFlags.length > 0 && (
          <div className="lc-wrap-warn is-heard">
            <p className="lc-wrap-warn-head">
              <Icon name="alreadyHeard" size={20} />
              <span>{plural(unackedFlags.length, 'already-heard flag')} not marked read back:</span>
            </p>
            <ul>
              {unackedFlags.map((c) => (
                <li key={c.key}>
                  “{c.source}” (<Mono>{timeOfDay(c.receivedAt, { seconds: true })}</Mono>) <span className="muted">· {flagSentence(c.flag!)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {unticked.length > 0 && (
          <section className="lc-wrap-section">
            <h2 className="section-label">The AI could not establish, and you did not tick</h2>
            <ul className="lc-wrap-list">
              {unticked.map((q) => (
                <li key={q}>{q}</li>
              ))}
            </ul>
          </section>
        )}

        <CallbackDecision callId={callId} unresolved={unacked.length} />

        <p className="lc-wrap-note">
          <Icon name="piiMasked" size={16} />
          <span>The transcript is kept on the call record.{!room ? ' This tab was not on the call, so held sentences and read-back marks are not shown.' : ''}</span>
        </p>

        <footer className="lc-wrap-actions">
          <LinkButton href={href.desk()} variant="primary" size="large" aria-keyshortcuts="Enter">
            Back to queue ({waiting} waiting)
          </LinkButton>
          {feature('history') ? (
            <LinkButton href={href.historyCall(callId)} size="large" variant="outline">
              Open record
            </LinkButton>
          ) : (
            <Button size="large" disabled disabledReason="Planned: needs GET /api/calls?include=ended">
              Open record
            </Button>
          )}
        </footer>
      </article>
      {session.isJoined && session.joined?.callId !== callId && (
        <p className="muted">
          You are on another call. <a href={href.liveCall(session.joined!.callId)}>Back to that call</a>
        </p>
      )}
      {call && isWithOperator(call.state) && call.operatorId && !ended && cause?.kind !== 'released_by_me' && <p className="muted">The call is now with {call.operatorName ?? call.operatorId}.</p>}
    </div>
  );
}
