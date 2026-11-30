// @vitest-environment jsdom
// RED evidence: ./queryCache is the intended production persistence module and
// does not exist in this session. This suite fails at import until it is
// implemented; no test-only storage shim stands in for it.
import 'fake-indexeddb/auto';

import type { QueryClient } from '@tanstack/react-query';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearQueryCache,
  createAppQueryClient,
  getQueryCacheStorage,
  QUERY_CACHE_KEY,
  QUERY_CACHE_MAX_BYTES,
  QUERY_CACHE_MAX_QUERIES,
  restoreQueryCache,
  saveQueryCache,
  startQueryCachePersistence,
} from './queryCache';

declare global {
  // React's act() environment flag for non-testing-library renderers.
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PLAN_KEY = ['plans', 'active'] as const;
const GROCERY_KEY = ['grocery', 'itemsForPlan', { planId: 42 }] as const;

interface Plan {
  planId: number;
  displayName: string;
}

interface GroceryItem {
  id: number;
  name: string;
  checked: boolean;
}

function mount(
  client: QueryClient,
  probe: React.ReactElement,
): { text: () => string; unmount: () => Promise<void> } {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(<QueryClientProvider client={client}>{probe}</QueryClientProvider>);
  });
  return {
    text: () => container.textContent ?? '',
    unmount: async () => {
      await act(async () => {
        root.unmount();
        container.remove();
      });
    },
  };
}

async function waitFor(assertion: () => void | Promise<void>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw lastError;
}

async function restoreFreshClient(): Promise<QueryClient> {
  const client = createAppQueryClient();
  await restoreQueryCache(client);
  return client;
}

function PlanProbe({ queryFn }: { queryFn: () => Promise<Plan> }): React.ReactElement {
  const { data, isLoading } = useQuery({ queryKey: PLAN_KEY, queryFn, retry: false });
  return <p>{isLoading ? 'Loading…' : (data?.displayName ?? 'No plan')}</p>;
}

function GroceryProbe({ queryFn }: { queryFn: () => Promise<GroceryItem[]> }): React.ReactElement {
  const { data, isLoading } = useQuery({ queryKey: GROCERY_KEY, queryFn, retry: false });
  if (isLoading) return <p>Loading…</p>;
  return (
    <ul>
      {(data ?? []).map((item) => (
        <li key={item.id}>
          {item.name}: {item.checked ? 'checked' : 'open'}
        </li>
      ))}
    </ul>
  );
}

describe('persisted query cache', () => {
  beforeEach(async () => {
    await clearQueryCache();
  });

  afterEach(async () => {
    await clearQueryCache();
  });

  it('renders persisted data on reload before the fresh fetch resolves', async () => {
    const source = createAppQueryClient();
    source.setQueryData(PLAN_KEY, { planId: 1, displayName: 'Cached plan' } satisfies Plan);
    await saveQueryCache(source);

    const client = await restoreFreshClient();
    expect(client.getQueryData(PLAN_KEY)).toEqual({ planId: 1, displayName: 'Cached plan' });

    const pendingPlan = Promise.withResolvers<Plan>();

    const view = mount(client, <PlanProbe queryFn={() => pendingPlan.promise} />);
    try {
      expect(view.text()).toContain('Cached plan');
      expect(view.text()).not.toContain('Loading');
      expect(client.isFetching({ queryKey: PLAN_KEY })).toBe(1);

      await act(async () => {
        pendingPlan.resolve({ planId: 1, displayName: 'Fresh plan' });
        await Promise.resolve();
      });
      await waitFor(() => expect(view.text()).toContain('Fresh plan'));
    } finally {
      await view.unmount();
    }
  });

  it('keeps cached data visible while a slow refetch is still running', async () => {
    const source = createAppQueryClient();
    source.setQueryData(PLAN_KEY, { planId: 1, displayName: 'Cached plan' } satisfies Plan);
    await saveQueryCache(source);

    const client = await restoreFreshClient();
    const pendingPlan = Promise.withResolvers<Plan>();

    const view = mount(client, <PlanProbe queryFn={() => pendingPlan.promise} />);
    try {
      expect(view.text()).toContain('Cached plan');
      expect(view.text()).not.toContain('Loading');
      expect(client.isFetching({ queryKey: PLAN_KEY })).toBe(1);

      await act(async () => {
        pendingPlan.resolve({ planId: 1, displayName: 'Fresh plan' });
        await Promise.resolve();
      });
      await waitFor(() => expect(view.text()).toContain('Fresh plan'));
    } finally {
      await view.unmount();
    }
  });

  it('keeps cached data visible when the refetch fails', async () => {
    const source = createAppQueryClient();
    source.setQueryData(PLAN_KEY, { planId: 1, displayName: 'Cached plan' } satisfies Plan);
    await saveQueryCache(source);

    const client = await restoreFreshClient();
    const view = mount(
      client,
      <PlanProbe queryFn={() => Promise.reject(new Error('server unavailable'))} />,
    );
    try {
      expect(view.text()).toContain('Cached plan');
      await waitFor(() => expect(client.getQueryState(PLAN_KEY)?.status).toBe('error'));
      expect(view.text()).toContain('Cached plan');
      expect(view.text()).not.toContain('Loading');
    } finally {
      await view.unmount();
    }
  });

  it('persists a successful refetch that updated the rendered data', async () => {
    const source = createAppQueryClient();
    source.setQueryData(PLAN_KEY, { planId: 1, displayName: 'Cached plan' } satisfies Plan);
    await saveQueryCache(source);

    const client = await restoreFreshClient();
    const stop = startQueryCachePersistence(client, { throttleTime: 0 });
    const view = mount(
      client,
      <PlanProbe queryFn={() => Promise.resolve({ planId: 1, displayName: 'Fresh plan' })} />,
    );
    try {
      await waitFor(() => expect(view.text()).toContain('Fresh plan'));
      await waitFor(async () => {
        const restored = await restoreFreshClient();
        expect(restored.getQueryData(PLAN_KEY)).toEqual({ planId: 1, displayName: 'Fresh plan' });
      });
    } finally {
      stop();
      await view.unmount();
    }
  });

  it('persists optimistic updates and invalidated refetches after hydration', async () => {
    const source = createAppQueryClient();
    source.setQueryData(GROCERY_KEY, [
      { id: 11, name: 'milk', checked: false },
      { id: 12, name: 'oats', checked: false },
    ] satisfies GroceryItem[]);
    await saveQueryCache(source);

    const client = await restoreFreshClient();
    const stop = startQueryCachePersistence(client, { throttleTime: 0 });

    let serverItems: GroceryItem[] = [
      { id: 11, name: 'milk', checked: false },
      { id: 12, name: 'oats', checked: false },
    ];
    const view = mount(client, <GroceryProbe queryFn={() => Promise.resolve(serverItems)} />);
    try {
      await waitFor(() => expect(view.text()).toContain('milk: open'));

      await act(async () => {
        client.setQueryData<GroceryItem[]>(GROCERY_KEY, (current) =>
          (current ?? []).map((item) => (item.id === 11 ? { ...item, checked: true } : item)),
        );
        await Promise.resolve();
      });
      await waitFor(() => expect(view.text()).toContain('milk: checked'));
      await waitFor(async () => {
        const restored = await restoreFreshClient();
        expect(restored.getQueryData<GroceryItem[]>(GROCERY_KEY)?.[0]?.checked).toBe(true);
      });

      serverItems = [
        { id: 11, name: 'milk', checked: true },
        { id: 12, name: 'oats', checked: true },
      ];
      await act(async () => {
        await client.invalidateQueries({ queryKey: GROCERY_KEY });
      });
      await waitFor(() => expect(view.text()).toContain('oats: checked'));
      await waitFor(async () => {
        const restored = await restoreFreshClient();
        expect(restored.getQueryData<GroceryItem[]>(GROCERY_KEY)?.[1]?.checked).toBe(true);
      });
    } finally {
      stop();
      await view.unmount();
    }
  });

  it('ignores corrupt and oversized persisted entries without crashing', async () => {
    const storage = getQueryCacheStorage();

    await storage.setItem(QUERY_CACHE_KEY, '{not-json');
    const corrupt = createAppQueryClient();
    await expect(restoreQueryCache(corrupt)).resolves.toBe(false);
    expect(corrupt.getQueryCache().getAll()).toHaveLength(0);

    await storage.setItem(QUERY_CACHE_KEY, '{"clientState":42}');
    const incompatible = createAppQueryClient();
    await expect(restoreQueryCache(incompatible)).resolves.toBe(false);
    expect(incompatible.getQueryCache().getAll()).toHaveLength(0);

    await storage.setItem(QUERY_CACHE_KEY, 'x'.repeat(QUERY_CACHE_MAX_BYTES + 1));
    const oversized = createAppQueryClient();
    await expect(restoreQueryCache(oversized)).resolves.toBe(false);
    expect(oversized.getQueryCache().getAll()).toHaveLength(0);

    const source = createAppQueryClient();
    source.setQueryData(PLAN_KEY, { planId: 1, displayName: 'Recovered plan' } satisfies Plan);
    await saveQueryCache(source);
    const recovered = await restoreFreshClient();
    expect(recovered.getQueryData(PLAN_KEY)).toEqual({ planId: 1, displayName: 'Recovered plan' });
  });

  it('bounds persisted storage and keeps the newest queries', async () => {
    const client = createAppQueryClient();
    for (let index = 1; index <= 100; index += 1) {
      client.setQueryData(['bounded', index], { index, name: `query ${index}` });
    }
    await saveQueryCache(client);

    const raw = await getQueryCacheStorage().getItem(QUERY_CACHE_KEY);
    expect(raw).not.toBeNull();
    expect(raw?.length ?? 0).toBeLessThanOrEqual(QUERY_CACHE_MAX_BYTES);

    const restored = await restoreFreshClient();
    const queries = restored.getQueryCache().getAll();
    expect(queries.length).toBeLessThanOrEqual(QUERY_CACHE_MAX_QUERIES);
    expect(restored.getQueryData(['bounded', 100])).toEqual({ index: 100, name: 'query 100' });
  });
});
