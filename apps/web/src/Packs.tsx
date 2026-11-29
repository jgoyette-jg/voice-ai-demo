import { useEffect, useState } from 'react';

interface PackSummary {
  id: string;
  name: string;
  activeVersion: number;
  versions: number;
}
interface Version {
  version: number;
  note: string | null;
  createdAt: string;
  active: boolean;
}

async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<{ status: number; json: T }> {
  const res = await fetch(path, {
    method: init?.method ?? 'GET',
    ...(init?.body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) } : {}),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as T };
}

/**
 * Packs, edited live: the JSON of the active version, checked before it is published. A publish is a new
 * version that the next call uses; calls in progress keep the version they started with.
 */
export function PacksPage() {
  const [packs, setPacks] = useState<PackSummary[]>([]);
  const [selected, setSelected] = useState<string>('clinic');
  const [text, setText] = useState('');
  const [loaded, setLoaded] = useState<number | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [issues, setIssues] = useState<string[] | null>(null);
  const [note, setNote] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async (id = selected, version?: number) => {
    const [list, vs, pack] = await Promise.all([
      api<PackSummary[]>('/api/packs'),
      api<Version[]>(`/api/packs/${id}/versions`),
      api<{ version: number; body: unknown }>(version ? `/api/packs/${id}/versions/${version}` : `/api/packs/${id}`),
    ]);
    setPacks(list.json);
    setVersions(Array.isArray(vs.json) ? vs.json : []);
    if (pack.status === 200) {
      setText(JSON.stringify(pack.json.body, null, 2));
      setLoaded(pack.json.version);
    }
    setIssues(null);
  };
  useEffect(() => void refresh(), [selected]);

  const parsed = (): unknown | undefined => {
    try {
      return JSON.parse(text);
    } catch (err) {
      setIssues([`Not valid JSON: ${err instanceof Error ? err.message : String(err)}`]);
      return undefined;
    }
  };
  const check = async () => {
    const body = parsed();
    if (body === undefined) return;
    const r = await api<{ issues: string[] }>(`/api/packs/${selected}/validate`, { method: 'POST', body: { body } });
    setIssues(r.json.issues ?? []);
  };
  const publish = async () => {
    const body = parsed();
    if (body === undefined) return;
    setBusy(true);
    const r = await api<{ version?: number; issues?: string[] }>(`/api/packs/${selected}`, { method: 'POST', body: { body, ...(note.trim() ? { note: note.trim() } : {}) } });
    setBusy(false);
    if (r.status === 422) return setIssues(r.json.issues ?? ['The pack was refused.']);
    if (r.status !== 200) return setMessage(`Publishing failed (${r.status}).`);
    setNote('');
    setMessage(`Published version ${r.json.version}. The next call uses it; calls in progress keep theirs.`);
    await refresh(selected);
  };
  const activate = async (version: number) => {
    const r = await api(`/api/packs/${selected}/activate`, { method: 'POST', body: { version } });
    setMessage(r.status === 200 ? `Version ${version} is active. The next call uses it.` : `Could not switch (${r.status}).`);
    await refresh(selected);
  };

  const active = packs.find((p) => p.id === selected)?.activeVersion;
  return (
    <div className="packs">
      <aside>
        <h2>Packs</h2>
        {packs.map((p) => (
          <button key={p.id} className={p.id === selected ? 'pack selected' : 'pack'} onClick={() => setSelected(p.id)}>
            <b>{p.name}</b>
            <span className="muted">
              {p.id} · version {p.activeVersion} of {p.versions}
            </span>
          </button>
        ))}
        <h3>Versions</h3>
        <ul className="versions">
          {versions.map((v) => (
            <li key={v.version}>
              <button className="link" onClick={() => void refresh(selected, v.version)}>
                Version {v.version}
              </button>
              {v.active ? <span className="badge live">in use</span> : <button onClick={() => void activate(v.version)}>Use this version</button>}
              <span className="muted">{v.note ?? ''}</span>
            </li>
          ))}
        </ul>
      </aside>
      <section className="editor">
        <div className="row">
          <h2>{selected}</h2>
          <span className="muted">
            editing a copy of version {loaded ?? '–'}
            {loaded !== null && active !== undefined && loaded !== active ? ` (version ${active} is in use)` : ''}
          </span>
        </div>
        <textarea id="pack-json" spellCheck={false} value={text} onChange={(e) => (setText(e.target.value), setIssues(null), setMessage(null))} />
        {issues && (issues.length === 0 ? <p className="ok">No problems found.</p> : (
          <ul className="issues">
            {issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        ))}
        {message && <p className="notice">{message}</p>}
        <div className="actions">
          <button onClick={() => void check()}>Check</button>
          <input id="pack-note" placeholder="What changed (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="primary" disabled={busy} onClick={() => void publish()}>
            Publish as a new version
          </button>
        </div>
      </section>
    </div>
  );
}
