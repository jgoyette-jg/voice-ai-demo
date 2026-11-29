/**
 * Tabs with the ARIA tab pattern (arrow keys move between tabs). Controlled; pages sync the value to
 * the hash (?tab=…) with setHashQuery. A tab can carry a count or be Planned (locked, not selectable).
 */
import { type KeyboardEvent, type ReactNode, useId, useRef } from 'react';
import { Icon } from './icons.tsx';

export interface TabDef<V extends string> {
  value: V;
  label: ReactNode;
  count?: number;
  /** Planned: visible, locked, not selectable; the title says what it needs. */
  planned?: string;
}

export function Tabs<V extends string>({ tabs, value, onChange, label, children }: { tabs: TabDef<V>[]; value: V; onChange: (v: V) => void; label: string; children?: ReactNode }) {
  const base = useId();
  const refs = useRef(new Map<V, HTMLButtonElement>());
  const enabled = tabs.filter((t) => !t.planned);
  const onKey = (e: KeyboardEvent) => {
    const i = enabled.findIndex((t) => t.value === value);
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next = e.key === 'Home' ? enabled[0] : e.key === 'End' ? enabled[enabled.length - 1] : enabled[(i + step + enabled.length) % enabled.length];
    if (next) {
      onChange(next.value);
      refs.current.get(next.value)?.focus();
    }
  };
  return (
    <div className="tabs">
      <div className="tab-list" role="tablist" aria-label={label} onKeyDown={onKey}>
        {tabs.map((t) => (
          <button
            key={t.value}
            ref={(el) => {
              if (el) refs.current.set(t.value, el);
            }}
            type="button"
            role="tab"
            id={`${base}-tab-${t.value}`}
            aria-selected={t.value === value}
            aria-controls={`${base}-panel`}
            aria-disabled={t.planned ? true : undefined}
            tabIndex={t.value === value ? 0 : -1}
            className={['tab', t.value === value && 'is-selected', t.planned && 'is-planned'].filter(Boolean).join(' ')}
            title={t.planned}
            onClick={() => !t.planned && onChange(t.value)}
          >
            {t.planned && <Icon name="lock" size={14} />}
            <span>{t.label}</span>
            {t.count !== undefined && <span className="count tone-neutral">{t.count}</span>}
          </button>
        ))}
      </div>
      {children !== undefined && (
        <div className="tab-panel" role="tabpanel" id={`${base}-panel`} aria-labelledby={`${base}-tab-${value}`} tabIndex={0}>
          {children}
        </div>
      )}
    </div>
  );
}
