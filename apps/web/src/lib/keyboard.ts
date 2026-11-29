/**
 * Phase 1 keyboard shortcuts (navigation spec): small, and off while focus is in a text field, or
 * on a control that Space or Enter would activate (so a shortcut never doubles as a button press).
 * Keys are matched on KeyboardEvent.key: 'j', 'Enter', 'Escape', '?', and 'shift+h' style combos.
 * Shortcuts made of a character key alone (M, C, J/K, 1-9, [ ], ?, Shift+H) can be turned off in Settings
 * (WCAG 2.1.4), for speech input and for anyone who presses keys by accident. Every key handler that
 * acts on such a key asks characterShortcutBlocked(e) first.
 */
import { useEffect, useRef } from 'react';

let characterShortcuts = true;

/** Settings 'Single-key shortcuts' (SettingsProvider keeps this in step). */
export function setCharacterShortcuts(on: boolean): void {
  characterShortcuts = on;
}

/** A printable character with no Ctrl, Meta or Alt (Shift allowed: Shift+Q is still one character). */
export function isCharacterKey(e: KeyboardEvent): boolean {
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/** True when this key is a single-character shortcut and those are turned off. */
export function characterShortcutBlocked(e: KeyboardEvent): boolean {
  return !characterShortcuts && isCharacterKey(e);
}

export function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type;
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(type);
  }
  return false;
}

const activatesOn = (el: EventTarget | null, key: string) => {
  if (!(el instanceof HTMLElement)) return false;
  if (key !== 'Enter' && key !== ' ') return false;
  return el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button' || el.tagName === 'SUMMARY' || (el.tagName === 'INPUT' && ['checkbox', 'radio', 'button', 'submit'].includes((el as HTMLInputElement).type));
};

export function comboOf(e: KeyboardEvent): string {
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  // '?' already implies shift on most layouts; do not require it in the map.
  const shift = e.shiftKey && key !== '?' && key.length === 1 ? 'shift+' : '';
  const alt = e.altKey ? 'alt+' : '';
  return `${alt}${shift}${key}`;
}

export type HotkeyMap = Record<string, (e: KeyboardEvent) => void>;

/**
 * Global key handlers while `enabled`. Ctrl/Meta combos are left to the browser.
 * Example: useHotkeys({ j: next, k: prev, Enter: open, c: claim, Escape: close }).
 */
export function useHotkeys(map: HotkeyMap, opts: { enabled?: boolean; allowInFields?: string[] } = {}): void {
  const ref = useRef(map);
  ref.current = map;
  const enabled = opts.enabled ?? true;
  const allow = opts.allowInFields?.join('|') ?? 'Escape';
  useEffect(() => {
    if (!enabled) return;
    const allowed = new Set(allow.split('|'));
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.defaultPrevented) return;
      const combo = comboOf(e);
      const handler = ref.current[combo];
      if (!handler || characterShortcutBlocked(e)) return;
      if ((isTypingTarget(e.target) || activatesOn(e.target, e.key)) && !allowed.has(combo)) return;
      e.preventDefault();
      handler(e);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, allow]);
}
