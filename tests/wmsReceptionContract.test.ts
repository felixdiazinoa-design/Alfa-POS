/**
 * Contrato de recepción WMS: mapeos, validaciones, idempotencia y errores.
 * Se prueba con los JSON reales que entregó el ERP (ver wmsMock).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Product } from '../types';
import {
  DEFAULT_WMS_RECEPTION_CONFIG,
  WMS_ERROR_HTTP_STATUS,
  WMS_ERROR_MESSAGES,
  describeWmsError,
  resolveWmsReceptionConfig,
  toWmsErrorCode,
  WmsError,
} from '../services/wms/wmsContract';
import {
  buildItemLookup,
  buildWmsConfirmIdempotencyKey,
  buildWmsConfirmPayload,
  mapWmsReceiptToDocument,
  toLocationOptions,
  validateWmsConfirm,
  type PosReceptionLine,
} from '../services/wms/wmsMapping';
import { WMS_MOCK_LOCATIONS, WMS_MOCK_RECEIPT } from '../services/wms/wmsMock';

const products = [
  { id: 'local-blusa', external_code: 'ITEM-BLUSA', name: 'Blusa manga corta', sku: 'BL', barcode: '7461230012' },
  { id: 'local-pantalon', external_code: 'ITEM-PANTALON', name: 'Pantalón cargo', sku: 'PC' },
] as unknown as Product[];

const withQty = (
  lines: PosReceptionLine[],
  changes: Record<string, { received: number; damaged?: number; locationId?: string | null }>,
): PosReceptionLine[] => lines.map((line) => {
  const change = changes[line.key];
  if (!change) return line;
  return {
    ...line,
    receivedQty: change.received,
    damagedQty: change.damaged ?? line.damagedQty,
    locationId: change.locationId !== undefined ? change.locationId : line.locationId,
  };
});

test('el catálogo se indexa por external_code del ERP', () => {
  const lookup = buildItemLookup(products);
  assert.equal(lookup.get('ITEM-BLUSA')?.id, 'local-blusa');
  assert.equal(lookup.get('local-blusa')?.id, 'local-blusa');
});

test('la recepción del ERP se traduce al documento del POS', () => {
  const document = mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products);

  assert.equal(document.id, WMS_MOCK_RECEIPT.id);
  assert.equal(document.code, 'REC-20261117-140000');
  assert.equal(document.supplierName, 'Textiles del Norte S.A.');
  assert.equal(document.purchaseOrderCode, 'OC-123');
  assert.equal(document.quarantineLocationId, WMS_MOCK_RECEIPT.quarantine_location_id);
  assert.equal(document.lines.length, 2);

  const [blusa, pantalon] = document.lines;
  assert.equal(blusa.productId, 'local-blusa');
  assert.equal(blusa.knownProduct, true);
  assert.equal(blusa.receivedQty, 0, 'la sesión arranca en cero, no con lo ya recibido');
  assert.equal(blusa.expectedQty, 10);
  assert.equal(blusa.lotCode, 'L-2026-11-17');
  assert.equal(pantalon.locationId, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
});

test('un item_id desconocido se marca para bloquear la confirmación', () => {
  const document = mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products);
  document.lines[0] = { ...document.lines[0], knownProduct: false };
  const blockers = validateWmsConfirm({
    document,
    lines: withQty(document.lines, { [document.lines[0].key]: { received: 1 } }),
  });
  assert.ok(blockers.some((blocker) => blocker.code === 'UNKNOWN_PRODUCT'));
});

test('sin cantidades no se puede confirmar', () => {
  const document = mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products);
  const blockers = validateWmsConfirm({ document, lines: document.lines });
  assert.deepEqual(blockers.map((blocker) => blocker.code), ['NO_LINES']);
});

test('la ubicación solo es obligatoria si la terminal lo exige', () => {
  const document = mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products);
  const lines = withQty(document.lines, {
    [document.lines[0].key]: { received: 5, locationId: null },
    [document.lines[1].key]: { received: 3 },
  });

  const sinExigir = validateWmsConfirm({ document, lines, config: DEFAULT_WMS_RECEPTION_CONFIG });
  assert.equal(sinExigir.length, 0);

  const exigiendo = validateWmsConfirm({
    document,
    lines,
    config: { ...DEFAULT_WMS_RECEPTION_CONFIG, requireLocation: true },
  });
  assert.equal(exigiendo.length, 1);
  assert.equal(exigiendo[0].code, 'LOCATION_REQUIRED');
});

test('dañados sin almacén de mermas bloquean la confirmación', () => {
  const document = { ...mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products), quarantineLocationId: null };
  const lines = withQty(document.lines, {
    [document.lines[0].key]: { received: 7, damaged: 1 },
  });
  const blockers = validateWmsConfirm({ document, lines });
  assert.ok(blockers.some((blocker) => blocker.code === 'MERMAS_LOCATION_MISSING'));
});

test('el payload manda cantidades incrementales de la sesión', () => {
  const document = mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products);
  const lines = withQty(document.lines, {
    [document.lines[0].key]: { received: 6 },
    [document.lines[1].key]: { received: 4, damaged: 1 },
  });

  const payload = buildWmsConfirmPayload({
    document,
    lines,
    confirmedBy: { id: 'user-1', name: 'María Pérez' },
    terminalId: 'T-02',
    confirmedAt: '2026-11-17T14:30:00.000Z',
  });

  assert.equal(payload.receipt_id, WMS_MOCK_RECEIPT.id);
  assert.equal(payload.terminal_id, 'T-02');
  assert.equal(payload.confirmed_by.name, 'María Pérez');
  assert.equal(payload.lines.length, 2);
  assert.equal(payload.lines[0].received_qty, 6);
  assert.equal(payload.lines[1].damaged_qty, 1);
  assert.equal(payload.lines[1].location_id, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.equal(payload.lines[0].lot_code, 'L-2026-11-17');
  assert.equal(payload.lines[0].expires_at, '2027-05-17');
});

test('las líneas sin cantidad no viajan y la ubicación cae en la de tránsito', () => {
  const document = mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products);
  const lines = withQty(document.lines, {
    [document.lines[0].key]: { received: 2, locationId: null },
  });
  const payload = buildWmsConfirmPayload({
    document,
    lines,
    config: { ...DEFAULT_WMS_RECEPTION_CONFIG, defaultLocationId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
    confirmedBy: { id: 'u', name: 'U' },
    terminalId: 'T-1',
  });

  assert.equal(payload.lines.length, 1);
  assert.equal(payload.lines[0].location_id, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
});

test('la clave de idempotencia es estable e ignora líneas en cero', () => {
  const document = mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products);
  const lines = withQty(document.lines, { [document.lines[0].key]: { received: 5 } });
  const confirmedBy = { id: 'user-1', name: 'María Pérez' };

  const first = buildWmsConfirmIdempotencyKey({ document, lines, confirmedBy });
  const second = buildWmsConfirmIdempotencyKey({ document, lines: [...lines].reverse(), confirmedBy });
  const otraCantidad = buildWmsConfirmIdempotencyKey({
    document,
    lines: withQty(document.lines, { [document.lines[0].key]: { received: 6 } }),
    confirmedBy,
  });

  assert.equal(first, second);
  assert.match(first, /^WMS-[0-9a-f]{16}$/);
  assert.notEqual(first, otraCantidad);
});

test('la configuración de recepción vive en el terminal y arranca apagada', () => {
  assert.deepEqual(resolveWmsReceptionConfig(null), DEFAULT_WMS_RECEPTION_CONFIG);
  assert.equal(DEFAULT_WMS_RECEPTION_CONFIG.requireLocation, false);

  const config = resolveWmsReceptionConfig({
    wms: { require_location: true, default_location_id: 'muelle-1', mermas_location_id: 'mermas-1' },
  });
  assert.equal(config.requireLocation, true);
  assert.equal(config.defaultLocationId, 'muelle-1');
  assert.equal(config.mermasLocationId, 'mermas-1');
});

test('los errores del ERP se traducen a mensajes de la PDA', () => {
  assert.equal(toWmsErrorCode('WMS_LOCATION_CAPACITY_EXCEEDED'), 'WMS_LOCATION_CAPACITY_EXCEEDED');
  assert.equal(toWmsErrorCode('WMS_QUARANTINE_NOT_CONFIGURED'), 'WMS_MERMAS_LOCATION_MISSING');
  assert.equal(toWmsErrorCode('ALGO_RARO'), 'WMS_CONFIRM_REJECTED');

  const described = describeWmsError(new WmsError('WMS_RECEIPT_LOCKED'));
  assert.equal(described.code, 'WMS_RECEIPT_LOCKED');
  assert.match(described.message, /Otra PDA/);

  assert.equal(WMS_ERROR_HTTP_STATUS.WMS_RECEIPT_LOCKED, 409);
  assert.equal(WMS_ERROR_HTTP_STATUS.WMS_LOCATION_CAPACITY_EXCEEDED, 422);
  assert.ok(Object.keys(WMS_ERROR_MESSAGES).length >= 9);
});

test('las ubicaciones de tránsito se ofrecen primero en el selector', () => {
  const options = toLocationOptions(WMS_MOCK_LOCATIONS);
  assert.equal(options[0].code, 'MUELLE-01');
  assert.equal(options[0].isTransit, true);
  assert.equal(options[0].type, 'DOCK');
  assert.ok(options.some((option) => option.code === 'A-01-01-02-B'));
  assert.equal(options.length, 3);
});
