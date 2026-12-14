import { Preferences } from '@capacitor/preferences';
import type { BusinessConfig } from '../../types';
import { separateTerminalIdentity } from './terminalIdentity';

export interface TerminalCredentials {
    terminalId?: string | null;
    erpTerminalId?: string | null;
    terminalCode?: string | null;
    stationNumber?: string | null;
    terminalName?: string | null;
    deviceId?: string | null;
    tenantId?: string | null;
    erpTenantId?: string | null;
    cloudAdminTenantId?: string | null;
    companyId?: string | null;
    storeId?: string | null;
    deviceToken?: string | null;
    deviceTokenSource?: string | null;
    deviceTokenUpdatedAt?: string | null;
    deviceTokenExpiresAt?: string | null;
    syncToken?: string | null;
    syncTokenExpiresAt?: string | null;
    syncTokenUpdatedAt?: string | null;
    authStatus?: string | null;
    lastAuthError?: string | null;
    lastReauthAttemptAt?: string | null;
    /** Device anterior que disparó una revocación; solo auditoría/UI. */
    previousDeviceId?: string | null;
    /** Devices que el ERP marcó como revocados/sustituidos en este equipo. */
    revokedDeviceIds?: string[] | null;
    masterIp?: string | null;
    masterUrl?: string | null;
    setupMode?: string | null;
    syncMode?: string | null;
    configSnapshot?: BusinessConfig | null;
    identityMigrationRequired?: boolean | null;
}

const CREDENTIALS_KEY = 'clic_terminal_credentials_v1';

const getStorage = (): Storage | null => {
    try {
        if (typeof localStorage === 'undefined') return null;
        return localStorage;
    } catch {
        return null;
    }
};

const cleanToken = (value?: string | null): string | null => {
    const normalized = String(value || '').replace(/[\r\n\t]/g, '').trim();
    if (!normalized) return null;
    if (['undefined', 'null', 'nan', '[object object]'].includes(normalized.toLowerCase())) return null;
    return normalized;
};

const cleanString = (value?: string | null): string | null => {
    const normalized = String(value || '').trim();
    if (!normalized) return null;
    if (['undefined', 'null', 'nan', '[object object]'].includes(normalized.toLowerCase())) return null;
    return normalized;
};

const readJson = (value: string | null): TerminalCredentials => {
    if (!value) return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
};

const readConfigSnapshot = (storage: Storage): BusinessConfig | null => {
    const raw = storage.getItem('initial_terminal_config');
    if (!raw) return null;
    const parsed = readJson(raw) as BusinessConfig;
    return Array.isArray(parsed?.terminals) && parsed.terminals.length > 0 ? parsed : null;
};

const withoutConfigSnapshot = (credentials: TerminalCredentials): TerminalCredentials => {
    const { configSnapshot: _configSnapshot, ...identityCredentials } = credentials;
    return identityCredentials;
};

const compactCredentials = (credentials: TerminalCredentials): TerminalCredentials => {
    const compacted: TerminalCredentials = {};
    Object.entries(credentials).forEach(([key, value]) => {
        if (value !== undefined && value !== null && String(value).trim() !== '') {
            (compacted as Record<string, unknown>)[key] = value;
        }
    });
    return compacted;
};

const buildFromLegacyKeys = (storage: Storage): TerminalCredentials => compactCredentials({
    terminalId: cleanString(storage.getItem('clic_erp_sync_terminal_id') || storage.getItem('erp_terminal_id')),
    erpTerminalId: cleanString(storage.getItem('clic_erp_sync_terminal_id') || storage.getItem('erp_terminal_id')),
    terminalCode: cleanString(storage.getItem('clic_erp_sync_terminal_code') || storage.getItem('CLIC_POS_TERMINAL_ID') || storage.getItem('active_terminal_id')),
    stationNumber: cleanString(storage.getItem('clic_erp_sync_station_number') || storage.getItem('clic_erp_sync_terminal_code')),
    terminalName: cleanString(storage.getItem('clic_erp_sync_terminal_name')),
    deviceId: cleanString(storage.getItem('CLIC_POS_DEVICE_ID') || storage.getItem('pos_device_id') || storage.getItem('clic_pos_device_id')),
    tenantId: cleanString(storage.getItem('clic_erp_sync_tenant_id') || storage.getItem('active_tenant_id') || storage.getItem('clic_tenant_id')),
    erpTenantId: cleanString(storage.getItem('clic_erp_sync_tenant_id') || storage.getItem('active_tenant_id')),
    cloudAdminTenantId: cleanString(storage.getItem('cloud_admin_tenant_id') || storage.getItem('clic_cloud_admin_tenant_id') || storage.getItem('clic_tenant_id')),
    companyId: cleanString(storage.getItem('clic_erp_sync_company_id')),
    storeId: cleanString(storage.getItem('clic_erp_sync_store_id') || storage.getItem('active_store_id') || storage.getItem('clic_store_id')),
    deviceToken: cleanToken(storage.getItem('CLIC_POS_DEVICE_TOKEN') || storage.getItem('POS_DEVICE_TOKEN') || storage.getItem('pos_device_token') || storage.getItem('clic_erp_device_token') || storage.getItem('terminalToken') || storage.getItem('activationToken')),
    deviceTokenSource: cleanString(storage.getItem('CLIC_POS_DEVICE_TOKEN_SOURCE')),
    deviceTokenUpdatedAt: cleanString(storage.getItem('CLIC_POS_DEVICE_TOKEN_UPDATED_AT')),
    deviceTokenExpiresAt: cleanString(storage.getItem('CLIC_POS_DEVICE_TOKEN_EXPIRES_AT')),
    syncToken: cleanToken(storage.getItem('clic_erp_sync_token') || storage.getItem('clic_erp_sync_auth_token') || storage.getItem('CLIC_ERP_SYNC_TOKEN') || storage.getItem('syncAuthToken') || storage.getItem('sync_auth_token') || storage.getItem('erp_sync_token')),
    syncTokenExpiresAt: cleanString(storage.getItem('clic_erp_sync_token_expires_at')),
    syncTokenUpdatedAt: cleanString(storage.getItem('clic_erp_sync_token_updated_at')),
    authStatus: cleanString(storage.getItem('clic_sync_auth_status')),
    lastAuthError: cleanString(storage.getItem('clic_sync_last_auth_error')),
    lastReauthAttemptAt: cleanString(storage.getItem('clic_sync_last_reauth_attempt_at')),
    masterIp: cleanString(storage.getItem('pos_master_ip')),
    masterUrl: cleanString(storage.getItem('CLIC_POS_MASTER_URL')),
    setupMode: cleanString(storage.getItem('clic_pos_terminal_setup_mode')),
    syncMode: cleanString(storage.getItem('clic_sync_mode')),
});

export const normalizeTerminalCredentialsIdentity = (
    credentials: TerminalCredentials,
): TerminalCredentials => {
    const separated = separateTerminalIdentity(credentials);
    return {
        ...credentials,
        terminalId: separated.terminalId,
        erpTerminalId: separated.erpTerminalId,
        terminalCode: separated.terminalCode,
        stationNumber: separated.stationNumber,
        terminalName: separated.terminalName,
        deviceId: separated.deviceId,
        identityMigrationRequired: separated.requiresPairing,
        ...(separated.migratedLegacyIdentity ? { authStatus: 'PAIRING_REQUIRED' } : {}),
    };
};

const mergeCredentials = (...entries: TerminalCredentials[]): TerminalCredentials => {
    const merged: TerminalCredentials = {};
    for (const entry of entries) {
        Object.entries(entry || {}).forEach(([key, value]) => {
            if (value === null || (value !== undefined && String(value).trim() !== '')) {
                (merged as Record<string, unknown>)[key] = value;
            }
        });
    }
    return merged;
};

const writeLegacyMirrors = (credentials: TerminalCredentials): void => {
    const storage = getStorage();
    if (!storage) return;
    try {
        const canonicalTerminalId = separateTerminalIdentity(credentials).erpTerminalId;
        if (canonicalTerminalId) {
            storage.setItem('clic_erp_sync_terminal_id', canonicalTerminalId);
            storage.setItem('erp_terminal_id', canonicalTerminalId);
        } else {
            storage.removeItem('clic_erp_sync_terminal_id');
            storage.removeItem('erp_terminal_id');
        }
        if (credentials.terminalCode) {
            storage.setItem('clic_erp_sync_terminal_code', credentials.terminalCode);
        }
        if (credentials.stationNumber) {
            storage.setItem('clic_erp_sync_station_number', credentials.stationNumber);
        }
        if (credentials.terminalName) {
            storage.setItem('clic_erp_sync_terminal_name', credentials.terminalName);
        }
        if (credentials.deviceId) {
            storage.setItem('CLIC_POS_DEVICE_ID', credentials.deviceId);
        }
        if (credentials.tenantId || credentials.erpTenantId) {
            const tenantId = credentials.erpTenantId || credentials.tenantId || '';
            storage.setItem('clic_erp_sync_tenant_id', tenantId);
        }
        if (credentials.cloudAdminTenantId) {
            storage.setItem('cloud_admin_tenant_id', credentials.cloudAdminTenantId);
            storage.setItem('clic_cloud_admin_tenant_id', credentials.cloudAdminTenantId);
        }
        if (credentials.companyId) {
            storage.setItem('clic_erp_sync_company_id', credentials.companyId);
        }
        if (credentials.storeId) {
            storage.setItem('clic_erp_sync_store_id', credentials.storeId);
        }
        if (credentials.deviceToken) {
            storage.setItem('CLIC_POS_DEVICE_TOKEN', credentials.deviceToken);
            storage.setItem('CLIC_POS_DEVICE_TOKEN_SOURCE', credentials.deviceTokenSource || 'TERMINAL_CREDENTIAL_STORE');
            storage.setItem('CLIC_POS_DEVICE_TOKEN_UPDATED_AT', credentials.deviceTokenUpdatedAt || new Date().toISOString());
            if (credentials.deviceTokenExpiresAt) {
                storage.setItem('CLIC_POS_DEVICE_TOKEN_EXPIRES_AT', credentials.deviceTokenExpiresAt);
            }
        }
        if (credentials.syncToken) {
            storage.setItem('clic_erp_sync_token', credentials.syncToken);
            storage.setItem('clic_erp_sync_token_updated_at', credentials.syncTokenUpdatedAt || new Date().toISOString());
            if (credentials.syncTokenExpiresAt) {
                storage.setItem('clic_erp_sync_token_expires_at', credentials.syncTokenExpiresAt);
            }
        }
        if (credentials.authStatus) {
            storage.setItem('clic_sync_auth_status', credentials.authStatus);
        }
        if (credentials.lastAuthError) {
            storage.setItem('clic_sync_last_auth_error', credentials.lastAuthError);
        }
        if (credentials.lastReauthAttemptAt) {
            storage.setItem('clic_sync_last_reauth_attempt_at', credentials.lastReauthAttemptAt);
        }
        if (credentials.masterIp) {
            storage.setItem('pos_master_ip', credentials.masterIp);
        }
        if (credentials.masterUrl) {
            storage.setItem('CLIC_POS_MASTER_URL', credentials.masterUrl);
        }
        if (credentials.setupMode) {
            storage.setItem('clic_pos_terminal_setup_mode', credentials.setupMode);
        }
        if (credentials.syncMode) {
            storage.setItem('clic_sync_mode', credentials.syncMode);
        }
        if (credentials.configSnapshot && typeof credentials.configSnapshot === 'object') {
            storage.setItem('initial_terminal_config', JSON.stringify(credentials.configSnapshot));
        }
    } catch {
        // Credential mirrors are best-effort; the canonical payload is also persisted below.
    }
};

export const readTerminalCredentialsSync = (): TerminalCredentials => {
    const storage = getStorage();
    if (!storage) return {};
    const stored = readJson(storage.getItem(CREDENTIALS_KEY));
    const storedIdentity = withoutConfigSnapshot(stored);
    const merged = mergeCredentials(storedIdentity, buildFromLegacyKeys(storage));
    const normalized = normalizeTerminalCredentialsIdentity(merged);
    if (
        stored.configSnapshot
        || normalized.identityMigrationRequired
        || JSON.stringify(normalized) !== JSON.stringify(merged)
    ) {
        try {
            if (stored.configSnapshot && !storage.getItem('initial_terminal_config')) {
                storage.setItem('initial_terminal_config', JSON.stringify(stored.configSnapshot));
            }
            storage.setItem(CREDENTIALS_KEY, JSON.stringify(withoutConfigSnapshot(normalized)));
            writeLegacyMirrors(normalized);
        } catch {
            // Identity migration is retried on the next boot without touching transactional stores.
        }
    }
    return normalized;
};

/**
 * Canonical terminal sync credential. All ERP sync callers must use this
 * persisted pairing/binding value instead of trusting request payload fields.
 */
export const resolvePersistedTerminalSyncToken = (): string | null =>
    cleanToken(readTerminalCredentialsSync().syncToken || null);

export const buildTerminalSyncAuthHeaders = (): Record<string, string> => {
    const syncToken = resolvePersistedTerminalSyncToken();
    return syncToken ? { 'X-Sync-Token': syncToken } : {};
};

export const readTerminalCredentials = async (): Promise<TerminalCredentials> => {
    const storage = getStorage();
    const local = readTerminalCredentialsSync();
    const localConfigSnapshot = storage ? readConfigSnapshot(storage) : null;
    try {
        const result = await Preferences.get({ key: CREDENTIALS_KEY });
        const fromPreferences = readJson(result?.value || null);
        return normalizeTerminalCredentialsIdentity(mergeCredentials(
            localConfigSnapshot ? { configSnapshot: localConfigSnapshot } : {},
            fromPreferences,
            local,
        ));
    } catch {
        return normalizeTerminalCredentialsIdentity(mergeCredentials(
            localConfigSnapshot ? { configSnapshot: localConfigSnapshot } : {},
            local,
        ));
    }
};

export const saveTerminalCredentials = async (patch: TerminalCredentials): Promise<TerminalCredentials> => {
    const storage = getStorage();
    const current = readTerminalCredentialsSync();
    let nativeCurrent: TerminalCredentials = {};
    try {
        const result = await Preferences.get({ key: CREDENTIALS_KEY });
        nativeCurrent = readJson(result?.value || null);
    } catch {
        // Native Preferences is optional in some builds.
    }
    const next = normalizeTerminalCredentialsIdentity(mergeCredentials(nativeCurrent, current, patch));
    writeLegacyMirrors(next);

    try {
        storage?.setItem(CREDENTIALS_KEY, JSON.stringify(withoutConfigSnapshot(next)));
    } catch {
        // A storage quota error must not erase the terminal binding.
    }

    try {
        await Preferences.set({ key: CREDENTIALS_KEY, value: JSON.stringify(next) });
    } catch {
        // Native Preferences is optional in some builds.
    }

    return next;
};

export const saveTerminalCredentialsSync = (patch: TerminalCredentials): TerminalCredentials => {
    const storage = getStorage();
    const current = readTerminalCredentialsSync();
    const next = normalizeTerminalCredentialsIdentity(mergeCredentials(current, patch));
    writeLegacyMirrors(next);
    try {
        storage?.setItem(CREDENTIALS_KEY, JSON.stringify(withoutConfigSnapshot(next)));
    } catch {
        // A storage quota error must not erase the terminal binding.
    }
    void saveTerminalCredentials(patch);
    return next;
};

/**
 * Registra un device revocado/sustituido para no volver a enviarlo al ERP.
 * El device actual (si es distinto) se conserva como identidad operativa.
 */
export const recordRevokedDeviceId = (
    deviceId: string,
    options?: { previousDeviceId?: string | null },
): TerminalCredentials => {
    const normalized = cleanString(deviceId)?.toUpperCase();
    if (!normalized) return readTerminalCredentialsSync();
    const current = readTerminalCredentialsSync();
    // El device actual no se auto-revoca: si el ERP lo reautoriza, la
    // recuperación debe poder usarlo. Una revocación real se refleja en el ERP.
    const currentDeviceId = cleanString(current.deviceId)?.toUpperCase();
    if (currentDeviceId && normalized === currentDeviceId) return current;
    const revoked = new Set(
        (Array.isArray(current.revokedDeviceIds) ? current.revokedDeviceIds : [])
            .map((value) => String(value || '').trim().toUpperCase())
            .filter(Boolean),
    );
    revoked.add(normalized);
    const previousDeviceId = cleanString(options?.previousDeviceId)?.toUpperCase()
        || cleanString(current.previousDeviceId)?.toUpperCase()
        || null;
    return saveTerminalCredentialsSync({
        revokedDeviceIds: Array.from(revoked).slice(-10),
        previousDeviceId,
    });
};

export const clearStoredSyncToken = (): void => {
    const storage = getStorage();
    if (!storage) return;
    const current = readTerminalCredentialsSync();
    const next = { ...current, syncToken: null, syncTokenExpiresAt: null, syncTokenUpdatedAt: null };
    try {
        storage.setItem(CREDENTIALS_KEY, JSON.stringify(next));
        storage.removeItem('clic_erp_sync_token');
        storage.removeItem('clic_erp_sync_token_expires_at');
        storage.removeItem('clic_erp_sync_token_updated_at');
    } catch {
        // Non-critical cleanup.
    }
    void saveTerminalCredentials(next);
};
