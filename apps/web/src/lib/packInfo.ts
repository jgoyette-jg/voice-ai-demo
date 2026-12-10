/**
 * The desk pack's name (header, sign-in title) and the words its guard checks (DoseText marks them).
 * Read once per tab per pack from GET /api/packs/:id and shared by every caller; without it the desk
 * still works.
 */
import type { Lang } from '@desk/domain';
import { guardFor, languagesOf, type PackBody } from '@desk/packs';
import { useEffect, useState } from 'react';
import { getActivePack } from './api.ts';
import { useConfig } from './config.tsx';

export interface PackInfo {
  clinicName: string | null;
  guardWords: string[];
  /** The staff's language, and those the pack interprets for callers and patients; null until loaded. */
  languages: { staff: Lang; callers: Lang[] } | null;
}

const cache = new Map<string, PackInfo>();
const inflight = new Map<string, Promise<PackInfo | null>>();
const EMPTY: PackInfo = { clinicName: null, guardWords: [], languages: null };

function load(deskPack: string): Promise<PackInfo | null> {
  let p = inflight.get(deskPack);
  if (!p) {
    p = getActivePack(deskPack).then((r) => {
      inflight.delete(deskPack);
      if (!r.ok) return null;
      const body = r.data.body as PackBody;
      const words = guardFor(body).words();
      const { staff, callers } = languagesOf(body);
      const next: PackInfo = { clinicName: body.name, guardWords: [...words.terms, ...words.units], languages: { staff, callers } };
      cache.set(deskPack, next);
      return next;
    });
    inflight.set(deskPack, p);
  }
  return p;
}

export function usePackInfo(): PackInfo {
  const { deskPack } = useConfig();
  const [info, setInfo] = useState<PackInfo>(() => cache.get(deskPack) ?? EMPTY);
  useEffect(() => {
    const hit = cache.get(deskPack);
    if (hit) {
      setInfo(hit);
      return;
    }
    let live = true;
    void load(deskPack).then((next) => {
      if (live && next) setInfo(next);
    });
    return () => {
      live = false;
    };
  }, [deskPack]);
  return info;
}
