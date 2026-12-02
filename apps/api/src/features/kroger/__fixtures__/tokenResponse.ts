// synthetic — shaped from the stage-0 probe (2026-12-02), not a recorded file:
// the token endpoint's response never went into ./recorded. expires_in is 1800
// for client credentials (the probe answer), never a constant in the code.

import type { KrogerTokenResponse } from '../types';

export const rotatedTokenResponse: KrogerTokenResponse = {
  access_token: 'synthetic-access-rotated',
  refresh_token: 'synthetic-refresh-rotated',
  expires_in: 1800,
  token_type: 'bearer',
  scope: '',
};
