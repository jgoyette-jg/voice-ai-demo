/**
 * Stale data: 45deg 6 px hatching at 10% over a list, plus 'Not live: updated 34 s ago'. Sets a
 * context flag (useStale) so ClaimButton needs a second press. With no `stale` prop it follows the
 * desk stream.
 */
import { createContext, type ReactNode, useContext } from 'react';
import { ageWords } from '../lib/format.ts';
import { useDeskStream } from '../lib/stream.tsx';
import { useNow } from '../lib/time.ts';

const StaleContext = createContext(false);

/** True inside a StaleOverlay that is showing stale data. */
export const useStale = () => useContext(StaleContext);

/**
 * The stream's state as a stable word ('Reconnecting', 'Not live'; null while live or connecting) and
 * the ticking detail (': updated 34 s ago'). Live regions carry only the word, so a screen reader hears
 * the transition once instead of every second; the detail sits beside the region, readable on demand.
 */
export function useStreamFreshness(): { word: string; detail: string } | null {
  const s = useDeskStream();
  useNow();
  if (s.status === 'live' || s.status === 'connecting') return null;
  const age = s.lastMessageAt === null ? null : ageWords(Date.now() - s.lastMessageAt);
  if (s.status === 'reconnecting') return { word: 'Reconnecting', detail: age ? `: updated ${age} ago` : '' };
  return { word: 'Not live', detail: age ? `: updated ${age} ago` : ': no updates yet' };
}

/** 'Not live: updated 34 s ago' from the desk stream, as one string. Not for live regions. */
export function useStreamFreshnessText(): string | null {
  const f = useStreamFreshness();
  return f ? `${f.word}${f.detail}` : null;
}

/** The word in a polite live region, the ticking detail beside it. */
export function FreshnessLine({ word, detail }: { word: string; detail: string }) {
  return (
    <span className="freshness">
      <span role="status" aria-live="polite">
        {word}
      </span>
      {detail && <span>{detail}</span>}
    </span>
  );
}

export function StaleOverlay({ stale, text, children }: { stale?: boolean; text?: string; children: ReactNode }) {
  const stream = useDeskStream();
  const freshness = useStreamFreshness();
  const isStale = stale ?? stream.stale;
  return (
    <StaleContext.Provider value={isStale}>
      <div className={['stale-wrap', isStale && 'is-stale'].filter(Boolean).join(' ')}>
        {isStale &&
          (text !== undefined ? (
            <p className="stale-line" role="status">
              {text}
            </p>
          ) : (
            <p className="stale-line">
              <FreshnessLine word={freshness?.word ?? 'Not live'} detail={freshness?.detail ?? ''} />
            </p>
          ))}
        {children}
      </div>
    </StaleContext.Provider>
  );
}
