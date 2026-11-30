/**
 * Links into Grafana (the otel-lgtm container, `pnpm otel:up`). The desk dashboard is provisioned from
 * infra/grafana/desk.json; its Call id box (variable `call`) filters a panel to one call's traces.
 */
export const GRAFANA_BASE = 'http://127.0.0.1:3000';
export const GRAFANA_DASHBOARD = `${GRAFANA_BASE}/d/call-desk`;

/** The dashboard with the Call id box filled in: every trace of this call, over the last 7 days. */
export const callTracesUrl = (callId: string) => `${GRAFANA_DASHBOARD}?var-call=${encodeURIComponent(callId)}&from=now-7d&to=now`;
