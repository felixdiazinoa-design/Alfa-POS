import type { TerminalCredentials } from '../services/sync/TerminalCredentialStore';
import { DEVICE_PAIRING_SESSION_STORAGE_KEY } from './deviceRevocation';
import {
  TERMINAL_AUTHORIZATION_BLOCK_STORAGE_KEY,
  isDeviceExplicitlyAuthorizedByBootstrap,
  readPersistedTerminalAuthorizationBlock,
} from './terminalAuthorizationGuard';
import { resolveErpSyncApiBase } from './erpBaseUrl';

/**
 * Recuperación de autorización de terminal.
 *
 * Contexto del bug: el equipo físico (device actual) puede ser distinto del
 * device con el que quedó registrada la terminal. El bloqueo persistido
 * `DEVICE_SUPERSEDED` conserva el device que intentó entrar (a veces uno ya
 * revocado) y el reintento usaba el `deviceId` de React (el físico), así que
 * el ERP nunca veía el device autorizado (`FC34…`) y el bloqueo no se limpiaba.
 *
 * Reglas:
 * - El device autoritativo sale de las credenciales/persistencia, nunca del
 *   bloqueo ni de `previousDeviceId`.
 * - Nunca se envía un device revocado o anterior.
 * - Solo se limpia el bloqueo si el ERP autoriza y el registro devuelve
 *   credenciales frescas.
 */

export type AuthorizationRecoveryStatus =
  | 'RECOVERED'
  | 'STILL_BLOCKED'
  | 'NO_IDENTITY'
  | 'ERP_UNAVAILABLE'
  | 'REGISTER_FAILED';

export interface DeviceIdentityInput {
  credentialsDeviceId?: string | null;
  persistentDeviceId?: string | null;
  storageDeviceId?: string | null;
  pairingDeviceId?: string | null;
  fallbackDeviceId?: string | null;
  revokedDeviceIds?: string[] | null;
  previousDeviceId?: string | null;
}

export interface AuthorizationRecoveryDeps {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readCredentials: () => TerminalCredentials;
  saveCredentials: (patch: Partial<TerminalCredentials>) => void;
  resolvePersistentDeviceId: () => Promise<string>;
  resolveErpBase: () => { baseUrl: string | null; error: string | null };
  bootstrap: (deviceId: string, terminalId: string) => Promise<any>;
  register: (params: {
    deviceId: string;
    terminalId: string;
    localTerminalId?: string | null;
    terminalName?: string | null;
    companyId?: string | null;
    storeId?: string | null;
  }) => Promise<any>;
  log?: (event: string, data: Record<string, unknown>) => void;
}

export interface AuthorizationRecoveryOptions {
  terminalId?: string | null;
  fallbackDeviceId?: string | null;
}

export interface AuthorizationRecoveryResult {
  status: AuthorizationRecoveryStatus;
  deviceId: string;
  previousDeviceId: string | null;
  terminalId: string | null;
  authorizedDeviceId: string | null;
  httpStatus: number | null;
  code: string | null;
  error: string | null;
}

const normalizeDevice = (value: unknown): string => String(value || '').trim().toUpperCase();

const normalizeTerminal = (value: unknown): string => String(value || '').trim();

const normalizeList = (value: unknown): string[] => (
  Array.isArray(value) ? value.map(normalizeDevice).filter(Boolean) : []
);

const readErrorInfo = (error: unknown): { httpStatus: number | null; code: string | null; message: string } => {
  const record = (error && typeof error === 'object') ? error as Record<string, any> : {};
  const message = error instanceof Error ? error.message : String(error || '');
  const statusCandidate = Number(record.httpStatus || record.status || record.statusCode);
  const statusMatch = message.match(/\b(4\d{2}|5\d{2})\b/);
  const codeCandidate = String(record.code || record.errorCode || record.error_code || '').trim();
  return {
    httpStatus: Number.isFinite(statusCandidate) && statusCandidate > 0
      ? statusCandidate
      : (statusMatch ? Number(statusMatch[1]) : null),
    code: codeCandidate || null,
    message,
  };
};

export const isLoopbackErpBase = (baseUrl: string | null | undefined): boolean => {
  const raw = String(baseUrl || '').trim();
  if (!raw) return true;
  try {
    const hostname = new URL(raw).hostname.toLowerCase();
    return hostname === 'localhost'
      || hostname === '127.0.0.1'
      || hostname === '::1'
      || hostname === '[::1]'
      || hostname === '0.0.0.0'
      || hostname.endsWith('.localhost');
  } catch {
    return true;
  }
};

/**
 * Base para autorización Cloud Admin/ERP. Nunca el Master local: en Android el
 * Master (`localhost:3001`) responde 404 a `/api/sync/bootstrap/check`.
 */
export const resolveErpAuthorizationBase = (): { baseUrl: string | null; error: string | null } => {
  const baseUrl = resolveErpSyncApiBase();
  if (!baseUrl) return { baseUrl: null, error: 'ERP_BASE_URL_MISSING' };
  if (isLoopbackErpBase(baseUrl)) return { baseUrl: null, error: 'ERP_BASE_URL_LOOPBACK' };
  return { baseUrl, error: null };
};

export const isDeviceRevoked = (
  deviceId: string | null | undefined,
  input: Pick<DeviceIdentityInput, 'revokedDeviceIds' | 'previousDeviceId'>,
): boolean => {
  const normalized = normalizeDevice(deviceId);
  if (!normalized) return false;
  if (normalizeList(input.revokedDeviceIds).includes(normalized)) return true;
  return normalizeDevice(input.previousDeviceId) === normalized;
};

/**
 * Device autoritativo en el orden acordado:
 * credenciales → persistente → CLIC_POS_DEVICE_ID → pos_device_id → estado React.
 * Se salta cualquier candidato revocado/anterior.
 */
export const resolveAuthoritativeDeviceId = (input: DeviceIdentityInput): string => {
  // El device de las credenciales es EL device actual. Si una revocación vieja
  // lo dejó dentro de revokedDeviceIds/previousDeviceId, se intenta igual: el
  // ERP decide si sigue autorizado (bootstrap). Si no, el bloqueo se mantiene.
  const credentialsDevice = normalizeDevice(input.credentialsDeviceId);
  if (credentialsDevice) return credentialsDevice;

  const candidates = [
    input.persistentDeviceId,
    input.storageDeviceId,
    input.pairingDeviceId,
    input.fallbackDeviceId,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeDevice(candidate);
    if (normalized && !isDeviceRevoked(normalized, input)) return normalized;
  }
  return '';
};

/** ¿El bloqueo persistido apunta a un device revocado/anterior en vez del actual? */
export const isStaleAuthorizationBlock = (
  block: { requestDeviceId?: string | null } | null | undefined,
  input: DeviceIdentityInput,
): boolean => {
  if (!block?.requestDeviceId) return false;
  return isDeviceRevoked(block.requestDeviceId, input);
};

export interface AuthorizationDisplayIdentity {
  currentDeviceId: string;
  previousDeviceId: string | null;
  revokedDeviceId: string | null;
  showPrevious: boolean;
}

/**
 * Identidad para la pantalla: nunca muestra un device revocado/anterior como
 * "dispositivo actual".
 */
export const resolveAuthorizationDisplayIdentity = (
  block: { requestDeviceId?: string | null; previousDeviceId?: string | null } | null | undefined,
  input: DeviceIdentityInput & { currentDeviceId?: string | null },
): AuthorizationDisplayIdentity => {
  const current = normalizeDevice(
    input.currentDeviceId
    || (input.credentialsDeviceId && !isDeviceRevoked(input.credentialsDeviceId, input) ? input.credentialsDeviceId : '')
    || (input.persistentDeviceId && !isDeviceRevoked(input.persistentDeviceId, input) ? input.persistentDeviceId : '')
    || resolveAuthoritativeDeviceId(input),
  );
  const blockRequest = normalizeDevice(block?.requestDeviceId);
  const blockPrevious = normalizeDevice(block?.previousDeviceId);
  const requestIsStale = Boolean(blockRequest) && isDeviceRevoked(blockRequest, input);

  // El "anterior" se muestra solo si el bloqueo lo menciona: el
  // `previousDeviceId` de credenciales puede ser una revocación vieja y no
  // debe reaparecer en cada bloqueo.
  const previousDeviceId = blockPrevious
    || (requestIsStale ? blockRequest : '')
    || null;

  return {
    currentDeviceId: current,
    previousDeviceId,
    revokedDeviceId: previousDeviceId,
    showPrevious: Boolean(previousDeviceId && previousDeviceId !== current),
  };
};

const readBlock = (storage: AuthorizationRecoveryDeps['storage']) =>
  readPersistedTerminalAuthorizationBlock(storage);

const clearStaleAuthorizationArtifacts = (
  storage: AuthorizationRecoveryDeps['storage'],
  deviceId: string,
): void => {
  storage.removeItem(TERMINAL_AUTHORIZATION_BLOCK_STORAGE_KEY);
  storage.removeItem('clic_sync_last_auth_error');
  storage.removeItem('clic_sync_last_reauth_attempt_at');
  storage.setItem('clic_sync_auth_status', 'AUTHENTICATED');
  storage.setItem('CLIC_POS_DEVICE_ID', deviceId);
};

/**
 * Ejecuta bootstrap + register con el device actual y limpia el bloqueo solo
 * cuando el ERP autoriza y el registro entrega credenciales frescas.
 */
export const recoverTerminalAuthorization = async (
  deps: AuthorizationRecoveryDeps,
  options: AuthorizationRecoveryOptions = {},
): Promise<AuthorizationRecoveryResult> => {
  const log = deps.log || (() => undefined);
  const base = deps.resolveErpBase();
  const credentials = deps.readCredentials();
  const storage = deps.storage;
  const block = readBlock(storage);

  const persistentDeviceId = await deps.resolvePersistentDeviceId().catch(() => '');
  const identity: DeviceIdentityInput = {
    credentialsDeviceId: credentials.deviceId,
    persistentDeviceId,
    storageDeviceId: storage.getItem('CLIC_POS_DEVICE_ID'),
    pairingDeviceId: storage.getItem(DEVICE_PAIRING_SESSION_STORAGE_KEY),
    fallbackDeviceId: options.fallbackDeviceId,
    revokedDeviceIds: normalizeList(credentials.revokedDeviceIds),
    previousDeviceId: credentials.previousDeviceId,
  };
  const deviceId = resolveAuthoritativeDeviceId(identity);
  const terminalId = normalizeTerminal(
    options.terminalId
    || block?.terminalId
    || storage.getItem('clic_erp_sync_terminal_id'),
  );

  const baseResult = (status: AuthorizationRecoveryStatus, extra: Partial<AuthorizationRecoveryResult> = {}): AuthorizationRecoveryResult => ({
    status,
    deviceId,
    previousDeviceId: normalizeDevice(credentials.previousDeviceId) || null,
    terminalId: terminalId || null,
    authorizedDeviceId: null,
    httpStatus: null,
    code: null,
    error: null,
    ...extra,
  });

  log('terminal_auth_recovery_started', {
    endpoint: base.baseUrl ? `${base.baseUrl}/bootstrap/check` : null,
    baseUrl: base.baseUrl,
    baseError: base.error,
    deviceId,
    terminalId: terminalId || null,
    hasBlock: Boolean(block),
    revokedDeviceIds: identity.revokedDeviceIds,
  });

  if (!deviceId) {
    log('terminal_auth_recovery_no_identity', {
      credentialsDeviceId: normalizeDevice(credentials.deviceId) || null,
      revokedDeviceIds: identity.revokedDeviceIds,
      previousDeviceId: identity.previousDeviceId,
    });
    return baseResult('NO_IDENTITY', { code: 'DEVICE_IDENTITY_UNAVAILABLE', error: 'No hay un device actual válido para autorizar.' });
  }
  if (!base.baseUrl) {
    return baseResult('ERP_UNAVAILABLE', { code: base.error || 'ERP_BASE_URL_MISSING', error: 'La base del ERP no está configurada o apunta al Master local.' });
  }
  if (!terminalId) {
    return baseResult('NO_IDENTITY', { code: 'TERMINAL_ID_MISSING', error: 'No hay terminal vinculada para autorizar.' });
  }

  let bootstrap: any;
  try {
    bootstrap = await deps.bootstrap(deviceId, terminalId);
  } catch (error) {
    const info = readErrorInfo(error);
    log('terminal_auth_recovery_check_failed', {
      endpoint: `${base.baseUrl}/bootstrap/check`,
      deviceId,
      httpStatus: info.httpStatus,
      code: info.code,
      message: info.message.slice(0, 200),
    });
    return baseResult('STILL_BLOCKED', {
      httpStatus: info.httpStatus,
      code: info.code,
      error: info.message,
      authorizedDeviceId: normalizeDevice(
        (error as any)?.payload?.authorized_device_id
        || (error as any)?.payload?.authorizedDeviceId,
      ) || null,
    });
  }

  if (!isDeviceExplicitlyAuthorizedByBootstrap(bootstrap, deviceId)) {
    const payload = bootstrap && typeof bootstrap === 'object' ? bootstrap as Record<string, any> : {};
    log('terminal_auth_recovery_not_authorized', {
      endpoint: `${base.baseUrl}/bootstrap/check`,
      deviceId,
      httpStatus: 200,
      code: payload.code || payload.authorization_status || 'DEVICE_NOT_AUTHORIZED',
    });
    return baseResult('STILL_BLOCKED', {
      httpStatus: 200,
      code: 'DEVICE_NOT_AUTHORIZED',
      error: 'El ERP no autoriza este dispositivo para la terminal.',
      authorizedDeviceId: normalizeDevice(
        payload.authorized_device_id
        || payload.authorizedDeviceId
        || payload.current_device_id,
      ) || null,
    });
  }

  try {
    await deps.register({
      deviceId,
      terminalId,
      localTerminalId: storage.getItem('clic_erp_sync_local_terminal_id'),
      terminalName: storage.getItem('clic_erp_sync_terminal_name'),
      companyId: storage.getItem('clic_erp_sync_company_id'),
      storeId: storage.getItem('clic_erp_sync_store_id'),
    });
  } catch (error) {
    const info = readErrorInfo(error);
    log('terminal_auth_recovery_register_failed', {
      endpoint: `${base.baseUrl}/terminals/register`,
      deviceId,
      httpStatus: info.httpStatus,
      code: info.code,
      message: info.message.slice(0, 200),
    });
    return baseResult('REGISTER_FAILED', {
      httpStatus: info.httpStatus,
      code: info.code,
      error: info.message,
    });
  }

  const refreshed = deps.readCredentials();
  if (!refreshed.deviceToken && !refreshed.syncToken) {
    log('terminal_auth_recovery_register_without_credentials', {
      endpoint: `${base.baseUrl}/terminals/register`,
      deviceId,
      httpStatus: 200,
      code: 'NO_FRESH_CREDENTIALS',
    });
    return baseResult('REGISTER_FAILED', {
      httpStatus: 200,
      code: 'NO_FRESH_CREDENTIALS',
      error: 'El registro no devolvió credenciales nuevas.',
    });
  }

  clearStaleAuthorizationArtifacts(storage, deviceId);
  // Si el device autorizado estaba auto-revocado por un bloqueo viejo, se
  // limpia: las credenciales ya no pueden seguir apuntando a él como anterior.
  const revokedAfterRecovery = normalizeList(credentials.revokedDeviceIds)
    .filter((value) => normalizeDevice(value) !== deviceId);
  const previousAfterRecovery = normalizeDevice(credentials.previousDeviceId) === deviceId
    ? null
    : normalizeDevice(credentials.previousDeviceId) || null;
  deps.saveCredentials({
    deviceId,
    authStatus: 'AUTHENTICATED',
    lastAuthError: null,
    lastReauthAttemptAt: null,
    previousDeviceId: previousAfterRecovery,
    revokedDeviceIds: revokedAfterRecovery,
  });

  log('terminal_auth_recovery_completed', {
    endpoint: `${base.baseUrl}/terminals/register`,
    deviceId,
    terminalId,
    httpStatus: 200,
    code: 'AUTHENTICATED',
  });

  return baseResult('RECOVERED', {
    httpStatus: 200,
    code: 'AUTHENTICATED',
    authorizedDeviceId: deviceId,
  });
};
