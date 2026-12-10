/**
 * Browser storage that never throws. Private windows, blocked site data and previews can make the
 * accessor itself throw, so every read and write goes through here and the page works without it.
 */
type Area = 'local' | 'session';

const area = (which: Area): Storage | null => {
  try {
    return which === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
};

export function storageAvailable(which: Area = 'local'): boolean {
  const s = area(which);
  if (!s) return false;
  try {
    const k = '__desk_probe__';
    s.setItem(k, '1');
    s.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

export function readString(key: string, which: Area = 'local'): string | null {
  try {
    return area(which)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeString(key: string, value: string | null, which: Area = 'local'): boolean {
  try {
    const s = area(which);
    if (!s) return false;
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function readJson<T>(key: string, fallback: T, which: Area = 'local'): T {
  const raw = readString(key, which);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(key: string, value: unknown, which: Area = 'local'): boolean {
  return writeString(key, value === undefined ? null : JSON.stringify(value), which);
}

/** Keys used across the app, so two features never collide. */
export const STORAGE_KEYS = {
  /** Unchanged contract with the old App.tsx: the operator's free-text name. */
  operatorId: 'operatorId',
  recentNames: 'desk.recentNames',
  theme: 'desk.theme',
  settings: 'desk.settings',
  navCollapsed: 'desk.navCollapsed',
  /** sessionStorage: calls this browser returned to the queue, so the queue can note that claiming again starts a new claim. */
  releasedByMe: 'desk.releasedByMe',
  /** sessionStorage: the in-person session this tab has open, so a reload comes back to it. */
  inPerson: 'desk.inPerson',
  /** sessionStorage, per call: local acknowledgements of held items. Temporary, not recorded on the call. */
  ack: (callId: string) => `desk.ack.v0.${callId}`,
  /** localStorage, per pack: an unsent editor draft. Convenience only. */
  packDraft: (packId: string) => `desk.packDraft.${packId}`,
} as const;
