// Fixtures are the stage-0 probe recordings in ./recorded (2026-12-02):
// GET /v1/locations?filter.zipCode.near=84414&filter.radiusInMiles=20.

import { readFileSync } from 'node:fs';

import { parseLocation } from '../client';
import type { KrogerLocation } from '../types';

export const SMITHS_LOCATION_ID = '70600279';

interface RecordedLocationsFile {
  data: unknown[];
}

function loadRecorded(): RecordedLocationsFile {
  const text = readFileSync(new URL('./recorded/locations.json', import.meta.url), 'utf8');
  return JSON.parse(text) as RecordedLocationsFile;
}

/** The raw JSON the API answered, for faking the HTTP boundary. */
export function locationsPayload(): unknown {
  return loadRecorded();
}

export const smithsLocations: KrogerLocation[] = loadRecorded().data.map((location) =>
  parseLocation(location),
);
