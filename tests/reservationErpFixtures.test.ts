import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import type { Reservation } from '../types';
import {
  buildReservationStatusChangedEvent,
  buildReservationUpsertEvent,
  readReservationErrorInfo,
} from '../services/reservations/reservationContract';

/**
 * Arnés de fixtures del contrato ERP.
 *
 * Los fixtures de `tests/fixtures/reservation-erp/` son los ejemplos del
 * contrato (el ERP aún no publicó sus 8 fixtures reales). Cuando lleguen, se
 * sueltan en la misma carpeta: este test los descubre y valida su forma sin
 * tocar el código.
 */

const FIXTURES_DIR = new URL('./fixtures/reservation-erp/', import.meta.url);

type Shape = Record<string, 'string' | 'number' | 'boolean' | 'array' | 'object' | 'string?' | 'number?' | 'boolean?'>;

const SHAPES: Record<string, Shape> = {
  reservation_upsert: {
    event_id: 'string',
    event_type: 'string',
    payload: 'object',
  },
  reservation_status: {
    event_id: 'string',
    event_type: 'string',
    payload: 'object',
  },
  outbox_approved: {
    event_id: 'string',
    event_type: 'string',
    reservation_code: 'string',
    reservation_number: 'string',
    status: 'string',
    version: 'number',
  },
  outbox_advance_receipt: {
    event_id: 'string',
    event_type: 'string',
    reservation_code: 'string',
    advance: 'object',
  },
  outbox_refund: {
    event_id: 'string',
    event_type: 'string',
    reservation_code: 'string',
    refund: 'object',
  },
  outbox_credit_note: {
    event_id: 'string',
    event_type: 'string',
    reservation_code: 'string',
    ncf_type: 'string',
    invoice_document_id: 'string',
    total: 'number',
  },
  erp_error: {
    message: 'string',
    expected: 'object',
  },
};

const assertShape = (value: Record<string, any>, shape: Shape, path: string) => {
  for (const [key, expected] of Object.entries(shape)) {
    const optional = expected.endsWith('?');
    const type = expected.replace('?', '');
    const actual = value?.[key];
    if (optional && (actual === undefined || actual === null)) continue;
    assert.notEqual(actual, undefined, `${path}.${key} falta`);
    if (type === 'array') {
      assert.ok(Array.isArray(actual), `${path}.${key} debe ser array`);
    } else {
      assert.equal(typeof actual, type, `${path}.${key} debe ser ${type}`);
    }
  }
};

const isSnakeCase = (key: string): boolean => /^[a-z0-9_]+$/.test(key);

const collectKeys = (value: any, path = ''): string[] => {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    `${path}${key}`,
    ...collectKeys(child, `${path}${key}.`),
  ]);
};

const fixtureFiles = readdirSync(FIXTURES_DIR)
  .filter(name => name.endsWith('.json') && !name.startsWith('._'));
const fixtures = fixtureFiles.map((name) => ({
  name,
  data: JSON.parse(readFileSync(new URL(name, FIXTURES_DIR), 'utf8')),
}));

test('el arnés descubre los fixtures del contrato', () => {
  assert.ok(fixtureFiles.length >= 8, `se esperaban al menos 8 fixtures, hay ${fixtureFiles.length}`);
  fixtures.forEach(({ name, data }) => {
    assert.ok(data.case, `${name} sin "case"`);
    assert.ok(SHAPES[data.kind], `${name} tiene kind desconocido: ${data.kind}`);
  });
});

test('cada fixture respeta la forma del contrato', () => {
  fixtures.forEach(({ name, data }) => {
    assertShape(data, SHAPES[data.kind], name);
  });
});

test('los payloads POS→ERP usan solo snake_case', () => {
  const reservation: Reservation = {
    id: 'RSV-1000',
    code: 'RSV-ABC123',
    qrPayload: '{}',
    customerId: 'CUST-1',
    customerName: 'Ana Pérez',
    total: 1000,
    balancePaid: 1000,
    expiryDate: '2026-12-08T00:00:00.000Z',
    status: 'ACTIVE',
    items: [{ cartId: 'line-1', id: 'SKU-1', name: 'Producto', price: 1000, quantity: 1 } as any],
    createdAt: '2026-12-01T16:00:00.000Z',
    updatedAt: '2026-12-01T16:00:00.000Z',
    advancePayments: [
      { id: 'RA-1', method: 'CASH', methodId: 'cash', methodLabel: 'Efectivo', amount: 600, currencyCode: 'DOP', timestamp: '2026-12-01T16:00:00.000Z', cashMovementId: 'CM-ADV-RA-1' },
      { id: 'RA-2', method: 'CARD', methodId: 'card', methodLabel: 'Tarjeta', amount: 400, currencyCode: 'DOP', timestamp: '2026-12-01T16:01:00.000Z', reference: 'AUTH-1' },
    ],
  };

  const upsert = buildReservationUpsertEvent({
    reservation,
    eventId: 'fixture-event',
    terminalId: 'T1',
    storeId: 'STORE-1',
    customerRef: 'CUST-1',
  });
  const status = buildReservationStatusChangedEvent({
    reservation,
    eventId: 'fixture-status',
    status: 'CANCELLED',
    reason: 'Cliente desiste',
    refundMode: 'CASH',
    version: 2,
  });

  for (const [eventName, event] of [['upsert', upsert], ['status', status]] as const) {
    const keys = collectKeys(event.payload).map(path => path.split('.').filter(Boolean).pop() || '');
    const camel = keys.filter(key => key && !isSnakeCase(key));
    assert.deepEqual(camel, [], `payload ${eventName} filtra camelCase: ${camel.join(', ')}`);
  }

  // Los ejemplos del contrato coinciden con lo que construye el POS.
  const cashFixture = fixtures.find(f => f.data.case === '01-upsert-cash-card')!.data;
  assert.equal(upsert.payload.total, cashFixture.payload.total);
  assert.equal(upsert.payload.advances.length, cashFixture.payload.advances.length);
  assert.equal(upsert.payload.advances[0].cash_movement_id, cashFixture.payload.advances[0].cash_movement_id);
  assert.equal(upsert.payload.advances[1].cash_movement_id, undefined);
  assert.equal(upsert.payload.version, cashFixture.payload.version);
});

test('los errores del ERP se clasifican como en el contrato', () => {
  fixtures.filter(f => f.data.kind === 'erp_error').forEach(({ name, data }) => {
    const info = readReservationErrorInfo(new Error(data.message));
    assert.equal(info.status, data.expected.status, `${name}: status`);
    assert.equal(info.code, data.expected.code, `${name}: code`);
    assert.equal(info.retryable, data.expected.retryable, `${name}: retryable`);
  });
});
