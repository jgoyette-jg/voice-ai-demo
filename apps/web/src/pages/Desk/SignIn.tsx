/**
 * S01 Sign in. With Descope (the desk): its sign-in flow (DescopeSignIn.tsx). In ?demo, which has no
 * backend: choose one of the fixture accounts. There are no passwords there: an unmistakable note says
 * so. Either way, stores localStorage 'operatorId' (the account id; unchanged contract) and goes to the
 * queue.
 */
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button, Icon } from '../../components/index.ts';
import { listOperatorAccounts, type OperatorAccount, signInOperator } from '../../lib/api.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { usesDescope } from '../../lib/identity.tsx';
import { isWithOperator } from '../../lib/derive.ts';
import { plural } from '../../lib/format.ts';
import { useOperator } from '../../lib/operator.tsx';
import { usePackInfo } from '../../lib/packInfo.ts';
import { navigate } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import { DescopeSignIn } from './DescopeSignIn.tsx';

export const NO_SIGN_IN_WARNING =
  'There are no passwords: anyone can choose any account, and acts as that person. All operators join the call room under one shared identity, so a second browser on the same call pushes the first one out.';
const ON_CALL_NAME_LOCK = 'You are on a call. Finish it before you change accounts.';

export function SignIn() {
  return usesDescope ? <DescopeSignIn /> : <AccountPicker />;
}

/** ?demo only: the fixture accounts, no passwords. */
function AccountPicker() {
  const { operatorId, setOperatorId, canRemember } = useOperator();
  const session = useCallSession();
  const stream = useDeskStream();
  const { clinicName } = usePackInfo();
  const [accounts, setAccounts] = useState<OperatorAccount[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chosen, setChosen] = useState(operatorId);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const submitRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  const load = useCallback(async () => {
    setLoadError(null);
    const r = await listOperatorAccounts();
    if (r.ok) setAccounts(r.data);
    else setLoadError(r.status === 0 ? 'The desk cannot reach the API right now.' : r.error);
  }, []);
  useEffect(() => void load(), [load]);

  const byOrg = new Map<string, OperatorAccount[]>();
  for (const a of accounts ?? []) byOrg.set(a.orgId, [...(byOrg.get(a.orgId) ?? []), a]);
  const locked = session.isJoined && chosen !== operatorId;
  const holds = chosen ? stream.calls.filter((c) => c.operatorId === chosen && isWithOperator(c.state)).length : 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || locked) return;
    setPending(true);
    setSubmitError(null);
    const r = await signInOperator(chosen);
    setPending(false);
    if (!r.ok) return setSubmitError(r.status === 0 ? 'The API did not answer. Try again.' : r.error);
    setOperatorId(chosen);
    navigate(href.desk());
  };

  return (
    <div className="signin">
      <form className="signin-card panel" onSubmit={(e) => void submit(e)} aria-labelledby={titleId} noValidate>
        <header className="signin-head">
          <h1 id={titleId} className="page-title">
            Call desk
          </h1>
          {clinicName && <p className="page-subtitle">{clinicName}</p>}
        </header>

        {loadError ? (
          <div className="desk-note tone-stale" role="status">
            <Icon name="disconnected" size={16} />
            <span>{loadError} </span>
            <Button size="small" variant="outline" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        ) : !accounts ? (
          <p className="muted">Loading accounts…</p>
        ) : accounts.length === 0 ? (
          <p className="desk-note tone-check">
            <Icon name="alert" size={16} />
            <span>No operator accounts yet. An admin adds them under Operations, Billing.</span>
          </p>
        ) : (
          <fieldset className="signin-accounts">
            <legend className="field-label">Your account</legend>
            {[...byOrg.entries()].map(([org, list]) => (
              <div key={org} role="group" aria-label={`Accounts of ${org}`}>
                <p className="section-label">{org}</p>
                <div className="signin-chips">
                  {list.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      className={['signin-chip', a.id === chosen && 'is-on'].filter(Boolean).join(' ')}
                      aria-pressed={a.id === chosen}
                      onClick={() => {
                        setChosen(a.id);
                        requestAnimationFrame(() => submitRef.current?.focus());
                      }}
                    >
                      {a.name} <span className="mono muted">{a.id}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </fieldset>
        )}

        {!canRemember && (
          <p className="desk-note tone-check">
            <Icon name="alert" size={16} />
            <span>This browser will not remember your account.</span>
          </p>
        )}

        {holds > 0 && (
          <p className="desk-note tone-accent" role="status">
            <Icon name="person" size={16} />
            <span>
              <span className="mono">{chosen}</span> holds {plural(holds, 'open call')}. If that is you in another tab, continue to rejoin it.
            </span>
          </p>
        )}

        <div className="signin-warning" role="note">
          <Icon name="lock" size={18} />
          <p>{NO_SIGN_IN_WARNING}</p>
        </div>

        {submitError && (
          <p className="desk-note tone-check" role="alert">
            <Icon name="alert" size={16} />
            <span>Not signed in: {submitError}</span>
          </p>
        )}

        <Button
          ref={submitRef}
          type="submit"
          variant="primary"
          size="large"
          disabled={!chosen || locked || !accounts?.some((a) => a.id === chosen)}
          pending={pending}
          pendingLabel="Signing in…"
          disabledReason={locked ? ON_CALL_NAME_LOCK : !chosen ? 'Choose your account first.' : null}
        >
          Sign in
        </Button>

        <footer className="signin-foot">Synthetic data only. Not a clinical system. Signing in counts you as an active seat for this month.</footer>
      </form>
    </div>
  );
}
