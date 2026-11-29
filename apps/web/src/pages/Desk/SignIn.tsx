/**
 * S01 Choose your name (demo identity). A free-text operatorId used for claims, and an unmistakable
 * note that there is no sign-in. Stores localStorage 'operatorId' (unchanged contract) and goes to the
 * queue. Copy rule: 'Your name on the desk', never 'Signed in as'.
 */
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Button, Icon, TextField } from '../../components/index.ts';
import { getHealth } from '../../lib/api.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { isWithOperator } from '../../lib/derive.ts';
import { plural } from '../../lib/format.ts';
import { OPERATOR_ID_HELP, OPERATOR_ID_PATTERN, useOperator } from '../../lib/operator.tsx';
import { navigate } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import { usePackInfo } from '../../lib/packInfo.ts';

export const NO_SIGN_IN_WARNING =
  'There is no sign-in. Anyone using the same name acts as you. All operators join the call room under one shared identity, so a second browser on the same call pushes the first one out.';
const ON_CALL_NAME_LOCK = 'You are on a call. Finish it before you change your name.';

export function SignIn() {
  const { operatorId, setOperatorId, recentNames, canRemember } = useOperator();
  const session = useCallSession();
  const stream = useDeskStream();
  const { clinicName } = usePackInfo();
  const [value, setValue] = useState(operatorId);
  const [touched, setTouched] = useState(false);
  const [apiDown, setApiDown] = useState(false);
  const submitRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    let live = true;
    void getHealth().then((r) => {
      if (live) setApiDown(!r.ok);
    });
    return () => {
      live = false;
    };
  }, []);

  const trimmed = value.trim();
  const valid = OPERATOR_ID_PATTERN.test(trimmed);
  const invalid = trimmed.length > 0 && !valid;
  const locked = session.isJoined && trimmed !== operatorId;
  const holds = valid ? stream.calls.filter((c) => c.operatorId === trimmed && isWithOperator(c.state)).length : 0;
  const unreachable = apiDown || (!stream.hasSnapshot && stream.stale);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!valid || locked) return;
    setOperatorId(trimmed);
    navigate(href.desk());
  };

  return (
    <div className="signin">
      <form className="signin-card panel" onSubmit={submit} aria-labelledby={titleId} noValidate>
        <header className="signin-head">
          <h1 id={titleId} className="page-title">
            Call desk
          </h1>
          {clinicName && <p className="page-subtitle">{clinicName}</p>}
        </header>

        <TextField
          label="Your name on the desk"
          mono
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={() => setTouched(true)}
          help={OPERATOR_ID_HELP}
          error={invalid && (touched || value.length > 0) ? 'Use only letters, digits, dot, dash and underscore, up to 64 characters. Spaces are not allowed.' : null}
          autoFocus
          autoComplete="username"
          spellCheck={false}
          autoCapitalize="none"
          maxLength={64}
        />

        {recentNames.length > 0 && (
          <div className="signin-recent">
            <p className="section-label" id={`${titleId}-recent`}>
              Used on this browser
            </p>
            <div className="signin-chips" role="group" aria-labelledby={`${titleId}-recent`}>
              {recentNames.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={['signin-chip', 'mono', n === trimmed && 'is-on'].filter(Boolean).join(' ')}
                  aria-pressed={n === trimmed}
                  onClick={() => {
                    setValue(n);
                    requestAnimationFrame(() => submitRef.current?.focus());
                  }}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
        )}
        {!canRemember && (
          <p className="desk-note tone-check">
            <Icon name="alert" size={16} />
            <span>This browser will not remember your name.</span>
          </p>
        )}

        {holds > 0 && (
          <p className="desk-note tone-accent" role="status">
            <Icon name="person" size={16} />
            <span>
              <span className="mono">{trimmed}</span> holds {plural(holds, 'open call')}. If that is you in another tab, continue to rejoin it.
            </span>
          </p>
        )}

        {unreachable && (
          <p className="desk-note tone-stale" role="status">
            <Icon name="disconnected" size={16} />
            <span>The desk cannot reach the API right now. You can still continue; the queue will show Not live until it answers.</span>
          </p>
        )}

        <div className="signin-warning" role="note">
          <Icon name="lock" size={18} />
          <p>{NO_SIGN_IN_WARNING}</p>
        </div>

        <Button
          ref={submitRef}
          type="submit"
          variant="primary"
          size="large"
          disabled={!valid || locked}
          disabledReason={locked ? ON_CALL_NAME_LOCK : !valid ? (trimmed ? null : 'Type a name first.') : null}
        >
          Use this name
        </Button>

        <footer className="signin-foot">Synthetic data only. Not a clinical system.</footer>
      </form>
    </div>
  );
}
