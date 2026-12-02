// Specs: docs/kroger-integration-spec.md §5 (encryption at rest) and the K4
// brief's scope item 2. node:crypto only — no new dependency.
import { describe, expect, it } from 'vitest';

import { decodeTokenKey, decryptToken, encryptToken } from './crypto';

const KEY_B64 = Buffer.alloc(32, 7).toString('base64');
const KEY = Buffer.alloc(32, 7);

function messageOf(thunk: () => unknown): string {
  try {
    thunk();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to throw');
}

describe('decodeTokenKey', () => {
  it('accepts a 32-byte base64 key', () => {
    expect(decodeTokenKey({ KROGER_TOKEN_KEY: KEY_B64 })).toEqual(KEY);
  });

  it('names KROGER_TOKEN_KEY with a generation command when it is missing', () => {
    const message = messageOf(() => decodeTokenKey({}));
    expect(message).toContain('KROGER_TOKEN_KEY');
    expect(message).toContain('environment');
    expect(message).toContain('restart');
    expect(message).not.toMatch(/\n\s+at /);
  });

  it('rejects a short key with the same instruction, not a stack trace', () => {
    const message = messageOf(() =>
      decodeTokenKey({ KROGER_TOKEN_KEY: Buffer.alloc(16, 1).toString('base64') }),
    );
    expect(message).toContain('KROGER_TOKEN_KEY');
    expect(message).toContain('32');
    expect(message).not.toMatch(/\n\s+at /);
  });

  it('rejects a non-base64 value the same way', () => {
    const message = messageOf(() => decodeTokenKey({ KROGER_TOKEN_KEY: 'not base64!!' }));
    expect(message).toContain('KROGER_TOKEN_KEY');
  });
});

describe('encryptToken / decryptToken', () => {
  it('round-trips a token without leaving the plaintext in the ciphertext', () => {
    const sealed = encryptToken('synthetic-access-original', KEY);
    expect(sealed).not.toContain('synthetic-access-original');
    expect(decryptToken(sealed, KEY)).toBe('synthetic-access-original');
  });

  it('produces a different ciphertext for the same plaintext (fresh nonce per call)', () => {
    const first = encryptToken('synthetic-access-original', KEY);
    const second = encryptToken('synthetic-access-original', KEY);
    expect(first).not.toBe(second);
    expect(decryptToken(first, KEY)).toBe('synthetic-access-original');
    expect(decryptToken(second, KEY)).toBe('synthetic-access-original');
  });

  it('refuses to decrypt a tampered payload and never echoes it', () => {
    const sealed = encryptToken('synthetic-access-original', KEY);
    const flipped = `${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'BB' : 'AA'}`;
    const message = messageOf(() => decryptToken(flipped, KEY));
    expect(message).toMatch(/Kroger token/i);
    expect(message).not.toContain('synthetic-access-original');
    expect(message).not.toContain(sealed);
  });

  it('fails closed under a different key', () => {
    const sealed = encryptToken('synthetic-access-original', KEY);
    const other = Buffer.alloc(32, 8);
    expect(() => decryptToken(sealed, other)).toThrow();
  });
});
