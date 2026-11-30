/**
 * BriefPanel (S03): the model's summary, always labelled 'AI summary (not verified)', with doses
 * marked, facts added after the panel was shown flagged 'New' (until 'Mark seen' or 3 s of focus),
 * what the AI could not establish, the full-brief note at 20 facts, and the read-back footer.
 *
 * Used in the queue preview (mode 'preview') and in the call workspace (mode 'call', where open
 * questions become local tick boxes: 'Your notes, not saved').
 */
import { useEffect, useId, useRef, useState } from 'react';
import { BriefDetails, Button, Checkbox, DoseText, Icon, NewChip } from '../../components/index.ts';
import { AI_SUMMARY_LABEL, endReasonWords, READ_BACK_FOOTER } from '../../lib/derive.ts';
import type { CallSummary } from '../../lib/types.ts';
import { baselineFacts, markFactsSeen, newFactsOf, useFactsSeenVersion } from './factsSeen.ts';

/** The domain's cap on brief facts (packages/domain/src/states.ts details_added). */
export const BRIEF_MAX_FACTS = 20;
const FOCUS_ACK_MS = 3_000;

export interface BriefPanelProps {
  call: CallSummary;
  mode?: 'preview' | 'call';
  /** The words the call's guard checks: DoseText marks them. */
  guardWords?: string[];
  /** Someone else holds the call: shown read-only. */
  readOnlyHolder?: string | null;
}

export function BriefPanel({ call, mode = 'preview', guardWords = [], readOnlyHolder = null }: BriefPanelProps) {
  const brief = call.brief;
  const ended = call.state === 'ended';
  const titleId = useId();
  useFactsSeenVersion();
  const facts = brief?.facts;

  // The facts present the first time this tab sees the brief are not 'new'.
  useEffect(() => {
    baselineFacts(call.id, facts);
  }, [call.id, facts]);

  const fresh = new Set(newFactsOf(call.id, facts));
  const markSeen = () => markFactsSeen(call.id, facts);

  // Focus inside the panel for 3 s counts as seeing the new facts.
  const focusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const factsRef = useRef(facts);
  factsRef.current = facts;
  const stopFocusTimer = () => {
    if (focusTimer.current) clearTimeout(focusTimer.current);
    focusTimer.current = null;
  };
  useEffect(() => stopFocusTimer, []);

  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  useEffect(() => setTicked({}), [call.id]);

  return (
    <section
      className={['brief', ended && 'is-ended'].filter(Boolean).join(' ')}
      aria-labelledby={titleId}
      tabIndex={0}
      onFocus={() => {
        if (focusTimer.current || fresh.size === 0) return;
        focusTimer.current = setTimeout(() => {
          focusTimer.current = null;
          markFactsSeen(call.id, factsRef.current);
        }, FOCUS_ACK_MS);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) stopFocusTimer();
      }}
    >
      <header className="brief-head">
        <h2 id={titleId} className="brief-label">
          <Icon name="ai" size={16} />
          {AI_SUMMARY_LABEL}
        </h2>
        {fresh.size > 0 && (
          <Button size="small" variant="ghost" icon="check" onClick={markSeen}>
            Mark seen
          </Button>
        )}
      </header>

      {ended && (
        <p className="brief-ended">
          <Icon name="dot" size={16} />
          <span>Call ended: {endReasonWords(call.endReason)}. The summary below is as it was at the end.</span>
        </p>
      )}
      {readOnlyHolder && !ended && (
        <p className="brief-readonly">
          <Icon name="lock" size={16} />
          <span>
            With <span className="mono">{readOnlyHolder}</span>: read only.
          </span>
        </p>
      )}

      {!brief ? (
        <p className="brief-none">The AI has not summarized this call yet.</p>
      ) : (
        <>
          <p className="brief-reason">
            <DoseText text={brief.reason} guardWords={guardWords} />
          </p>
          <BriefDetails details={brief.details} guardWords={guardWords} />

          <div className="brief-section">
            <h3 className="section-label">
              What the caller said <span className="mono brief-count">{brief.facts.length}</span>
              {fresh.size > 0 && <NewChip count={fresh.size} />}
            </h3>
            {brief.facts.length === 0 ? (
              <p className="desk-muted">No details recorded yet.</p>
            ) : (
              <ul className="brief-facts">
                {brief.facts.map((f, i) => (
                  <li key={`${i}:${f}`} className={fresh.has(f) ? 'is-new' : undefined}>
                    <span className="brief-fact-text">
                      <DoseText text={f} guardWords={guardWords} />
                    </span>
                    {fresh.has(f) && <NewChip />}
                  </li>
                ))}
              </ul>
            )}
            {brief.facts.length >= BRIEF_MAX_FACTS && (
              <p className="desk-note tone-check">
                <Icon name="alert" size={16} />
                <span>
                  The brief is full (<span className="mono">{BRIEF_MAX_FACTS}</span> facts). Later details were not recorded: ask the caller.
                </span>
              </p>
            )}
          </div>

          {brief.openQuestions.length > 0 && (
            <div className="brief-section">
              <h3 className="section-label">The AI could not establish</h3>
              {mode === 'call' ? (
                <>
                  <p className="desk-muted">Your notes, not saved</p>
                  <ul className="brief-questions is-ticks">
                    {brief.openQuestions.map((q, i) => (
                      <li key={`${i}:${q}`}>
                        <Checkbox label={q} checked={ticked[q] === true} onChange={(v) => setTicked((t) => ({ ...t, [q]: v }))} />
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <ul className="brief-questions">
                  {brief.openQuestions.map((q, i) => (
                    <li key={`${i}:${q}`}>
                      <Icon name="advisory" size={16} />
                      <span>{q}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}

      <footer className="brief-foot">{READ_BACK_FOOTER}</footer>
    </section>
  );
}
