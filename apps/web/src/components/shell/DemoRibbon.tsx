import { DEMO } from '../../lib/demo/mode.ts';

/** 28 px, always rendered, cannot be dismissed. */
export function DemoRibbon() {
  return (
    <div className="demo-ribbon" role="note">
      Demo: synthetic data. No sign-in protects these pages, and anyone can type any name.
      {DEMO && <span className="demo-ribbon-mode"> Demo data mode: nothing here reaches the API.</span>}
    </div>
  );
}
