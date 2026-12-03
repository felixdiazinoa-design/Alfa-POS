import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readTerminalCredentialsSync,
  recordRevokedDeviceId,
  saveTerminalCredentialsSync,
  type TerminalCredentials,
} from '../services/sync/TerminalCredentialStore';
import {
  isDeviceRevoked,
  isLoopbackErpBase,
  isStaleAuthorizationBlock,
  recoverTerminalAuthorization,
  resolveAuthorizationDisplayIdentity,
  resolveErpAuthorizationBase,
} from '../utils/terminalAuthorizationRecovery';
import { TERMINAL_AUTHORIZATION_BLOCK_STORAGE_KEY } from '../utils/terminalAuthorizationGuard';

const FC34 = 'ANDROID-FC3421ED5A779E8F';
const CDF = 'ANDROID-CDF5734AF53E9253';
const TERMINAL = '4b99735b-03e6-4b2d-a4ee-c0e6e61106cb';
const BLOCK = TERMINAL_AUTHORIZATION_BLOCK_STORAGE_KEY;

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  keys() { return Array.from(this.values.keys()); }
}

const makeStorage = (entries: Record<string, string> = {}) => {
  const storage = new MemoryStorage();
  Object.entries(entries).forEach(([key, value]) => storage.setItem(key, value));
  return storage;
};

const blockFor = (requestDeviceId: string, previousDeviceId?: string | null) => JSON.stringify({
  terminalId: TERMINAL,
  terminalLabel: 'POS-001',
  message: 'La caja POS-001 está activa en otro equipo.',
  requestDeviceId,
  previousDeviceId: previousDeviceId || null,
  authorizedDeviceId: FC34,
});

const bootstrapPayload = (deviceId: string) => ({
  device_authorized: true,
  authorized_device_id: deviceId,
  terminal: { id: TERMINAL, device_id: deviceId, name: 'POS-001' },
});

interface HarnessOptions {
  credentials: TerminalCredentials;
  storage: MemoryStorage;
  persistentDeviceId?: string;
  bootstrap?: (deviceId: string, terminalId: string) => Promise<any>;
  register?: (params: any) => Promise<any>;
  resolveErpBase?: () => { baseUrl: string | null; error: string | null };
}

const makeHarness = (options: HarnessOptions) => {
  let credentials: TerminalCredentials = { ...options.credentials };
  const calls = {
    bootstrap: [] as Array<{ deviceId: string; terminalId: string }>,
    register: [] as Array<Record<string, any>>,
  };

  const deps = {
    storage: options.storage,
    readCredentials: () => credentials,
    saveCredentials: (patch: Partial<TerminalCredentials>) => {
      credentials = { ...credentials, ...patch };
    },
    resolvePersistentDeviceId: async () => options.persistentDeviceId ?? CDF,
    resolveErpBase: options.resolveErpBase
      || (() => ({ baseUrl: 'https://alfa-rms.vercel.app/api/sync', error: null })),
    bootstrap: async (deviceId: string, terminalId: string) => {
      calls.bootstrap.push({ deviceId, terminalId });
      return options.bootstrap ? options.bootstrap(deviceId, terminalId) : bootstrapPayload(deviceId);
    },
    register: async (params: any) => {
      calls.register.push(params);
      if (options.register) return options.register(params);
      credentials = { ...credentials, deviceToken: 'device-token-fresh', syncToken: 'sync-token-fresh' };
      return { status: 'success' };
    },
    log: () => undefined,
  };

  return { deps, calls, getCredentials: () => credentials };
};

test('caso real: credenciales FC34 con bloqueo viejo CDF → check FC34, registra y limpia', async () => {
  const storage = makeStorage({
    [BLOCK]: blockFor(CDF, CDF),
    clic_sync_last_auth_error: 'DEVICE_SUPERSEDED',
    'clic_erp_sync_terminal_id': TERMINAL,
  });
  const harness = makeHarness({
    storage,
    persistentDeviceId: CDF,
    credentials: {
      deviceId: FC34,
      previousDeviceId: CDF,
      revokedDeviceIds: [CDF],
      authStatus: 'NEEDS_REAUTH',
      lastAuthError: 'DEVICE_SUPERSEDED',
    },
  });

  const result = await recoverTerminalAuthorization(harness.deps, { terminalId: TERMINAL });

  assert.equal(result.status, 'RECOVERED');
  assert.equal(result.deviceId, FC34);
  assert.deepEqual(harness.calls.bootstrap, [{ deviceId: FC34, terminalId: TERMINAL }]);
  assert.equal(harness.calls.register.length, 1);
  assert.equal(harness.calls.register[0].deviceId, FC34);
  assert.equal(storage.getItem(BLOCK), null);
  assert.equal(storage.getItem('clic_sync_last_auth_error'), null);
  assert.equal(storage.getItem('clic_sync_auth_status'), 'AUTHENTICATED');
  assert.equal(harness.getCredentials().authStatus, 'AUTHENTICATED');
  assert.equal(harness.getCredentials().lastAuthError, null);
  assert.equal(harness.getCredentials().deviceToken, 'device-token-fresh');
});

test('credenciales revocadas: si el ERP no autoriza, no registra ni limpia el bloqueo', async () => {
  const storage = makeStorage({ [BLOCK]: blockFor(CDF, CDF), clic_sync_last_auth_error: 'DEVICE_SUPERSEDED' });
  const harness = makeHarness({
    storage,
    persistentDeviceId: CDF,
    credentials: {
      deviceId: CDF,
      previousDeviceId: CDF,
      revokedDeviceIds: [CDF],
      authStatus: 'NEEDS_REAUTH',
      lastAuthError: 'DEVICE_SUPERSEDED',
    },
    bootstrap: async () => ({
      device_authorized: false,
      requires_reauth: true,
      authorization_status: 'DEVICE_SUPERSEDED',
      authorized_device_id: CDF,
    }),
  });

  const result = await recoverTerminalAuthorization(harness.deps, { terminalId: TERMINAL });

  assert.equal(result.status, 'STILL_BLOCKED');
  assert.equal(harness.calls.bootstrap.length, 1);
  assert.equal(harness.calls.bootstrap[0].deviceId, CDF);
  assert.equal(harness.calls.register.length, 0);
  assert.notEqual(storage.getItem(BLOCK), null);
  assert.equal(storage.getItem('clic_sync_last_auth_error'), 'DEVICE_SUPERSEDED');
});

test('device actual auto-revocado: si el ERP lo autoriza, recupera y limpia revokedDeviceIds', async () => {
  const storage = makeStorage({ [BLOCK]: blockFor(CDF, CDF), clic_sync_last_auth_error: 'DEVICE_SUPERSEDED' });
  const harness = makeHarness({
    storage,
    persistentDeviceId: CDF,
    credentials: {
      deviceId: CDF,
      previousDeviceId: CDF,
      revokedDeviceIds: [CDF],
      authStatus: 'NEEDS_REAUTH',
      lastAuthError: 'DEVICE_SUPERSEDED',
    },
  });

  const result = await recoverTerminalAuthorization(harness.deps, { terminalId: TERMINAL });

  assert.equal(result.status, 'RECOVERED');
  assert.equal(result.deviceId, CDF);
  assert.equal(storage.getItem(BLOCK), null);
  const credentials = harness.getCredentials();
  assert.deepEqual(credentials.revokedDeviceIds, []);
  assert.equal(credentials.previousDeviceId, null);
  assert.equal(credentials.authStatus, 'AUTHENTICATED');
});

test('sin credenciales no usa previousDeviceId ni el Master local', async () => {
  const storage = makeStorage({
    'CLIC_POS_DEVICE_ID': CDF,
    'pos_device_id': CDF,
    'clic_pairing_device_id': CDF,
    [BLOCK]: blockFor(CDF, CDF),
  });
  const harness = makeHarness({
    storage,
    persistentDeviceId: CDF,
    credentials: { previousDeviceId: CDF, revokedDeviceIds: [CDF] },
    resolveErpBase: () => ({ baseUrl: null, error: 'ERP_BASE_URL_LOOPBACK' }),
  });

  const result = await recoverTerminalAuthorization(harness.deps, { terminalId: TERMINAL, fallbackDeviceId: CDF });

  assert.equal(result.status, 'NO_IDENTITY');
  assert.equal(harness.calls.bootstrap.length, 0);
  assert.equal(harness.calls.register.length, 0);

  // Aun con device, una base loopback/Master no se usa para autorizar.
  const withDevice = makeHarness({
    storage,
    persistentDeviceId: FC34,
    credentials: { deviceId: FC34 },
    resolveErpBase: () => ({ baseUrl: null, error: 'ERP_BASE_URL_LOOPBACK' }),
  });
  const blocked = await recoverTerminalAuthorization(withDevice.deps, { terminalId: TERMINAL });
  assert.equal(blocked.status, 'ERP_UNAVAILABLE');
  assert.equal(withDevice.calls.bootstrap.length, 0);
});

test('registro falla después de autorizar: no limpia el bloqueo ni entra al POS', async () => {
  const storage = makeStorage({
    [BLOCK]: blockFor(CDF, CDF),
    clic_sync_last_auth_error: 'DEVICE_SUPERSEDED',
    'clic_erp_sync_terminal_id': TERMINAL,
  });
  const harness = makeHarness({
    storage,
    credentials: { deviceId: FC34, previousDeviceId: CDF, revokedDeviceIds: [CDF] },
    register: async () => {
      const error: any = new Error('El dispositivo está vinculado a otra identidad.');
      error.httpStatus = 409;
      error.code = 'DEVICE_LINKED_TO_OTHER_IDENTITY';
      throw error;
    },
  });

  const result = await recoverTerminalAuthorization(harness.deps, { terminalId: TERMINAL });

  assert.equal(result.status, 'REGISTER_FAILED');
  assert.equal(result.code, 'DEVICE_LINKED_TO_OTHER_IDENTITY');
  assert.notEqual(storage.getItem(BLOCK), null);
  assert.equal(storage.getItem('clic_sync_last_auth_error'), 'DEVICE_SUPERSEDED');
  assert.notEqual(harness.getCredentials().deviceToken, 'device-token-fresh');
});

test('el bloqueo se limpia una vez y no reaparece tras recargar', async () => {
  const storage = makeStorage({
    [BLOCK]: blockFor(CDF, CDF),
    clic_sync_last_auth_error: 'DEVICE_SUPERSEDED',
    'clic_erp_sync_terminal_id': TERMINAL,
  });
  const harness = makeHarness({
    storage,
    credentials: { deviceId: FC34, previousDeviceId: CDF, revokedDeviceIds: [CDF] },
  });

  await recoverTerminalAuthorization(harness.deps, { terminalId: TERMINAL });
  assert.equal(storage.getItem(BLOCK), null);

  // "Recarga": el mismo storage no tiene bloqueo; no hay nada que limpiar.
  assert.equal(storage.getItem(BLOCK), null);
  assert.equal(storage.getItem('clic_sync_last_auth_error'), null);
});

test('la UI nunca muestra el device revocado como actual', () => {
  const display = resolveAuthorizationDisplayIdentity(
    { requestDeviceId: CDF, previousDeviceId: CDF },
    {
      credentialsDeviceId: FC34,
      revokedDeviceIds: [CDF],
      previousDeviceId: CDF,
      persistentDeviceId: CDF,
    },
  );
  assert.equal(display.currentDeviceId, FC34);
  assert.equal(display.previousDeviceId, CDF);
  assert.equal(display.showPrevious, true);

  const clean = resolveAuthorizationDisplayIdentity(
    { requestDeviceId: FC34 },
    { credentialsDeviceId: FC34, revokedDeviceIds: [CDF], previousDeviceId: CDF },
  );
  assert.equal(clean.currentDeviceId, FC34);
  assert.equal(clean.showPrevious, false);
});

test('el bloqueo viejo se detecta como obsoleto y los revocados se excluyen', () => {
  const identity = { credentialsDeviceId: FC34, revokedDeviceIds: [CDF], previousDeviceId: CDF };
  assert.equal(isStaleAuthorizationBlock({ requestDeviceId: CDF }, identity), true);
  assert.equal(isStaleAuthorizationBlock({ requestDeviceId: FC34 }, identity), false);
  assert.equal(isDeviceRevoked(CDF, identity), true);
  assert.equal(isDeviceRevoked(FC34, identity), false);
});

test('la autorización Cloud Admin nunca usa una base loopback/Master', () => {
  const previous = (globalThis as any).localStorage;
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });

  try {
    storage.setItem('CLIC_ERP_BASE_URL', 'http://localhost:3001');
    assert.equal(isLoopbackErpBase('http://localhost:3001/api/sync'), true);
    const loopback = resolveErpAuthorizationBase();
    assert.equal(loopback.baseUrl, null);
    assert.equal(loopback.error, 'ERP_BASE_URL_LOOPBACK');

    storage.setItem('CLIC_ERP_BASE_URL', 'https://alfa-rms.vercel.app');
    const erp = resolveErpAuthorizationBase();
    assert.equal(erp.error, null);
    assert.equal(erp.baseUrl, 'https://alfa-rms.vercel.app/api/sync');
  } finally {
    if (previous === undefined) {
      delete (globalThis as any).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: previous });
    }
  }
});


test('recordRevokedDeviceId nunca auto-revoca el device actual de las credenciales', () => {
  const previous = (globalThis as any).localStorage;
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  try {
    storage.setItem('clic_terminal_credentials_v1', JSON.stringify({ deviceId: CDF, authStatus: 'AUTHENTICATED' }));
    const afterSelf = recordRevokedDeviceId(CDF, { previousDeviceId: CDF });
    assert.deepEqual(afterSelf.revokedDeviceIds || [], []);
    assert.equal(afterSelf.deviceId, CDF);

    const afterOther = recordRevokedDeviceId('ANDROID-OTRO00000000000', { previousDeviceId: CDF });
    assert.deepEqual(afterOther.revokedDeviceIds, ['ANDROID-OTRO00000000000']);
    assert.equal(readTerminalCredentialsSync().deviceId, CDF);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: previous });
  }
});
