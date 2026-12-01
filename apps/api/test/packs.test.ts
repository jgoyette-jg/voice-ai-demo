import { BUILT_IN, type PackBody } from '@desk/packs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PackConflict, PackInvalid, Packs } from '../src/packs.ts';
import type { Store } from '../src/store.ts';
import { testStore } from './db.ts';

let store: Store;
let drop: () => Promise<void>;
let packs: Packs;
const announced: Array<{ id: string; version: number }> = [];
beforeAll(async () => {
  ({ store, drop } = await testStore());
  packs = new Packs(store.pool, async (id, version) => void announced.push({ id, version }), new Set(['hooks.example.com', 'localhost']), async (_org, names) => new Set(names.filter((n) => n === 'claims-hook')));
  await packs.seed();
});
afterAll(() => drop());

const clinic = (): PackBody => structuredClone(BUILT_IN.clinic!);
const passing = { passed: true, cases: 3, failures: 0, report: [{ id: 'a', passed: true }] };
const issuesOf = async (body: unknown) => {
  try {
    await packs.publish('scratch', body);
    return [];
  } catch (err) {
    if (err instanceof PackInvalid) return err.issues;
    throw err;
  }
};

describe('seeding', () => {
  it('the built-in clinic is version 1 and active; seeding again changes nothing', async () => {
    await packs.seed();
    expect(await packs.active('clinic')).toMatchObject({ id: 'clinic', version: 1 });
    expect(await packs.versions('clinic')).toHaveLength(1);
  });
});

describe('what a publish refuses', () => {
  it('a built-in tool whose schema no longer gives its handler what it needs', async () => {
    const b = clinic();
    const req = b.tools.find((t) => t.name === 'request_person')!;
    delete (req.parameters.properties as Record<string, unknown>).facts;
    expect(await issuesOf(b)).toEqual([expect.stringMatching(/request_person handler needs a required array "facts"/)]);
  });
  it('a handler that does not exist', async () => {
    const b = clinic();
    b.tools[0]!.handler = { kind: 'builtin', name: 'launch_rocket' };
    expect((await issuesOf(b)).join()).toMatch(/no built-in handler "launch_rocket"/);
  });
  it('a webhook to a host that is not allowed, over plain http, or with credentials in the URL', async () => {
    const hook = (url: string) => {
      const b = clinic();
      b.tools.push({ name: 'lookup_claim', description: 'Look up the status of an insurance claim by its number.', parameters: { type: 'object', properties: {} }, phases: ['intake'], effect: 'read', enabled: true, handler: { kind: 'webhook', url, secret: 'claims-hook', auth: 'hmac' } });
      return b;
    };
    expect((await issuesOf(hook('https://evil.example.net/x'))).join()).toMatch(/not in WEBHOOK_ALLOWED_HOSTS/);
    expect((await issuesOf(hook('http://hooks.example.com/x'))).join()).toMatch(/must be https/);
    expect((await issuesOf(hook('https://u:p@hooks.example.com/x'))).join()).toMatch(/no credentials in the URL/);
    expect(await issuesOf(hook('https://hooks.example.com/claims'))).toEqual([]);
    expect(await issuesOf(hook('http://localhost:9999/claims'))).toEqual([]); // development
  });
  it('a webhook that names a secret nobody has stored', async () => {
    const b = clinic();
    b.tools.push({ name: 'lookup_claim', description: 'Look up the status of an insurance claim by its number.', parameters: { type: 'object', properties: {} }, phases: ['intake'], effect: 'read', enabled: true, handler: { kind: 'webhook', url: 'https://hooks.example.com/c', secret: 'no-such-secret', auth: 'bearer' } });
    expect(await issuesOf(b)).toEqual(['secret "no-such-secret" does not exist: add it under Secrets before publishing']);
  });
  it('a placeholder the template cannot fill, and a preamble that never names the person', async () => {
    const b = clinic();
    b.outbound.opening.en = 'Hello {name}';
    b.outbound.preamble = 'You are calling about {why}.';
    const issues = (await issuesOf(b)).join(' | ');
    expect(issues).toMatch(/\{name\} is not a placeholder/);
    expect(issues).toMatch(/must name the person with \{label\}/);
  });
  it('a malformed pack, with the path to the problem', async () => {
    expect((await issuesOf({ name: 'x' })).join()).toMatch(/voices/);
  });
});

describe('versions', () => {
  it('a publish is the next version and active for editors, but calls get it only once its eval passes', async () => {
    const b = clinic();
    b.intake.bridging.es = 'Ya encontré a una persona. Le comunico.';
    const before = announced.length;
    expect(await packs.publish('clinic', b, 'warmer bridging line')).toEqual({ version: 2, live: 1 });
    expect((await packs.active('clinic')).body.intake.bridging.es).toBe('Ya encontré a una persona. Le comunico.');
    expect(await packs.live('clinic')).toMatchObject({ version: 1 });
    expect(announced.length).toBe(before); // nothing new for workers yet
    // A failed eval changes nothing; a pass makes it live and tells the workers.
    expect(await packs.recordEval('clinic', 2, { ...passing, passed: false, failures: 1 })).toEqual({ live: 1 });
    expect(await packs.recordEval('clinic', 2, passing)).toEqual({ live: 2 });
    expect(await packs.live('clinic')).toMatchObject({ version: 2 });
    expect(announced.at(-1)).toEqual({ id: 'clinic', version: 2 });
    expect((await packs.list()).find((p) => p.id === 'clinic')).toMatchObject({ activeVersion: 2, liveVersion: 2 });
  });
  it('ten editors publishing at once get ten different versions', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => packs.publish('race', clinic())));
    expect(new Set(results.map((r) => r.version))).toEqual(new Set(Array.from({ length: 10 }, (_, i) => i + 1)));
  });
  it('a rollback points at an older version without changing it, and is live at once if that version was approved', async () => {
    expect(await packs.activate('clinic', 1)).toEqual({ live: 1 }); // the built-in, measured before evals were recorded
    expect(await packs.active('clinic')).toMatchObject({ version: 1 });
    expect((await packs.version('clinic', 2)).body.intake.bridging.es).toBe('Ya encontré a una persona. Le comunico.');
    expect(await packs.activate('clinic', 2)).toEqual({ live: 2 });
    expect((await packs.versions('clinic')).map((v) => [v.version, v.active, v.live])).toEqual([[2, true, true], [1, false, false]]);
  });
});

describe('a call keeps its version', () => {
  it('is pinned once when it starts, to the live version; a later publish does not change it', async () => {
    const call = await store.create('inbound');
    expect(await packs.pin(call.id, 'clinic')).toEqual({ id: 'clinic', version: 2 });
    await packs.publish('clinic', clinic(), 'later edit');
    expect(await packs.pin(call.id, 'clinic')).toEqual({ id: 'clinic', version: 2 });
    expect((await store.get(call.id)).pack).toEqual({ id: 'clinic', version: 2 });
    // Version 3 has no eval yet: a new call still gets 2. Once it passes, the next call gets 3.
    const next = await store.create('inbound');
    expect(await packs.pin(next.id, 'clinic')).toEqual({ id: 'clinic', version: 2 });
    await packs.recordEval('clinic', 3, passing);
    const after = await store.create('inbound');
    expect(await packs.pin(after.id, 'clinic')).toEqual({ id: 'clinic', version: 3 });
  });
});

describe('two editors', () => {
  it('a publish based on a version that is no longer active is refused with both versions', async () => {
    const { version } = await packs.publish('editors', clinic());
    await packs.publish('editors', clinic(), 'first editor', version);
    const err = await packs.publish('editors', clinic(), 'second editor', version).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PackConflict);
    expect(err).toMatchObject({ activeVersion: version + 1, latestVersion: version + 1 });
    expect(await packs.versions('editors')).toHaveLength(2);
  });
  it('after a rollback, an edit of the active version publishes', async () => {
    await packs.activate('editors', 1);
    expect(await packs.publish('editors', clinic(), 'from v1', 1)).toEqual({ version: 3, live: null }); // not enabled: no live version
  });
});

describe('activating a version', () => {
  it('is checked as a publish would be today, unless forced', async () => {
    const b = clinic();
    b.tools.push({ name: 'lookup_claim', description: 'Look up the status of an insurance claim by its number.', parameters: { type: 'object', properties: {} }, phases: ['intake'], effect: 'read', enabled: true, handler: { kind: 'webhook', url: 'https://hooks.example.com/c', secret: 'claims-hook', auth: 'bearer' } });
    await packs.publish('hooked', clinic());
    await packs.publish('hooked', b); // claims-hook exists here
    await packs.activate('hooked', 1);
    // The secret is deleted: going back to version 2 would give calls a tool that cannot work.
    const strict = new Packs(store.pool, async () => {}, new Set(['hooks.example.com']), async () => new Set());
    await expect(strict.activate('hooked', 2)).rejects.toThrow(PackInvalid);
    expect(await strict.active('hooked')).toMatchObject({ version: 1 });
    await strict.activate('hooked', 2, true);
    expect(await strict.active('hooked')).toMatchObject({ version: 2 });
  });
});

describe('which pack takes a call', () => {
  // Fictional numbers (555-01xx is reserved for fiction).
  const OURS = '+12125550142';

  it('the built-in clinic takes calls; a new pack does not until its eval passes', async () => {
    expect((await packs.list()).find((p) => p.id === 'clinic')).toMatchObject({ enabled: true });
    await packs.publish('routed', clinic());
    await expect(packs.setRoute(OURS, 'routed')).rejects.toThrow(/not enabled/);
    await expect(packs.enable('routed')).rejects.toThrow(/no eval yet/);
    await packs.recordEval('routed', 1, { ...passing, passed: false, failures: 1 });
    await expect(packs.enable('routed')).rejects.toThrow(/failed/);
    await packs.recordEval('routed', 1, passing);
    await packs.enable('routed');
    expect((await packs.list()).find((p) => p.id === 'routed')).toMatchObject({ enabled: true });
  });

  it('a routed number picks its pack; screens see only the last 4 digits', async () => {
    await packs.setRoute('(212) 555-0142', 'routed');
    expect(await packs.routeFor(OURS)).toBe('routed');
    expect(await packs.routeFor('+12125550143')).toBeUndefined();
    expect(await packs.routes()).toEqual([expect.objectContaining({ last4: '0142', packId: 'routed' })]);
    expect(JSON.stringify(await packs.routes())).not.toContain('555');
  });

  it('disabling a pack removes its routes, so no number points at a pack that cannot answer', async () => {
    await packs.disable('routed');
    expect(await packs.routeFor(OURS)).toBeUndefined();
    expect(await packs.routes()).toEqual([]);
  });
});
