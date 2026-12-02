// Fakes the Kroger HTTP boundary — the one external dependency the feature has.
// Product and location bodies come from ./recorded; cart and user-token
// responses are synthetic because the stage-0 probe never recorded them
// (TODO: re-record once a linked-account run happens). Nothing here hits the
// network.

import { locationsPayload } from './locationsResponse';
import { productsPayload } from './productsResponse';

export interface FakeKrogerOptions {
  /** filter.term -> recorded response file name, e.g. 'products-milk.json' */
  products?: Record<string, string>;
  /** Raw override for every product search (malformed-payload specs). */
  productsRaw?: unknown;
  /** Raw override for one term only. */
  productsRawByTerm?: Record<string, unknown>;
  productStatus?: number;
  tokenStatus?: number;
  /** Status for authorization_code and refresh_token grants (400 = invalid_grant). */
  userTokenStatus?: number;
  /** Simulate a grant that came back without a refresh token. */
  userTokenWithoutRefresh?: boolean;
  unauthorized?: boolean;
  locationStatus?: number;
  /** Status for PUT /cart/add; a body of {errors:[{code,message}]} comes back. */
  cartStatus?: number;
  cartErrorCode?: string;
  cartErrorMessage?: string;
  /** Reject this many cart calls with 401 before accepting (forced-refresh specs). */
  cartUnauthorizedTimes?: number;
}

export interface RecordedRequest {
  url: URL;
  init: RequestInit | undefined;
}

export interface FakeKroger {
  fetch: typeof fetch;
  requests: RecordedRequest[];
  tokenRequests: () => RecordedRequest[];
  userTokenRequests: () => RecordedRequest[];
  productRequests: () => RecordedRequest[];
  cartRequests: () => RecordedRequest[];
  locationRequests: () => RecordedRequest[];
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The form fields a recorded request sent, for grant/exchange assertions. */
export function formOf(request: RecordedRequest | undefined): Record<string, string> {
  const body = typeof request?.init?.body === 'string' ? request.init.body : '';
  return Object.fromEntries(new URLSearchParams(body));
}

function grantOf(request: RecordedRequest): string {
  return formOf(request).grant_type ?? '';
}

export function fakeKrogerFetch(options: FakeKrogerOptions = {}): FakeKroger {
  const requests: RecordedRequest[] = [];
  let userTokenSerial = 0;
  let cartUnauthorizedRemaining = options.cartUnauthorizedTimes ?? 0;

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    requests.push({ url, init });

    if (url.pathname.endsWith('/connect/oauth2/token')) {
      const grant = grantOf(requests[requests.length - 1] as RecordedRequest);
      if (grant === 'authorization_code' || grant === 'refresh_token') {
        if (options.userTokenStatus !== undefined) return response({}, options.userTokenStatus);
        userTokenSerial += 1;
        const body: Record<string, unknown> = {
          access_token: `synthetic-user-access-${userTokenSerial}`,
          expires_in: 1800,
          token_type: 'bearer',
          scope: 'cart.basic:write product.compact offline',
        };
        if (options.userTokenWithoutRefresh !== true) {
          body.refresh_token = `synthetic-user-refresh-${userTokenSerial}`;
        }
        return response(body);
      }
      if (options.tokenStatus !== undefined) return response({}, options.tokenStatus);
      return response({
        access_token: 'synthetic-app-token',
        expires_in: 1800,
        token_type: 'bearer',
      });
    }

    if (url.pathname.endsWith('/cart/add')) {
      if (cartUnauthorizedRemaining > 0) {
        cartUnauthorizedRemaining -= 1;
        return response({}, 401);
      }
      if (options.cartStatus !== undefined) {
        return response(
          {
            errors: [
              {
                code: options.cartErrorCode ?? 'CART-400',
                message: options.cartErrorMessage ?? 'rejected',
              },
            ],
          },
          options.cartStatus,
        );
      }
      return new Response(null, { status: 204 });
    }

    const locationById = /\/locations\/([^/]+)$/.exec(url.pathname);
    if (locationById !== null) {
      const payload = locationsPayload() as { data: Array<{ locationId: string }> };
      const found = payload.data.find((entry) => entry.locationId === locationById[1]);
      if (options.locationStatus !== undefined) return response({}, options.locationStatus);
      // the live single-location endpoint wraps the location like the list one
      return found === undefined ? response({}, 404) : response({ data: [found] });
    }

    if (options.unauthorized === true) return response({}, 401);

    if (url.pathname.endsWith('/products')) {
      if (options.productStatus !== undefined) return response({}, options.productStatus);
      const term = url.searchParams.get('filter.term') ?? '';
      const rawOverride = options.productsRawByTerm?.[term];
      if (rawOverride !== undefined) return response(rawOverride);
      if (options.productsRaw !== undefined) return response(options.productsRaw);
      const file = options.products?.[term];
      return response(file === undefined ? { data: [] } : productsPayload(file));
    }

    if (url.pathname.endsWith('/locations')) return response(locationsPayload());

    return response({}, 404);
  };

  return {
    fetch: fetchImpl as typeof fetch,
    requests,
    tokenRequests: () =>
      requests.filter(
        (r) =>
          r.url.pathname.endsWith('/connect/oauth2/token') && grantOf(r) === 'client_credentials',
      ),
    userTokenRequests: () =>
      requests.filter((r) => {
        if (!r.url.pathname.endsWith('/connect/oauth2/token')) return false;
        const grant = grantOf(r);
        return grant === 'authorization_code' || grant === 'refresh_token';
      }),
    productRequests: () =>
      requests.filter(
        (r) => r.url.pathname.endsWith('/products') || r.url.pathname.endsWith('/locations'),
      ),
    cartRequests: () => requests.filter((r) => r.url.pathname.endsWith('/cart/add')),
    locationRequests: () =>
      requests.filter(
        (r) => r.url.pathname.endsWith('/locations') || /\/locations\/[^/]+$/.test(r.url.pathname),
      ),
  };
}
