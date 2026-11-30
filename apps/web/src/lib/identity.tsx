/**
 * Descope in the browser (docs/decisions.md, 21). The SDK signs people in with a flow, refreshes the
 * session before it expires, and keeps the session token in the `DS` cookie, which every /api request
 * and the live event stream carry (the dev server proxies /api on the same origin). The API checks it.
 *
 * The ?demo mode has no backend and keeps its own account picker, so it runs without Descope.
 */
import { AuthProvider, useDescope } from '@descope/react-sdk';
import { type ReactNode, useEffect } from 'react';
import { DEMO } from './demo/mode.ts';

/** Public: the project id, from DESCOPE_PROJECT_ID in the repo's .env (vite.config.ts). */
export const DESCOPE_PROJECT_ID: string = import.meta.env.DESCOPE_PROJECT_ID ?? '';
/** The Descope flow the sign-in page shows: magic link or social login, for people already invited. */
export const SIGN_IN_FLOW = 'sign-in';
export const usesDescope = !DEMO && DESCOPE_PROJECT_ID !== '';

let logout: (() => Promise<unknown>) | null = null;
/** Ends the Descope session (and clears its cookie). A no-op without Descope. */
export const descopeLogout = async (): Promise<void> => {
  await logout?.();
};

function LogoutBridge() {
  const sdk = useDescope();
  useEffect(() => {
    logout = () => sdk.logout();
    return () => {
      logout = null;
    };
  }, [sdk]);
  return null;
}

export function IdentityProvider({ children }: { children: ReactNode }) {
  if (!usesDescope) return <>{children}</>;
  return (
    <AuthProvider projectId={DESCOPE_PROJECT_ID} persistTokens sessionTokenViaCookie={{ sameSite: 'Strict', secure: location.protocol === 'https:' }}>
      <LogoutBridge />
      {children}
    </AuthProvider>
  );
}
