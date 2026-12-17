import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveSyncTarget } from '../services/sync/SyncProfile';

const createMemoryStorage = (initial: Record<string, string> = {}) => {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    get length() {
      return map.size;
    },
  };
};

if (!(globalThis as any).localStorage) {
  (globalThis as any).localStorage = createMemoryStorage();
}

import { DEFAULT_TERMINAL_CONFIG } from '../constants';
import {
  getEffectiveFiscalComplianceConfig,
  resolveTerminalFiscalMode,
} from '../utils/fiscal/fiscalHelpers';
import { applyTerminalConfigSnapshot } from '../utils/terminalConfigSnapshot';

const terminalId = '4b99735b-03e6-4b2d-a4ee-c0e6e61106cb';

const buildNoneBusinessConfig = () => ({
  fiscalCompliance: {
    mode: 'NONE',
    defaultProvider: 'NONE',
    allowLegacyFallback: false,
    providers: [],
  },
  terminals: [{
    id: terminalId,
    name: 'Caja 01',
    config: {
      ...structuredClone(DEFAULT_TERMINAL_CONFIG),
      erpTerminalId: terminalId,
      fiscal: {
        ...structuredClone(DEFAULT_TERMINAL_CONFIG.fiscal),
        enabled: false,
        mode: 'NONE',
        providerId: 'NONE',
      },
    },
  }],
} as any);

test('refreshErpFiscalSession returns false silently without critical diagnostic when no sync target is configured', async () => {
  const storage = createMemoryStorage({
    clic_sync_profile: JSON.stringify({
      contractedProduct: 'POS_ONLY',
      posRuntime: 'MASTER',
      cloudChannel: 'NONE',
      dataMaster: 'POS',
      cloudSyncEnabled: false,
      customerErpAccess: false,
      erpUiEnabled: false,
    }),
  });
  const prevStorage = (globalThis as any).localStorage;
  const prevWindow = (globalThis as any).window;
  const dispatchedEvents: string[] = [];

  (globalThis as any).localStorage = storage;
  (globalThis as any).window = {
    location: { origin: 'http://localhost:5173', protocol: 'http:', hostname: 'localhost' },
    localStorage: storage,
    dispatchEvent: (event: any) => {
      dispatchedEvents.push(String(event?.type || ''));
      return true;
    },
  };

  try {
    const { apiSyncAdapter } = await import('../services/sync/ApiSyncAdapter');
    const refreshed = await apiSyncAdapter.refreshErpFiscalSession();

    assert.equal(refreshed, false);
    assert.equal(storage.getItem('clic_last_sync_error_diagnostic'), null);
    assert.ok(!dispatchedEvents.includes('syncErrorDiagnosticUpdated'));
  } finally {
    (globalThis as any).localStorage = prevStorage;
    (globalThis as any).window = prevWindow;
  }
});

test('refreshErpFiscalSession authenticates via ERP target even when PUSH_OPERATIONS is blocked (ERP_NOT_READY_FOR_SALES)', async () => {
  const storage = createMemoryStorage({
    clic_sync_profile: JSON.stringify({
      contractedProduct: 'POS_ERP',
      posRuntime: 'MASTER',
      cloudChannel: 'ERP_ACTIVE',
      dataMaster: 'ERP',
      cloudSyncEnabled: true,
      customerErpAccess: true,
      erpUiEnabled: true,
      contractSource: 'SQLITE_SYNC_PROFILE',
      erpReadyForSales: false,
      readyForErpActivation: false,
      erpBaseUrl: 'https://alfa-rms.vercel.app',
      erpTerminalId: terminalId,
      erpTenantId: '76427806-3a64-450e-a875-12568eb486ba',
    }),
    CLIC_POS_DEVICE_ID: 'ANDROID-FC3421ED5A779E8F',
    CLIC_POS_DEVICE_TOKEN: 'dev-token-123',
    clic_erp_sync_terminal_id: terminalId,
    active_tenant_id: '76427806-3a64-450e-a875-12568eb486ba',
  });
  const prevStorage = (globalThis as any).localStorage;
  const prevWindow = (globalThis as any).window;
  const prevNavigator = (globalThis as any).navigator;
  const prevFetch = globalThis.fetch;
  const requestedUrls: string[] = [];

  (globalThis as any).localStorage = storage;
  (globalThis as any).window = {
    location: { origin: 'http://localhost:5173', protocol: 'http:', hostname: 'localhost' },
    localStorage: storage,
    dispatchEvent: () => true,
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true },
    configurable: true,
  });
  globalThis.fetch = (async (url: string | URL | Request) => {
    requestedUrls.push(String(url));
    return new Response(
      JSON.stringify({
        token: 'fresh-sync-token-abc',
        sync_token: 'fresh-sync-token-abc',
        terminal_id: terminalId,
        tenant_id: '76427806-3a64-450e-a875-12568eb486ba',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const { apiSyncAdapter } = await import('../services/sync/ApiSyncAdapter');
    const refreshed = await apiSyncAdapter.refreshErpFiscalSession();

    assert.equal(refreshed, true);
    assert.ok(requestedUrls.some((url) => url.includes('https://alfa-rms.vercel.app/api/sync/auth')));
    assert.equal(storage.getItem('clic_last_sync_error_diagnostic'), null);
  } finally {
    (globalThis as any).localStorage = prevStorage;
    (globalThis as any).window = prevWindow;
    Object.defineProperty(globalThis, 'navigator', {
      value: prevNavigator,
      configurable: true,
    });
    globalThis.fetch = prevFetch;
  }
});

test('applyTerminalConfigSnapshot upgrades cached NONE to incoming ECF even with noFiscal:false and stale cached fields', () => {
  const cachedSnapshot = {
    terminal_id: terminalId,
    fiscalMode: 'NONE',
    fiscal_mode: 'NONE',
    noFiscal: true,
    requiresFiscalReceipt: false,
    resolved: {
      documents: {
        fiscalMode: 'NONE',
        noFiscal: true,
      },
      fiscal: {
        mode: 'NONE',
        enabled: false,
        providerId: 'NONE',
      },
    },
  } as any;

  const incomingSnapshot = {
    terminal_id: terminalId,
    terminal_name: 'Caja 01',
    resolved: {
      terminalFiscalConfig: {
        mode: 'ECF',
        fiscalMode: 'ECF',
        providerId: 'NUNEZ',
        environment: 1,
        credentialKey: '131000001',
        noFiscal: false,
        canIssueFiscalDocuments: true,
        requiresFiscalReceipt: true,
      },
      documents: {
        fiscal_ranges: [{
          id: 'range-e32',
          ncf_type: 'E32',
          prefix: 'E32',
          start_number: 1,
          end_number: 1000,
          next_number: 1,
          active: true,
          expires_at: '2027-12-31',
        }],
      },
    },
  } as any;

  const applied = applyTerminalConfigSnapshot(buildNoneBusinessConfig(), {
    terminalId,
    cachedSnapshot,
    incomingSnapshot,
  });

  const terminalConfig = applied.config.terminals.find((t) => t.id === terminalId)!.config;
  const effective = getEffectiveFiscalComplianceConfig(applied.config, terminalConfig);

  assert.equal(applied.config.fiscalCompliance?.mode, 'ECF');
  assert.equal(applied.config.fiscalCompliance?.defaultProvider, 'NUNEZ');
  assert.equal(terminalConfig.fiscal.mode, 'ECF');
  assert.equal(terminalConfig.fiscal.enabled, true);
  assert.equal(terminalConfig.fiscal.providerId, 'NUNEZ');
  assert.equal(resolveTerminalFiscalMode(terminalConfig), 'ECF');
  assert.equal(effective.mode, 'ECF');
  assert.equal(effective.defaultProvider, 'NUNEZ');
});

test('resolveFiscalModeFromSnapshot does not treat noFiscal:false as NONE and infers ECF from E31/E32 ranges', () => {
  const incomingSnapshot = {
    terminal_id: terminalId,
    resolved: {
      fiscal: {
        noFiscal: false,
        no_fiscal: false,
        enabled: true,
      },
      documents: {
        fiscal_ranges: [{
          id: 'range-e31',
          ncf_type: 'E31',
          prefix: 'E31',
          start_number: 1,
          end_number: 500,
          next_number: 1,
          active: true,
          expires_at: '2027-12-31',
        }],
      },
    },
  } as any;

  const applied = applyTerminalConfigSnapshot(buildNoneBusinessConfig(), {
    terminalId,
    incomingSnapshot,
  });

  const terminalConfig = applied.config.terminals.find((t) => t.id === terminalId)!.config;
  assert.equal(applied.config.fiscalCompliance?.mode, 'ECF');
  assert.equal(terminalConfig.fiscal.mode, 'ECF');
  assert.equal(terminalConfig.fiscal.fiscalRanges?.length, 1);
});

test('getEffectiveFiscalComplianceConfig preserves ECF mode even when terminal fiscal.enabled is false or providerId is NONE', () => {
  const terminalConfig = {
    ...structuredClone(DEFAULT_TERMINAL_CONFIG),
    fiscal: {
      ...structuredClone(DEFAULT_TERMINAL_CONFIG.fiscal),
      enabled: false,
      mode: 'ECF',
      providerId: 'NONE',
    },
  } as any;

  const effective = getEffectiveFiscalComplianceConfig(buildNoneBusinessConfig(), terminalConfig);
  assert.equal(resolveTerminalFiscalMode(terminalConfig), 'ECF');
  assert.equal(effective.mode, 'ECF');
});

test('resolveSyncTarget enables canPushOperations for BOUND POS_ERP terminal with LEGACY_LOCAL_STORAGE profile', () => {
  const storage = createMemoryStorage({
    clic_terminal_binding_status: 'BOUND',
    clic_sync_profile: JSON.stringify({
      contractedProduct: 'POS_ERP',
      posRuntime: 'MASTER',
      cloudChannel: 'ERP_ACTIVE',
      dataMaster: 'ERP',
      cloudSyncEnabled: true,
      customerErpAccess: true,
      erpUiEnabled: true,
      contractSource: 'LEGACY_LOCAL_STORAGE',
      erpReadyForSales: false,
      readyForErpActivation: false,
      erpBaseUrl: 'https://alfa-rms.vercel.app',
      erpTerminalId: terminalId,
      erpTenantId: '76427806-3a64-450e-a875-12568eb486ba',
    }),
  });
  const prevStorage = (globalThis as any).localStorage;
  (globalThis as any).localStorage = storage;
  try {
    const target = resolveSyncTarget();
    assert.equal(target.kind, 'ERP_ACTIVE');
    assert.equal(target.canPushOperations, true);
    assert.equal(target.reason, undefined);
  } finally {
    (globalThis as any).localStorage = prevStorage;
  }
});
