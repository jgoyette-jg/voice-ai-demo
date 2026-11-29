/**
 * Claim, take over and rejoin for the whole queue (ClaimButton states, S02). One store, so the row
 * and the preview show the same pending state and the same inline error, and the C key goes through
 * the same path as a click:
 *   - stale list: the first press arms ('Press again to claim'), the second claims;
 *   - take over: a confirm first (with the outbound identity warning);
 *   - pending: 'Claiming…', the row is locked;
 *   - 409: '<name> has this call.' and the row shows the API's copy of the call until the stream catches up;
 *   - 404 'This call has already ended.'; 400 'Choose your name again.'
 * On ok, CallSessionProvider joins and the page goes to the live call.
 */
import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Band, ConfirmDialog, useToast } from '../../components/index.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { useOperator } from '../../lib/operator.tsx';
import { navigate } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import type { CallSummary } from '../../lib/types.ts';
import { actionFor, type ClaimFailure, claimFailure } from './queueModel.ts';

/** How long a first press on a stale list stays armed. */
export const ARM_MS = 8_000;
export const JOINED_ELSEWHERE = 'You are on another call. Finish it first.';
export const IDENTITY_WARNING = 'Identity not confirmed. Do not say why the clinic called until they confirm who they are.';
export const TAKE_OVER_WARNING = 'The AI is still talking. You will join without a summary or a known language.';

export interface RowClaimState {
  pending: boolean;
  /** Browser ms until which a stale first press counts. */
  armedUntil: number | null;
  failure: ClaimFailure | null;
}

const IDLE: RowClaimState = { pending: false, armedUntil: null, failure: null };

interface DeskClaims {
  stateOf(id: string): RowClaimState;
  /** The row action, as a click or the C key. */
  request(call: CallSummary): void;
  /** A copy of the call from a 409 response, newer than the stream's until the stream catches up. */
  overrides: ReadonlyMap<string, CallSummary>;
  /** Why this call's action is unavailable here (on another call), or null. */
  blockedReason(call: CallSummary): string | null;
  dismissFailure(id: string): void;
}

const ClaimsContext = createContext<DeskClaims | null>(null);

export function ClaimsProvider({ children }: { children: ReactNode }) {
  const session = useCallSession();
  const { operatorId } = useOperator();
  const stream = useDeskStream();
  const toast = useToast();
  const [rows, setRows] = useState<ReadonlyMap<string, RowClaimState>>(new Map());
  const [overrides, setOverrides] = useState<ReadonlyMap<string, CallSummary>>(new Map());
  const [confirming, setConfirming] = useState<CallSummary | null>(null);
  const busy = useRef(false);

  const patch = useCallback((id: string, p: Partial<RowClaimState>) => {
    setRows((prev) => new Map(prev).set(id, { ...(prev.get(id) ?? IDLE), ...p }));
  }, []);

  const joinedId = session.joined?.callId ?? null;
  const blockedReason = useCallback((call: CallSummary) => (joinedId && joinedId !== call.id ? JOINED_ELSEWHERE : null), [joinedId]);

  const claim = useCallback(
    async (call: CallSummary): Promise<string | null> => {
      if (busy.current) return 'Another claim is still in progress.';
      busy.current = true;
      patch(call.id, { pending: true, armedUntil: null, failure: null });
      const r = await session.claim(call.id);
      busy.current = false;
      if (r.ok && r.data.status === 'ok') {
        patch(call.id, { pending: false, failure: null });
        setConfirming(null);
        navigate(href.liveCall(call.id));
        return null;
      }
      const failure = r.ok
        ? claimFailure({ status: 409, error: '', body: r.data }, operatorId)
        : claimFailure({ status: r.status, error: r.error, body: r.body }, operatorId);
      if (failure.call) setOverrides((prev) => new Map(prev).set(call.id, failure.call!));
      patch(call.id, { pending: false, failure });
      return failure.text;
    },
    [session, operatorId, patch],
  );

  const request = useCallback(
    (call: CallSummary) => {
      const action = actionFor(call, operatorId, joinedId);
      if (action.kind === 'none') return;
      if (action.kind === 'rejoin' && action.joinedHere) {
        navigate(href.liveCall(call.id));
        return;
      }
      const blocked = blockedReason(call);
      if (blocked) {
        toast.show(blocked, { tone: 'check' });
        return;
      }
      if (busy.current) {
        toast.show('Another claim is still in progress.', { tone: 'check' });
        return;
      }
      if (action.kind === 'takeover') {
        setConfirming(call);
        return;
      }
      if (action.kind === 'claim' && stream.stale) {
        const armed = rows.get(call.id)?.armedUntil;
        if (!armed || armed < Date.now()) {
          patch(call.id, { armedUntil: Date.now() + ARM_MS, failure: null });
          return;
        }
      }
      void claim(call);
    },
    [operatorId, joinedId, blockedReason, toast, stream.stale, rows, patch, claim],
  );

  const value = useMemo<DeskClaims>(
    () => ({
      stateOf: (id) => rows.get(id) ?? IDLE,
      request,
      overrides,
      blockedReason,
      dismissFailure: (id) => patch(id, { failure: null }),
    }),
    [rows, request, overrides, blockedReason, patch],
  );

  const takeover = confirming ? actionFor(confirming, operatorId, joinedId) : null;
  return (
    <ClaimsContext.Provider value={value}>
      {children}
      <ConfirmDialog
        open={confirming !== null}
        onCancel={() => setConfirming(null)}
        title={confirming?.direction === 'outbound' ? 'Take over this outbound call from the AI?' : 'Take over this call from the AI?'}
        confirmLabel="Take over"
        pendingLabel="Taking over…"
        confirmVariant="primary"
        onConfirm={() => (confirming ? claim(confirming) : null)}
      >
        <p>{TAKE_OVER_WARNING}</p>
        {takeover?.kind === 'takeover' && takeover.identityUnconfirmed && <Band tone="neutral" icon="alert" title={IDENTITY_WARNING} live="off" />}
        {stream.stale && <p className="desk-muted">The list is not live, so this call may have changed since it was last updated.</p>}
      </ConfirmDialog>
    </ClaimsContext.Provider>
  );
}

export function useClaims(): DeskClaims {
  const v = useContext(ClaimsContext);
  if (!v) throw new Error('useClaims needs ClaimsProvider');
  return v;
}
