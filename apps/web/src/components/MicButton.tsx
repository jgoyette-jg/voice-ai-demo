/**
 * MicButton + InputLevelMeter. Three labels from derive.micLabel: 'Mic on: the interpreter hears you',
 * 'Mic on: nobody hears you', 'Muted'. 48 px; `compact` for the dock (still labelled).
 * No control ever publishes operator audio to the phone leg: this only toggles the mic track.
 */
import { useState } from 'react';
import { type Audibility, micLabel } from '../lib/derive.ts';
import { Icon } from './icons.tsx';

export function InputLevelMeter({ level, label = 'Microphone level' }: { level: number; label?: string }) {
  const pct = Math.round(Math.max(0, Math.min(1, level)) * 100);
  return (
    <span className="level-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <span className="level-meter-fill" style={{ width: `${pct}%` }} />
    </span>
  );
}

export function MicButton({ micOn, audience, level = 0, onToggle, compact = false, disabled = false }: { micOn: boolean; audience: Audibility['micAudience']; level?: number; onToggle: (on: boolean) => Promise<void> | void; compact?: boolean; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const label = micLabel(micOn, audience);
  const glyph = !micOn ? 'micMuted' : audience === 'nobody' ? 'micNobody' : 'micOn';
  return (
    <button
      type="button"
      className={['btn', 'mic-btn', compact ? 'mic-compact' : 'btn-large', micOn ? (audience === 'nobody' ? 'is-nobody' : 'is-on') : 'is-muted'].filter(Boolean).join(' ')}
      aria-pressed={micOn}
      aria-label={`${label}. ${micOn ? 'Press to mute' : 'Press to unmute'} (M)`}
      disabled={disabled || busy}
      onClick={async () => {
        setBusy(true);
        try {
          await onToggle(!micOn);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Icon name={glyph} size={20} />
      {/* The dock has little room: a short visible label; the aria-label above keeps the full one. */}
      <span className="mic-label">{compact ? (!micOn ? 'Muted' : audience === 'nobody' ? 'Nobody hears you' : 'Mic on') : label}</span>
      {!compact && micOn && <InputLevelMeter level={level} />}
    </button>
  );
}
