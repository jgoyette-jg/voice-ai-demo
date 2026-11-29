/**
 * The desk pack's clinic name (header, sign-in title) and glossary terms (DoseText's pack-only terms,
 * shown as 'not dose-checked'). Read once per tab per pack from GET /api/packs/:id and shared by every
 * caller; without it the desk still works.
 */
import { useEffect, useState } from 'react';
import { getActivePack } from './api.ts';
import { useConfig } from './config.tsx';

export interface PackInfo {
  clinicName: string | null;
  packTerms: string[];
}

const cache = new Map<string, PackInfo>();
const inflight = new Map<string, Promise<PackInfo | null>>();
const EMPTY: PackInfo = { clinicName: null, packTerms: [] };

function load(deskPack: string): Promise<PackInfo | null> {
  let p = inflight.get(deskPack);
  if (!p) {
    p = getActivePack(deskPack).then((r) => {
      inflight.delete(deskPack);
      if (!r.ok) return null;
      const glossary = r.data.body.glossary ?? {};
      const next: PackInfo = { clinicName: r.data.body.name, packTerms: [...Object.keys(glossary), ...Object.values(glossary).flat()] };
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
