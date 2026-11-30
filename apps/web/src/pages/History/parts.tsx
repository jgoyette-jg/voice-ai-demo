/** Pieces shared by the history list, the drill drawer and the call record. */
import type { ReactNode } from 'react';
import { BriefDetails, Chip, DoseText, Icon, LanguageChip, Mono, StateBadge } from '../../components/index.ts';
import { AI_SUMMARY_LABEL, recoveryStopped } from '../../lib/derive.ts';
import { clock2, packPin, shortDate, timeOfDay } from '../../lib/format.ts';
import { href } from '../../lib/routes.ts';
import type { Brief, CallEventRow, CallSummary } from '../../lib/types.ts';
import { type AttemptToken, directionWords, endedWords } from './words.ts';

export function DirectionText({ direction }: { direction: CallSummary['direction'] }) {
  return (
    <span className="hx-dir">
      <Icon name={direction === 'outbound' ? 'outbound' : 'inbound'} size={16} />
      {directionWords(direction)}
    </span>
  );
}

export function PackLink({ pack }: { pack: CallSummary['pack'] }) {
  if (!pack) return <span className="muted">No pack recorded</span>;
  return (
    <a className="mono" href={href.packVersion(pack.id, pack.version)} title="Open this pack version">
      {packPin(pack)}
    </a>
  );
}

/** Duration of an ended call, or the open time of one still going (API clock). */
export function durationOf(c: CallSummary, now: number): { text: string; open: boolean } {
  if (c.state !== 'ended') return { text: clock2(now - Date.parse(c.createdAt)), open: true };
  const ms = c.durationMs ?? (c.endedAt ? Date.parse(c.endedAt) - Date.parse(c.createdAt) : null);
  return { text: ms === null || Number.isNaN(ms) ? '–' : clock2(ms), open: false };
}

export const attemptsOf = (c: CallSummary) => c.lastAttempt ?? c.bridgeAttempt;

/** The state badge for an open call, or the end reason in words for an ended one. */
export function Outcome({ call, events }: { call: CallSummary; events?: CallEventRow[] | null }) {
  if (call.state !== 'ended') return <StateBadge state={recoveryStopped(call.state, call.lastAttempt) ? 'recovery_stopped' : call.state} />;
  return <span>{endedWords(call, events ?? null)}</span>;
}

export const startedText = (iso: string) => `${shortDate(iso)} ${timeOfDay(iso, { seconds: true })}`;

/** The final brief, always labelled as an unverified AI summary. */
export function BriefBlock({ brief, guardWords }: { brief: Brief | null; guardWords?: string[] }) {
  if (!brief)
    return (
      <p className="muted">
        <Icon name="ai" size={16} /> No brief: the AI did not ask for a person on this call.
      </p>
    );
  return (
    <div className="hx-brief">
      <p className="hx-brief-label">
        <Chip tone="ai" icon="ai">
          {AI_SUMMARY_LABEL}
        </Chip>
        <LanguageChip code={brief.language} />
      </p>
      <p className="hx-brief-reason">
        <DoseText text={brief.reason} {...(guardWords ? { guardWords } : {})} />
      </p>
      <BriefDetails details={brief.details} guardWords={guardWords} />
      {brief.facts.length > 0 && (
        <>
          <h3 className="section-label">Facts</h3>
          <ul className="hx-list">
            {brief.facts.map((f, i) => (
              <li key={i}>
                <DoseText text={f} {...(guardWords ? { guardWords } : {})} />
              </li>
            ))}
          </ul>
        </>
      )}
      <h3 className="section-label">Open questions</h3>
      {brief.openQuestions.length > 0 ? (
        <ul className="hx-list">
          {brief.openQuestions.map((q, i) => (
            <li key={i}>{q}</li>
          ))}
        </ul>
      ) : (
        <p className="muted">None recorded.</p>
      )}
    </div>
  );
}

/** '#1 → lost → #2 → handover → #3'. Arrows are decorative; the list order carries the meaning. */
export function AttemptsStrip({ tokens }: { tokens: AttemptToken[] }) {
  return (
    <ol className="hx-attempts" aria-label="Interpreter attempts in order">
      {tokens.map((t, i) => (
        <li key={i}>
          {i > 0 && (
            <span className="hx-arrow" aria-hidden="true">
              →
            </span>
          )}
          {t.kind === 'attempt' ? (
            <Chip mono title={`Interpreter #${t.n}`}>
              #{t.n}
            </Chip>
          ) : t.kind === 'lost' ? (
            <Chip tone="alarm" icon="interpreterLost" className="is-outline">
              lost
            </Chip>
          ) : (
            <Chip tone="handover" icon="handover" className="is-outline">
              handover
            </Chip>
          )}
        </li>
      ))}
    </ol>
  );
}

export function KeyFacts({ items }: { items: Array<{ label: string; value: ReactNode; mono?: boolean }> }) {
  return (
    <dl className="hx-facts">
      {items.map((it) => (
        <div key={it.label} className="hx-fact">
          <dt>{it.label}</dt>
          <dd>{it.mono ? <Mono>{it.value}</Mono> : it.value}</dd>
        </div>
      ))}
    </dl>
  );
}
