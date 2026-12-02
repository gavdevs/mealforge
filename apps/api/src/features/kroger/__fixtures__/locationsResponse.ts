// synthetic — shaped from developer.kroger.com public reference, 2026-12-01
// GET /v1/locations?filter.zipCode.near=&filter.chain=SMITHS

import type { KrogerLocationsResponse } from './types';

export const SMITHS_LOCATION_ID = '01400943';

export const smithsLocationsResponse: KrogerLocationsResponse = {
  data: [
    {
      locationId: SMITHS_LOCATION_ID,
      chain: 'SMITHS',
      name: "Smith's Marketplace",
      address: {
        addressLine1: '555 Synthetic Ave',
        city: 'Salt Lake City',
        state: 'UT',
        zipCode: '84111',
      },
    },
  ],
};
