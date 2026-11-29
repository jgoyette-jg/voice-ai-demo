/**
 * DataTable: sticky header, J/K row cursor (Enter opens, Shift+Enter opens the full record), skeleton,
 * empty, error and ApiMissing slots, and cursor pagination. Filters live in the hash (setHashQuery),
 * owned by the page. Rows are buttons-free: one click or Enter opens; actions go in a cell.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { ApiResult } from '../lib/http.ts';
import { useHotkeys } from '../lib/keyboard.ts';
import { Button } from './Button.tsx';
import { StaleOverlay } from './StaleOverlay.tsx';
import { ApiMissingState, EmptyState, ErrorState, LoadingState } from './states.tsx';

export interface Column<R> {
  key: string;
  header: ReactNode;
  cell: (row: R) => ReactNode;
  /** 'mono' for ids, numbers, versions. */
  className?: string;
  width?: number | string;
  align?: 'left' | 'right';
}

export interface DataTableProps<R> {
  label: string;
  columns: Column<R>[];
  rows: R[] | null;
  rowKey: (row: R) => string;
  loading?: boolean;
  /** A failed load: shown in the error slot (or ApiMissing when `error.missing`). */
  error?: Pick<Extract<ApiResult<unknown>, { ok: false }>, 'error' | 'missing' | 'status'> | null;
  /** For ApiMissing: the exact route, e.g. 'GET /api/calls?include=ended'. */
  missingRoute?: string;
  missingWhat?: ReactNode;
  empty?: ReactNode;
  onRetry?: () => void;
  onOpen?: (row: R) => void;
  onOpenFull?: (row: R) => void;
  /** Cursor pagination: shows 'Next' when set. */
  nextCursor?: string | null;
  onNextPage?: () => void;
  stale?: boolean;
  staleText?: string;
  /** Key of the highlighted row (drawer open on it). */
  selectedKey?: string | null;
  /** Enables J/K/Enter globally (one table per page). Default true. */
  keyboard?: boolean;
  footer?: ReactNode;
}

export function DataTable<R>({ label, columns, rows, rowKey, loading, error, missingRoute, missingWhat, empty, onRetry, onOpen, onOpenFull, nextCursor, onNextPage, stale = false, staleText, selectedKey, keyboard = true, footer }: DataTableProps<R>) {
  const [cursor, setCursor] = useState(-1);
  const body = useRef<HTMLTableSectionElement>(null);
  const list = rows ?? [];

  useEffect(() => {
    if (cursor >= list.length) setCursor(list.length - 1);
  }, [list.length, cursor]);
  useEffect(() => {
    if (cursor < 0) return;
    const row = body.current?.querySelectorAll<HTMLTableRowElement>('tr[data-row]')[cursor];
    row?.focus();
  }, [cursor]);

  useHotkeys(
    {
      j: () => setCursor((c) => Math.min(list.length - 1, c + 1)),
      k: () => setCursor((c) => Math.max(0, c - 1)),
    },
    { enabled: keyboard && list.length > 0 },
  );

  if (error && !rows) {
    if (error.missing) return <ApiMissingState route={missingRoute ?? error.error} what={missingWhat ?? 'This list is not available on this API yet.'} />;
    return <ErrorState reason={error.error} {...(onRetry ? { onRetry } : {})} />;
  }
  if (loading && !rows) return <LoadingState rows={5} label={`Loading ${label.toLowerCase()}`} />;
  if (rows && rows.length === 0) return <>{empty ?? <EmptyState title="Nothing here yet." />}</>;

  return (
    <div className="table-wrap">
      <StaleOverlay stale={stale} {...(staleText ? { text: staleText } : {})}>
        <table className="table" aria-label={label}>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col" style={{ width: c.width, textAlign: c.align }} className={c.className}>
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody ref={body}>
            {list.map((r, i) => {
              const key = rowKey(r);
              return (
                <tr
                  key={key}
                  data-row
                  tabIndex={onOpen ? (i === Math.max(0, cursor) ? 0 : -1) : undefined}
                  className={[onOpen && 'is-clickable', selectedKey === key && 'is-selected', cursor === i && 'is-cursor'].filter(Boolean).join(' ')}
                  aria-selected={selectedKey === key || undefined}
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) return;
                    setCursor(i);
                    onOpen?.(r);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' && e.shiftKey && onOpenFull) {
                      e.preventDefault();
                      onOpenFull(r);
                    } else if (e.key === 'Enter' && onOpen) {
                      e.preventDefault();
                      onOpen(r);
                    }
                  }}
                  onFocus={() => setCursor(i)}
                >
                  {columns.map((c) => (
                    <td key={c.key} className={c.className} style={{ textAlign: c.align }}>
                      {c.cell(r)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </StaleOverlay>
      {(nextCursor || footer) && (
        <div className="table-foot">
          {footer}
          {nextCursor && onNextPage && (
            <Button onClick={onNextPage} icon="chevronRight" pending={!!loading} pendingLabel="Loading…">
              Next
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
