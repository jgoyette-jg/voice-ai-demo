/**
 * The demo identity: a free-text name, no sign-in (S01). Stored in localStorage 'operatorId', the
 * same key the old App.tsx used. Copy rule: 'Your name on the desk', never 'Signed in as'.
 */
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';
import { readJson, readString, STORAGE_KEYS, storageAvailable, writeJson, writeString } from './storage.ts';

/** Same as apps/api/src/app.ts OperatorBody. */
export const OPERATOR_ID_PATTERN = /^[\w.-]{1,64}$/;
export const OPERATOR_ID_HELP = 'Letters, digits, dot, dash, underscore';

export interface Operator {
  /** '' until a name is chosen. */
  operatorId: string;
  setOperatorId(id: string): void;
  clearOperatorId(): void;
  /** Names used on this browser, most recent first. */
  recentNames: string[];
  /** False when this browser will not remember the name. */
  canRemember: boolean;
}

const OperatorContext = createContext<Operator | null>(null);

export function OperatorProvider({ children }: { children: ReactNode }) {
  const [operatorId, setId] = useState(() => readString(STORAGE_KEYS.operatorId) ?? '');
  const [recentNames, setRecent] = useState<string[]>(() => readJson<string[]>(STORAGE_KEYS.recentNames, []).filter((n) => OPERATOR_ID_PATTERN.test(n)));
  const [canRemember] = useState(() => storageAvailable('local'));

  const setOperatorId = useCallback((id: string) => {
    if (!OPERATOR_ID_PATTERN.test(id)) return;
    writeString(STORAGE_KEYS.operatorId, id);
    setId(id);
    setRecent((prev) => {
      const next = [id, ...prev.filter((n) => n !== id)].slice(0, 6);
      writeJson(STORAGE_KEYS.recentNames, next);
      return next;
    });
  }, []);
  const clearOperatorId = useCallback(() => {
    writeString(STORAGE_KEYS.operatorId, null);
    setId('');
  }, []);

  const value = useMemo(() => ({ operatorId, setOperatorId, clearOperatorId, recentNames, canRemember }), [operatorId, setOperatorId, clearOperatorId, recentNames, canRemember]);
  return <OperatorContext.Provider value={value}>{children}</OperatorContext.Provider>;
}

export function useOperator(): Operator {
  const v = useContext(OperatorContext);
  if (!v) throw new Error('useOperator needs OperatorProvider');
  return v;
}
