/**
 * The call preview (S02 right panel, or inline under the row on narrow screens): state, direction,
 * language with what the interpreter will do, holder, the AI brief (S03) and the one action.
 * A call that is not in the open list (a deep link, an ended call) is read once from GET /api/calls/:id.
 */
import { useEffect, useId, useState } from 'react';
import { ApiMissingState, Band, Chip, EmptyState, ErrorState, HolderChip, Icon, IconButton, LanguageChip, LinkButton, LoadingState, Mono, OpenTimer, ShortId, StateBadge } from '../../components/index.ts';
import { getCall } from '../../lib/api.ts';
import { useConfig } from '../../lib/config.tsx';
import { endReasonWords, isWithOperator } from '../../lib/derive.ts';
import { clock, packPin } from '../../lib/format.ts';
import { useOperator } from '../../lib/operator.tsx';
import { href } from '../../lib/routes.ts';
import { useDeskStream, useStreamCall } from '../../lib/stream.tsx';
import type { CallSummary } from '../../lib/types.ts';
import { BriefPanel } from './BriefPanel.tsx';
import { badgeStateOf, callLanguage } from './CallRow.tsx';
import { ClaimButton, ClaimNotes } from './ClaimButton.tsx';
import { IDENTITY_WARNING, useClaims } from './claims.tsx';
import { actionFor, newer, noActionWords } from './queueModel.ts';
import { outboundLine } from './words.ts';

type Fetched = { kind: 'idle' } | { kind: 'loading' } | { kind: 'ok'; call: CallSummary } | { kind: 'gone' } | { kind: 'missing' } | { kind: 'error'; reason: string };

/** The call for a preview id: the stream's copy (or a claim's newer one), else one read from the API. */
function usePreviewCall(id: string): { call: CallSummary | undefined; fetched: Fetched; retry(): void } {
  const stream = useDeskStream();
  const claims = useClaims();
  const fromStream = newer(useStreamCall(id), claims.overrides.get(id));
  const [fetched, setFetched] = useState<Fetched>({ kind: 'idle' });
  const [nonce, setNonce] = useState(0);
  const needFetch = !fromStream && stream.hasSnapshot;
  useEffect(() => {
    if (!needFetch) return;
    let live = true;
    setFetched({ kind: 'loading' });
    void getCall(id).then((r) => {
      if (!live) return;
      if (r.ok) setFetched({ kind: 'ok', call: r.data });
      else if (r.missing) setFetched({ kind: 'missing' });
      else if (r.status === 404) setFetched({ kind: 'gone' });
      else setFetched({ kind: 'error', reason: r.error });
    });
    return () => {
      live = false;
    };
  }, [id, needFetch, nonce]);
  return { call: fromStream ?? (fetched.kind === 'ok' ? fetched.call : undefined), fetched, retry: () => setNonce((n) => n + 1) };
}

export function CallPreview({ id, onClose, guardWords, inline = false }: { id: string; onClose(): void; guardWords: string[]; inline?: boolean }) {
  const { call, fetched, retry } = usePreviewCall(id);
  const stream = useDeskStream();
  const titleId = useId();

  let body;
  if (call) body = <PreviewBody call={call} guardWords={guardWords} />;
  else if (!stream.hasSnapshot || fetched.kind === 'loading' || fetched.kind === 'idle') body = <LoadingState label="Loading the call…" />;
  else if (fetched.kind === 'missing')
    body = <ApiMissingState route="GET /api/calls/:id" what="This call is not in the open list, and this API cannot look up a single call yet." />;
  else if (fetched.kind === 'gone')
    body = (
      <EmptyState icon="alert" title="There is no call with this id." action={<LinkButton href={href.desk()}>Go to calls</LinkButton>}>
        Check the link. Calls that ended are in History.
      </EmptyState>
    );
  else body = <ErrorState title="Could not load this call." reason={fetched.kind === 'error' ? fetched.reason : null} onRetry={retry} />;

  return (
    <section className={['preview', inline ? 'is-inline' : 'panel'].filter(Boolean).join(' ')} aria-labelledby={titleId}>
      <header className="preview-head">
        <h2 id={titleId} className="preview-title">
          Call <ShortId id={id} />
        </h2>
        <IconButton icon="close" label="Close preview (Esc)" onClick={onClose} />
      </header>
      {body}
    </section>
  );
}

function PreviewBody({ call, guardWords }: { call: CallSummary; guardWords: string[] }) {
  const { operatorId } = useOperator();
  const stream = useDeskStream();
  const { feature } = useConfig();
  const notesId = `desk-preview-notes-${call.id}`;
  const ended = call.state === 'ended';
  const action = actionFor(call, operatorId, null);
  const none = action.kind === 'none' ? noActionWords(call, operatorId) : null;
  const heldByOther = isWithOperator(call.state) && call.operatorId && call.operatorId !== operatorId ? call.operatorId : null;
  const outbound = outboundLine(call);
  const identityUnconfirmed = call.direction === 'outbound' && call.identityConfirmed !== true && !ended;

  return (
    <div className="preview-body">
      <div className="preview-facts">
        <span className="qrow-line">
          <StateBadge state={badgeStateOf(call)} />
          {stream.stale && !ended && <StateBadge state="out_of_date" />}
          <span className="qrow-dir">
            <Icon name={call.direction === 'outbound' ? 'outbound' : 'inbound'} size={16} />
            {call.direction === 'outbound' ? 'Outbound' : 'Inbound'}
          </span>
          {ended ? (
            call.durationMs != null && (
              <span className="timer">
                lasted <Mono>{clock(call.durationMs)}</Mono>
              </span>
            )
          ) : (
            <OpenTimer createdAt={call.createdAt} offeredAt={call.state === 'offered' ? call.offeredAt : null} />
          )}
        </span>
        <LanguageChip code={callLanguage(call)} long />
        <span className="qrow-line">
          <HolderChip holder={call.operatorId} name={call.operatorName} me={operatorId} />
          {call.pack && <Mono className="qrow-pin">{packPin(call.pack)}</Mono>}
          {call.bridgeAttempt > 1 && (
            <span className="qrow-meta">
              Interpreter <Mono>#{call.bridgeAttempt}</Mono>
            </span>
          )}
          {call.pendingAttempt != null && (
            <Chip tone="handover" icon="handover">
              Handing over to <Mono>#{call.pendingAttempt}</Mono>
            </Chip>
          )}
        </span>
        {ended && <p className="desk-muted">{endReasonWords(call.endReason)}</p>}
        {outbound && <p className="preview-outbound">{outbound}</p>}
      </div>

      {identityUnconfirmed && <Band tone="neutral" icon="alert" title={IDENTITY_WARNING} live="off" />}

      <BriefPanel call={call} guardWords={guardWords} readOnlyHolder={heldByOther} />

      <div className="preview-action">
        <ClaimButton call={call} size="large" describedBy={notesId} />
        <ClaimNotes call={call} id={notesId} />
        {none && <p className="desk-muted">{none}</p>}
        {ended && feature('history') && (
          <LinkButton href={href.historyCall(call.id)} variant="link" icon="history">
            Open full record
          </LinkButton>
        )}
      </div>
    </div>
  );
}
