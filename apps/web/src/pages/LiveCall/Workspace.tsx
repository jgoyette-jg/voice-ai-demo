/**
 * S04 Live call workspace and S05 Return / Hang up confirms, for the call this tab is joined to.
 *
 * Layout (visualSystem spacingAndRadius):
 *   1280+      brief 260 | conversation | Attention rail 320
 *   1024-1279  brief strip above the conversation | rail 300
 *   below      'Needs read-back (N)' strip under the band; the rest of the rail in a tab row
 * Keys: M mute, L latest, A attention, Shift+Q return, Shift+H then hold H hang up, hold F2 push to talk.
 * No control here publishes operator audio to the phone leg: the room grants the mic to interpreters only.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, ConfirmDialog, Icon, MicButton, Tabs } from '../../components/index.ts';
import type { ApiResult } from '../../lib/api.ts';
import { useCallSession } from '../../lib/callSession.tsx';
import { type BadgeState, deriveAudibility, deriveBand, isWithOperator, knownLanguage, languageLabel, recoveryStopped } from '../../lib/derive.ts';
import { useHotkeys } from '../../lib/keyboard.ts';
import { navigate } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { useSettings } from '../../lib/settings.tsx';
import { useDeskStream } from '../../lib/stream.tsx';
import { AudioPathSection, DoseChecksSection, LatencySection, type NeedItem, NeedsReadBack, type NeedsHandle, needItems, VoicesSection } from './Attention.tsx';
import { BriefColumn, BriefStrip } from './Brief.tsx';
import { CallHeader } from './CallHeader.tsx';
import { Conversation, type ConversationHandle } from './Conversation.tsx';
import { useMediaQuery } from '../../lib/media.ts';
import { callerLanguageOf, playHeldCue, rejoinedAfterReload, useFlagAcks, useSince } from './model.ts';
import { StateBand } from './StateBand.tsx';

type RailTab = 'voices' | 'audio' | 'doses' | 'latency';

/** The error words for a failed release or hang-up, shown inline. */
export function exitError(r: ApiResult<unknown, unknown>): string {
  if (r.ok) return '';
  if (r.status === 409) return 'You no longer hold this call.';
  if (r.status === 404) return 'This call no longer exists.';
  if (r.status === 0) return `The API did not answer: ${r.error}`;
  return r.error;
}

function goodbyeSentence(callerLanguage: string | null, state: string): string {
  if (state === 'degraded') return 'The caller cannot hear you now: the interpreter was lost.';
  if (state === 'claimed' || state === 'bridging') return 'The caller cannot hear you yet.';
  const k = knownLanguage(callerLanguage);
  if (k === 'en') return 'Say goodbye first: they hear you directly.';
  if (k === 'es') return `Say goodbye through the interpreter first: they speak ${languageLabel(callerLanguage)}.`;
  return 'Say goodbye through the interpreter first.';
}

export function Workspace({ callId }: { callId: string }) {
  const session = useCallSession();
  const { call, room } = session;
  const stream = useDeskStream();
  const { settings } = useSettings();
  const wide = useMediaQuery('(min-width: 1280px)', true);
  const medium = useMediaQuery('(min-width: 1024px)', true);

  const state = call?.state ?? 'claimed';
  const callerLanguage = callerLanguageOf(call, room);
  const mode = room.session?.mode ?? null;
  const connected = room.connection === 'connected';
  const aud = deriveAudibility(connected ? state : 'joining', room.interpreter.present, mode, { callerLanguage, originalVolume: settings.originalVolume });
  const bands = deriveBand({
    state,
    connection: room.connection,
    audioBlocked: room.audioBlocked,
    micDenied: room.mic.permission === 'denied',
    voices: room.voices,
    bridgeAttempt: call?.bridgeAttempt ?? 0,
    pendingAttempt: call?.pendingAttempt ?? null,
    mode,
    engine: room.session?.engine ?? null,
    ...(call?.lastAttempt !== undefined ? { lastAttempt: call.lastAttempt } : {}),
  });
  const stopped = call ? recoveryStopped(call.state, call.lastAttempt) : false;
  const [ending, setEnding] = useState(false);
  const badge: BadgeState = ending ? 'ending' : stopped ? 'recovery_stopped' : state;

  const degradedSince = useSince(state === 'degraded', call?.bridgeAttempt);
  const bridgingSince = useSince(state === 'bridging', call?.bridgeAttempt);
  const disconnectedSince = useSince(room.connection === 'disconnected');

  const [flagAcks, flagAck] = useFlagAcks(callId);
  const items = needItems(room, flagAcks);
  const openItems = items.filter((i) => !i.ack).length;
  const onNeedAck = useCallback((i: NeedItem, how: 'read_back' | 'asked_repeat') => (i.kind === 'heard' ? flagAck(i.captionKey, how) : room.acknowledge(i.key, how)), [flagAck, room]);

  // Fill the viewport below whatever sits above the workspace (ribbon, header, desk alerts).
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const fit = () => el.style.setProperty('--lc-top', `${Math.max(0, el.getBoundingClientRect().top + window.scrollY)}px`);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(document.body);
    window.addEventListener('resize', fit);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, []);

  const conversation = useRef<ConversationHandle>(null);
  const needs = useRef<NeedsHandle>(null);
  const [stripOpen, setStripOpen] = useState(false);
  const [railTab, setRailTab] = useState<RailTab>('doses');
  const [dialog, setDialog] = useState<null | 'return' | 'hangup'>(null);
  const [armed, setArmed] = useState(false);
  const [rejoinedAt] = useState(() => rejoinedAfterReload(callId));

  const focusAttention = useCallback(() => {
    if (!medium) setStripOpen(true);
    requestAnimationFrame(() => needs.current?.focusFirst());
  }, [medium]);

  // ---- Actions ----
  const rejoin = useCallback(async (): Promise<string | null> => {
    const r = await session.claim(callId);
    if (r.ok) return null;
    if (r.status === 409) return r.body?.call?.operatorId ? `${r.body.call.operatorId} has this call.` : 'You no longer hold this call.';
    if (r.status === 404) return 'This call no longer exists.';
    return r.error;
  }, [session, callId]);

  const returnToQueue = useCallback(async (): Promise<string | null> => {
    const r = await session.release();
    if (r.ok) {
      navigate(href.wrapUp(callId), { replace: true });
      return null;
    }
    return exitError(r);
  }, [session, callId]);

  const hangUp = useCallback(async (): Promise<string | null> => {
    setEnding(true);
    const r = await session.hangUp();
    setEnding(false);
    if (r.ok) {
      navigate(href.wrapUp(callId), { replace: true });
      return null;
    }
    return exitError(r);
  }, [session, callId]);

  const toggleMic = useCallback(() => {
    if (!connected || room.mic.permission === 'denied') return;
    // With push to talk on, only F2 opens the mic; M still closes it.
    if (settings.pushToTalk && !room.mic.on) return;
    void room.setMic(!room.mic.on);
  }, [connected, room, settings.pushToTalk]);

  useHotkeys(
    {
      m: toggleMic,
      l: () => conversation.current?.jumpToLatest(),
      a: focusAttention,
      'shift+q': () => setDialog('return'),
      'shift+h': () => {
        setArmed(true);
        setDialog('hangup');
      },
    },
    { enabled: dialog === null },
  );

  // Push to talk (Settings): the mic is open only while F2 is held. Every connection starts with the mic
  // off (the room reads startMuted at connect), and whenever the mic is on without F2 held (push to talk
  // just switched on, a reconnect, a late publish) it is turned off again. room.setMic is stable, and
  // the held flag is a ref, so re-renders (the mic meter bumps the room about every 125 ms) never reset it.
  const ptt = settings.pushToTalk;
  const setMic = room.setMic;
  const f2Held = useRef(false);
  useEffect(() => {
    if (ptt && connected && room.mic.on && !f2Held.current) void setMic(false);
  }, [ptt, connected, room.mic.on, room.joinedAt, setMic]);
  useEffect(() => {
    if (!ptt) {
      f2Held.current = false;
      return;
    }
    const down = (e: KeyboardEvent) => {
      if (e.key !== 'F2') return;
      e.preventDefault();
      if (e.repeat || f2Held.current) return;
      f2Held.current = true;
      void setMic(true);
    };
    const release = () => {
      if (!f2Held.current) return;
      f2Held.current = false;
      void setMic(false);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === 'F2') release();
    };
    // Letting go while the window is not focused never sends keyup: close the mic when focus leaves.
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', release);
      release();
    };
  }, [ptt, setMic]);

  // The optional held-back cue, on this browser's output only.
  const cued = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (cued.current === null) {
      cued.current = new Set(room.attention.map((a) => a.key));
      return;
    }
    let fresh = false;
    for (const a of room.attention)
      if (!cued.current.has(a.key)) {
        cued.current.add(a.key);
        if (!a.ack) fresh = true;
      }
    if (fresh && settings.heldCue) playHeldCue();
  }, [room.attention, settings.heldCue]);

  const withOperator = call ? isWithOperator(call.state) : true;
  const micDisabled = !connected || room.mic.permission === 'denied';
  const outboundFails = call?.direction === 'outbound' && (state === 'claimed' || state === 'bridging' || state === 'degraded');

  const railRest = (
    <>
      <VoicesSection voices={room.voices} />
      <AudioPathSection aud={aud} />
      <DoseChecksSection room={room} callerLanguage={callerLanguage} />
      <LatencySection timings={room.timings} callerLanguage={callerLanguage} />
    </>
  );

  return (
    <div ref={frame} className={['lc-workspace', wide ? 'layout-wide' : medium ? 'layout-medium' : 'layout-narrow'].join(' ')}>
      <CallHeader call={call} room={room} badge={badge} stale={stream.stale} callerLanguage={callerLanguage} aud={aud} />
      <StateBand
        primary={bands.primary}
        secondary={bands.secondary}
        joining={room.connection === 'connecting'}
        degradedSince={degradedSince}
        bridgingSince={bridgingSince}
        disconnectedSince={disconnectedSince}
        roomError={room.error}
        onRejoin={rejoin}
        onEnableAudio={room.startAudio}
        onReturnToAi={returnToQueue}
        onHangUp={hangUp}
      />
      {!medium && (
        <section className={['lc-strip', openItems > 0 && 'has-items'].filter(Boolean).join(' ')}>
          <button type="button" className="lc-strip-toggle" aria-expanded={stripOpen} onClick={() => setStripOpen((o) => !o)}>
            <Icon name="held" size={18} />
            <span>
              Needs read-back (<span className="mono">{openItems}</span>)
            </span>
            <Icon name="chevronDown" size={16} className={stripOpen ? 'lc-rot' : undefined} />
          </button>
          {stripOpen && <NeedsReadBack ref={needs} items={items} callerLanguage={callerLanguage} onAck={onNeedAck} />}
        </section>
      )}
      <div className="lc-body">
        {wide && <BriefColumn callId={callId} brief={call?.brief ?? null} />}
        <div className="lc-center">
          {!wide && <BriefStrip callId={callId} brief={call?.brief ?? null} />}
          <Conversation
            ref={conversation}
            captions={room.captions}
            interim={room.interim}
            voices={room.voices}
            callerLanguage={callerLanguage}
            attention={room.attention}
            flagAcks={flagAcks}
            onAck={room.acknowledge}
            onFlagAck={flagAck}
            listening={room.interpreter.present && connected}
            passthrough={mode === 'passthrough'}
            rejoinedAt={rejoinedAt}
            connected={connected}
          />
          {!medium && (
            <Tabs
              label="Call details"
              value={railTab}
              onChange={setRailTab}
              tabs={[
                { value: 'doses', label: 'Dose checks' },
                { value: 'voices', label: 'Voices' },
                { value: 'audio', label: 'Audio path' },
                { value: 'latency', label: 'Latency' },
              ]}
            >
              {railTab === 'voices' ? <VoicesSection voices={room.voices} /> : railTab === 'audio' ? <AudioPathSection aud={aud} /> : railTab === 'doses' ? <DoseChecksSection room={room} callerLanguage={callerLanguage} /> : <LatencySection timings={room.timings} callerLanguage={callerLanguage} />}
            </Tabs>
          )}
          <div className="lc-actionbar" role="group" aria-label="Call controls">
            <MicButton micOn={room.mic.on} audience={aud.micAudience} level={room.mic.level} onToggle={room.setMic} disabled={micDisabled} />
            {ptt && (
              <span className="lc-ptt muted">
                Push to talk: hold <kbd>F2</kbd>
              </span>
            )}
            <button type="button" className={['lc-held-count', openItems > 0 && 'has-held'].filter(Boolean).join(' ')} onClick={focusAttention}>
              <Icon name="held" size={20} />
              <span className="mono tick" key={openItems}>
                {openItems}
              </span>{' '}
              <span className="lc-held-word">to read back</span>
              {/* Visible words first, then the rest: voice control matches what is on screen. */}
              <span className="visually-hidden">: show {openItems === 1 ? 'it' : 'them'} (A).</span>
            </button>
            <span className="lc-spacer" />
            <Button variant="outline" size="large" onClick={() => setDialog('return')} disabled={!withOperator} disabledReason={withOperator ? null : 'The call is no longer with you.'}>
              Return to queue
            </Button>
            <span className="lc-divider" aria-hidden="true" />
            <Button
              variant="danger"
              size="large"
              onClick={() => {
                setArmed(false);
                setDialog('hangup');
              }}
              aria-keyshortcuts="Shift+H"
            >
              Hang up…
            </Button>
          </div>
        </div>
        {medium && (
          <aside className="lc-rail" aria-label="Attention">
            <NeedsReadBack ref={needs} items={items} callerLanguage={callerLanguage} onAck={onNeedAck} />
            {railRest}
          </aside>
        )}
      </div>

      <ConfirmDialog
        open={dialog === 'return'}
        onCancel={() => setDialog(null)}
        title="Return the caller to the AI?"
        cancelLabel="Stay on call"
        confirmLabel="Return to queue"
        pendingLabel="Returning…"
        confirmVariant="outline"
        onConfirm={returnToQueue}
      >
        <p>The AI apologizes for the wait and keeps them on the line until someone claims it. The caller may hear a few seconds of silence first.</p>
        <p>Anyone on the desk, including you, can claim it again from the queue.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog === 'hangup'}
        onCancel={() => setDialog(null)}
        title="End this call for the caller?"
        variant="destructive"
        cancelLabel="Cancel"
        confirmLabel="Hold to hang up"
        pendingLabel="Ending call…"
        hold
        armed={armed}
        onConfirm={hangUp}
      >
        <p>
          The caller is disconnected and the call cannot be resumed. {goodbyeSentence(callerLanguage, state)}
        </p>
        {outboundFails && <p>The outbound job will be marked failed.</p>}
        {room.unreadHeld > 0 && (
          <p className="lc-dialog-warn">
            <Icon name="held" size={16} /> {room.unreadHeld === 1 ? '1 held sentence is' : `${room.unreadHeld} held sentences are`} not marked read back.
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}

