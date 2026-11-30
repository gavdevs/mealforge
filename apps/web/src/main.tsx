import { QueryClientProvider } from '@tanstack/react-query';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import React from 'react';
import ReactDOM from 'react-dom/client';
import {
  createAppQueryClient,
  restoreQueryCache,
  startQueryCachePersistence,
} from './lib/queryCache';
import { createTRPCClient, trpc } from './lib/trpc';
import { routeTree } from './routeTree.gen';

import './index.css';

const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const queryClient = createAppQueryClient();
const trpcClient = createTRPCClient();

function App(): React.ReactElement {
  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </trpc.Provider>
  );
}

async function bootstrap(): Promise<void> {
  try {
    await restoreQueryCache(queryClient);
  } catch {
    // Render against the network; persistence is best effort.
  }
  startQueryCachePersistence(queryClient);

  const rootElement = document.getElementById('root');
  if (!rootElement) throw new Error('missing #root element');
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void bootstrap();
