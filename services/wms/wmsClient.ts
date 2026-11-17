/**
 * Cliente HTTP del WMS para la PDA.
 *
 * Hoy el ERP **todavía no expone** estos endpoints (los va a construir):
 *   GET  /api/sync/terminals/:terminalId/receipts?status=&cursor=&limit=
 *   GET  /api/sync/terminals/:terminalId/locations?include_inactive=
 *   POST /api/sync/terminals/:terminalId/receipts/:id/confirm
 *
 * Por eso todo pasa por un interruptor (`isWmsBridgeEnabled`) y, si el endpoint
 * no existe, se lanza `WmsError('WMS_UNAVAILABLE')`: la UI muestra el mensaje
 * acordado en lugar de romperse.
 */

import {
  WmsError,
  toWmsErrorCode,
  type WmsLocation,
  type WmsReceipt,
} from './wmsContract';
import type { WmsConfirmPayload } from './wmsMapping';

export interface WmsClientContext {
  /** Base del sync del ERP, p. ej. `https://erp.local:3000` (sin `/api/sync`). */
  baseUrl: string;
  terminalId: string;
  token?: string | null;
  fetchImpl?: typeof fetch;
}

export interface WmsListResult<T> {
  items: T[];
  hasMore: boolean;
  nextCursor: string | null;
}

const BRIDGE_FLAG_KEY = 'ALFA_POS_WMS_BRIDGE';

/** Interruptor global del puente WMS (env o preferencia local para pruebas). */
export const isWmsBridgeEnabled = (): boolean => {
  try {
    const env = String((import.meta as any)?.env?.VITE_WMS_BRIDGE || '').trim().toLowerCase();
    if (env === '1' || env === 'true') return true;
    if (env === '0' || env === 'false') return false;
    return window.localStorage.getItem(BRIDGE_FLAG_KEY) === '1';
  } catch {
    return false;
  }
};

export const setWmsBridgeEnabled = (enabled: boolean): void => {
  try {
    window.localStorage.setItem(BRIDGE_FLAG_KEY, enabled ? '1' : '0');
  } catch {
    /* almacenamiento no disponible */
  }
};

const trimBase = (baseUrl: string): string => String(baseUrl || '').trim().replace(/\/+$/, '');

const buildHeaders = (context: WmsClientContext): Record<string, string> => ({
  'Content-Type': 'application/json',
  Accept: 'application/json',
  ...(context.token ? { Authorization: `Bearer ${context.token}` } : {}),
});

const extractArray = <T>(payload: unknown, keys: string[]): T[] => {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    for (const key of keys) {
      const value = record[key];
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
};

const extractCursor = (payload: unknown): { hasMore: boolean; nextCursor: string | null } => {
  if (!payload || typeof payload !== 'object') return { hasMore: false, nextCursor: null };
  const record = payload as Record<string, unknown>;
  const nextCursor = String(record.next_cursor || record.nextCursor || '').trim() || null;
  return {
    hasMore: record.has_more === true || Boolean(nextCursor),
    nextCursor,
  };
};

const parseErrorCode = (payload: unknown): string | null => {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  return String(record.code || record.error || '').trim() || null;
};

const request = async <T>(
  context: WmsClientContext,
  path: string,
  init?: RequestInit,
): Promise<T> => {
  const fetchImpl = context.fetchImpl || fetch;
  const url = `${trimBase(context.baseUrl)}${path}`;

  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, headers: { ...buildHeaders(context), ...(init?.headers || {}) } });
  } catch (error) {
    throw new WmsError('WMS_UNAVAILABLE', {
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  if (response.status === 404) {
    throw new WmsError('WMS_UNAVAILABLE', { status: 404, detail: url });
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const code = toWmsErrorCode(parseErrorCode(payload) || (response.status === 409 ? 'WMS_RECEIPT_LOCKED' : ''));
    const holder = (payload as { holder?: { deviceId?: string; userName?: string; since?: string } } | null)?.holder;
    throw new WmsError(code, {
      status: response.status,
      detail: parseErrorCode(payload) || undefined,
      holder: holder || null,
    });
  }

  return payload as T;
};

/** Recepciones abiertas del almacén de la terminal. */
export const listOpenWmsReceipts = async (
  context: WmsClientContext,
  params: { status?: string; cursor?: string; limit?: number } = {},
): Promise<WmsListResult<WmsReceipt>> => {
  const query = new URLSearchParams();
  if (params.status) query.set('status', params.status);
  if (params.cursor) query.set('cursor', params.cursor);
  query.set('limit', String(params.limit || 50));

  const payload = await request<unknown>(
    context,
    `/api/sync/terminals/${encodeURIComponent(context.terminalId)}/receipts?${query.toString()}`,
  );

  return {
    items: extractArray<WmsReceipt>(payload, ['receipts', 'items', 'data', 'elements']),
    ...extractCursor(payload),
  };
};

/** Catálogo de ubicaciones del almacén (incluye inactivas si se piden). */
export const listWmsLocations = async (
  context: WmsClientContext,
  params: { includeInactive?: boolean; cursor?: string; limit?: number } = {},
): Promise<WmsListResult<WmsLocation>> => {
  const query = new URLSearchParams();
  if (params.includeInactive) query.set('include_inactive', 'true');
  if (params.cursor) query.set('cursor', params.cursor);
  query.set('limit', String(params.limit || 200));

  const payload = await request<unknown>(
    context,
    `/api/sync/terminals/${encodeURIComponent(context.terminalId)}/locations?${query.toString()}`,
  );

  return {
    items: extractArray<WmsLocation>(payload, ['locations', 'items', 'data', 'elements']),
    ...extractCursor(payload),
  };
};

/**
 * Contexto del cliente a partir de lo que el POS ya guarda para el sync.
 * Devuelve `null` si no hay URL configurada (la PDA no está vinculada).
 */
export const resolveWmsClientContext = (terminalId: string): WmsClientContext | null => {
  try {
    const stripSync = (value: string | null): string =>
      String(value || '').trim().replace(/\/api\/sync\/?$/i, '').replace(/\/+$/, '');

    const baseUrl =
      stripSync(localStorage.getItem('CLIC_ERP_BASE_URL')) ||
      stripSync(localStorage.getItem('erp_base_url')) ||
      stripSync(localStorage.getItem('CLIC_ERP_SYNC_URL')) ||
      '';
    if (!baseUrl) return null;

    const token = localStorage.getItem('clic_erp_sync_token') || null;
    return { baseUrl, terminalId, token };
  } catch {
    return null;
  }
};

export interface WmsConfirmResponse {
  status: string;
  receipt_id: string;
  movements?: number;
  damaged_qty?: number;
  quarantine_movements?: number;
}

/**
 * Confirma la recepción. El payload lleva cantidades **incrementales** de la
 * sesión + `idempotency_key`, así un reintento no suma dos veces.
 */
export const confirmWmsReceipt = async (
  context: WmsClientContext,
  payload: WmsConfirmPayload,
): Promise<WmsConfirmResponse> => (
  request<WmsConfirmResponse>(
    context,
    `/api/sync/terminals/${encodeURIComponent(context.terminalId)}/receipts/${encodeURIComponent(payload.receipt_id)}/confirm`,
    { method: 'POST', body: JSON.stringify(payload) },
  )
);
