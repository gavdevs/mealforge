// Token encryption at rest: spec §5 and §4 (`kroger_account`).
//
// AES-256-GCM with a fresh 12-byte nonce per row write and the auth tag kept
// next to the ciphertext, all base64 in one column. The key comes from
// KROGER_TOKEN_KEY (32 bytes, base64) and is passed in — this module never
// reads process.env, never logs, and never echoes a token in an error.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { TRPCError } from '@trpc/server';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Written to every row; bump when the cipher or key derivation changes. */
export const TOKEN_KEY_VERSION = 1;

function keyInstruction(detail: string): TRPCError {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      `set KROGER_TOKEN_KEY in your environment, then restart: it must be a 32-byte base64 key ` +
      `(${detail}; generate one with: node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")`,
  });
}

/** Decode KROGER_TOKEN_KEY, or fail with the operator instruction. */
export function decodeTokenKey(env: Record<string, string | undefined>): Buffer {
  const raw = env.KROGER_TOKEN_KEY?.trim();
  if (raw === undefined || raw.length === 0) {
    throw keyInstruction('currently unset or empty');
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== KEY_BYTES) {
    throw keyInstruction(`currently ${key.length} bytes`);
  }
  return key;
}

/** nonce || tag || ciphertext, base64. */
export function encryptToken(plaintext: string, key: Buffer): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
}

export function decryptToken(sealed: string, key: Buffer): string {
  const payload = Buffer.from(sealed, 'base64');
  const unreadable = new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message:
      'the stored Kroger token cannot be decrypted: KROGER_TOKEN_KEY changed or the row is damaged — run link_kroger_account again',
  });
  if (payload.length <= NONCE_BYTES + TAG_BYTES) throw unreadable;

  const nonce = payload.subarray(0, NONCE_BYTES);
  const tag = payload.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
  const ciphertext = payload.subarray(NONCE_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw unreadable;
  }
}
