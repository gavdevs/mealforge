// synthetic — shaped from developer.kroger.com public reference, 2026-12-01
// Token endpoint response. expires_in comes from the response, never a constant
// in the code; refresh_token is rotated by every successful refresh.

import type { KrogerTokenResponse } from './types';

export const rotatedTokenResponse: KrogerTokenResponse = {
  access_token: 'synthetic-access-rotated',
  refresh_token: 'synthetic-refresh-rotated',
  expires_in: 172800,
  token_type: 'bearer',
  scope: 'cart.basic:write profile.compact',
};
