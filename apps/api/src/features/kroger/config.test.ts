// Specs: docs/kroger-integration-spec.md §3a (configuration) and §12.11.
// Missing configuration must read as an instruction, not a stack trace.
import { describe, expect, it } from 'vitest';

interface KrogerConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface KrogerSettings {
  locationId: string;
  chain: string;
  storeName: string;
  modality: string;
}

interface ConfigApi {
  readKrogerConfig(env: Record<string, string | undefined>): KrogerConfig;
  requireStoreSettings(settings: KrogerSettings | null): KrogerSettings;
}

async function configApi(): Promise<ConfigApi> {
  return (await import('./config')) as unknown as ConfigApi;
}

function messageOf(thunk: () => unknown): string {
  try {
    thunk();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to throw');
}

describe('readKrogerConfig', () => {
  it('names the missing client id and tells the operator to set it', async () => {
    const { readKrogerConfig } = await configApi();
    const message = messageOf(() => readKrogerConfig({}));
    expect(message).toContain('KROGER_CLIENT_ID');
    expect(message).toContain('environment');
    expect(message).toContain('restart');
  });

  it('names the missing client secret', async () => {
    const { readKrogerConfig } = await configApi();
    const message = messageOf(() => readKrogerConfig({ KROGER_CLIENT_ID: 'synthetic-id' }));
    expect(message).toContain('KROGER_CLIENT_SECRET');
  });

  it('defaults the redirect uri to the app url plus the callback path', async () => {
    const { readKrogerConfig } = await configApi();
    const config = readKrogerConfig({
      KROGER_CLIENT_ID: 'synthetic-id',
      KROGER_CLIENT_SECRET: 'synthetic-secret',
      APP_URL: 'https://meals.example.test',
    });
    expect(config.redirectUri).toBe('https://meals.example.test/kroger/callback');
  });

  it('uses an explicit redirect uri when one is set', async () => {
    const { readKrogerConfig } = await configApi();
    const config = readKrogerConfig({
      KROGER_CLIENT_ID: 'synthetic-id',
      KROGER_CLIENT_SECRET: 'synthetic-secret',
      APP_URL: 'https://meals.example.test',
      KROGER_REDIRECT_URI: 'https://other.example.test/kroger/callback',
    });
    expect(config.redirectUri).toBe('https://other.example.test/kroger/callback');
  });
});

describe('requireStoreSettings', () => {
  it('tells the operator which tools to run when no store is set', async () => {
    const { requireStoreSettings } = await configApi();
    const message = messageOf(() => requireStoreSettings(null));
    expect(message).toContain('search_stores');
    expect(message).toContain('set_store');
  });

  it('reports the instruction without a stack trace', async () => {
    const { requireStoreSettings } = await configApi();
    const message = messageOf(() => requireStoreSettings(null));
    expect(message).not.toMatch(/\n\s+at /);
  });

  it('returns the saved store when one exists', async () => {
    const { requireStoreSettings } = await configApi();
    const saved: KrogerSettings = {
      locationId: '01400943',
      chain: 'SMITHS',
      storeName: "Smith's Marketplace",
      modality: 'PICKUP',
    };
    expect(requireStoreSettings(saved)).toEqual(saved);
  });
});
