/** Pieces shared by the Packs screens: the area's sub-navigation, the draft footer, conflict banner, preview text. */
import { type ReactNode, useEffect, useState } from 'react';
import { Band, Button, Chip, ConfirmDialog, Icon, LinkButton } from '../../components/index.ts';
import { timeOfDay } from '../../lib/format.ts';
import { href, type MatchedRoute } from '../../lib/routes.ts';
import { usePackData } from './data.tsx';
import { patchDraft } from './draft.ts';
import { leftoverSpans } from './model.ts';
import { useWorking } from './working.tsx';

export function PackSubnav({ route }: { route: MatchedRoute }) {
  const { id, packs } = usePackData();
  const w = useWorking();
  const n = route.name;
  const others = (packs ?? []).filter((p) => p.id !== id);
  const items: Array<{ label: string; href: string; on: boolean; badge?: ReactNode }> = [
    { label: 'Overview', href: href.pack(id), on: n === 'pack' },
    { label: 'Versions', href: href.packVersions(id), on: n === 'pack.versions' || n === 'pack.version' || n === 'pack.compare' },
    { label: 'Editor', href: href.packEdit(id), on: n === 'pack.edit' || n === 'pack.edit.section', badge: w.dirty ? <Chip tone="check">Draft</Chip> : null },
    { label: 'Tools', href: href.packTools(id), on: n === 'pack.tools' || n === 'pack.tool' },
    { label: 'Review and publish', href: href.packReview(id), on: n === 'pack.review' },
  ];
  return (
    <nav className="pk-subnav" aria-label="Pack">
      {items.map((i) => (
        <a key={i.label} href={i.href} className={['pk-subnav-link', i.on && 'is-on'].filter(Boolean).join(' ')} aria-current={i.on ? 'page' : undefined}>
          <span>{i.label}</span>
          {i.badge}
        </a>
      ))}
      {others.length > 0 && (
        <span className="pk-subnav-others">
          Other packs:{' '}
          {others.map((p, k) => (
            <span key={p.id}>
              {k > 0 && ', '}
              <a href={href.pack(p.id)}>{p.name}</a>
              {p.enabled === false && <span className="muted"> (not enabled)</span>}
            </span>
          ))}
        </span>
      )}
    </nav>
  );
}

/** Text as it will be spoken, with any leftover {brace} highlighted: it would be read out literally. */
export function SpokenText({ text, lang }: { text: string; lang?: string }) {
  const spans = leftoverSpans(text);
  const leftovers = spans.filter((s) => s.leftover);
  return (
    <span className="pk-spoken" lang={lang}>
      {spans.map((s, i) =>
        s.leftover ? (
          <mark key={i} className="pk-leftover">
            <span className="visually-hidden">Will be spoken literally: </span>
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
      {leftovers.length > 0 && (
        <span className="pk-leftover-note">
          <Icon name="held" size={14} /> Will be spoken literally: {leftovers.map((l) => l.text).join(' ')}
        </span>
      )}
    </span>
  );
}

function checkWords(w: ReturnType<typeof useWorking>): { text: string; tone: 'neutral' | 'live' | 'check' | 'error' } {
  if (w.checking) return { text: 'Checking…', tone: 'neutral' };
  const c = w.draft?.check;
  if (!c) return { text: 'Not checked yet', tone: 'neutral' };
  if (c.error) return { text: `Check did not run: ${c.error}`, tone: 'error' };
  if (w.checkStale) return { text: 'Changed since last check', tone: 'check' };
  if (!c.issues.length) return { text: `No problems found at ${timeOfDay(c.at)}`, tone: 'live' };
  return { text: `${c.issues.length} ${c.issues.length === 1 ? 'problem' : 'problems'} found at ${timeOfDay(c.at)}`, tone: 'error' };
}

/** Sticky footer on the editor and tools pages: draft state, Check (Ctrl/Cmd+S) and Review and publish. */
export function DraftFooter() {
  const { id, active } = usePackData();
  const w = useWorking();
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // Ctrl/Cmd+S runs Check, never publish.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!w.checking) void w.check();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [w]);

  const cw = checkWords(w);
  const liveV = active?.version;
  return (
    <div className="pk-footer" role="region" aria-label="Draft">
      <div className="pk-footer-state">
        <span className="pk-footer-main">
          {w.dirty ? <Icon name="dot" size={16} /> : <Icon name="ok" size={16} />}
          <strong>{w.dirty ? 'Unsaved changes' : 'No changes'}</strong>
          <span aria-hidden="true"> · </span>
          <span>
            Based on <span className="mono">v{w.sourceVersion}</span>
            {liveV !== undefined && liveV !== w.sourceVersion && (
              <>
                {' '}
                (<span className="mono">v{liveV}</span> is live)
              </>
            )}
          </span>
        </span>
        <span className={`pk-footer-check tone-${cw.tone}`} role="status">
          {cw.tone === 'error' && <Icon name="error" size={16} />}
          {cw.tone === 'live' && <Icon name="ok" size={16} />}
          {cw.tone === 'check' && <Icon name="alert" size={16} />}
          {cw.text}
        </span>
      </div>
      <div className="pk-footer-actions">
        {w.draft && (
          <Button variant="ghost" onClick={() => setConfirmDiscard(true)} disabled={w.locked}>
            Discard draft
          </Button>
        )}
        <Button onClick={() => void w.check()} pending={w.checking} pendingLabel="Checking…" title="Ctrl+S or Cmd+S">
          Check
        </Button>
        <LinkButton variant="primary" href={href.packReview(id)}>
          Review and publish
        </LinkButton>
      </div>
      <ConfirmDialog
        open={confirmDiscard}
        onCancel={() => setConfirmDiscard(false)}
        title="Discard this draft?"
        confirmLabel="Discard draft"
        variant="destructive"
        onConfirm={() => {
          w.discard();
          setConfirmDiscard(false);
          return null;
        }}
      >
        <p>Your changes are removed from this browser. Nothing changes for callers: the live version stays as it is.</p>
      </ConfirmDialog>
    </div>
  );
}

/** Shown when the live version moved since the draft began: a publish would be refused (409). */
export function ConflictBanner() {
  const { id, active } = usePackData();
  const w = useWorking();
  if (!w.draft || !active || active.version === w.baseVersion) return null;
  return (
    <Band
      tone="held"
      icon="alert"
      title={
        <>
          <span className="mono">v{active.version}</span> was made live after this draft began (it was based on <span className="mono">v{w.baseVersion}</span>).
        </>
      }
      detail="Publishing now would be refused, so nobody's change is silently replaced. Compare what changed, then base your draft on the live version to keep your edits."
      actions={
        <>
          <LinkButton href={href.packCompare(id, w.baseVersion, active.version)} variant="outline">
            Compare <span className="mono">v{w.baseVersion}</span> with <span className="mono">v{active.version}</span>
          </LinkButton>
          <Button variant="outline" onClick={() => patchDraft(id, { baseVersion: active.version, check: null })} disabled={w.locked}>
            Base my draft on v{active.version}
          </Button>
        </>
      }
    />
  );
}
