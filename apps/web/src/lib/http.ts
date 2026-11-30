/**
 * The one place the browser talks HTTP. A Transport is either the real fetch, or (with ?demo) the
 * in-memory fixture router. Every call resolves to an ApiResult; nothing here throws.
 */
import { DEMO } from './demo/mode.ts';

export interface TransportRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}
export interface TransportResponse {
  status: number;
  /** The Date header: the API clock, for timers that must not trust the browser's. */
  date: string | null;
  /** Parsed JSON, or undefined when the body was not JSON (for example Vite's index.html fallback). */
  json: unknown;
}
export interface Transport {
  request(req: TransportRequest): Promise<TransportResponse>;
}

/** Fastify's reply for a route that does not exist: {message: 'Route GET:/api/x not found', ...}. */
const isMissingRoute = (status: number, json: unknown) =>
  status === 404 &&
  (json === undefined || (typeof json === 'object' && json !== null && /^Route \w+:.* not found$/.test(String((json as { message?: unknown }).message ?? ''))));

export type ApiResult<T, E = ApiErrorBody> =
  | { ok: true; status: number; data: T; serverDate: string | null }
  | {
      ok: false;
      /** 0 when the request never got an answer (network down, API not running). */
      status: number;
      /** Plain words for the person: the server's reason when it gave one. */
      error: string;
      /** The error body as sent, typed per route (for example a claim conflict carries the call). */
      body: E | null;
      /** The route itself does not exist on this API yet (Phase 2). Show ApiMissingState, not an error. */
      missing: boolean;
      serverDate: string | null;
    };

export interface ApiErrorBody {
  error?: string;
  reason?: string;
  issues?: unknown;
  message?: string;
}

const fetchTransport: Transport = {
  async request({ method, path, body, headers }) {
    const res = await fetch(path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const type = res.headers.get('content-type') ?? '';
    const json = type.includes('application/json') ? await res.json().catch(() => undefined) : undefined;
    // A route Vite does not proxy (for example /admin) comes back as the SPA's HTML with 200: not the API.
    const status = res.ok && json === undefined && type.includes('text/html') ? 404 : res.status;
    return { status, date: res.headers.get('date'), json };
  },
};

let transport: Transport = fetchTransport;
let demoTransportLoader: Promise<Transport> | null = null;

/** Tests and the demo mode swap the transport. */
export function setTransport(t: Transport): void {
  transport = t;
}

async function currentTransport(): Promise<Transport> {
  if (!DEMO) return transport;
  demoTransportLoader ??= import('./demo/transport.ts').then((m) => m.demoTransport);
  return demoTransportLoader;
}

const reasonOf = (status: number, json: unknown): string => {
  if (typeof json === 'object' && json !== null) {
    const j = json as ApiErrorBody;
    if (typeof j.error === 'string' && j.error) return j.error;
    if (typeof j.reason === 'string' && j.reason) return j.reason;
  }
  if (status === 0) return 'The API did not answer.';
  return `The API answered ${status}.`;
};

/**
 * Told when the API says the session is missing or no longer valid (401 on /api): the operator signs in
 * again. One listener, the OperatorProvider.
 */
let unauthenticated: (() => void) | null = null;
export const onUnauthenticated = (listener: (() => void) | null) => void (unauthenticated = listener);

export async function request<T, E = ApiErrorBody>(req: TransportRequest): Promise<ApiResult<T, E>> {
  let res: TransportResponse;
  try {
    res = await (await currentTransport()).request(req);
  } catch {
    return { ok: false, status: 0, error: 'The API did not answer.', body: null, missing: false, serverDate: null };
  }
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, data: res.json as T, serverDate: res.date };
  if (res.status === 401 && req.path.startsWith('/api/')) unauthenticated?.();
  const missing = isMissingRoute(res.status, res.json);
  return {
    ok: false,
    status: res.status,
    error: missing ? `${req.method} ${req.path.split('?')[0]} is not available on this API yet.` : reasonOf(res.status, res.json),
    body: (res.json ?? null) as E | null,
    missing,
    serverDate: res.date,
  };
}

/** Builds '?a=1&b=2' from defined values only. */
export function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}
