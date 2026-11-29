/**
 * 'Used by: check_appointment (v7 live), v5'. Live tools link to the tool editor; older versions link
 * to that version (read-only). The pack name is shown only when more than one pack exists.
 */
import { Chip, Icon } from '../../components/index.ts';
import { href } from '../../lib/routes.ts';
import type { ReferenceState, SecretRef } from './references.ts';

export function ReferenceList({ refs, state, compact = false }: { refs: SecretRef[] | undefined; state: ReferenceState; compact?: boolean }) {
  if (state.status === 'loading') return <span className="muted">Checking packs…</span>;
  const list = refs ?? [];
  if (list.length === 0) {
    if (state.status === 'error') return <span className="muted">Not known: packs could not be read</span>;
    return <span className="muted">No pack version names it</span>;
  }
  const manyPacks = new Set(state.packs.map((p) => p.id)).size > 1;
  const live = list.filter((r) => r.live);
  const older = list.filter((r) => !r.live);
  return (
    <div className={['secret-refs', compact && 'is-compact'].filter(Boolean).join(' ')}>
      {live.map((r) => (
        <div key={`${r.packId}@${r.version}`} className="secret-refs-live">
          {r.tools.map((t, i) => (
            <span key={t.name} className="secret-ref-tool">
              <a className="mono" href={href.packTool(r.packId, t.name)}>
                {t.name}
              </a>
              {!t.enabled && <span className="muted"> (off)</span>}
              {i < r.tools.length - 1 && ','}
            </span>
          ))}
          <Chip tone="live" icon="live" mono>
            {manyPacks ? `${r.packId} ` : ''}v{r.version} live
          </Chip>
        </div>
      ))}
      {older.length > 0 && (
        <div className="secret-refs-older">
          <span className="muted">{live.length ? 'Also in' : 'Only in older versions:'}</span>{' '}
          {older.map((r, i) => (
            <span key={`${r.packId}@${r.version}`}>
              <a className="mono" href={href.packVersion(r.packId, r.version)} title={`${r.packName} v${r.version}: ${r.tools.map((t) => t.name).join(', ')}`}>
                {manyPacks ? `${r.packId} ` : ''}v{r.version}
              </a>
              {i < older.length - 1 && ', '}
            </span>
          ))}
        </div>
      )}
      {state.status === 'partial' && !compact && (
        <div className="secret-refs-partial muted">
          <Icon name="alert" size={14} /> Some versions could not be checked
        </div>
      )}
    </div>
  );
}

/** Plain sentence for dialogs: 'check_appointment in clinic v7 (live)'. */
export function refsSentence(refs: SecretRef[]): string {
  return refs.map((r) => `${r.tools.map((t) => t.name).join(', ')} in ${r.packId} v${r.version}${r.live ? ' (live)' : ''}`).join('; ');
}
