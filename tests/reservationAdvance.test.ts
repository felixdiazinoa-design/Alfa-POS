import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildReservationAdvanceBreakdown,
  buildReservationAdvancePaymentEntries,
  computeMinimumAdvance,
  resolveReservationAdvances,
  resolveReservationCollected,
  sumReservationAdvances,
  validateReservationAdvance,
} from '../utils/reservationAdvance';
import { buildEscPosReservationPayload } from '../services/printer/EscPosFormatter';
import type { BusinessConfig, Reservation } from '../types';

const posSource = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

const config = {
  companyInfo: { name: 'CLIC QA', rnc: '101010101', address: 'Av. Test 1', phone: '809-000-0000' },
  currencySymbol: 'RD$',
  currencies: [{ code: 'DOP', symbol: 'RD$', isBase: true }],
  terminals: [{ id: 'T1', config: { terminalName: 'Caja 1' } }],
} as unknown as BusinessConfig;

const buildReservation = (overrides: Partial<Reservation> = {}): Reservation => ({
  id: 'RSV-1',
  code: 'RSV-ABC123',
  qrPayload: '{"type":"RESERVATION_NOTE","id":"RSV-1"}',
  customerId: 'c1',
  customerName: 'Ana Pérez',
  total: 1000,
  balancePaid: 200,
  expiryDate: '2026-12-10T00:00:00.000Z',
  status: 'ACTIVE',
  items: [{
    cartId: 'line-1',
    productId: 'p1',
    name: 'Producto',
    price: 1000,
    quantity: 1,
  } as unknown as Reservation['items'][number]],
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  ...overrides,
});

test('el mínimo del anticipo se calcula sobre el total de la reserva', () => {
  assert.equal(computeMinimumAdvance(1000, { requireAdvance: true, minimumAdvancePercent: 20 }), 200);
  assert.equal(computeMinimumAdvance(1234.56, { requireAdvance: true, minimumAdvancePercent: 33 }), 407.4);
  assert.equal(computeMinimumAdvance(1000, { requireAdvance: false, minimumAdvancePercent: 20 }), 0);
  assert.equal(computeMinimumAdvance(1000, { requireAdvance: true, minimumAdvancePercent: 140 }), 1000);
});

test('la validación exige el mínimo y no permite cobrar más que el total', () => {
  const policy = { requireAdvance: true, minimumAdvancePercent: 20 };

  assert.equal(validateReservationAdvance({
    payments: [{ method: 'CASH', amount: 200 }],
    total: 1000,
    policy,
  }), null);

  assert.match(String(validateReservationAdvance({
    payments: [{ method: 'CASH', amount: 100 }],
    total: 1000,
    policy,
    currencySymbol: 'RD$',
  })), /Anticipo insuficiente/);

  assert.match(String(validateReservationAdvance({
    payments: [{ method: 'CARD', amount: 1200 }],
    total: 1000,
    policy,
  })), /no puede exceder el total/);

  assert.match(String(validateReservationAdvance({
    payments: [{ method: 'CASH', amount: 0 }],
    total: 1000,
    policy,
  })), /mayor que cero/);

  // Sin política obligatoria el anticipo es opcional.
  assert.equal(validateReservationAdvance({
    payments: [],
    total: 1000,
    policy: { requireAdvance: false, minimumAdvancePercent: 20 },
  }), null);
});

test('un abono posterior se suma al mínimo ya cubierto', () => {
  const policy = { requireAdvance: true, minimumAdvancePercent: 20 };

  assert.equal(validateReservationAdvance({
    payments: [{ method: 'CASH', amount: 100 }],
    total: 1000,
    policy,
    alreadyCollected: 150,
  }), null);

  assert.match(String(validateReservationAdvance({
    payments: [{ method: 'CASH', amount: 10 }],
    total: 1000,
    policy,
    alreadyCollected: 150,
  })), /Anticipo insuficiente/);
});

test('las reservas antiguas conservan su abono como un registro sintético', () => {
  const legacy = buildReservation({ balancePaid: 350, advancePayments: undefined });
  const advances = resolveReservationAdvances(legacy);

  assert.equal(advances.length, 1);
  assert.equal(advances[0].amount, 350);
  assert.equal(resolveReservationCollected(legacy), 350);
});

test('el detalle por método manda sobre balancePaid y agrupa el desglose', () => {
  const reservation = buildReservation({
    balancePaid: 999,
    advancePayments: [
      { id: 'RA-1', method: 'CASH', methodLabel: 'Efectivo', amount: 600, timestamp: '2026-12-01T10:00:00.000Z' },
      { id: 'RA-2', method: 'CARD', methodLabel: 'Tarjeta', amount: 400, timestamp: '2026-12-01T10:05:00.000Z' },
    ],
  });

  assert.equal(resolveReservationCollected(reservation), 1000);
  assert.equal(sumReservationAdvances(reservation.advancePayments || []), 1000);

  const breakdown = buildReservationAdvanceBreakdown(reservation.advancePayments || []);
  assert.deepEqual(breakdown, [
    { label: 'Efectivo', amount: 600 },
    { label: 'Tarjeta', amount: 400 },
  ]);
});

test('al facturar el anticipo se aplica como ADVANCE, nunca como CASH', () => {
  const reservation = buildReservation({
    advancePayments: [
      { id: 'RA-1', method: 'CASH', methodLabel: 'Efectivo', amount: 600, timestamp: '2026-12-01T10:00:00.000Z' },
      { id: 'RA-2', method: 'CARD', methodLabel: 'Tarjeta', amount: 400, timestamp: '2026-12-01T10:05:00.000Z' },
    ],
  });

  const entries = buildReservationAdvancePaymentEntries(reservation, 1000);
  assert.equal(entries.length, 2);
  assert.equal(entries.reduce((sum, entry) => sum + entry.amount, 0), 1000);
  entries.forEach((entry) => {
    assert.equal(entry.method, 'ADVANCE');
    // Si se marcara CASH, el cierre de caja contaría dos veces el mismo efectivo.
    assert.notEqual(entry.method, 'CASH');
    assert.match(String(entry.methodLabel), /^Anticipo /);
  });

  // El tope del ticket recorta el anticipo aplicado.
  const capped = buildReservationAdvancePaymentEntries(reservation, 700);
  assert.equal(capped.reduce((sum, entry) => sum + entry.amount, 0), 700);
});

test('la nota de reserva imprime el desglose por método y el saldo real', () => {
  const reservation = buildReservation({
    advancePayments: [
      { id: 'RA-1', method: 'CASH', methodLabel: 'Efectivo', amount: 600, timestamp: '2026-12-01T10:00:00.000Z' },
      { id: 'RA-2', method: 'CARD', methodLabel: 'Tarjeta', amount: 400, timestamp: '2026-12-01T10:05:00.000Z' },
    ],
  });

  const payload = buildEscPosReservationPayload(reservation, config);
  assert.ok(payload);
  const receipt = Buffer.from(payload!, 'base64').toString('latin1');

  assert.match(receipt, /ABONO EFECTIVO/);
  assert.match(receipt, /ABONO TARJETA/);
  assert.match(receipt, /ABONO TOTAL/);
  assert.match(receipt, /RD\$600\.00/);
  assert.match(receipt, /RD\$400\.00/);
  assert.match(receipt, /SALDO/);
});

test('el POS cobra el anticipo por el modal de pagos y lo respalda en caja', () => {
  assert.doesNotMatch(posSource, /reservationAdvanceInput/);
  assert.doesNotMatch(posSource, /Monto de Abono/);

  assert.match(posSource, /import ReservationAdvanceModal from '\.\/ReservationAdvanceModal'/);
  assert.match(posSource, /showReservationAdvanceModal && \(/);
  assert.match(posSource, /<ReservationAdvanceModal/);
  assert.match(posSource, /onConfirm=\{handleReservationAdvanceConfirm\}/);

  assert.match(posSource, /await onRegisterCashMovement\(\s*'IN',\s*record\.amount,/);
  assert.match(posSource, /movementKind: 'RESERVATION_ADVANCE'/);
  assert.match(posSource, /reservationId: context\.reservationId/);

  // El ticket final aplica los anticipos con su método real, no un monto tecleado.
  assert.match(posSource, /buildReservationAdvancePaymentEntries\(activeRecoveredReservation, cartTotal\)/);
  assert.match(posSource, /\.\.\.reservationAdvancePayments,/);

  // El abono posterior se registra sobre la reserva existente.
  assert.match(posSource, /const handleAddReservationAdvance = async/);
  assert.match(posSource, /Registrar abono/);
});

test('el movimiento de caja conserva la referencia a la reserva', () => {
  assert.match(appSource, /meta\?: CashMovementMeta/);
  assert.match(appSource, /movementKind: meta\.movementKind \|\| 'GENERAL'/);
  assert.match(appSource, /reservationCode: meta\.reservationCode/);
});
