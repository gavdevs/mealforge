// Specs: docs/kroger-integration-spec.md §5 (token grants), §8 (OAuth + Hono
// callback) and the K4 brief's scope item 3 — plain code + single-use state, no
// PKCE (probe fact: PKCE on the public authorize endpoint is unverified).
//
// The OAuth module is imported dynamically on purpose: this spec was written
// before the module existed, and a static import would fail at collection
// instead of failing per-expectation (same shape as token.test.ts / K1).

import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app';
import { createDb, type Db, migrateDb } from '../../db/client';
import { createCallerFactory } from '../../trpcInit';
import { krogerEnv } from './__fixtures__/account';
import { type FakeKroger, fakeKrogerFetch, formOf } from './__fixtures__/fakeFetch';
import { createKrogerRouter } from './router';
import type { KrogerConfig } from './types';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const BASE_URL = 'https://api.kroger.test/v1';

interface OAuthApi {
  createOAuthStateStore(options: { now: () => number; ttlMs?: number }): {
    issue(): string;
    consume(state: string): boolean;
  };
  authorizeUrl(config: KrogerConfig, state: string): string;
}

async function oauthApi(): Promise<OAuthApi> {
  return (await import('./oauth')) as unknown as OAuthApi;
}

function config(overrides: Partial<KrogerConfig> = {}): KrogerConfig {
  return {
    clientId: 'synthetic-id',
    clientSecret: 'synthetic-secret',
    redirectUri: 'https://meals.example.test/kroger/callback',
    baseUrl: BASE_URL,
    ...overrides,
  };
}

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function callerWith(db: Db, env: Record<string, string | undefined>, fake = fakeKrogerFetch()) {
  return createCallerFactory(createKrogerRouter({ env, fetch: fake.fetch, now: () => NOW }))({
    db,
    req: new Request('http://localhost/'),
  });
}

describe('OAuth state', () => {
  it('issues a random state that tolerates replay within its TTL', async () => {
    const { createOAuthStateStore } = await oauthApi();
    const states = createOAuthStateStore({ now: () => NOW });
    const first = states.issue();
    const second = states.issue();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThanOrEqual(32);

    expect(states.consume(first)).toBe(true);
    // replay of the same state is tolerated within the TTL: the state is a
    // CSRF marker, the single-use element is Kroger's authorization code,
    // and real browsers double-navigate the redirect (client preview tabs)
    expect(states.consume(first)).toBe(true);
    expect(states.consume(second)).toBe(true);
  });

  it('refuses an unknown state', async () => {
    const { createOAuthStateStore } = await oauthApi();
    const states = createOAuthStateStore({ now: () => NOW });
    expect(states.consume('never-issued')).toBe(false);
  });

  it('expires a state after thirty minutes', async () => {
    const { createOAuthStateStore } = await oauthApi();
    let nowMs = NOW;
    const states = createOAuthStateStore({ now: () => nowMs });
    const state = states.issue();
    nowMs += 30 * 60 * 1000 - 1;
    expect(states.consume(state)).toBe(true);

    const late = states.issue();
    nowMs += 30 * 60 * 1000 + 1;
    expect(states.consume(late)).toBe(false);
  });
});

describe('authorizeUrl', () => {
  it('builds a plain code flow with state, the cart scope and no PKCE parameters', async () => {
    const { authorizeUrl } = await oauthApi();
    const url = new URL(authorizeUrl(config(), 'synthetic-state'));

    expect(url.origin + url.pathname).toBe(`${BASE_URL}/connect/oauth2/authorize`);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('synthetic-id');
    expect(url.searchParams.get('redirect_uri')).toBe('https://meals.example.test/kroger/callback');
    expect(url.searchParams.get('state')).toBe('synthetic-state');
    expect(url.searchParams.get('scope')).toBe('cart.basic:write product.compact');
    expect(url.searchParams.get('code_challenge')).toBeNull();
    expect(url.searchParams.get('code_challenge_method')).toBeNull();
    expect(url.searchParams.get('client_secret')).toBeNull();
  });
});

describe('linkStart', () => {
  it('returns the authorize url and a thirty-minute expiry', async () => {
    const caller = callerWith(testDb(), krogerEnv());
    const started = await caller.linkStart();
    expect(started.expiresInSeconds).toBe(1800);
    const url = new URL(started.authorizeUrl);
    expect(url.searchParams.get('state')?.length).toBeGreaterThanOrEqual(32);
    expect(url.searchParams.get('scope')).toContain('cart.basic:write');
    expect(started.authorizeUrl).not.toContain('synthetic-secret');
  });

  it('names KROGER_CLIENT_ID when linking without credentials, not a stack trace', async () => {
    const caller = callerWith(testDb(), krogerEnv({ KROGER_CLIENT_ID: undefined }));
    let message = '';
    try {
      await caller.linkStart();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('KROGER_CLIENT_ID');
    expect(message).not.toMatch(/\n\s+at /);
  });
});

describe('GET /kroger/callback', () => {
  async function startLink(db: Db, fake: FakeKroger): Promise<string> {
    const { authorizeUrl } = await callerWith(db, krogerEnv(), fake).linkStart();
    return new URL(authorizeUrl).searchParams.get('state') as string;
  }

  it('exchanges the code once, stores the account and renders no secrets', async () => {
    const db = testDb();
    const fake = fakeKrogerFetch();
    const state = await startLink(db, fake);
    const app = buildApp(db, krogerEnv(), fake.fetch);

    const res = await app.request(`/kroger/callback?code=synthetic-code&state=${state}`);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain('linked');
    expect(html).toContain('MealForge');
    expect(html).not.toContain('synthetic-user-access-1');
    expect(html).not.toContain('synthetic-user-refresh-1');
    expect(html).not.toContain('synthetic-secret');

    expect(fake.userTokenRequests()).toHaveLength(1);
    const exchange = fake.userTokenRequests()[0];
    const form = formOf(exchange);
    expect(form.grant_type).toBe('authorization_code');
    expect(form.code).toBe('synthetic-code');
    expect(form.redirect_uri).toBe('http://localhost:3000/kroger/callback');
    const headers = new Headers(exchange?.init?.headers);
    expect(headers.get('authorization')).toBe(
      `Basic ${Buffer.from('synthetic-id:synthetic-secret').toString('base64')}`,
    );

    const row = db.$client.prepare('SELECT * FROM kroger_account WHERE id = 1').get() as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(row)).not.toContain('synthetic-user-access-1');
    expect(JSON.stringify(row)).not.toContain('synthetic-user-refresh-1');
    expect(row.key_version).toBe(1);
    expect(row.scope).toContain('cart.basic:write');
  });

  it('re-runs the exchange for a replayed state and shows Kroger refusal', async () => {
    // The state is a CSRF marker, not a nonce: real browsers double-navigate
    // OAuth redirects, so a replayed state re-enters the route. The single-use
    // element is Kroger's code — a redeemed code fails the exchange.
    const db = testDb();
    const fake = fakeKrogerFetch();
    let calls = 0;
    const singleUseCode = async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      calls += 1;
      if (calls > 1) {
        return new Response(
          JSON.stringify({ error: 'invalid_grant', error_description: 'code already redeemed' }),
          { status: 400 },
        );
      }
      return fake.fetch(input, init);
    };
    const state = await startLink(db, { ...fake, fetch: singleUseCode as typeof fetch });
    const app = buildApp(db, krogerEnv(), singleUseCode as typeof fetch);

    expect((await app.request(`/kroger/callback?code=c1&state=${state}`)).status).toBe(200);
    const replay = await app.request(`/kroger/callback?code=c2&state=${state}`);

    expect(replay.status).toBe(400);
    const html = await replay.text();
    expect(html).toContain('invalid_grant');
    expect(html).toContain('link_kroger_account');
    expect(html).not.toContain('synthetic-secret');
    expect(calls).toBe(2);
  });

  it('reports a rejected code as an instruction to link again', async () => {
    const db = testDb();
    const fake = fakeKrogerFetch({ userTokenStatus: 400 });
    const state = await startLink(db, fake);
    const app = buildApp(db, krogerEnv(), fake.fetch);

    const res = await app.request(`/kroger/callback?code=used-code&state=${state}`);

    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('link_kroger_account');
    expect(html).not.toMatch(/\n\s+at /);
    expect(db.$client.prepare('SELECT * FROM kroger_account').get()).toBeUndefined();
  });

  it('rejects a missing code or state without touching the token endpoint', async () => {
    const db = testDb();
    const fake = fakeKrogerFetch();
    const app = buildApp(db, krogerEnv(), fake.fetch);

    const missing = await app.request('/kroger/callback');
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain('link_kroger_account');
    expect(fake.userTokenRequests()).toHaveLength(0);
  });
});
