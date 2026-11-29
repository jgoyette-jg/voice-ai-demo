/**
 * The working copy the editor and the tools pages change: the draft when there is one, else the live
 * version. Every change goes through `edit`, which starts a draft on the first change. `check` runs
 * POST /api/packs/:id/validate and maps the issues to fields.
 */
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';
import { issuesByPath } from '../../components/index.ts';
import { validatePack } from '../../lib/api.ts';
import { useOnCallLock } from '../../lib/callSession.tsx';
import type { PackSection } from '../../lib/routes.ts';
import type { PackBody } from '../../lib/types.ts';
import { usePackData } from './data.tsx';
import { bodyHash, discardDraft, type Draft, editDraft, getDraft, isDirty, patchDraft, replaceDraftBody, startDraft, useDraft } from './draft.ts';
import { missingSecretOf, sectionOfPath } from './model.ts';

export interface Working {
  id: string;
  body: PackBody;
  draft: Draft | null;
  dirty: boolean;
  /** The version the content came from, and the live version the edit is based on. */
  sourceVersion: number;
  baseVersion: number;
  locked: boolean;
  lockReason: string;
  edit(change: (b: PackBody) => void): void;
  replaceBody(b: PackBody): void;
  discard(): void;
  check(): Promise<void>;
  checking: boolean;
  /** Issues from the last check, by field path ('' for the pack as a whole). */
  issues: Record<string, string[]>;
  issueList: string[];
  /** The last check was of a different body. */
  checkStale: boolean;
  sectionCounts: Partial<Record<PackSection | 'tools' | 'other', number>>;
  /** Issues for a path and everything under it. */
  issuesUnder(prefix: string): string[];
  acknowledge(host: string): void;
}

const Ctx = createContext<Working | null>(null);

export function WorkingProvider({ children }: { children: ReactNode }) {
  const data = usePackData();
  const draft = useDraft(data.id);
  const lock = useOnCallLock();
  const [checking, setChecking] = useState(false);
  const active = data.active!;
  const body = draft?.body ?? active.body;
  const from = useMemo(() => ({ version: active.version, body: active.body }), [active]);

  const edit = useCallback(
    (change: (b: PackBody) => void) => {
      if (lock.locked) return;
      editDraft(data.id, from, active.version, change);
    },
    [data.id, from, active.version, lock.locked],
  );
  const replaceBody = useCallback((b: PackBody) => !lock.locked && replaceDraftBody(data.id, from, active.version, b), [data.id, from, active.version, lock.locked]);

  const check = useCallback(async () => {
    setChecking(true);
    const d = draftOrStart(data.id, from, active.version);
    const r = await validatePack(data.id, d.body);
    setChecking(false);
    const at = r.serverDate ? new Date(r.serverDate).toISOString() : new Date().toISOString();
    if (r.ok) patchDraft(data.id, { check: { at, issues: r.data.issues ?? [], hash: bodyHash(d.body) } });
    else patchDraft(data.id, { check: { at, issues: [], hash: bodyHash(d.body), error: r.error } });
  }, [data.id, from, active.version]);

  const value = useMemo<Working>(() => {
    const issueList = draft?.check?.issues ?? [];
    const issues = issuesByPath(issueList);
    // A missing secret belongs to the tools that name it.
    const general = issues[''] ?? [];
    const rest: string[] = [];
    for (const msg of general) {
      const name = missingSecretOf(msg);
      const at = name ? body.tools.flatMap((t, i) => (t.handler.kind === 'webhook' && t.handler.secret === name ? [i] : [])) : [];
      if (!at.length) rest.push(msg);
      for (const i of at) (issues[`tools.${i}.handler.secret`] ??= []).push(`Add ${name} under Secrets before publishing: the secret does not exist.`);
    }
    if (rest.length) issues[''] = rest;
    else delete issues[''];
    const sectionCounts: Working['sectionCounts'] = {};
    for (const [path, list] of Object.entries(issues)) {
      const s = sectionOfPath(path) ?? 'other';
      sectionCounts[s] = (sectionCounts[s] ?? 0) + list.length;
    }
    return {
      id: data.id,
      body,
      draft,
      dirty: isDirty(draft),
      sourceVersion: draft?.sourceVersion ?? active.version,
      baseVersion: draft?.baseVersion ?? active.version,
      locked: lock.locked,
      lockReason: lock.reason,
      edit,
      replaceBody,
      discard: () => discardDraft(data.id),
      check,
      checking,
      issues,
      issueList,
      checkStale: !!draft?.check && draft.check.hash !== bodyHash(body),
      sectionCounts,
      issuesUnder: (prefix: string) => Object.entries(issues).flatMap(([p, l]) => (p === prefix || p.startsWith(`${prefix}.`) ? l : [])),
      acknowledge: (host: string) => {
        const d = draftOrStart(data.id, from, active.version);
        if (!d.acknowledged.includes(host)) patchDraft(data.id, { acknowledged: [...d.acknowledged, host] });
      },
    };
  }, [data.id, body, draft, active.version, lock, edit, replaceBody, check, checking, from]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

function draftOrStart(id: string, from: { version: number; body: PackBody }, base: number): Draft {
  return getDraft(id) ?? startDraft(id, from, base);
}

export function useWorking(): Working {
  const v = useContext(Ctx);
  if (!v) throw new Error('useWorking needs WorkingProvider');
  return v;
}
