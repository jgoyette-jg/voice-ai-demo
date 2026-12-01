/**
 * S07 Call history: filters in the hash (date range, direction, end reason, operator, pack version),
 * a table newest first with cursor paging, and the DrillDrawer (?open=<id>). J/K move, Enter opens the
 * drawer, Shift+Enter the full record. No phone column, ever.
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Chip, type Column, DataTable, EmptyState, Icon, InlineError, LanguageChip, Mono, Page, PageHeader, Select, ShortId, Skeleton, TextField } from '../../components/index.ts';
import { getCall, listCallHistory } from '../../lib/api.ts';
import { endReasonHistoryWords, endReasonWords } from '../../lib/derive.ts';
import { OPERATOR_ID_PATTERN } from '../../lib/operator.tsx';
import { navigate, setHashQuery } from '../../lib/router.ts';
import { href, type MatchedRoute } from '../../lib/routes.ts';
import { isOlder, useDeskStream } from '../../lib/stream.tsx';
import { useNow } from '../../lib/time.ts';
import type { CallHistoryQuery, CallSummary } from '../../lib/types.ts';
import { DrillDrawer } from './DrillDrawer.tsx';
import { attemptsOf, DirectionText, durationOf, Outcome, PackLink, startedText } from './parts.tsx';
import { type FlagsEntry, useApi, useEventFlags } from './useApi.ts';
import { dayStartIso, END_REASONS, FILTER_KEYS, filterProblems, filtersFromQuery, hasFilters, type HistoryFilters } from './words.ts';

const PAGE_SIZE = 50;

function Flags({ call, entry }: { call: CallSummary; entry: FlagsEntry | undefined }) {
  const degradedNow = call.state === 'degraded';
  const parts: ReactNode[] = [];
  if (!entry) parts.push(<Skeleton key="s" width={48} />);
  else if (entry.status === 'ok') {
    if (entry.flags.refused)
      parts.push(
        <Chip key="r" icon="gateBlocked" title="Refused events are normal: what the system declined to do">
          <Mono>{entry.flags.refused}</Mono> refused
        </Chip>,
      );
    if (entry.flags.lost || degradedNow)
      parts.push(
        <Chip key="l" tone="alarm" icon="interpreterLost" className="is-outline" title="Interpreter lost during the call">
          {entry.flags.lost ? (
            <>
              lost <Mono>{entry.flags.lost}</Mono>×
            </>
          ) : (
            'lost now'
          )}
        </Chip>,
      );
  } else if (degradedNow)
    parts.push(
      <Chip key="l" tone="alarm" icon="interpreterLost" className="is-outline">
        lost now
      </Chip>,
    );
  else if (entry.status === 'missing') parts.push(<span key="m" className="muted" title="GET /api/calls/:id/events is not on this API yet">n/a</span>);
  else parts.push(<span key="e" className="muted" title="Could not load this call's events">–</span>);
  if (entry?.status === 'ok' && !parts.length) return <span className="muted">None</span>;
  return <span className="hx-chips">{parts}</span>;
}

/** Text filters are drafts until they are valid and the typing pauses, then they go to the hash. */
function useDraft(value: string, commit: (v: string) => void, valid: (v: string) => boolean) {
  const [draft, setDraft] = useState(value);
  const last = useRef(value);
  useEffect(() => {
    if (value !== last.current) {
      last.current = value;
      setDraft(value);
    }
  }, [value]);
  useEffect(() => {
    if (draft === value || !valid(draft)) return;
    const t = setTimeout(() => {
      last.current = draft;
      commit(draft);
    }, 450);
    return () => clearTimeout(t);
  }, [draft, value, commit, valid]);
  return [draft, setDraft] as const;
}

const setFilter = (patch: Partial<Record<keyof HistoryFilters, string>>) => setHashQuery({ ...patch, open: undefined });
const commitOperator = (v: string) => setFilter({ operator: v.trim() });
const commitPack = (v: string) => setFilter({ pack: v.trim() });

function FilterBar({ filters, problems }: { filters: HistoryFilters; problems: ReturnType<typeof filterProblems> }) {
  const validOp = useMemo(() => (v: string) => !v.trim() || OPERATOR_ID_PATTERN.test(v.trim()), []);
  const validPack = useMemo(() => (v: string) => !filterProblems({ ...filtersFromQuery({}), pack: v.trim() }, OPERATOR_ID_PATTERN).pack, []);
  const [op, setOp] = useDraft(filters.operator, commitOperator, validOp);
  const [pack, setPack] = useDraft(filters.pack, commitPack, validPack);
  const opIssue = op.trim() && !validOp(op) ? 'Letters, digits, dot, dash, underscore only.' : problems.operator;
  const packIssue = pack.trim() && !validPack(pack) ? 'A version number like 7, or clinic@7.' : problems.pack;
  return (
    <form className="hx-filters" aria-label="Filter calls" onSubmit={(e) => e.preventDefault()}>
      <fieldset className="hx-range">
        <legend className="field-label">Started between</legend>
        <div className="hx-range-row">
          <TextField label="From day" hideLabel type="date" value={filters.from} max={filters.to || undefined} onChange={(e) => setFilter({ from: e.target.value })} />
          <span className="muted">to</span>
          <TextField label="To day (included)" hideLabel type="date" value={filters.to} min={filters.from || undefined} onChange={(e) => setFilter({ to: e.target.value })} />
        </div>
        {problems.range && <InlineError>{problems.range}</InlineError>}
      </fieldset>
      <Select
        label="Direction"
        value={filters.direction}
        onChange={(e) => setFilter({ direction: e.target.value })}
        options={[
          { value: '', label: 'Both' },
          { value: 'inbound', label: 'Inbound' },
          { value: 'outbound', label: 'Outbound' },
        ]}
      />
      <Select
        label="End reason"
        value={filters.endReason}
        onChange={(e) => setFilter({ endReason: e.target.value })}
        options={[{ value: '', label: 'Any' }, ...END_REASONS.map((r) => ({ value: r, label: r === 'human' || r === 'uncertain' ? `${endReasonWords(r)} (${r})` : endReasonWords(r) })),...(filters.endReason && !(END_REASONS as readonly string[]).includes(filters.endReason) ? [{ value: filters.endReason, label: endReasonHistoryWords(filters.endReason) }] : [])]}
      />
      <TextField label="Operator" mono value={op} onChange={(e) => setOp(e.target.value)} placeholder="dana.k" error={opIssue ?? null} autoComplete="off" spellCheck={false} />
      <TextField label="Pack version" mono value={pack} onChange={(e) => setPack(e.target.value)} placeholder="7 or clinic@7" error={packIssue ?? null} autoComplete="off" spellCheck={false} />
      {hasFilters(filters) && (
        <div className="hx-filters-clear">
          <Button variant="ghost" icon="close" onClick={() => setHashQuery(Object.fromEntries([...FILTER_KEYS, 'open'].map((k) => [k, undefined])))}>
            Clear filters
          </Button>
        </div>
      )}
    </form>
  );
}

function toQuery(f: HistoryFilters, p: ReturnType<typeof filterProblems>): CallHistoryQuery {
  const q: CallHistoryQuery = { limit: PAGE_SIZE };
  if (f.direction) q.direction = f.direction;
  if (f.endReason) q.endReason = f.endReason;
  if (f.operator && !p.operator) q.operatorId = f.operator;
  if (f.pack && !p.pack) q.packVersion = f.pack;
  if (!p.range) {
    const from = f.from ? dayStartIso(f.from) : null;
    const to = f.to ? dayStartIso(f.to, 1) : null;
    if (from) q.from = from;
    if (to) q.to = to;
  }
  return q;
}

export function HistoryList({ route }: { route: MatchedRoute }) {
  const filters = filtersFromQuery(route.query);
  const problems = filterProblems(filters, OPERATOR_ID_PATTERN);
  const base = toQuery(filters, problems);
  const baseKey = JSON.stringify(base);
  // Cursor stack: [''] is the first page; Next pushes, Newer pops. Reset when the filters change.
  const [stack, setStack] = useState<{ key: string; cursors: string[] }>({ key: baseKey, cursors: [''] });
  const cursors = stack.key === baseKey ? stack.cursors : [''];
  const cursor = cursors[cursors.length - 1] ?? '';
  const page = useApi(`${baseKey}#${cursor}`, () => listCallHistory(cursor ? { ...base, cursor } : base));
  const stream = useDeskStream();
  const now = useNow();

  const rows = useMemo(() => {
    if (!page.result?.ok) return null;
    return page.result.data.calls.map((c) => {
      const seen = stream.lastSeen(c.id);
      return seen && !isOlder(seen, c) ? seen : c;
    });
  }, [page.result, stream]);
  const flags = useEventFlags(rows ?? []);

  const openId = route.query.open ?? null;
  const openIndex = rows && openId ? rows.findIndex((c) => c.id === openId) : -1;
  const outside = useApi(openId && rows && openIndex < 0 ? `call:${openId}` : null, () => getCall(openId!));
  const openCall = openIndex >= 0 ? rows![openIndex]! : outside.result?.ok ? outside.result.data : null;

  const columns: Column<CallSummary>[] = [
    { key: 'started', header: 'Started', cell: (c) => <Mono>{startedText(c.createdAt)}</Mono>, width: 150 },
    { key: 'id', header: 'Call', cell: (c) => <ShortId id={c.id} />, className: 'mono' },
    { key: 'direction', header: 'Direction', cell: (c) => <DirectionText direction={c.direction} /> },
    { key: 'language', header: 'Language', cell: (c) => (c.brief ? <LanguageChip code={c.brief.language} /> : <span className="muted">Not recorded</span>) },
    { key: 'outcome', header: 'End reason', cell: (c) => <Outcome call={c} /> },
    { key: 'operator', header: 'Operator', cell: (c) => (c.operatorId ? c.operatorName ? <span title={c.operatorId}>{c.operatorName}</span> : <Mono>{c.operatorId}</Mono> : <span className="muted">None</span>) },
    {
      key: 'duration',
      header: 'Duration',
      align: 'right',
      cell: (c) => {
        const d = durationOf(c, now);
        return d.open ? (
          <span className="timer" title="Still open: time since the call started">
            open <Mono>{d.text}</Mono>
          </span>
        ) : (
          <Mono>{d.text}</Mono>
        );
      },
    },
    { key: 'attempts', header: 'Interpreters', align: 'right', cell: (c) => <Mono>{attemptsOf(c) || '–'}</Mono> },
    { key: 'pack', header: 'Pack', cell: (c) => <PackLink pack={c.pack} /> },
    { key: 'flags', header: 'Flags', cell: (c) => <Flags call={c} entry={flags.get(c.id)} /> },
  ];

  const open = (c: CallSummary) => setHashQuery({ open: c.id });
  const filtered = hasFilters(filters);
  const count = rows?.length ?? 0;

  return (
    <Page className="hx-page">
      <PageHeader
        title="Call history"
        subtitle="Every call, newest first. Times are your local time, from the API clock."
        actions={
          <Button icon="retry" onClick={page.reload} pending={page.loading && !!page.result} pendingLabel="Refreshing…">
            Refresh
          </Button>
        }
      />
      <FilterBar filters={filters} problems={problems} />
      <DataTable<CallSummary>
        label="Calls"
        columns={columns}
        rows={rows}
        rowKey={(c) => c.id}
        loading={page.loading}
        error={page.result && !page.result.ok ? page.result : null}
        missingRoute="GET /api/calls?include=ended"
        missingWhat="Call history is not available on this API yet. The queue still shows open calls."
        onRetry={page.reload}
        onOpen={open}
        onOpenFull={(c) => navigate(href.historyCall(c.id))}
        selectedKey={openId}
        nextCursor={page.result?.ok ? page.result.data.nextCursor : null}
        onNextPage={() => {
          const next = page.result?.ok ? page.result.data.nextCursor : null;
          if (next) setStack({ key: baseKey, cursors: [...cursors, next] });
        }}
        empty={
          <EmptyState
            icon="history"
            title={cursors.length > 1 ? 'No more calls.' : 'No calls in this range.'}
            action={
              filtered ? (
                <Button icon="close" onClick={() => setHashQuery(Object.fromEntries([...FILTER_KEYS, 'open'].map((k) => [k, undefined])))}>
                  Clear filters
                </Button>
              ) : undefined
            }
          >
            {filtered ? 'Nothing matches these filters.' : null}
          </EmptyState>
        }
        footer={
          <span className="hx-pager">
            {cursors.length > 1 && (
              <Button variant="ghost" icon="chevronLeft" onClick={() => setStack({ key: baseKey, cursors: cursors.slice(0, -1) })}>
                Newer
              </Button>
            )}
            <span className="muted">
              Page <Mono>{cursors.length}</Mono>
              {count ? (
                <>
                  {' '}
                  · <Mono>{count}</Mono> {count === 1 ? 'call' : 'calls'}
                </>
              ) : null}
            </span>
          </span>
        }
      />
      {count > 0 && <p className="hx-keys muted">
        <Icon name="shortcuts" size={16} /> <kbd>J</kbd> <kbd>K</kbd> move, <kbd>Enter</kbd> opens the summary, <kbd>Shift</kbd>+<kbd>Enter</kbd> opens the full record.
      </p>}
      {openId && openCall && (
        <DrillDrawer
          call={openCall}
          onClose={() => setHashQuery({ open: undefined })}
          onPrev={openIndex > 0 ? () => open(rows![openIndex - 1]!) : undefined}
          onNext={rows && openIndex >= 0 && openIndex < rows.length - 1 ? () => open(rows[openIndex + 1]!) : undefined}
        />
      )}
      {openId && !openCall && outside.result && !outside.result.ok && (
        <p className="hx-drawer-miss" role="status">
          <Icon name="advisory" size={16} /> The call in this link could not be opened: {outside.result.error}{' '}
          <Button variant="link" onClick={() => setHashQuery({ open: undefined })}>
            Dismiss
          </Button>
        </p>
      )}
    </Page>
  );
}
