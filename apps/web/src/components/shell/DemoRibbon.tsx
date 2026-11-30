import { DEMO } from '../../lib/demo/mode.ts';

/** 28 px, always rendered, cannot be dismissed. */
export function DemoRibbon() {
  return (
    <div className="demo-ribbon" role="note">
      Demo: synthetic data. Not a clinical system.
      {DEMO && <span> Accounts have no passwords: anyone can sign in as anyone.</span>}
      {DEMO && <span className="demo-ribbon-mode"> Demo data mode: nothing here reaches the API.</span>}
    </div>
  );
}
