// Specs: docs/kroger-integration-spec.md §4 (kroger_account), §5 (encrypted at
// rest, rotation) and the K4 brief's scope item 2. Real SQLite, synthetic key.
import { beforeEach, describe, expect, it } from 'vitest';

import { createDb, type Db, migrateDb } from '../../db/client';
import { krogerEnv, TOKEN_KEY } from './__fixtures__/account';
import { createAccountStore } from './account';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const MINUTE = 60 * 1000;

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function rawRow(db: Db): Record<string, unknown> | undefined {
  return db.$client.prepare('SELECT * FROM kroger_account WHERE id = 1').get() as
    | Record<string, unknown>
    | undefined;
}

function messageOf(thunk: () => unknown): string {
  try {
    thunk();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to throw');
}

describe('account store', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('reports no account before linking', () => {
    const store = createAccountStore({ db, env: krogerEnv(), now: () => NOW });
    expect(store.load()).toBeNull();
    expect(store.describe()).toBeNull();
  });

  it('round-trips the account and keeps only ciphertext in SQLite', () => {
    const store = createAccountStore({ db, env: krogerEnv(), now: () => NOW });
    store.save({
      accessToken: 'synthetic-stored-access',
      refreshToken: 'synthetic-stored-refresh',
      expiresAt: NOW + 30 * MINUTE,
      scope: 'cart.basic:write product.compact',
    });

    expect(store.load()).toEqual({
      accessToken: 'synthetic-stored-access',
      refreshToken: 'synthetic-stored-refresh',
      expiresAt: NOW + 30 * MINUTE,
      scope: 'cart.basic:write product.compact',
    });

    const row = rawRow(db);
    expect(row?.access_token).not.toContain('synthetic-stored-access');
    expect(row?.refresh_token).not.toContain('synthetic-stored-refresh');
    expect(row?.key_version).toBe(1);
    expect(row?.expires_at).toBe(NOW + 30 * MINUTE);
    expect(row?.linked_at).toBe(NOW);
  });

  it('describes the account without decrypting tokens', () => {
    const store = createAccountStore({ db, env: krogerEnv(), now: () => NOW });
    store.save({
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: NOW + MINUTE,
      scope: 'cart.basic:write',
    });
    expect(store.describe()).toEqual({
      linkedAt: NOW,
      expiresAt: NOW + MINUTE,
      scope: 'cart.basic:write',
    });
  });

  it('keeps linked_at from the first save and advances updated_at on rotation', () => {
    const first = createAccountStore({ db, env: krogerEnv(), now: () => NOW });
    first.save({
      accessToken: 'a1',
      refreshToken: 'r1',
      expiresAt: NOW + MINUTE,
      scope: 'cart.basic:write',
    });

    const later = createAccountStore({ db, env: krogerEnv(), now: () => NOW + 2 * MINUTE });
    later.save({
      accessToken: 'a2',
      refreshToken: 'r2',
      expiresAt: NOW + 3 * MINUTE,
      scope: 'cart.basic:write',
    });

    const row = rawRow(db);
    expect(row?.linked_at).toBe(NOW);
    expect(row?.updated_at).toBe(NOW + 2 * MINUTE);
    expect(later.load()?.refreshToken).toBe('r2');
    expect(db.$client.prepare('SELECT COUNT(*) AS c FROM kroger_account').get()).toEqual({ c: 1 });
  });

  it('stores a refreshed rotation as new ciphertext, not a second row', () => {
    const store = createAccountStore({ db, env: krogerEnv(), now: () => NOW });
    store.save({
      accessToken: 'a1',
      refreshToken: 'r1',
      expiresAt: NOW + MINUTE,
      scope: 'cart.basic:write',
    });
    const before = rawRow(db)?.refresh_token;

    store.save({
      accessToken: 'a2',
      refreshToken: 'r2',
      expiresAt: NOW + 2 * MINUTE,
      scope: 'cart.basic:write',
    });

    expect(rawRow(db)?.refresh_token).not.toBe(before);
    expect(db.$client.prepare('SELECT COUNT(*) AS c FROM kroger_account').get()).toEqual({ c: 1 });
  });

  it('clear removes the row so unlink really unlinks', () => {
    const store = createAccountStore({ db, env: krogerEnv(), now: () => NOW });
    store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW, scope: 's' });
    store.clear();
    expect(store.load()).toBeNull();
    expect(rawRow(db)).toBeUndefined();
  });

  it('refuses to save without KROGER_TOKEN_KEY and names the variable', () => {
    const store = createAccountStore({
      db,
      env: krogerEnv({ KROGER_TOKEN_KEY: undefined }),
      now: () => NOW,
    });
    const message = messageOf(() =>
      store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW, scope: 's' }),
    );
    expect(message).toContain('KROGER_TOKEN_KEY');
    expect(message).not.toMatch(/\n\s+at /);
    expect(rawRow(db)).toBeUndefined();
  });

  it('surfaces an unreadable row as the token-key instruction, not a crypto dump', () => {
    const store = createAccountStore({ db, env: krogerEnv(), now: () => NOW });
    store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW, scope: 's' });
    db.$client
      .prepare('UPDATE kroger_account SET access_token = ? WHERE id = 1')
      .run('AAAA-broken-payload');

    const message = messageOf(() => store.load());
    expect(message).toMatch(/Kroger token/i);
    expect(message).not.toContain('AAAA-broken-payload');
    expect(message).not.toMatch(/\n\s+at /);
    expect(TOKEN_KEY.length).toBeGreaterThan(0);
  });
});
