/**
 * Demo data mode: open the app with ?demo (http://127.0.0.1:5173/?demo#/desk) and the API client, the
 * event stream and the call room all use in-memory synthetic fixtures. Nothing reaches the API.
 *
 * Scenarios, as the value of ?demo:
 *   (none)   every state in the spec, a live call that can be claimed and joined
 *   empty    no calls, no jobs: the empty states
 *   stale    the event stream stops after its snapshot, so the desk goes 'Not live' after 30 s
 *   phase1   the Phase 2 routes answer 404, as the API does today (Planned and ApiMissing states)
 */
export type DemoScenario = 'full' | 'empty' | 'stale' | 'phase1';

const params = (() => {
  try {
    return new URLSearchParams(window.location.search);
  } catch {
    return new URLSearchParams();
  }
})();

/** Fixed for the life of the page: hooks pick their implementation once, so hook order never changes. */
export const DEMO: boolean = params.has('demo');

export const DEMO_SCENARIO: DemoScenario = (() => {
  const v = params.get('demo');
  return v === 'empty' || v === 'stale' || v === 'phase1' ? v : 'full';
})();

export const isDemo = (): boolean => DEMO;
