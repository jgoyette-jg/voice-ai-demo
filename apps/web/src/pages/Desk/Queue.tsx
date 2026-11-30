/**
 * S02 Calls queue with preview. Every open call in fixed groups, filter chips with counts, the
 * stale hatch and second-press claims, the 'Changed while not live' strip after a resync, recently
 * ended rows with Keep, and the preview (right panel, or inline under the row on narrow screens).
 * Keys: J/K move, Enter opens the preview, C claims / takes over / rejoins, Esc closes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Band, Button, CountBadge, EmptyState, Icon, LoadingState, Page, PageHeader, ShortId, StaleOverlay } from '../../components/index.ts';
import { useConfig } from '../../lib/config.tsx';
import { endReasonWords } from '../../lib/derive.ts';
import { plural } from '../../lib/format.ts';
import { characterShortcutBlocked, isTypingTarget } from '../../lib/keyboard.ts';
import { useOperator } from '../../lib/operator.tsx';
import { setHashQuery } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import type { CallSummary } from '../../lib/types.ts';
import { CallPreview } from './CallPreview.tsx';
import { CallRow } from './CallRow.tsx';
import { useClaims } from './claims.tsx';
import { baselineFacts } from './factsSeen.ts';
import { FILTER_WORDS, FILTERS, type Filter, filterCounts, GROUP_COLLAPSE_AT, type GroupKey, layoutGroups, newer } from './queueModel.ts';
import { useMediaQuery } from '../../lib/media.ts';
import { usePackInfo } from '../../lib/packInfo.ts';
import { EMPTY_QUEUE } from './words.ts';

const NARROW_QUERY = '(max-width: 1099px)';

const FILTER_EMPTY: Record<Exclude<Filter, 'all'>, string> = {
  waiting: 'No calls are waiting for a person.',
  mine: 'You hold no calls.',
  outbound: 'No outbound calls are open.',
};

export function Queue({ previewId, filter }: { previewId: string | null; filter: Filter }) {
  const { operatorId: me } = useOperator();
  const stream = useDeskStream();
  const claims = useClaims();
  const { feature } = useConfig();
  const { guardWords } = usePackInfo();
  const narrow = useMediaQuery(NARROW_QUERY);
  const listRef = useRef<HTMLDivElement>(null);

  // The stream's copy of each call, or a claim response's newer one.
  const open = useMemo(() => stream.calls.map((c) => newer(c, claims.overrides.get(c.id))!), [stream.calls, claims.overrides]);
  const endedEntries = stream.recentlyEnded;
  const ended = useMemo(() => endedEntries.map((e) => e.call), [endedEntries]);
  const byId = useMemo(() => {
    const m = new Map<string, CallSummary>();
    for (const c of ended) m.set(c.id, c);
    for (const c of open) m.set(c.id, c);
    return m;
  }, [open, ended]);

  // A brief's facts when this tab first sees it are the baseline for 'New'.
  useEffect(() => {
    for (const c of stream.calls) if (c.brief) baselineFacts(c.id, c.brief.facts);
  }, [stream.calls]);

  // Rows under the pointer or keyboard focus hold their group until left.
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
  const onPin = useCallback((id: string, on: boolean) => {
    setPinned((prev) => {
      if (prev.has(id) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const previous = useRef<Map<string, GroupKey>>(new Map());
  const groups = layoutGroups({ open, ended, me, filter, previous: previous.current, pinned });
  useEffect(() => {
    const m = new Map<string, GroupKey>();
    for (const g of groups) for (const id of g.ids) m.set(id, g.key);
    previous.current = m;
  });

  const [expanded, setExpanded] = useState<ReadonlySet<GroupKey>>(new Set());
  const counts = filterCounts(open, me);
  const visibleRows = groups.reduce((n, g) => n + g.ids.length, 0);

  const openPreview = useCallback(
    (id: string) => setHashQuery({ preview: id }),
    [],
  );
  const closePreview = useCallback(() => {
    const id = previewId;
    setHashQuery({ preview: null });
    if (id)
      requestAnimationFrame(() => {
        const link = listRef.current?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"] .qrow-main`);
        link?.focus();
      });
  }, [previewId]);
  const setFilter = (f: Filter) => setHashQuery({ filter: f === 'all' ? null : f });

  // ---- Keyboard: J/K, Enter, C, Esc ----
  const keyState = useRef({ previewId, byId, closePreview, openPreview, request: claims.request });
  keyState.current = { previewId, byId, closePreview, openPreview, request: claims.request };
  useEffect(() => {
    const rowLinks = () => [...(listRef.current?.querySelectorAll<HTMLElement>('.qrow-main') ?? [])];
    const focusedRowId = () => (document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>('[data-row-id]')?.dataset.rowId : undefined) ?? null;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      if (isTypingTarget(e.target) || characterShortcutBlocked(e)) return;
      const s = keyState.current;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if ((key === 'j' || key === 'k') && !e.shiftKey) {
        const links = rowLinks();
        if (!links.length) return;
        e.preventDefault();
        const current = focusedRowId() ?? s.previewId;
        const at = links.findIndex((l) => l.closest<HTMLElement>('[data-row-id]')?.dataset.rowId === current);
        const next = at < 0 ? (key === 'j' ? 0 : links.length - 1) : Math.min(links.length - 1, Math.max(0, at + (key === 'j' ? 1 : -1)));
        links[next]?.focus();
        links[next]?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (key === 'Enter') {
        // On a row link or a button, Enter does its own job.
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'A' || t.tagName === 'BUTTON' || t.tagName === 'SUMMARY')) return;
        const id = focusedRowId();
        if (!id) return;
        e.preventDefault();
        s.openPreview(id);
        return;
      }
      if (key === 'c' && !e.shiftKey) {
        const id = focusedRowId() ?? s.previewId;
        const call = id ? s.byId.get(id) : undefined;
        if (!call) return;
        e.preventDefault();
        s.request(call);
        return;
      }
      if (key === 'Escape' && s.previewId) {
        e.preventDefault();
        s.closePreview();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The side panel fits the visible viewport (its top moves until it sticks), so its action stays in view.
  const asideRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const fit = () => {
      const el = asideRef.current;
      if (!el) return;
      el.style.maxHeight = `${Math.max(240, window.innerHeight - Math.max(0, el.getBoundingClientRect().top) - 16)}px`;
    };
    fit();
    window.addEventListener('scroll', fit, { passive: true });
    window.addEventListener('resize', fit);
    return () => {
      window.removeEventListener('scroll', fit);
      window.removeEventListener('resize', fit);
    };
  });

  const showAside = previewId !== null && !narrow;
  const previewInList = previewId !== null && groups.some((g) => g.ids.includes(previewId));
  const preview = previewId ? <CallPreview key={previewId} id={previewId} onClose={closePreview} guardWords={guardWords} inline={narrow} /> : null;

  let list;
  if (!stream.hasSnapshot && stream.stale)
    list = (
      <div className="state state-error" role="status">
        <Icon name="disconnected" size={24} />
        <p className="state-title">The desk cannot reach the call list.</p>
        <p className="state-body">It keeps trying. Calls appear here as soon as the API answers.</p>
      </div>
    );
  else if (!stream.hasSnapshot) list = <LoadingState rows={5} label="Loading calls…" />;
  else if (open.length === 0 && ended.length === 0) list = <EmptyState icon="calls" title={EMPTY_QUEUE} />;
  else if (visibleRows === 0 && filter !== 'all')
    list = (
      <EmptyState
        icon="calls"
        title={FILTER_EMPTY[filter]}
        action={
          <Button variant="outline" onClick={() => setFilter('all')}>
            Show all calls
          </Button>
        }
      />
    );
  else
    list = (
      <div className="qgroups">
        {groups.map((g) => {
          if (!g.ids.length) return null;
          const forced = g.ids.slice(GROUP_COLLAPSE_AT).some((id) => id === previewId || pinned.has(id));
          const isOpen = expanded.has(g.key) || forced || g.ids.length <= GROUP_COLLAPSE_AT;
          const shown = isOpen ? g.ids : g.ids.slice(0, GROUP_COLLAPSE_AT);
          const headId = `qgroup-${g.key}`;
          return (
            <section key={g.key} className={`qgroup qgroup-${g.key}`} aria-labelledby={headId}>
              <h2 id={headId} className="qgroup-head">
                <span>{g.title}</span>
                <CountBadge n={g.ids.length} tone={g.key === 'waiting' ? 'accent' : 'neutral'} label={g.ids.length === 1 ? 'call' : 'calls'} showZero />
                {g.key === 'ended' && <span className="qgroup-note">Leave the list after 8 s unless you keep them.</span>}
              </h2>
              <ul className="qlist">
                {shown.map((id) => {
                  const call = byId.get(id);
                  if (!call) return null;
                  const entry = g.key === 'ended' ? endedEntries.find((e) => e.call.id === id) : undefined;
                  return (
                    <CallRow
                      key={id}
                      call={call}
                      me={me}
                      previewHref={href.desk({ preview: id, filter: filter === 'all' ? undefined : filter })}
                      selected={previewId === id}
                      onOpen={openPreview}
                      ended={entry}
                      onKeep={stream.keep}
                      onDismiss={stream.dismissEnded}
                      onPin={onPin}
                      inlinePreview={narrow && previewId === id ? preview : null}
                    />
                  );
                })}
              </ul>
              {g.ids.length > GROUP_COLLAPSE_AT && !forced && (
                <Button
                  variant="link"
                  className="qgroup-more"
                  icon={isOpen ? 'chevronDown' : 'chevronRight'}
                  aria-expanded={isOpen}
                  onClick={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(g.key)) next.delete(g.key);
                      else next.add(g.key);
                      return next;
                    })
                  }
                >
                  {isOpen ? 'Show fewer' : `Show ${g.ids.length - GROUP_COLLAPSE_AT} more`}
                </Button>
              )}
            </section>
          );
        })}
      </div>
    );

  const subtitle = stream.hasSnapshot ? `${counts.waiting} waiting for a person · ${counts.all} open` : undefined;

  return (
    <Page className={['desk-page', showAside && 'has-preview'].filter(Boolean).join(' ')}>
      <PageHeader title="Calls" subtitle={subtitle} />

      <div className="desk-filters" role="group" aria-label="Show calls">
        {FILTERS.map((f) => (
          <button key={f} type="button" className={['desk-filter', filter === f && 'is-on'].filter(Boolean).join(' ')} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {filter === f && <Icon name="check" size={16} />}
            <span>{FILTER_WORDS[f]}</span>
            <span className="mono desk-filter-count">{counts[f]}</span>
          </button>
        ))}
      </div>

      {stream.changedWhileStale.length > 0 && (
        <Band
          tone="neutral"
          icon="retry"
          title={`Changed while not live: ${plural(stream.changedWhileStale.length, 'call')} ended`}
          detail={
            <span className="desk-changed">
              {stream.changedWhileStale.map((c) => (
                <a key={c.id} href={feature('history') ? href.historyCall(c.id) : href.callPreview(c.id)}>
                  <ShortId id={c.id} /> {c.state === 'ended' ? endReasonWords(c.endReason) : c.direction === 'outbound' ? 'Outbound call' : 'Inbound call'}
                </a>
              ))}
            </span>
          }
          actions={
            <Button variant="outline" onClick={stream.clearChangedWhileStale}>
              Dismiss
            </Button>
          }
        />
      )}

      <div className="desk-layout">
        <div className="desk-list" ref={listRef}>
          {narrow && previewId && !previewInList && preview}
          <StaleOverlay>{list}</StaleOverlay>
        </div>
        {showAside && (
          <aside className="desk-aside" ref={asideRef}>
            {preview}
          </aside>
        )}
        {!showAside && !narrow && stream.hasSnapshot && visibleRows > 0 && (
          <aside className="desk-aside">
            <div className="preview panel preview-empty">
              <Icon name="ai" size={20} />
              <p>Choose a call to read its AI summary and act on it.</p>
              <p className="desk-muted">
                Keys: <kbd>J</kbd> <kbd>K</kbd> move, <kbd>Enter</kbd> opens, <kbd>C</kbd> claims.
              </p>
            </div>
          </aside>
        )}
      </div>
    </Page>
  );
}
