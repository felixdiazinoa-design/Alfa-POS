/**
 * Contrato del WMS del ERP (lectura + confirmación de recepciones).
 *
 * El ERP confirmó el modelo (2026-11-17):
 * - `erp_wms_receipts` (cabecera) + `erp_wms_receipt_items` (líneas).
 * - Estados: DRAFT → ARRIVED → RECEIVING → COMPLETED (y CANCELLED).
 * - El put-away va embebido: cada línea lleva `location_id` y la RPC de
 *   confirmación genera los movimientos con control de capacidad y cuarentena.
 * - "Tramo" no es una entidad: es la ubicación física (`erp_warehouse_locations`).
 * - No hay presentaciones/empaques: solo `conversionFactor` y EAN-13.
 * - La recepción NACE en el ERP; la PDA solo la trabaja y confirma.
 *
 * Este archivo es solo tipos y constantes: no toca red ni estado de React.
 */

export type WmsReceiptStatus = 'DRAFT' | 'ARRIVED' | 'RECEIVING' | 'COMPLETED' | 'CANCELLED';

/** Estados en los que la PDA puede abrir y trabajar el documento. */
export const WMS_RECEIPT_WORKABLE_STATUSES: WmsReceiptStatus[] = ['ARRIVED', 'RECEIVING'];

/** DRAFT no se trabaja en la PDA: el ERP todavía no lo publicó como llegada. */
export const WMS_RECEIPT_VISIBLE_STATUSES: WmsReceiptStatus[] = ['ARRIVED', 'RECEIVING'];

export type WmsLocationType = 'STORAGE' | 'PICKING' | 'QUARANTINE' | 'STAGING' | 'DOCK';

/** El ERP los devuelve en inglés (confirmado); se traducen solo para la UI. */
export const WMS_LOCATION_TYPE_LABELS: Record<WmsLocationType, string> = {
  STORAGE: 'Almacenamiento',
  PICKING: 'Picking',
  QUARANTINE: 'Mermas / cuarentena',
  STAGING: 'Tránsito',
  DOCK: 'Muelle',
};

/** Ubicaciones donde tiene sentido dejar mercancía sin ubicar definitivamente. */
export const WMS_TRANSIT_LOCATION_TYPES: WmsLocationType[] = ['STAGING', 'DOCK'];

export interface WmsLocation {
  id: string;
  tenant_id: string;
  company_id?: string | null;
  /** `locales.id` — el mismo id que el POS ya recibe en la colección `warehouses`. */
  local_id: string;
  /** `erp_warehouses.id`: solo trazabilidad, NO se usa para stock ni alcance. */
  warehouse_id?: string | null;
  code: string;
  zone?: string | null;
  aisle?: string | null;
  module?: string | null;
  level?: string | null;
  position?: string | null;
  location_type: WmsLocationType;
  capacity_units?: number | null;
  capacity_volume?: number | null;
  allowed_item_types?: string[] | null;
  is_active: boolean;
  metadata?: Record<string, unknown> | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface WmsReceiptItem {
  id: string;
  /** `items.id` del ERP. En el POS se resuelve por `Product.external_code`. */
  item_id: string;
  variant_sku?: string | null;
  purchase_order_item_id?: string | null;
  line_no?: number | null;
  expected_qty: number;
  /** Acumulado de recepciones previas (no de esta sesión). */
  received_qty: number;
  damaged_qty: number;
  /** Put-away: obligatorio solo si la terminal lo exige. */
  location_id?: string | null;
  lot_code?: string | null;
  serial_code?: string | null;
  expires_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface WmsReceipt {
  id: string;
  tenant_id: string;
  company_id: string;
  /** `locales.id` del almacén que recibe. */
  local_id: string;
  warehouse_id?: string | null;
  /** `REC-YYYYMMDD-HHMMSS`, generado por el web del ERP. */
  code: string;
  supplier_id?: string | null;
  supplier_name?: string | null;
  purchase_order_ref?: string | null;
  purchase_order_id?: string | null;
  purchase_order_code?: string | null;
  /** Ubicación de mermas/cuarentena resuelta por el ERP para esta sucursal. */
  quarantine_location_id?: string | null;
  status: WmsReceiptStatus;
  expected_at?: string | null;
  received_at?: string | null;
  completed_at?: string | null;
  notes?: string | null;
  metadata?: Record<string, unknown> | null;
  items: WmsReceiptItem[];
}

/* ------------------------------------------------------------------------- */
/* Errores                                                                    */
/* ------------------------------------------------------------------------- */

export type WmsErrorCode =
  | 'WMS_UNAVAILABLE'
  | 'WMS_RECEIPT_NOT_FOUND'
  | 'WMS_RECEIPT_LOCKED'
  | 'WMS_RECEIPT_ALREADY_COMPLETED'
  | 'WMS_RECEIPT_CANCELLED'
  | 'WMS_LOCATION_NOT_FOUND'
  | 'WMS_LOCATION_CAPACITY_EXCEEDED'
  | 'WMS_MERMAS_LOCATION_MISSING'
  | 'WMS_CONFIRM_REJECTED';

/** Mensajes listos para mostrar en la PDA (sin jerga técnica). */
export const WMS_ERROR_MESSAGES: Record<WmsErrorCode, string> = {
  WMS_UNAVAILABLE:
    'El ERP todavía no publica las recepciones para la PDA. Pide que activen el puente de sincronización.',
  WMS_RECEIPT_NOT_FOUND:
    'No hay recepción creada para este documento. La crea el ERP: pídesela a oficina.',
  WMS_RECEIPT_LOCKED:
    'Otra PDA tiene esta recepción abierta. Espera a que la libere o toma el control con un motivo.',
  WMS_RECEIPT_ALREADY_COMPLETED:
    'Esta recepción ya fue confirmada. No se puede volver a recibir.',
  WMS_RECEIPT_CANCELLED: 'Esta recepción fue cancelada en el ERP.',
  WMS_LOCATION_NOT_FOUND: 'La ubicación ya no existe o está inactiva en el ERP.',
  WMS_LOCATION_CAPACITY_EXCEEDED: 'La ubicación no tiene capacidad para esa cantidad.',
  WMS_MERMAS_LOCATION_MISSING:
    'Hay unidades dañadas y la sucursal no tiene almacén de mermas configurado. Se debe crear en el ERP.',
  WMS_CONFIRM_REJECTED: 'El ERP rechazó la confirmación de la recepción.',
};

/** Mapa a HTTP para el puente sync (lo implementa el ERP). */
export const WMS_ERROR_HTTP_STATUS: Record<WmsErrorCode, number> = {
  WMS_UNAVAILABLE: 503,
  WMS_RECEIPT_NOT_FOUND: 404,
  WMS_RECEIPT_LOCKED: 409,
  WMS_RECEIPT_ALREADY_COMPLETED: 409,
  WMS_RECEIPT_CANCELLED: 409,
  WMS_LOCATION_NOT_FOUND: 422,
  WMS_LOCATION_CAPACITY_EXCEEDED: 422,
  WMS_MERMAS_LOCATION_MISSING: 422,
  WMS_CONFIRM_REJECTED: 400,
};

export class WmsError extends Error {
  readonly code: WmsErrorCode;
  readonly status?: number;
  readonly detail?: string;
  readonly holder?: { deviceId?: string; userName?: string; since?: string } | null;

  constructor(
    code: WmsErrorCode,
    options: {
      message?: string;
      status?: number;
      detail?: string;
      holder?: { deviceId?: string; userName?: string; since?: string } | null;
    } = {},
  ) {
    super(options.message || WMS_ERROR_MESSAGES[code] || code);
    this.name = 'WmsError';
    this.code = code;
    this.status = options.status;
    this.detail = options.detail;
    this.holder = options.holder || null;
  }
}

export const isWmsError = (value: unknown): value is WmsError => value instanceof WmsError;

/** Traduce un código del ERP a nuestro enum; desconocido → rechazo genérico. */
export const toWmsErrorCode = (rawCode: unknown): WmsErrorCode => {
  const code = String(rawCode || '').trim().toUpperCase();
  if (code in WMS_ERROR_MESSAGES) return code as WmsErrorCode;
  if (code.startsWith('WMS_QUARANTINE')) return 'WMS_MERMAS_LOCATION_MISSING';
  if (code.startsWith('WMS_')) return 'WMS_CONFIRM_REJECTED';
  return 'WMS_CONFIRM_REJECTED';
};

export const describeWmsError = (error: unknown): { code: WmsErrorCode; message: string } => {
  if (isWmsError(error)) {
    return { code: error.code, message: error.message || WMS_ERROR_MESSAGES[error.code] };
  }
  const raw = error as { code?: unknown; message?: unknown } | null;
  const code = toWmsErrorCode(raw?.code);
  return {
    code,
    message: WMS_ERROR_MESSAGES[code] || String(raw?.message || 'Error de recepción.'),
  };
};

/* ------------------------------------------------------------------------- */
/* Configuración de recepción por terminal                                    */
/* ------------------------------------------------------------------------- */

export interface WmsReceptionConfig {
  /**
   * Si está encendido, no se puede confirmar sin ubicación por línea.
   * Por defecto APAGADO: "el que recibe no sabe dónde la van a ubicar".
   */
  requireLocation: boolean;
  /** A dónde cae lo que no se ubica (muelle / staging). */
  defaultLocationId: string | null;
  /** Ubicación de mermas de la sucursal/empresa (la resuelve el ERP). */
  mermasLocationId: string | null;
}

export const DEFAULT_WMS_RECEPTION_CONFIG: WmsReceptionConfig = {
  requireLocation: false,
  defaultLocationId: null,
  mermasLocationId: null,
};

const asString = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
};

/**
 * Lee la configuración desde el terminal (`terminal.config.wms`) con respaldo
 * en la configuración global. Tolerante a datos viejos o mal formados.
 */
export const resolveWmsReceptionConfig = (source: unknown): WmsReceptionConfig => {
  const root = (source && typeof source === 'object' ? source : {}) as Record<string, any>;
  const raw = (root.wms && typeof root.wms === 'object' ? root.wms : {}) as Record<string, any>;
  return {
    requireLocation: raw.requireLocation === true || raw.require_location === true,
    defaultLocationId:
      asString(raw.defaultLocationId) ||
      asString(raw.default_location_id) ||
      DEFAULT_WMS_RECEPTION_CONFIG.defaultLocationId,
    mermasLocationId:
      asString(raw.mermasLocationId) ||
      asString(raw.mermas_location_id) ||
      DEFAULT_WMS_RECEPTION_CONFIG.mermasLocationId,
  };
};
