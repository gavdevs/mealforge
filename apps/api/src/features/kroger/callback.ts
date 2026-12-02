// Hono route for the OAuth redirect: spec §8. Must stay outside Cloudflare
// Access (only /mcp is protected) and must never render a token, code or
// secret — the page is a one-liner that points back at the app.

import type { Hono } from 'hono';

import type { Db } from '../../db/client';
import { oauthStates } from './oauth';
import type { KrogerDeps } from './service';
import { createKrogerService } from './service';

function page(message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>MealForge</title></head><body><p>${message}</p></body></html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function registerKrogerCallback(app: Hono, db: Db, deps: KrogerDeps): void {
  const service = createKrogerService(deps);

  app.get('/kroger/callback', async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const rejected = (message: string): Response => c.html(page(escapeHtml(message)), 400);
    // Diagnostics only: never log the code or the full state (prefix is enough
    // to correlate a hit with a issued link, not to replay it).
    const statePrefix = state === undefined ? 'absent' : state.slice(0, 6);

    if (code === undefined || code.length === 0 || state === undefined) {
      console.log(`[kroger-callback] incomplete: code=${code === undefined ? 'absent' : 'present'} state=${statePrefix}`);
      return rejected(
        'This link is incomplete: run link_kroger_account in MealForge to start again.',
      );
    }
    const consumed = oauthStates.consume(state);
    console.log(`[kroger-callback] state=${statePrefix} consumed=${consumed}`);
    if (!consumed) {
      return rejected(
        'This link expired or was already used: run link_kroger_account in MealForge to start again.',
      );
    }

    try {
      await service.completeLink(db, code);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`[kroger-callback] exchange failed: ${message}`);
      return rejected(`${message} — run link_kroger_account in MealForge to start again.`);
    }

    console.log('[kroger-callback] linked');
    return c.html(page('Kroger account linked — return to MealForge.'));
  });
}
