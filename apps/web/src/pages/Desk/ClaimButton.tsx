/**
 * The single action slot of a row or the preview: Claim (accent fill, offered), Take over (outline,
 * ai_active), Rejoin (accent, mine), or nothing. All behavior lives in claims.tsx.
 */
import { Button, Icon, InlineError, useStreamFreshness } from '../../components/index.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { useOperator } from '../../lib/operator.tsx';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import { useNow } from '../../lib/time.ts';
import type { CallSummary } from '../../lib/types.ts';
import { useClaims } from './claims.tsx';
import { actionFor } from './queueModel.ts';

/**
 * What goes under the action: the inline claim error (409/404/400/no answer), the stale second-press
 * note, and 'You returned this call earlier'. `id` is for the button's aria-describedby.
 */
export function ClaimNotes({ call, id }: { call: CallSummary; id: string }) {
  const claims = useClaims();
  const session = useCallSession();
  const freshness = useStreamFreshness();
  useNow(1000);
  const st = claims.stateOf(call.id);
  const armed = st.armedUntil !== null && st.armedUntil > Date.now() && !st.pending;
  const releasedEarlier = session.releasedByMe.has(call.id) && call.state === 'offered';
  if (!st.failure && !armed && !releasedEarlier) return null;
  return (
    <div className="desk-claim-notes" id={id}>
      {st.failure && (
        <InlineError>
          {st.failure.text}
          {st.failure.signIn && (
            <>
              {' '}
              <a href={href.signIn()}>Choose your name</a>
            </>
          )}
        </InlineError>
      )}
      {armed && (
        <p className="desk-note tone-stale">
          <Icon name="alert" size={16} />
          <span>
            {/* Only the stable sentence is live; the ticking age sits outside the region. */}
            <span role="status">{freshness?.word ?? 'Not live'}. This call may have changed. Press again to claim it anyway.</span>
            {freshness?.detail ? <span> ({freshness.detail.replace(/^: /, '')}.)</span> : null}
          </span>
        </p>
      )}
      {releasedEarlier && !st.failure && (
        <p className="desk-note">
          <Icon name="back" size={16} />
          <span>You returned this call to the queue earlier. Claiming it again starts a new claim.</span>
        </p>
      )}
    </div>
  );
}

export function ClaimButton({ call, size = 'normal', describedBy }: { call: CallSummary; size?: 'normal' | 'large'; describedBy?: string }) {
  const { operatorId } = useOperator();
  const session = useCallSession();
  const stream = useDeskStream();
  const claims = useClaims();
  useNow(1000); // the stale arm expires on its own
  const action = actionFor(call, operatorId, session.joined?.callId ?? null);
  if (action.kind === 'none') return null;
  const st = claims.stateOf(call.id);
  const armed = st.armedUntil !== null && st.armedUntil > Date.now();
  const blocked = claims.blockedReason(call);
  const common = {
    size,
    pending: st.pending,
    disabled: blocked !== null,
    disabledReason: blocked,
    onClick: () => claims.request(call),
    'aria-describedby': describedBy,
    className: 'desk-action',
  } as const;

  if (action.kind === 'claim') {
    const label = armed ? 'Press again to claim' : stream.stale ? 'Claim (may be out of date)' : 'Claim';
    return (
      <Button {...common} variant="primary" pendingLabel="Claiming…" icon="person">
        {label}
      </Button>
    );
  }
  if (action.kind === 'takeover')
    return (
      <Button {...common} variant="outline" pendingLabel="Taking over…" icon="ai">
        Take over
      </Button>
    );
  return (
    <Button {...common} variant="primary" pendingLabel="Rejoining…" icon={action.joinedHere ? 'back' : 'retry'}>
      {action.joinedHere ? 'Back to call' : 'Rejoin'}
    </Button>
  );
}
