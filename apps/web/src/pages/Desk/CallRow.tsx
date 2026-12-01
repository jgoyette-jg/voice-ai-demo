/**
 * One 72 px queue row (QueueGroup / CallRow): direction, state, language, 'open 4:12', the AI
 * summary line, facts with 'New N', the holder, the pack pin, the interpreter number, handover, and
 * one action. The main area is a link that opens the preview; the action sits beside it. The row
 * flashes for 150 ms when the call changes.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Button, Chip, HolderChip, Icon, LanguageChip, Mono, NewChip, OpenTimer, StateBadge } from '../../components/index.ts';
import { type BadgeState, endReasonWords, recoveryStopped } from '../../lib/derive.ts';
import { clock, packPin } from '../../lib/format.ts';
import { ENDED_LINGER_MS, type RecentlyEnded } from '../../lib/stream.tsx';
import { useNow } from '../../lib/time.ts';
import type { CallSummary } from '../../lib/types.ts';
import { ClaimButton, ClaimNotes } from './ClaimButton.tsx';
import { newFactsOf, useFactsSeenVersion } from './factsSeen.ts';
import { outboundLine } from './words.ts';

export function badgeStateOf(call: CallSummary): BadgeState {
  return recoveryStopped(call.state, call.lastAttempt) ? 'recovery_stopped' : call.state;
}

export const callLanguage = (call: CallSummary) => call.brief?.language ?? call.outbound?.language ?? null;

function useFlash(signature: string): boolean {
  const prev = useRef(signature);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (prev.current === signature) return;
    prev.current = signature;
    setOn(true);
    const t = setTimeout(() => setOn(false), 150);
    return () => clearTimeout(t);
  }, [signature]);
  return on;
}

export interface CallRowProps {
  call: CallSummary;
  me: string;
  previewHref: string;
  selected: boolean;
  onOpen(id: string): void;
  /** Set for rows in 'Recently ended'. */
  ended?: RecentlyEnded | undefined;
  onKeep?(id: string): void;
  onDismiss?(id: string): void;
  onPin(id: string, on: boolean): void;
  /** The preview rendered inline under the row (narrow screens). */
  inlinePreview?: ReactNode;
}

export function CallRow({ call, me, previewHref, selected, onOpen, ended, onKeep, onDismiss, onPin, inlinePreview }: CallRowProps) {
  useFactsSeenVersion();
  const flashing = useFlash(`${call.version ?? ''}:${call.updatedAt}`);
  const notesId = `desk-notes-${call.id}`;
  const fresh = newFactsOf(call.id, call.brief?.facts).length;
  const isEnded = call.state === 'ended';
  const outbound = outboundLine(call);

  return (
    <li
      className={['qrow', selected && 'is-selected', flashing && 'is-flash', isEnded && 'is-ended'].filter(Boolean).join(' ')}
      data-row-id={call.id}
      onPointerEnter={() => onPin(call.id, true)}
      onPointerLeave={() => onPin(call.id, false)}
      onFocus={() => onPin(call.id, true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onPin(call.id, false);
      }}
    >
      <div className="qrow-grid">
        <a
          className="qrow-main"
          href={previewHref}
          aria-current={selected ? 'true' : undefined}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            onOpen(call.id);
          }}
        >
          <span className="qrow-line">
            <span className="qrow-dir">
              <Icon name={call.direction === 'outbound' ? 'outbound' : 'inbound'} size={16} />
              {call.direction === 'outbound' ? 'Outbound' : 'Inbound'}
            </span>
            <StateBadge state={badgeStateOf(call)} />
            <LanguageChip code={callLanguage(call)} />
            {isEnded ? (
              <span className="timer">{call.durationMs != null ? <>lasted <Mono>{clock(call.durationMs)}</Mono></> : endReasonWords(call.endReason)}</span>
            ) : (
              <OpenTimer createdAt={call.createdAt} offeredAt={call.state === 'offered' ? call.offeredAt : null} />
            )}
            {call.pack && <Mono className="qrow-pin">{packPin(call.pack)}</Mono>}
            {call.bridgeAttempt > 1 && (
              <span className="qrow-meta">
                Interpreter <Mono>#{call.bridgeAttempt}</Mono>
              </span>
            )}
            {call.pendingAttempt !== null && call.pendingAttempt !== undefined && (
              <Chip tone="handover" icon="handover">
                Handing over
              </Chip>
            )}
          </span>
          <span className="qrow-line qrow-line-2">
            {isEnded ? (
              <span className="qrow-summary">{endReasonWords(call.endReason)}</span>
            ) : call.brief ? (
              <span className="qrow-summary">
                <span className="qrow-ai">AI summary:</span> {call.brief.reason}
              </span>
            ) : outbound ? (
              <span className="qrow-summary">{outbound}</span>
            ) : (
              <span className="qrow-summary desk-muted">No AI summary yet</span>
            )}
            {call.brief && !isEnded && (
              <span className="qrow-facts">
                <Mono>{call.brief.facts.length}</Mono> {call.brief.facts.length === 1 ? 'fact' : 'facts'}
                {fresh > 0 && <NewChip count={fresh} />}
              </span>
            )}
            <HolderChip holder={call.operatorId} name={call.operatorName} me={me} />
          </span>
        </a>

        <div className="qrow-action">
          {ended ? <EndedActions entry={ended} onKeep={onKeep} onDismiss={onDismiss} /> : <ClaimButton call={call} describedBy={notesId} />}
        </div>
      </div>
      {!ended && <ClaimNotes call={call} id={notesId} />}
      {inlinePreview}
    </li>
  );
}

function EndedActions({ entry, onKeep, onDismiss }: { entry: RecentlyEnded; onKeep?: ((id: string) => void) | undefined; onDismiss?: ((id: string) => void) | undefined }) {
  useNow(1000);
  const left = Math.max(0, Math.ceil((ENDED_LINGER_MS - (Date.now() - entry.endedAt)) / 1000));
  if (entry.kept)
    return (
      <span className="qrow-ended-actions">
        <span className="desk-muted">Kept</span>
        <Button size="small" variant="ghost" icon="close" onClick={() => onDismiss?.(entry.call.id)}>
          Dismiss
        </Button>
      </span>
    );
  return (
    <span className="qrow-ended-actions">
      <span className="desk-muted">
        Leaves in <Mono>{left}</Mono> s
      </span>
      <Button size="small" variant="outline" onClick={() => onKeep?.(entry.call.id)}>
        Keep
      </Button>
    </span>
  );
}
