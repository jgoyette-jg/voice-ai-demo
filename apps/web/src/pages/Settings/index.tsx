/**
 * S18 Settings: per-browser conveniences, stored in localStorage with try/catch (lib/settings.tsx).
 * One org setting, for admins only: how long an ended call's transcript is kept (PUT /api/retention).
 * Built with the foundation (theme lives there). Device choices apply to the next join; switching
 * devices keeps the interpreter-only lock, which lives in the call room, not here.
 */
import { useEffect, useRef, useState } from 'react';
import { getRetention, setRetention } from '../../lib/api.ts';
import { useOperator } from '../../lib/operator.tsx';
import { Button, InputLevelMeter, Page, PageHeader, Panel, Segmented, Select, SHORTCUTS, StatusLine, Switch, TextField } from '../../components/index.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { type ThemeChoice, useSettings } from '../../lib/settings.tsx';

function useDevices() {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const refresh = async () => {
    try {
      setDevices(await navigator.mediaDevices.enumerateDevices());
    } catch {
      setDevices([]);
    }
  };
  useEffect(() => {
    void refresh();
    const md = navigator.mediaDevices;
    md?.addEventListener?.('devicechange', refresh);
    return () => md?.removeEventListener?.('devicechange', refresh);
  }, []);
  return { devices, refresh };
}

/** A local mic test: never published anywhere, stopped when the test ends. */
function MicTest({ deviceId, disabled }: { deviceId: string; disabled: boolean }) {
  const [level, setLevel] = useState(0);
  const [state, setState] = useState<'idle' | 'running' | 'denied' | 'error'>('idle');
  const stop = useRef<() => void>(() => {});
  useEffect(() => () => stop.current(), []);
  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      let frame = 0;
      const tick = () => {
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
        setLevel(peak);
        frame = requestAnimationFrame(tick);
      };
      tick();
      setState('running');
      stop.current = () => {
        cancelAnimationFrame(frame);
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close();
        setLevel(0);
        setState('idle');
      };
    } catch (e) {
      setState(e instanceof DOMException && e.name === 'NotAllowedError' ? 'denied' : 'error');
    }
  };
  return (
    <div className="mic-test">
      {state === 'running' ? (
        <Button onClick={() => stop.current()}>Stop test</Button>
      ) : (
        <Button onClick={() => void start()} disabled={disabled} disabledReason={disabled ? 'You are on a call: the call is using the microphone.' : null}>
          Test microphone
        </Button>
      )}
      <InputLevelMeter level={level} />
      {state === 'denied' && <StatusLine tone="check">The browser has no permission to use the microphone. Allow it in the address bar, then try again.</StatusLine>}
      {state === 'error' && <StatusLine tone="check">That microphone could not be opened. It may be unplugged or in use.</StatusLine>}
    </div>
  );
}

/** Admins: the org's transcript retention, in days (1 to 3650). Transcripts hold health details. */
function Retention() {
  const [days, setDays] = useState<string>('');
  const [saved, setSaved] = useState<number | null>(null);
  const [status, setStatus] = useState<{ tone: 'neutral' | 'check'; text: string } | null>(null);
  useEffect(() => {
    void getRetention().then((r) => {
      if (r.ok) {
        setSaved(r.data.transcriptDays);
        setDays(String(r.data.transcriptDays));
      } else setStatus({ tone: 'check', text: `Could not load the retention period: ${r.error}` });
    });
  }, []);
  const n = Number(days);
  const valid = Number.isInteger(n) && n >= 1 && n <= 3650;
  const save = async () => {
    const r = await setRetention(n);
    if (r.ok) {
      setSaved(r.data.transcriptDays);
      setStatus({ tone: 'neutral', text: `Saved: transcripts are kept ${r.data.transcriptDays} days after a call ends.` });
    } else setStatus({ tone: 'check', text: `Not saved: ${r.error}` });
  };
  return (
    <Panel title="Transcript retention (your organization)">
      <p className="muted">
        What was said on a call is deleted this many days after the call ends. Every read and deletion is logged. Applies to every
        call of your organization, past and future.
      </p>
      <TextField
        label="Days to keep"
        type="number"
        min={1}
        max={3650}
        value={days}
        onChange={(e) => setDays(e.target.value)}
        {...(days && !valid ? { error: 'A whole number of days, 1 to 3650.' } : {})}
      />
      <Button variant="secondary" onClick={() => void save()} disabled={!valid || n === saved}>
        Save
      </Button>
      {status && <StatusLine tone={status.tone}>{status.text}</StatusLine>}
    </Panel>
  );
}

export default function SettingsPage() {
  const { me } = useOperator();
  const { theme, setTheme, settings, update, canRemember } = useSettings();
  const { isJoined } = useCallSession();
  const { devices } = useDevices();
  const inputs = devices.filter((d) => d.kind === 'audioinput');
  const outputs = devices.filter((d) => d.kind === 'audiooutput');
  const named = (d: MediaDeviceInfo, i: number, kind: string) => d.label || `${kind} ${i + 1}`;

  return (
    <Page width="narrow">
      <PageHeader title="Settings" subtitle="Kept in this browser only." />
      {!canRemember && <StatusLine tone="check">Preferences will not be remembered: this browser blocks site storage.</StatusLine>}

      {me?.role === 'admin' && <Retention />}

      <Panel title="Theme">
        <Segmented<ThemeChoice>
          legend="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: 'system', label: 'System' },
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
          ]}
        />
      </Panel>

      <Panel title="Microphone and output">
        <Select
          label="Microphone"
          value={settings.micDeviceId}
          onChange={(e) => update({ micDeviceId: e.target.value })}
          options={[{ value: '', label: 'Browser default' }, ...inputs.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, i) => ({ value: d.deviceId, label: named(d, i, 'Microphone') }))]}
          help={isJoined ? 'Applies the next time you join a call.' : 'Device names appear after the browser has been allowed to use the microphone once.'}
        />
        <MicTest deviceId={settings.micDeviceId} disabled={isJoined} />
        <Select
          label="Output"
          value={settings.outputDeviceId}
          onChange={(e) => update({ outputDeviceId: e.target.value })}
          options={[{ value: '', label: 'Browser default' }, ...outputs.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, i) => ({ value: d.deviceId, label: named(d, i, 'Output') }))]}
          help="Some browsers cannot choose an output; they use the system default."
        />
      </Panel>

      <Panel title="Call audio">
        <div className="field">
          <label className="field-label" htmlFor="original-volume">
            Caller’s original voice under the interpretation: <span className="mono">{Math.round(settings.originalVolume * 100)}%</span>
          </label>
          <input id="original-volume" type="range" min={0} max={100} step={5} value={Math.round(settings.originalVolume * 100)} onChange={(e) => update({ originalVolume: Number(e.target.value) / 100 })} />
          <p className="field-help">Off by default. Turned up, tone and emotion come through; the words still come from the interpreter. When nothing is being translated (no interpreter, an English call, or models refusing) the caller plays at full volume whatever this says.</p>
        </div>
        <Switch label="Sound a cue when a sentence is held back" checked={settings.heldCue} onChange={(v) => update({ heldCue: v })} help="Played to your output only. Off by default." />
        <Switch label="Push to talk (hold F2)" checked={settings.pushToTalk} onChange={(v) => update({ pushToTalk: v })} help="Your mic stays muted except while F2 is held. Never Space." />
        <Switch
          label="Single-key shortcuts"
          checked={settings.singleKeyShortcuts}
          onChange={(v) => update({ singleKeyShortcuts: v })}
          help="M, L, A, C, J and K, 1 to 9, [ and ], ?, and Shift+Q or Shift+H. Turn off if you use speech input or press keys by accident. Buttons, Esc, Enter and F2 still work."
        />
      </Panel>

      <Panel title="Keyboard shortcuts">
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
      </Panel>
    </Page>
  );
}
