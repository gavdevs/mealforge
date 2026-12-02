import { existsSync } from 'node:fs';

import { StreamableHTTPTransport } from '@hono/mcp';
import { serveStatic } from '@hono/node-server/serve-static';
import { trpcServer } from '@hono/trpc-server';
import { Hono } from 'hono';

import type { Db } from './db/client';
import { registerKrogerCallback } from './features/kroger/callback';
import type { KrogerDeps } from './features/kroger/service';
import { sweepMatchRetention } from './features/kroger/service';
import { createMcpServer } from './mcp/server';
import { errorHandler } from './middleware/errorHandler';
import { appRouter, type Context } from './trpc';

export function buildApp(
  db: Db,
  krogerEnv: Record<string, string | undefined> = process.env,
  krogerFetch: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args),
): Hono {
  const krogerDeps: KrogerDeps = { env: krogerEnv, fetch: krogerFetch, now: Date.now };
  const app = new Hono();

  app.onError(errorHandler);

  // §9: match/ledger rows older than seven days are gone on startup.
  sweepMatchRetention(db, krogerDeps.now());

  // OAuth redirect target (plain code + single-use state; no PKCE).
  registerKrogerCallback(app, db, krogerDeps);

  // MCP endpoint (streamable http, stateless): a fresh server + transport per
  // request so concurrent LibreChat calls can't interleave.
  app.all('/mcp', async (c) => {
    const transport = new StreamableHTTPTransport();
    await createMcpServer(db, krogerDeps).connect(transport);
    return transport.handleRequest(c);
  });

  // Mount tRPC
  app.use(
    '/trpc/*',
    trpcServer({
      router: appRouter,
      createContext: async ({ req }): Promise<Context> => ({ req, db }),
    }),
  );

  // Serve the built web app when it exists (production container; dev uses
  // the Vite server + proxy instead). Registered last so /mcp and /trpc win.
  const webDist = process.env.WEB_DIST ?? '../web/dist';
  if (existsSync(webDist)) {
    app.use('/*', serveStatic({ root: webDist }));
    app.get('*', serveStatic({ path: `${webDist}/index.html` }));
  }

  return app;
}
