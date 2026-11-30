/**
 * Who is at the desk. Signing in (S01) sets an HttpOnly session cookie the page never sees; the account
 * id is kept in localStorage 'operatorId' for the screens, and GET /api/me says which org and role the
 * session really has. A 401 from the API (session missing, expired, account disabled) signs out here.
 * With an identity provider (Auth0, Descope) the provider's sign-in replaces S01; this context stays.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { onUnauthenticated, request } from './http.ts';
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
  /** The session's org and role, from GET /api/me; null until known (or in ?demo). */
  me: { orgId: string; role: 'operator' | 'admin'; name: string } | null;
  /** Ends the session on the API and here. */
  signOut(): Promise<void>;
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
  const [me, setMe] = useState<Operator['me']>(null);
  const signOut = useCallback(async () => {
    await request({ method: 'POST', path: '/api/auth/sign-out', body: {} });
    setMe(null);
    clearOperatorId();
  }, [clearOperatorId]);

  // A session the API no longer accepts sends the operator back to sign in.
  useEffect(() => {
    onUnauthenticated(() => {
      setMe(null);
      clearOperatorId();
    });
    return () => onUnauthenticated(null);
  }, [clearOperatorId]);
  // Whose session this really is: the cookie decides, not what this browser remembers.
  useEffect(() => {
    if (!operatorId) return;
    let live = true;
    void request<{ operatorId: string; orgId: string; role: 'operator' | 'admin'; name: string }>({ method: 'GET', path: '/api/me' }).then((r) => {
      if (!live || !r.ok) return;
      setMe({ orgId: r.data.orgId, role: r.data.role, name: r.data.name });
      if (r.data.operatorId !== operatorId) setOperatorId(r.data.operatorId);
    });
    return () => {
      live = false;
    };
  }, [operatorId, setOperatorId]);

  const value = useMemo(
    () => ({ operatorId, setOperatorId, clearOperatorId, recentNames, canRemember, me, signOut }),
    [operatorId, setOperatorId, clearOperatorId, recentNames, canRemember, me, signOut],
  );
  return <OperatorContext.Provider value={value}>{children}</OperatorContext.Provider>;
}

export function useOperator(): Operator {
  const v = useContext(OperatorContext);
  if (!v) throw new Error('useOperator needs OperatorProvider');
  return v;
}
