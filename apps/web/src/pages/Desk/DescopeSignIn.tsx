/**
 * S01 Sign in, with Descope (docs/decisions.md, 21): the project's `sign-in` flow (magic link or social
 * login, for people an admin has added to their org's tenant). On success the API says who the session
 * is (GET /api/me: account, org, role); only then is the operator signed in here. The first request of
 * the month counts an active seat.
 */
import { Descope } from '@descope/react-sdk';
import { useId, useState } from 'react';
import { Icon } from '../../components/index.ts';
import { request } from '../../lib/http.ts';
import { descopeLogout, SIGN_IN_FLOW } from '../../lib/identity.tsx';
import { useOperator } from '../../lib/operator.tsx';
import { usePackInfo } from '../../lib/packInfo.ts';
import { navigate } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';

type Me = { operatorId: string; orgId: string; role: 'operator' | 'admin'; name: string };

export function DescopeSignIn() {
  const { setOperatorId } = useOperator();
  const { clinicName } = usePackInfo();
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();

  const signedIn = async (sessionJwt: string | undefined) => {
    setError(null);
    // The SDK may not have written its cookie yet when the flow reports success: send this once as a bearer.
    const r = await request<Me>({ method: 'GET', path: '/api/me', ...(sessionJwt ? { headers: { authorization: `Bearer ${sessionJwt}` } } : {}) });
    if (!r.ok) {
      // Signed in to Descope, but not allowed on the desk (no org, no role, disabled): end that session.
      await descopeLogout();
      return setError(r.status === 0 ? 'The API did not answer. Try again.' : r.error);
    }
    setOperatorId(r.data.operatorId);
    navigate(href.desk());
  };

  return (
    <div className="signin">
      <section className="signin-card panel" aria-labelledby={titleId}>
        <header className="signin-head">
          <h1 id={titleId} className="page-title">
            Call desk
          </h1>
          {clinicName && <p className="page-subtitle">{clinicName}</p>}
        </header>

        <Descope
          flowId={SIGN_IN_FLOW}
          theme="light"
          redirectUrl={`${location.origin}${location.pathname}`}
          onSuccess={(e) => void signedIn(e.detail.sessionJwt)}
          onError={() => setError('Sign-in did not complete. Try again.')}
        />

        {error && (
          <p className="desk-note tone-check" role="alert">
            <Icon name="alert" size={16} />
            <span>Not signed in: {error}</span>
          </p>
        )}

        <footer className="signin-foot">Synthetic data only. Not a clinical system. Signing in counts you as an active seat for this month.</footer>
      </section>
    </div>
  );
}
