/**
 * Per-browser conveniences (S18) and the theme (ThemeProvider): data-theme on <html> for an explicit
 * choice, no attribute for 'system'. Stored in localStorage with try/catch; works without it.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { setCharacterShortcuts } from './keyboard.ts';
import { readJson, readString, STORAGE_KEYS, storageAvailable, writeJson, writeString } from './storage.ts';

export type ThemeChoice = 'system' | 'light' | 'dark';

export interface DeskSettings {
  /**
   * Caller's own voice under the interpretation, 0..1. Off by default (operators found it jarring). With
   * no translation to listen to it plays at full volume regardless: callRoom.real.ts, callerVolume().
   */
  originalVolume: number;
  /** Optional cue on held-back items, to the operator's output only. Off by default. */
  heldCue: boolean;
  /** Hold F2 to talk. Off by default; never Space. */
  pushToTalk: boolean;
  /** Device ids; '' is the browser default. */
  micDeviceId: string;
  outputDeviceId: string;
  /** Shortcuts made of one character key (M, C, J/K, 1-9, [ ], ?, Shift+H). On by default; WCAG 2.1.4 lets the person turn them off. */
  singleKeyShortcuts: boolean;
}

export const DEFAULT_SETTINGS: DeskSettings = { originalVolume: 0, heldCue: false, pushToTalk: false, micDeviceId: '', outputDeviceId: '', singleKeyShortcuts: true };

interface SettingsState {
  theme: ThemeChoice;
  setTheme(t: ThemeChoice): void;
  settings: DeskSettings;
  update(patch: Partial<DeskSettings>): void;
  /** False: 'Preferences will not be remembered'. */
  canRemember: boolean;
}

const SettingsContext = createContext<SettingsState | null>(null);

function applyTheme(t: ThemeChoice) {
  const root = document.documentElement;
  if (t === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', t);
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeChoice>(() => {
    const v = readString(STORAGE_KEYS.theme);
    return v === 'light' || v === 'dark' ? v : 'system';
  });
  const [settings, setSettings] = useState<DeskSettings>(() => {
    const s = { ...DEFAULT_SETTINGS, ...readJson<Partial<DeskSettings>>(STORAGE_KEYS.settings, {}) };
    setCharacterShortcuts(s.singleKeyShortcuts !== false);
    return s;
  });
  const [canRemember] = useState(() => storageAvailable('local'));

  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => setCharacterShortcuts(settings.singleKeyShortcuts !== false), [settings.singleKeyShortcuts]);

  const setTheme = useCallback((t: ThemeChoice) => {
    writeString(STORAGE_KEYS.theme, t === 'system' ? null : t);
    setThemeState(t);
  }, []);
  const update = useCallback((patch: Partial<DeskSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      writeJson(STORAGE_KEYS.settings, next);
      return next;
    });
  }, []);

  const value = useMemo(() => ({ theme, setTheme, settings, update, canRemember }), [theme, setTheme, settings, update, canRemember]);
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsState {
  const v = useContext(SettingsContext);
  if (!v) throw new Error('useSettings needs SettingsProvider');
  return v;
}
