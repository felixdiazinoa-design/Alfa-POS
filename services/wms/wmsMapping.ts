/**
 * Mapeos POS ↔ WMS del ERP.
 *
 * Todo es puro (sin red, sin React) para poder probarlo con los JSON reales del
 * ERP y para que el día que exista `POST …/receipts/:id/confirm` solo cambie el
 * transporte, no la lógica.
 */

import type { Product } from '../../types';
import { stableReceptionHash } from '../../utils/receptionIdempotency';
import {
  DEFAULT_WMS_RECEPTION_CONFIG,
  WMS_RECEIPT_WORKABLE_STATUSES,
  type WmsLocationType,
  type WmsReceipt,
  type WmsReceiptItem,
  type WmsReceptionConfig,
} from './wmsContract';

/* ------------------------------------------------------------------------- */
/* Modelo del POS                                                             */
/* ------------------------------------------------------------------------- */

export interface PosReceptionLine {
  /** Clave estable para React: id de línea del ERP (o item+variant). */
  key: string;
  /** Id del ítem en el ERP (`items.id`). */
  itemId: string;
  /** Id local del producto cuando se pudo resolver por `external_code`. */
  productId: string | null;
  productName: string;
  sku: string;
  variantSku?: string;
  /** Cantidades de ESTA sesión (incrementales), como las captura la PDA. */
  receivedQty: number;
  damagedQty: number;
  locationId?: string | null;
  lotCode?: string | null;
  serialCode?: string | null;
  expiresAt?: string | null;
  /** Esperado y ya recibido acumulado que trae el ERP, solo para mostrar. */
  expectedQty: number;
  previouslyReceivedQty: number;
  /** false cuando el ERP manda un `item_id` que el POS no tiene en catálogo. */
  knownProduct: boolean;
}

export interface PosReceptionDocument {
  id: string;
  code: string;
  status: WmsReceipt['status'];
  localId: string;
  supplierName: string;
  purchaseOrderCode?: string | null;
  quarantineLocationId?: string | null;
  expectedAt?: string | null;
  notes?: string | null;
  lines: PosReceptionLine[];
}

/* ------------------------------------------------------------------------- */
/* Entrada: recepción del ERP → documento del POS                             */
/* ------------------------------------------------------------------------- */

export const isWorkableWmsReceipt = (receipt: WmsReceipt | null | undefined): boolean =>
  Boolean(receipt && WMS_RECEIPT_WORKABLE_STATUSES.includes(receipt.status));

/** Indexa catálogo por `external_code` (id del ítem en el ERP) y por `id`. */
export const buildItemLookup = (products: Product[]): Map<string, Product> => {
  const lookup = new Map<string, Product>();
  (products || []).forEach((product) => {
    if (!product) return;
    if (product.id) lookup.set(String(product.id), product);
    const externalCode = String((product as { external_code?: string; externalCode?: string }).external_code
      || (product as { externalCode?: string }).externalCode
      || '').trim();
    if (externalCode) lookup.set(externalCode, product);
  });
  return lookup;
};

const toNumber = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

export const mapWmsReceiptItem = (item: WmsReceiptItem, lookup: Map<string, Product>): PosReceptionLine => {
  const itemId = String(item.item_id || '').trim();
  const variantSku = String(item.variant_sku || '').trim();
  const product = lookup.get(itemId) || null;
  const productName = product?.name || itemId;
  const sku = variantSku || product?.sku || String((product as any)?.barcode || '') || itemId;

  return {
    key: String(item.id || `${itemId}::${variantSku || 'base'}`),
    itemId,
    productId: product?.id || null,
    productName,
    sku,
    variantSku: variantSku || undefined,
    receivedQty: 0,
    damagedQty: 0,
    locationId: item.location_id || null,
    lotCode: item.lot_code || null,
    serialCode: item.serial_code || null,
    expiresAt: item.expires_at || null,
    expectedQty: toNumber(item.expected_qty),
    previouslyReceivedQty: toNumber(item.received_qty),
    knownProduct: Boolean(product),
  };
};

export const mapWmsReceiptToDocument = (
  receipt: WmsReceipt,
  products: Product[],
): PosReceptionDocument => {
  const lookup = buildItemLookup(products);
  return {
    id: receipt.id,
    code: receipt.code,
    status: receipt.status,
    localId: receipt.local_id,
    supplierName: receipt.supplier_name || 'Proveedor no asignado',
    purchaseOrderCode: receipt.purchase_order_code || receipt.purchase_order_ref || null,
    quarantineLocationId: receipt.quarantine_location_id || null,
    expectedAt: receipt.expected_at || null,
    notes: receipt.notes || null,
    lines: (receipt.items || []).map((item) => mapWmsReceiptItem(item, lookup)),
  };
};

/** Líneas que todavía tienen algo por recibir según el ERP. */
export const pendingLinesOf = (document: PosReceptionDocument): PosReceptionLine[] =>
  document.lines.filter((line) => line.expectedQty > 0);

/* ------------------------------------------------------------------------- */
/* Validación antes de confirmar                                              */
/* ------------------------------------------------------------------------- */

export interface WmsConfirmBlocker {
  code:
    | 'NO_LINES'
    | 'UNKNOWN_PRODUCT'
    | 'LOCATION_REQUIRED'
    | 'MERMAS_LOCATION_MISSING'
    | 'QUANTITY_INVALID';
  message: string;
  lineKey?: string;
}

export interface WmsConfirmValidationInput {
  document: PosReceptionDocument;
  lines: PosReceptionLine[];
  config?: WmsReceptionConfig;
}

/**
 * Reglas acordadas:
 * - Ubicación obligatoria solo si la terminal lo exige (`requireLocation`).
 * - Dañados exigen almacén de mermas (lo resuelve el ERP en la cabecera).
 * - El POS no puede inventar ítems: si el `item_id` no existe, se bloquea.
 */
export const validateWmsConfirm = ({
  document,
  lines,
  config = DEFAULT_WMS_RECEPTION_CONFIG,
}: WmsConfirmValidationInput): WmsConfirmBlocker[] => {
  const blockers: WmsConfirmBlocker[] = [];
  const withMovement = (lines || []).filter((line) => line.receivedQty > 0 || line.damagedQty > 0);

  if (withMovement.length === 0) {
    blockers.push({
      code: 'NO_LINES',
      message: 'Escanea o suma al menos una cantidad antes de confirmar.',
    });
    return blockers;
  }

  withMovement.forEach((line) => {
    if (line.receivedQty < 0 || line.damagedQty < 0) {
      blockers.push({
        code: 'QUANTITY_INVALID',
        message: `${line.productName}: las cantidades no pueden ser negativas.`,
        lineKey: line.key,
      });
    }
    if (!line.knownProduct) {
      blockers.push({
        code: 'UNKNOWN_PRODUCT',
        message: `${line.itemId}: el artículo del ERP no está en el catálogo de esta caja. Sincroniza el catálogo.`,
        lineKey: line.key,
      });
    }
    if (config.requireLocation && !String(line.locationId || '').trim() && line.receivedQty > 0) {
      blockers.push({
        code: 'LOCATION_REQUIRED',
        message: `${line.productName}: falta la ubicación (la terminal la exige).`,
        lineKey: line.key,
      });
    }
  });

  const damagedTotal = withMovement.reduce((sum, line) => sum + Math.max(0, line.damagedQty), 0);
  if (damagedTotal > 0 && !String(document.quarantineLocationId || '').trim()) {
    blockers.push({
      code: 'MERMAS_LOCATION_MISSING',
      message:
        'Hay unidades dañadas y la sucursal no tiene almacén de mermas configurado. Se debe crear en el ERP.',
    });
  }

  return blockers;
};

/* ------------------------------------------------------------------------- */
/* Confirmación                                                               */
/* ------------------------------------------------------------------------- */

export interface WmsConfirmLinePayload {
  receipt_item_id: string;
  item_id: string;
  variant_sku?: string;
  /** Incremental de ESTA sesión: el ERP suma. */
  received_qty: number;
  damaged_qty: number;
  location_id?: string;
  lot_code?: string;
  serial_code?: string;
  expires_at?: string;
}

export interface WmsConfirmPayload {
  receipt_id: string;
  /** Clave estable del intento: el ERP la usa para deduplicar reintentos. */
  idempotency_key: string;
  confirmed_at: string;
  confirmed_by: { id: string; name: string };
  terminal_id: string;
  lines: WmsConfirmLinePayload[];
  notes?: string;
}

export interface BuildWmsConfirmInput {
  document: PosReceptionDocument;
  lines: PosReceptionLine[];
  config?: WmsReceptionConfig;
  confirmedBy: { id: string; name: string };
  terminalId: string;
  confirmedAt?: string;
  notes?: string;
}

const normalizeQty = (value: unknown): string => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed.toFixed(4) : '0.0000';
};

/**
 * Clave determinista del intento: recepción + usuario + líneas efectivas.
 * Mismo envío repetido → misma clave (idempotencia); cantidades distintas → otra.
 */
export const buildWmsConfirmIdempotencyKey = (
  input: Pick<BuildWmsConfirmInput, 'document' | 'lines' | 'confirmedBy'>,
): string => {
  const material = [
    'WMS_RECEIPT_CONFIRM_V1',
    String(input.document.id || '').trim(),
    String(input.confirmedBy?.id || '').trim(),
    ...(input.lines || [])
      .filter((line) => line.receivedQty > 0 || line.damagedQty > 0)
      .map((line) => [
        String(line.itemId || '').trim(),
        String(line.variantSku || '').trim(),
        normalizeQty(line.receivedQty),
        normalizeQty(line.damagedQty),
        String(line.locationId || '').trim(),
        String(line.lotCode || '').trim(),
      ].join('::'))
      .sort(),
  ].join('|');

  return `WMS-${stableReceptionHash(material)}`;
};

export const buildWmsConfirmPayload = (input: BuildWmsConfirmInput): WmsConfirmPayload => {
  const config = input.config || DEFAULT_WMS_RECEPTION_CONFIG;
  const effective = (input.lines || []).filter((line) => line.receivedQty > 0 || line.damagedQty > 0);

  const lines: WmsConfirmLinePayload[] = effective.map((line) => {
    const locationId = String(line.locationId || '').trim() || config.defaultLocationId || '';
    return {
      receipt_item_id: line.key,
      item_id: line.itemId,
      ...(line.variantSku ? { variant_sku: line.variantSku } : {}),
      received_qty: Math.max(0, Number(line.receivedQty) || 0),
      damaged_qty: Math.max(0, Number(line.damagedQty) || 0),
      ...(locationId ? { location_id: locationId } : {}),
      ...(line.lotCode ? { lot_code: line.lotCode } : {}),
      ...(line.serialCode ? { serial_code: line.serialCode } : {}),
      ...(line.expiresAt ? { expires_at: line.expiresAt } : {}),
    };
  });

  return {
    receipt_id: input.document.id,
    idempotency_key: buildWmsConfirmIdempotencyKey(input),
    confirmed_at: input.confirmedAt || new Date().toISOString(),
    confirmed_by: {
      id: String(input.confirmedBy?.id || 'system'),
      name: String(input.confirmedBy?.name || 'Sistema'),
    },
    terminal_id: input.terminalId,
    lines,
    ...(input.notes ? { notes: input.notes } : {}),
  };
};

/* ------------------------------------------------------------------------- */
/* Ubicaciones                                                                */
/* ------------------------------------------------------------------------- */

export interface LocationOption {
  id: string;
  code: string;
  label: string;
  type: WmsLocationType;
  capacityUnits: number | null;
  isTransit: boolean;
}

export const isTransitLocationType = (type: WmsLocationType): boolean =>
  type === 'STAGING' || type === 'DOCK';

/** Ordena ubicaciones para el selector: muelle/tránsito primero, luego código. */
export const toLocationOptions = (
  locations: Array<{
    id: string;
    code: string;
    zone?: string | null;
    aisle?: string | null;
    module?: string | null;
    level?: string | null;
    position?: string | null;
    location_type: WmsLocationType;
    capacity_units?: number | null;
    is_active?: boolean;
  }>,
): LocationOption[] =>
  (locations || [])
    .filter((location) => location && location.id && location.is_active !== false)
    .map((location) => ({
      id: location.id,
      code: location.code,
      label: [
        location.zone,
        location.aisle,
        location.module,
        location.level,
        location.position,
      ].filter(Boolean).join(' / ') || location.code,
      type: location.location_type,
      capacityUnits:
        typeof location.capacity_units === 'number' && Number.isFinite(location.capacity_units)
          ? location.capacity_units
          : null,
      isTransit: isTransitLocationType(location.location_type),
    }))
    .sort((left, right) => {
      if (left.isTransit !== right.isTransit) return left.isTransit ? -1 : 1;
      return left.code.localeCompare(right.code);
    });
