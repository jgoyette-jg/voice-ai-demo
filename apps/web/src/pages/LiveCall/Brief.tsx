/**
 * The in-call BriefPanel (S03, compact): 'AI summary (not verified)' with the dotted ai rule, the
 * reason, the facts with doses marked, facts added after the panel was shown flagged 'New' until
 * 'Mark seen' or 3 s of focus, what the AI could not establish as local tick boxes ('Your notes, not
 * saved'), the full-brief note at 20 facts, and the read-back footer.
 * Below 1280 px it is a 56 px summary strip that expands inline.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { BriefDetails, Button, Checkbox, DoseText, Icon, NewChip } from '../../components/index.ts';
import { AI_SUMMARY_LABEL, READ_BACK_FOOTER } from '../../lib/derive.ts';
import { plural } from '../../lib/format.ts';
import { usePackInfo } from '../../lib/packInfo.ts';
import type { Brief } from '../../lib/types.ts';
import { useTicks } from './model.ts';

/** The domain's cap on brief facts (details_added keeps at most 20). */
const MAX_FACTS = 20;
const FOCUS_SEEN_MS = 3_000;

/** Facts this tab has shown, per call: anything else is 'New'. */
const seenFacts = new Map<string, Set<string>>();

function useNewFacts(callId: string, facts: string[]) {
  const [, force] = useState(0);
  if (!seenFacts.has(callId)) seenFacts.set(callId, new Set(facts));
  const seen = seenFacts.get(callId)!;
  const fresh = facts.filter((f) => !seen.has(f));
  const markSeen = () => {
    for (const f of facts) seen.add(f);
    force((n) => n + 1);
  };
  return { fresh: new Set(fresh), markSeen };
}

function BriefBody({ callId, brief, headingId }: { callId: string; brief: Brief | null; headingId: string }) {
  const facts = brief?.facts ?? [];
  const { fresh, markSeen } = useNewFacts(callId, facts);
  const [ticks, setTick] = useTicks(callId);
  // What the guard checks is marked (DoseText), as on the queue preview.
  const { guardWords } = usePackInfo();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  if (!brief)
    return (
      <div className="lc-brief-body">
        <p className="muted">The AI has not summarized this call yet.</p>
        <p className="lc-brief-foot">{READ_BACK_FOOTER}</p>
      </div>
    );

  return (
    <div
      className="lc-brief-body"
      onFocus={() => {
        if (!fresh.size || timer.current) return;
        timer.current = setTimeout(() => {
          timer.current = null;
          markSeen();
        }, FOCUS_SEEN_MS);
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
      }}
    >
      <p className="lc-brief-reason" id={headingId}>
        <DoseText text={brief.reason} guardWords={guardWords} />
      </p>
      <BriefDetails details={brief.details} guardWords={guardWords} />
      <div className="lc-brief-facts-head">
        <h2 className="section-label">What the caller said</h2>
        {fresh.size > 0 && (
          <Button size="small" variant="ghost" onClick={markSeen}>
            Mark seen
          </Button>
        )}
      </div>
      {facts.length ? (
        <ul className="lc-facts">
          {facts.map((f) => (
            <li key={f} className={fresh.has(f) ? 'is-new' : undefined}>
              {fresh.has(f) && <NewChip />} <DoseText text={f} guardWords={guardWords} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No details recorded yet.</p>
      )}
      {facts.length >= MAX_FACTS && <p className="lc-brief-full">The brief is full ({MAX_FACTS} facts). Later details were not recorded: ask the caller.</p>}
      {brief.openQuestions.length > 0 && (
        <>
          <h2 className="section-label">The AI could not establish</h2>
          <div className="lc-questions">
            {brief.openQuestions.map((q) => (
              <Checkbox key={q} label={q} checked={!!ticks[q]} onChange={(v) => setTick(q, v)} />
            ))}
          </div>
          <p className="muted lc-small">Your notes, not saved.</p>
        </>
      )}
      <p className="lc-brief-foot">{READ_BACK_FOOTER}</p>
    </div>
  );
}

export function BriefColumn({ callId, brief }: { callId: string; brief: Brief | null }) {
  const id = useId();
  return (
    <aside className="lc-brief" aria-labelledby={`${id}-label`}>
      <p className="lc-ai-label" id={`${id}-label`}>
        <Icon name="ai" size={16} /> {AI_SUMMARY_LABEL}
      </p>
      <BriefBody callId={callId} brief={brief} headingId={`${id}-reason`} />
    </aside>
  );
}

/** 1024 to 1279 px and narrower: a summary strip that expands inline. */
export function BriefStrip({ callId, brief }: { callId: string; brief: Brief | null }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const fresh = brief ? brief.facts.filter((f) => !(seenFacts.get(callId)?.has(f) ?? true)).length : 0;
  return (
    <section className={['lc-brief-strip', open && 'is-open'].filter(Boolean).join(' ')} aria-label={AI_SUMMARY_LABEL}>
      <button type="button" className="lc-brief-toggle" aria-expanded={open} aria-controls={`${id}-body`} onClick={() => setOpen((o) => !o)}>
        <Icon name="ai" size={16} />
        <span className="lc-ai-word">{AI_SUMMARY_LABEL}:</span>
        <span className="lc-brief-strip-reason">{brief ? brief.reason : 'The AI has not summarized this call yet.'}</span>
        {brief && <span className="muted lc-small">{plural(brief.facts.length, 'fact')}</span>}
        {fresh > 0 && <NewChip count={fresh} />}
        <Icon name="chevronDown" size={16} className={open ? 'lc-rot' : undefined} />
      </button>
      <div id={`${id}-body`} hidden={!open}>
        <BriefBody callId={callId} brief={brief} headingId={`${id}-reason`} />
      </div>
    </section>
  );
}
