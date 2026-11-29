/** '?' opens the phase-1 shortcut sheet. Keys are off while typing or on a button. */
import { useState } from 'react';
import { useHotkeys } from '../../lib/keyboard.ts';
import { Dialog } from '../Dialog.tsx';

export const SHORTCUTS: Array<{ area: string; keys: Array<[string, string]> }> = [
  {
    area: 'Queue',
    keys: [
      ['J / K', 'Move between calls'],
      ['Enter', 'Open the preview'],
      ['C', 'Claim, take over or rejoin the focused call (opens its confirm where one applies)'],
      ['Esc', 'Close'],
    ],
  },
  {
    area: 'On a call',
    keys: [
      ['M', 'Mute or unmute'],
      ['L', 'Jump to the latest caption'],
      ['A', 'Move to the first item that needs read-back'],
      ['Shift+Q', 'Return to queue (opens the confirm)'],
      ['Shift+H, then hold H', 'Hang up: hold for 1 second; releasing early cancels'],
      ['Hold F2', 'Push to talk, when turned on in Settings'],
    ],
  },
  {
    area: 'Tables and drawers',
    keys: [
      ['J / K', 'Move between rows'],
      ['Enter / Shift+Enter', 'Open the row / open the full record'],
      ['[ / ]', 'Previous / next row in a drawer'],
    ],
  },
  { area: 'Anywhere', keys: [['?', 'This sheet']] },
];

export function ShortcutSheet() {
  const [open, setOpen] = useState(false);
  useHotkeys({ '?': () => setOpen(true) });
  return (
    <Dialog open={open} onClose={() => setOpen(false)} title="Keyboard shortcuts" width={560}>
      <p className="muted">Mark read back and Ask to repeat have no shortcut: press their buttons.</p>
      {SHORTCUTS.map((s) => (
        <section key={s.area} className="shortcut-group">
          <h3 className="section-label">{s.area}</h3>
          <dl className="shortcut-list">
            {s.keys.map(([k, what]) => (
              <div key={k}>
                <dt>
                  <kbd>{k}</kbd>
                </dt>
                <dd>{what}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Dialog>
  );
}
