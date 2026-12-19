import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CONSENT_KEY = 'tyrerescue_consent_v2';
const SESSION_KEY = 'tr_visitor_sid';
const VISIT_KEY = 'tr_visit_count';

function makeStorage() {
  const store = new Map<string, string>();
  const writes: string[] = [];
  return {
    store,
    writes,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { writes.push(k); store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
    get length() { return store.size; },
    key: (i: number) => [...store.keys()][i] ?? null,
  };
}

let local: ReturnType<typeof makeStorage>;
let session: ReturnType<typeof makeStorage>;
let ids = 0;

async function tracker() {
  vi.resetModules();
  return import('@/lib/analytics-tracker');
}

beforeEach(() => {
  local = makeStorage();
  session = makeStorage();
  ids = 0;
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  vi.stubGlobal('crypto', { randomUUID: () => `id-${++ids}` });
});

afterEach(() => vi.unstubAllGlobals());

describe('visit id and analytics consent (PECR)', () => {
  it('keeps the visit id in memory only until the visitor agrees to analytics', async () => {
    const { visitorSessionId } = await tracker();
    const first = visitorSessionId();
    expect(first).toBe('id-1');
    expect(visitorSessionId()).toBe(first);
    expect(session.writes).not.toContain(SESSION_KEY);
    expect(session.store.has(SESSION_KEY)).toBe(false);
  });

  it('a refusal is not consent', async () => {
    local.setItem(CONSENT_KEY, JSON.stringify({ analytics: false, marketing: false }));
    const { visitorSessionId } = await tracker();
    visitorSessionId();
    expect(session.store.has(SESSION_KEY)).toBe(false);
  });

  it('stores it for the visit once they agree, carrying over the id already in use', async () => {
    const { visitorSessionId } = await tracker();
    const before = visitorSessionId();
    local.setItem(CONSENT_KEY, JSON.stringify({ analytics: true }));
    expect(visitorSessionId()).toBe(before);
    expect(session.store.get(SESSION_KEY)).toBe(before);
  });

  it('reuses a stored id after consent', async () => {
    local.setItem(CONSENT_KEY, JSON.stringify({ analytics: true }));
    session.setItem(SESSION_KEY, 'stored-id');
    const { visitorSessionId } = await tracker();
    expect(visitorSessionId()).toBe('stored-id');
  });

  it('clears a visit count or id stored before consent (old version, or consent withdrawn)', async () => {
    local.setItem(VISIT_KEY, '7');
    session.setItem(SESSION_KEY, 'old-id');
    const t = await tracker();
    t.initTracker();
    expect(local.store.has(VISIT_KEY)).toBe(false);
    expect(session.store.has(SESSION_KEY)).toBe(false);
  });

  it('keeps them once the visitor has agreed', async () => {
    local.setItem(CONSENT_KEY, JSON.stringify({ analytics: true }));
    local.setItem(VISIT_KEY, '7');
    const t = await tracker();
    t.initTracker();
    expect(local.store.get(VISIT_KEY)).toBe('8');
  });

  it('counts visits in the browser only after analytics consent', async () => {
    let t = await tracker();
    t.initTracker();
    expect(local.writes).not.toContain(VISIT_KEY);
    expect(t.getVisitorInfo().visitCount).toBe(1);

    local.setItem(CONSENT_KEY, JSON.stringify({ analytics: true }));
    t = await tracker();
    t.initTracker();
    expect(local.writes).toContain(VISIT_KEY);
  });
});
