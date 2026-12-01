/**
 * Make a version live (rollback or forward). Before asking, it runs the checks a publish would run
 * today on that version's body (POST /validate) and compares the secret names it uses with GET
 * /api/secrets. Each problem needs its own tick; a body that does not even have the pack's shape is
 * refused outright.
 */
import { useEffect, useState } from 'react';
import { Checkbox, ConfirmDialog, Icon, InlineError, LinkButton, LoadingState, useToast } from '../../components/index.ts';
import { activatePackVersion, getPackVersion, listSecrets, validatePack } from '../../lib/api.ts';
import { href } from '../../lib/routes.ts';
import { usePackData } from './data.tsx';
import { allSecretsUsed, missingSecretOf, shapeIssues } from './model.ts';
import type { PackBody } from '../../lib/types.ts';

interface Problem {
  key: string;
  text: string;
  secret?: string;
}

function problemsFor(version: number, body: PackBody, issues: string[], secrets: { names: Set<string> } | { error: string }): Problem[] {
  const out: Problem[] = [];
  const named = new Set<string>();
  const toolsNaming = (s: string) => body.tools.filter((t) => t.handler.kind === 'webhook' && t.handler.secret === s).map((t) => t.name);
  const secretSentence = (s: string) => {
    const tools = toolsNaming(s);
    return `v${version} names secret ${s}, which no longer exists. ${tools.length === 1 ? `Its webhook tool ${tools[0]} will fail on every call.` : `Its webhook tools ${tools.join(', ')} will fail on every call.`}`;
  };
  for (const i of issues) {
    const s = missingSecretOf(i);
    if (s) {
      named.add(s);
      out.push({ key: `secret:${s}`, text: secretSentence(s), secret: s });
    } else out.push({ key: `issue:${i}`, text: i });
  }
  if ('names' in secrets) {
    for (const s of allSecretsUsed(body)) if (!secrets.names.has(s) && !named.has(s)) out.push({ key: `secret:${s}`, text: secretSentence(s), secret: s });
  } else if (allSecretsUsed(body).length) {
    out.push({ key: 'secrets-unchecked', text: `Could not check the secrets v${version} uses (${allSecretsUsed(body).join(', ')}): ${secrets.error}` });
  }
  return out;
}

export function MakeLiveDialog({ version, open, onClose }: { version: number | null; open: boolean; onClose: () => void }) {
  const { id, active, reload, openTotal } = usePackData();
  const toast = useToast();
  const [state, setState] = useState<{ status: 'checking' } | { status: 'ready'; problems: Problem[]; refuse: string[] } | { status: 'error'; error: string }>({ status: 'checking' });
  const [ticks, setTicks] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!open || version === null) return;
    let live = true;
    setState({ status: 'checking' });
    setTicks(new Set());
    void (async () => {
      const v = await getPackVersion(id, version);
      if (!live) return;
      if (!v.ok) return setState({ status: 'error', error: v.status === 404 ? `v${version} does not exist on the API.` : `Could not load v${version}: ${v.error}` });
      const shape = shapeIssues(v.data.body);
      if (shape.length) return setState({ status: 'ready', problems: [], refuse: shape });
      const [check, secrets] = await Promise.all([validatePack(id, v.data.body), listSecrets()]);
      if (!live) return;
      if (!check.ok) return setState({ status: 'error', error: `The check did not run: ${check.error}` });
      const s = secrets.ok ? { names: new Set(secrets.data.map((x) => x.name)) } : { error: secrets.status === 503 ? `the secrets store is unavailable (${secrets.error})` : secrets.error };
      setState({ status: 'ready', problems: problemsFor(version, v.data.body, check.data.issues ?? [], s), refuse: [] });
    })();
    return () => {
      live = false;
    };
  }, [open, version, id]);

  if (version === null) return null;
  const ready = state.status === 'ready' ? state : null;
  const allTicked = !!ready && ready.problems.every((p) => ticks.has(p.key));
  const refused = !!ready && ready.refuse.length > 0;

  const confirm = async (): Promise<string | null> => {
    if (!ready) return 'Still checking.';
    const r = await activatePackVersion(id, version, { force: ready.problems.length > 0 });
    if (r.ok) {
      const live = r.data.live === undefined ? version : r.data.live;
      if (live === version) toast.show(`v${version} is live for new calls. Calls in progress keep their version.`, { tone: 'live' });
      else toast.show(`v${version} is now the newest version. It has no passing eval, so new calls stay on ${live === null ? 'nothing: the pack is not enabled' : `v${live}`} until it passes.`, { tone: 'check' });
      await reload();
      onClose();
      return null;
    }
    if (r.status === 422 && Array.isArray(r.body?.issues)) {
      const v = await getPackVersion(id, version);
      if (v.ok) setState({ status: 'ready', problems: problemsFor(version, v.data.body, r.body.issues, { names: new Set() }), refuse: [] });
      setTicks(new Set());
      return 'The API found problems with this version. Tick each one to make it live anyway.';
    }
    if (r.status === 404) return `v${version} does not exist on the API any more. Nothing changed.`;
    if (r.status === 0) return 'The API did not answer. Nothing changed.';
    return `Not made live: ${r.error}`;
  };

  return (
    <ConfirmDialog
      open={open}
      onCancel={onClose}
      title={`Make v${version} live?`}
      confirmLabel={`Make v${version} live`}
      pendingLabel="Making live…"
      variant={ready && ready.problems.length ? 'destructive' : 'neutral'}
      confirmVariant="primary"
      onConfirm={confirm}
      confirmDisabled={!ready || refused || !allTicked}
      confirmDisabledReason={!ready ? 'Checking this version first.' : refused ? 'This version cannot be made live.' : 'Tick each problem first.'}
    >
      <div className="pk-dialog-stack">
        <p>
          New calls use <span className="mono">v{version}</span> immediately if its eval passed, otherwise once it does. Calls in progress keep their version.
          {openTotal > 0 && ` (${openTotal} in progress now${active ? `; v${active.version} is live` : ''}.)`}
        </p>
        {state.status === 'checking' && <LoadingState label={`Checking v${version} as a publish would…`} />}
        {state.status === 'error' && <InlineError>{state.error}</InlineError>}
        {ready && refused && (
          <div className="pk-problems" role="alert">
            <p className="pk-problems-title">v{version} does not have the shape of a pack any more, so it cannot be made live:</p>
            <ul className="pk-issue-list">
              {ready.refuse.map((i) => (
                <li key={i} className="mono">
                  {i}
                </li>
              ))}
            </ul>
          </div>
        )}
        {ready && !refused && ready.problems.length === 0 && (
          <p className="pk-ok">
            <Icon name="ok" size={16} /> No problems found: v{version} passes the checks a publish runs today.
          </p>
        )}
        {ready && ready.problems.length > 0 && (
          <div className="pk-problems">
            <p className="pk-problems-title">
              {ready.problems.length === 1 ? 'One problem' : `${ready.problems.length} problems`} found. The best fix is to correct it first; to go ahead anyway, tick each one.
            </p>
            <ul className="pk-tick-list">
              {ready.problems.map((p) => (
                <li key={p.key}>
                  <p>{p.text}</p>
                  {p.secret && (
                    <LinkButton href={href.secrets()} variant="link" icon="secrets">
                      Add {p.secret} under Secrets
                    </LinkButton>
                  )}
                  <Checkbox
                    label="I understand"
                    checked={ticks.has(p.key)}
                    onChange={(on) =>
                      setTicks((t) => {
                        const n = new Set(t);
                        if (on) n.add(p.key);
                        else n.delete(p.key);
                        return n;
                      })
                    }
                  />
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}
