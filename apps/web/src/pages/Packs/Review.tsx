/**
 * S14: review and publish (draft against the live version), and compare (any two versions). The diff
 * is field-level, caller-facing strings first; callouts above it name what matters most: removed
 * safety rules, handoff and hang-up tools turned off, new recipients of patient data (each needs a
 * tick), voicemail and preamble changes, and the secrets the draft needs.
 */
import { useEffect, useMemo, useState } from 'react';
import { Band, Button, Checkbox, Chip, EmptyState, ErrorState, Icon, InlineError, LinkButton, LoadingState, Mono, OnCallLockNote, Page, PageHeader, Panel, Select, StatusLine, TextField } from '../../components/index.ts';
import { getPackVersion, listSecrets, publishPack, validatePack } from '../../lib/api.ts';
import { setHashQuery } from '../../lib/router.ts';
import { href, type MatchedRoute } from '../../lib/routes.ts';
import type { Pack, PackBody } from '../../lib/types.ts';
import { inProgressSentence, usePackData } from './data.tsx';
import { bodyHash, discardDraft, patchDraft } from './draft.ts';
import { callouts, type ChangeGroup, diffPacks, type FieldChange, GROUP_LABELS, missingSecretOf, packLangs, sectionOfPath, shapeIssues, toolIndexOfPath, voicemailWarnings, wordDiff, LIMITS } from './model.ts';
import { ConflictBanner, PackSubnav } from './parts.tsx';
import { useWorking } from './working.tsx';

const GROUP_ORDER: ChangeGroup[] = ['caller', 'tools', 'ai', 'identity', 'glossary'];

function DiffText({ before, after, long }: { before: string | null; after: string | null; long?: boolean }) {
  if (long && before !== null && after !== null) {
    const segs = wordDiff(before, after);
    return (
      <p className="pk-diff-inline">
        {segs.map((s, i) =>
          s.kind === 'same' ? (
            <span key={i}>{s.text}</span>
          ) : s.kind === 'del' ? (
            <del key={i}>
              <span className="visually-hidden">Removed: </span>
              {s.text}
            </del>
          ) : (
            <ins key={i}>
              <span className="visually-hidden">Added: </span>
              {s.text}
            </ins>
          ),
        )}
      </p>
    );
  }
  return (
    <div className="pk-diff-pair">
      {before !== null && (
        <p className="pk-diff-row is-del">
          <span className="pk-diff-tag">Removed</span>
          <del>{before}</del>
        </p>
      )}
      {after !== null && (
        <p className="pk-diff-row is-add">
          <span className="pk-diff-tag">Added</span>
          <ins>{after}</ins>
        </p>
      )}
    </div>
  );
}

export function FieldDiff({ changes, packId, linkBack }: { changes: FieldChange[]; packId: string; linkBack: boolean }) {
  if (!changes.length) return null;
  return (
    <div className="pk-diff">
      <p className="muted pk-small">
        <del>Struck through</del> is removed; <ins>underlined</ins> is added.
      </p>
      {GROUP_ORDER.map((g) => {
        const list = changes.filter((c) => c.group === g);
        if (!list.length) return null;
        return (
          <section key={g} className="pk-diff-group">
            <h3 className="section-label">{GROUP_LABELS[g]}</h3>
            <ul>
              {list.map((c) => (
                <li key={c.key} className="pk-diff-item">
                  <div className="pk-diff-head">
                    <span className="pk-diff-label">{c.label}</span>
                    {c.before === null && <Chip tone="live">New</Chip>}
                    {c.after === null && <Chip tone="held">Removed</Chip>}
                    {linkBack && (
                      <a className="pk-diff-back" href={c.section === 'tools' ? (c.tool && c.after !== null ? href.packTool(packId, c.tool) : href.packTools(packId)) : href.packEdit(packId, c.section)}>
                        Back to the field
                      </a>
                    )}
                  </div>
                  <DiffText before={c.before} after={c.after} {...(c.long ? { long: true } : {})} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function Callouts({ from, to, secrets, ticks, onTick }: { from: PackBody; to: PackBody; secrets: { names: Set<string> } | { error: string } | null; ticks?: Set<string>; onTick?: (host: string, on: boolean) => void }) {
  const c = callouts(from, to);
  const items = [];
  for (const s of c.safetyRemoved)
    items.push(
      <div key={`safety-${s.line}`} className="pk-callout tone-held">
        <Icon name="held" />
        <div>
          <p className="pk-callout-title">Safety rule removed ({s.where})</p>
          <p>
            <del>{s.line.replace(/^[-*]\s*/, '')}</del>
          </p>
        </div>
      </div>,
    );
  for (const g of c.guardedOff)
    items.push(
      <div key={`guard-${g.name}`} className="pk-callout tone-held">
        <Icon name="gateBlocked" />
        <div>
          <p className="pk-callout-title">
            <Mono>{g.name}</Mono> turned off
          </p>
          <p>{g.consequence}</p>
        </div>
      </div>,
    );
  for (const h of c.newHosts)
    items.push(
      <div key={`host-${h}`} className="pk-callout tone-heard">
        <Icon name="webhook" />
        <div>
          <p className="pk-callout-title">
            Adds a recipient of patient data: <span className="pk-host-large mono">{h}</span>
          </p>
          {onTick ? (
            <Checkbox checked={ticks?.has(h) ?? false} onChange={(on) => onTick(h, on)} label={<><span className="mono">{h}</span> will receive what callers say (health information).</>} />
          ) : (
            <p>It will receive what callers say (health information).</p>
          )}
        </div>
      </div>,
    );
  if (c.voicemailChanged)
    items.push(
      <div key="voicemail" className="pk-callout tone-check">
        <Icon name="advisory" />
        <div>
          <p className="pk-callout-title">Voicemail changed</p>
          <p>A voicemail plays to anyone who hears it. Check it names nobody and gives no reason.</p>
          {packLangs(to).flatMap((l) => voicemailWarnings(to.outbound.voicemail[l] ?? '').map((m) => (
            <p key={`${l}-${m}`} className="pk-warn">
              <Icon name="alert" size={16} />
              <span>
                {l.toUpperCase()}: {m}
              </span>
            </p>
          )))}
        </div>
      </div>,
    );
  if (c.preambleChanged)
    items.push(
      <div key="preamble" className="pk-callout tone-check">
        <Icon name="advisory" />
        <div>
          <p className="pk-callout-title">Outbound preamble changed</p>
          <p>It decides what the AI may say before the person confirms who they are.</p>
        </div>
      </div>,
    );
  if (c.secretsUsed.length)
    items.push(
      <div key="secrets" className="pk-callout tone-neutral">
        <Icon name="secrets" />
        <div>
          <p className="pk-callout-title">Secrets needed</p>
          <ul className="pk-secret-list">
            {c.secretsUsed.map((s) => {
              const state = !secrets ? 'unknown' : 'names' in secrets ? (secrets.names.has(s) ? 'exists' : 'missing') : 'unknown';
              return (
                <li key={s}>
                  <Mono>{s}</Mono>{' '}
                  {state === 'exists' && (
                    <span className="tone-live pk-inline">
                      <Icon name="ok" size={14} /> exists
                    </span>
                  )}
                  {state === 'missing' && (
                    <span className="tone-held pk-inline">
                      <Icon name="error" size={14} /> missing: <a href={href.secrets()}>add it under Secrets</a>
                    </span>
                  )}
                  {state === 'unknown' && <span className="muted">not checked{secrets && 'error' in secrets ? ` (${secrets.error})` : ''}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      </div>,
    );
  if (!items.length) return null;
  return <div className="pk-callouts">{items}</div>;
}

function issueLink(packId: string, path: string, body: PackBody): string {
  const s = sectionOfPath(path);
  if (s === 'tools') {
    const i = toolIndexOfPath(path);
    const t = i !== null ? body.tools[i] : undefined;
    return t ? href.packTool(packId, t.name) : href.packTools(packId);
  }
  return href.packEdit(packId, s ?? 'advanced');
}

function IssueList({ issues, packId, body }: { issues: string[]; packId: string; body: PackBody }) {
  return (
    <ul className="pk-issue-links">
      {issues.map((i) => {
        const m = /^([\w.]+(?: \([^)]*\))?(?:\.[\w.]+)*): (.*)$/.exec(i);
        const path = m ? m[1]!.replace(/ \([^)]*\)/g, '') : '';
        const secret = missingSecretOf(i);
        return (
          <li key={i}>
            <Icon name="error" size={16} />
            <span>{secret ? <>Add <Mono>{secret}</Mono> under Secrets before publishing: the secret does not exist.</> : i}</span>
            {secret ? <a href={href.secrets()}>Open Secrets</a> : <a href={issueLink(packId, path, body)}>Back to the field</a>}
          </li>
        );
      })}
    </ul>
  );
}

type Outcome = { kind: 'published'; version: number; live: number | null } | { kind: 'conflict'; activeVersion: number; latestVersion: number; error: string } | { kind: 'error'; error: string } | null;

export function ReviewPage({ route }: { route: MatchedRoute }) {
  const data = usePackData();
  const { id, active, nextVersion, openTotal } = data;
  const w = useWorking();
  const [check, setCheck] = useState<{ status: 'checking' } | { status: 'ok'; issues: string[]; hash: string } | { status: 'error'; error: string }>({ status: 'checking' });
  const [secrets, setSecrets] = useState<{ names: Set<string> } | { error: string } | null>(null);
  const [note, setNote] = useState('');
  const [ticks, setTicks] = useState<Set<string>>(() => new Set(w.draft?.acknowledged ?? []));
  const [publishing, setPublishing] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [retry, setRetry] = useState(0);
  const body = w.body;
  const hash = bodyHash(body);

  useEffect(() => {
    if (outcome?.kind === 'published') return;
    let live = true;
    setCheck({ status: 'checking' });
    void Promise.all([validatePack(id, body), listSecrets()]).then(([v, s]) => {
      if (!live) return;
      setCheck(v.ok ? { status: 'ok', issues: v.data.issues ?? [], hash } : { status: 'error', error: v.error });
      setSecrets(s.ok ? { names: new Set(s.data.map((x) => x.name)) } : { error: s.status === 503 ? `secrets store unavailable: ${s.error}` : s.error });
      if (v.ok) patchDraft(id, { check: { at: new Date(v.serverDate ?? Date.now()).toISOString(), issues: v.data.issues ?? [], hash } });
    });
    return () => {
      live = false;
    };
    // The body is fully described by its hash.
  }, [id, hash, retry]);

  const changes = useMemo(() => (active ? diffPacks(active.body, body) : []), [active, body]);
  if (!active) return null;

  if (outcome?.kind === 'published')
    return (
      <Page width="narrow">
        <PageHeader title="Published" back={{ href: href.pack(id), label: 'Pack overview' }} />
        <PackSubnav route={route} />
        {outcome.live === outcome.version ? (
          <StatusLine tone="live">
            <span className="mono">v{outcome.version}</span> is live for new calls. Workers pick it up within about 30 s; we cannot confirm each worker.
          </StatusLine>
        ) : outcome.live === null ? (
          <StatusLine tone="check">
            <span className="mono">v{outcome.version}</span> is published. This pack takes no calls until its eval passes and it is enabled.
          </StatusLine>
        ) : (
          <StatusLine tone="check">
            <span className="mono">v{outcome.version}</span> is published and waiting for its eval. New calls stay on <span className="mono">v{outcome.live}</span> until{' '}
            <span className="mono">pnpm eval:pack {id}</span> passes for it.
          </StatusLine>
        )}
        <p className="muted">{inProgressSentence(openTotal)}</p>
        <div className="pk-actions-row">
          <LinkButton href={href.packVersions(id)} variant="primary">
            See versions
          </LinkButton>
          <LinkButton href={href.pack(id)}>Pack overview</LinkButton>
        </div>
      </Page>
    );

  const c = callouts(active.body, body);
  const conflict = w.draft !== null && active.version !== w.baseVersion;
  const issues = check.status === 'ok' ? check.issues : [];
  const shape = shapeIssues(body);
  const missingTicks = c.newHosts.filter((h) => !ticks.has(h));
  const noteOver = note.length > LIMITS.note;
  const nothing = changes.length === 0;
  const blockedReason = w.locked
    ? w.lockReason
    : nothing
      ? 'There are no changes to publish.'
      : conflict
        ? `v${active.version} was made live after this draft began. Compare, then base your draft on it.`
        : check.status === 'checking'
          ? 'Checking the draft…'
          : check.status === 'error'
            ? 'The check did not run.'
            : issues.length
              ? 'Fix the problems above first.'
              : missingTicks.length
                ? 'Tick each new recipient first.'
                : noteOver
                  ? 'The note is too long.'
                  : null;

  const publish = async () => {
    setPublishing(true);
    setOutcome(null);
    const r = await publishPack(id, { body, ...(note.trim() ? { note: note.trim() } : {}), baseVersion: w.baseVersion });
    setPublishing(false);
    if (r.ok) {
      discardDraft(id);
      setOutcome({ kind: 'published', version: r.data.version, live: r.data.live === undefined ? r.data.version : r.data.live });
      await data.reload();
      return;
    }
    if (r.status === 409 && r.body && typeof r.body.activeVersion === 'number') {
      setOutcome({ kind: 'conflict', activeVersion: r.body.activeVersion, latestVersion: r.body.latestVersion ?? r.body.activeVersion, error: r.error });
      await data.reload();
      return;
    }
    if (r.status === 422 && Array.isArray(r.body?.issues)) {
      setCheck({ status: 'ok', issues: r.body.issues, hash });
      patchDraft(id, { check: { at: new Date().toISOString(), issues: r.body.issues, hash } });
      setOutcome({ kind: 'error', error: 'Not published: the API found problems. They are listed above, each with a link to its field.' });
      return;
    }
    setOutcome({ kind: 'error', error: r.status === 0 ? 'Not published: the API did not answer. Your draft is kept in this browser; try again.' : `Not published: ${r.error} Your draft is kept.` });
  };

  return (
    <Page className="pk-review-page">
      <PageHeader
        title="Review and publish"
        subtitle={
          <>
            {active.body.name}: your draft (from <span className="mono">v{w.sourceVersion}</span>) compared with <span className="mono">v{active.version}</span>, which is live
          </>
        }
        back={{ href: href.packEdit(id), label: 'Back to the editor' }}
      />
      <PackSubnav route={route} />
      {w.locked && <OnCallLockNote reason={w.lockReason} />}
      <ConflictBanner />
      {outcome?.kind === 'conflict' && (
        <Band
          tone="held"
          icon="alert"
          title="Not published: the pack changed since this draft began."
          detail={`v${outcome.activeVersion} is live and v${outcome.latestVersion} is the newest. Your draft is kept. Compare, then base your draft on the live version and review again.`}
          actions={
            <>
              <LinkButton variant="outline" href={href.packCompare(id, w.baseVersion, outcome.activeVersion)}>
                Compare v{w.baseVersion} with v{outcome.activeVersion}
              </LinkButton>
              <Button
                variant="outline"
                onClick={() => {
                  patchDraft(id, { baseVersion: outcome.activeVersion });
                  setOutcome(null);
                }}
              >
                Base my draft on v{outcome.activeVersion}
              </Button>
            </>
          }
        />
      )}

      {nothing ? (
        <EmptyState
          icon="ok"
          title={`No changes: the draft is the same as v${active.version}, which is live.`}
          action={
            <LinkButton href={href.packEdit(id)} variant="primary">
              Open the editor
            </LinkButton>
          }
        />
      ) : (
        <>
          <Callouts from={active.body} to={body} secrets={secrets} ticks={ticks} onTick={(h, on) => setTicks((t) => {
            const n = new Set(t);
            if (on) n.add(h);
            else n.delete(h);
            return n;
          })} />

          <Panel title="Check">
            {check.status === 'checking' && <LoadingState label="Checking the draft as a publish would…" />}
            {check.status === 'error' && <ErrorState title="The check did not run." reason={check.error} onRetry={() => setRetry((n) => n + 1)} />}
            {check.status === 'ok' && issues.length === 0 && <StatusLine tone="live">No problems found.</StatusLine>}
            {check.status === 'ok' && issues.length > 0 && (
              <div className="pk-problems" role="alert">
                <p className="pk-problems-title">
                  {issues.length === 1 ? 'One problem blocks publishing' : `${issues.length} problems block publishing`}
                  {shape.length > 0 && ': fix the shape first, more checks run after'}
                </p>
                <IssueList issues={issues} packId={id} body={body} />
              </div>
            )}
          </Panel>

          <Panel title={`Changes (${changes.length})`}>
            <FieldDiff changes={changes} packId={id} linkBack />
          </Panel>

          <Panel title="Publish">
            <TextField label="Note" value={note} maxLength={LIMITS.note} showCount onChange={(e) => setNote(e.target.value)} help="Shown in the versions list. Say what changed for callers." error={noteOver ? `At most ${LIMITS.note} characters.` : null} />
            <p>
              New calls use it immediately. {inProgressSentence(openTotal)}
            </p>
            <div className="pk-actions-row">
              <Button variant="primary" size="large" onClick={() => void publish()} pending={publishing} pendingLabel="Publishing…" disabled={blockedReason !== null} disabledReason={blockedReason}>
                Publish v{nextVersion ?? '?'} live
              </Button>
              <LinkButton href={href.packEdit(id)}>Back to the editor</LinkButton>
            </div>
            {outcome?.kind === 'error' && <InlineError>{outcome.error}</InlineError>}
          </Panel>
        </>
      )}
    </Page>
  );
}

// ---- Compare ----

export function ComparePage({ route }: { route: MatchedRoute }) {
  const { id, active, versions } = usePackData();
  const fromV = Number(route.query.from ?? '');
  const toV = Number(route.query.to ?? '');
  const [state, setState] = useState<{ status: 'loading' } | { status: 'ok'; from: Pack; to: Pack } | { status: 'error'; error: string }>({ status: 'loading' });
  const [secrets, setSecrets] = useState<{ names: Set<string> } | { error: string } | null>(null);
  const valid = Number.isInteger(fromV) && fromV > 0 && Number.isInteger(toV) && toV > 0;

  useEffect(() => {
    if (!valid) return;
    let live = true;
    setState({ status: 'loading' });
    void Promise.all([getPackVersion(id, fromV), getPackVersion(id, toV), listSecrets()]).then(([a, b, s]) => {
      if (!live) return;
      if (!a.ok) return setState({ status: 'error', error: `v${fromV}: ${a.error}` });
      if (!b.ok) return setState({ status: 'error', error: `v${toV}: ${b.error}` });
      setState({ status: 'ok', from: a.data, to: b.data });
      setSecrets(s.ok ? { names: new Set(s.data.map((x) => x.name)) } : { error: s.error });
    });
    return () => {
      live = false;
    };
  }, [id, fromV, toV, valid]);

  const options = (versions ?? []).map((v) => ({ value: String(v.version), label: `v${v.version}${v.active ? ' (live)' : ''}${v.note ? `: ${v.note}` : ''}` }));
  const changes = state.status === 'ok' ? diffPacks(state.from.body, state.to.body) : [];
  return (
    <Page className="pk-review-page">
      <PageHeader title="Compare versions" subtitle="What changes for callers going from one version to the other." back={{ href: href.packVersions(id), label: 'All versions' }} />
      <PackSubnav route={route} />
      <div className="pk-compare-pick">
        <Select label="From" value={valid ? String(fromV) : ''} options={[{ value: '', label: 'Choose a version', disabled: true }, ...options]} onChange={(e) => setHashQuery({ from: e.target.value })} />
        <Icon name="chevronRight" />
        <Select label="To" value={valid ? String(toV) : ''} options={[{ value: '', label: 'Choose a version', disabled: true }, ...options]} onChange={(e) => setHashQuery({ to: e.target.value })} />
        {valid && (
          <Button variant="ghost" onClick={() => setHashQuery({ from: toV, to: fromV })}>
            Swap
          </Button>
        )}
      </div>
      {!valid && <EmptyState title="Choose two versions to compare." />}
      {valid && state.status === 'loading' && <LoadingState rows={4} label="Loading both versions" />}
      {valid && state.status === 'error' && <ErrorState title="Could not load a version." reason={state.error} />}
      {valid && state.status === 'ok' && (
        <>
          <p className="muted">
            <a href={href.packVersion(id, fromV)} className="mono">
              v{fromV}
            </a>{' '}
            to{' '}
            <a href={href.packVersion(id, toV)} className="mono">
              v{toV}
            </a>
            {active && (fromV === active.version || toV === active.version) ? ` · v${active.version} is live` : ''}
          </p>
          {changes.length === 0 ? (
            <EmptyState icon="ok" title={`v${fromV} and v${toV} have the same content.`} />
          ) : (
            <>
              <Callouts from={state.from.body} to={state.to.body} secrets={secrets} />
              <Panel title={`Changes (${changes.length})`}>
                <FieldDiff changes={changes} packId={id} linkBack={false} />
              </Panel>
            </>
          )}
        </>
      )}
    </Page>
  );
}
