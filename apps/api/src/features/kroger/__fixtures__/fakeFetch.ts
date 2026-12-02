// Fakes the Kroger HTTP boundary — the one external dependency the client has.
// Every response body comes from ./recorded; nothing here hits the network.

import { locationsPayload } from './locationsResponse';
import { productsPayload } from './productsResponse';

export interface FakeKrogerOptions {
  /** filter.term -> recorded response file name, e.g. 'products-milk.json' */
  products?: Record<string, string>;
  /** Raw override for every product search (malformed-payload specs). */
  productsRaw?: unknown;
  productStatus?: number;
  tokenStatus?: number;
  unauthorized?: boolean;
}

export interface RecordedRequest {
  url: URL;
  init: RequestInit | undefined;
}

export interface FakeKroger {
  fetch: typeof fetch;
  requests: RecordedRequest[];
  tokenRequests: () => RecordedRequest[];
  productRequests: () => RecordedRequest[];
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function fakeKrogerFetch(options: FakeKrogerOptions = {}): FakeKroger {
  const requests: RecordedRequest[] = [];

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    requests.push({ url, init });

    if (url.pathname.endsWith('/connect/oauth2/token')) {
      if (options.tokenStatus !== undefined) return response({}, options.tokenStatus);
      return response({
        access_token: 'synthetic-app-token',
        expires_in: 1800,
        token_type: 'bearer',
      });
    }

    if (options.unauthorized === true) return response({}, 401);

    if (url.pathname.endsWith('/products')) {
      if (options.productStatus !== undefined) return response({}, options.productStatus);
      if (options.productsRaw !== undefined) return response(options.productsRaw);
      const term = url.searchParams.get('filter.term') ?? '';
      const file = options.products?.[term];
      return response(file === undefined ? { data: [] } : productsPayload(file));
    }

    if (url.pathname.endsWith('/locations')) return response(locationsPayload());

    return response({}, 404);
  };

  return {
    fetch: fetchImpl as typeof fetch,
    requests,
    tokenRequests: () => requests.filter((r) => r.url.pathname.endsWith('/connect/oauth2/token')),
    productRequests: () =>
      requests.filter(
        (r) => r.url.pathname.endsWith('/products') || r.url.pathname.endsWith('/locations'),
      ),
  };
}
