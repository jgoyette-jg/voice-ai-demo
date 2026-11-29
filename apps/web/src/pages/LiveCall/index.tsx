/**
 * The live call area (lib/routes.ts):
 *   'call.live'    #/desk/call/:id          S04 workspace, S05 Return / Hang up confirms (Workspace.tsx)
 *   'call.wrapup'  #/desk/call/:id/wrap-up  S06 wrap-up (WrapUp.tsx)
 * The room lives in CallSessionProvider (lib/callSession.tsx), above the router; this page only shows
 * it. When this tab is not joined to the call, the live route says why and offers the next step:
 * Rejoin after a reload (a re-claim), back to the call this tab is on, or the call's preview.
 */
import { useEffect, useState } from 'react';
import { Button, EmptyState, InlineError, LinkButton, StateBadge } from '../../components/index.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { isWithOperator, OPERATOR_GRACE_MS } from '../../lib/derive.ts';
import { useOperator } from '../../lib/operator.tsx';
import { navigate } from '../../lib/router.ts';
import { href, useRoute } from '../../lib/routes.ts';
import { useStreamCall } from '../../lib/stream.tsx';
import { markRejoinedAfterReload } from './model.ts';
import { WrapUp } from './WrapUp.tsx';
import { Workspace } from './Workspace.tsx';
import './liveCall.css';

function Rejoin({ callId, afterReload }: { callId: string; afterReload: boolean }) {
  const { claim } = useCallSession();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setPending(true);
    setError(null);
    const r = await claim(callId);
    setPending(false);
    if (r.ok) {
      if (afterReload) markRejoinedAfterReload(callId);
      return;
    }
    if (r.status === 409) setError(r.body?.call?.operatorId ? `${r.body.call.operatorId} has this call.` : `You no longer hold this call: ${r.error}`);
    else if (r.status === 404) setError('This call no longer exists.');
    else setError(r.error);
  };
  return (
    <div className="page page-narrow lc-gate">
      <EmptyState
        icon="disconnected"
        title={afterReload ? 'This page reloaded, so you left the call room.' : 'You are not in the call room.'}
        action={
          <Button variant="primary" size="large" icon="retry" pending={pending} pendingLabel="Rejoining…" onClick={() => void run()} autoFocus>
            Rejoin
          </Button>
        }
      >
        <p>The call returns to the queue {Math.round(OPERATOR_GRACE_MS / 1000)} s after you leave the room, unless you rejoin. Captions from before you rejoin are not kept.</p>
        {error && <InlineError>{error}</InlineError>}
      </EmptyState>
    </div>
  );
}

function LiveCallRoute({ callId }: { callId: string }) {
  const session = useCallSession();
  const { operatorId } = useOperator();
  const call = useStreamCall(callId);
  const left = !session.joined && session.lastLeave?.callId === callId;

  // Left this call in this tab (ended, returned, or the reconciler took it back): show the wrap-up.
  useEffect(() => {
    if (left) navigate(href.wrapUp(callId), { replace: true });
  }, [left, callId]);

  if (session.joined?.callId === callId) return <Workspace key={callId} callId={callId} />;
  if (left) return null;

  if (session.joined)
    return (
      <div className="page page-narrow lc-gate">
        <EmptyState icon="calls" title="You are on another call." action={<LinkButton href={href.liveCall(session.joined.callId)} variant="primary" size="large">Back to your call</LinkButton>}>
          <p>Finish that call before you take this one.</p>
        </EmptyState>
      </div>
    );

  const mine = call && isWithOperator(call.state) && call.operatorId === operatorId;
  if (session.rejoinCandidate === callId || mine) return <Rejoin callId={callId} afterReload={session.rejoinCandidate === callId} />;

  if (call?.state === 'ended')
    return (
      <div className="page page-narrow lc-gate">
        <EmptyState icon="calls" title="This call has ended." action={<LinkButton href={href.desk()} variant="primary">Back to queue</LinkButton>}>
          <p>
            <StateBadge state="ended" />
          </p>
        </EmptyState>
      </div>
    );

  return (
    <div className="page page-narrow lc-gate">
      <EmptyState
        icon="calls"
        title="You are not on this call."
        action={
          <>
            <LinkButton href={href.callPreview(callId)} variant="primary">
              Open the call
            </LinkButton>{' '}
            <LinkButton href={href.desk()}>Back to queue</LinkButton>
          </>
        }
      >
        <p>{call ? <>It is <StateBadge state={call.operatorId && call.operatorId !== operatorId && isWithOperator(call.state) ? 'held_by_other' : call.state} />. Claim it from its preview to join.</> : 'Claim a call from the queue to join it.'}</p>
      </EmptyState>
    </div>
  );
}

export default function LiveCallPage() {
  const route = useRoute();
  const id = route?.params.id ?? '';
  if (route?.name === 'call.wrapup') return <WrapUp key={id} callId={id} />;
  return <LiveCallRoute callId={id} />;
}
