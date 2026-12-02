import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { BusinessConfig, PaymentEntry, Reservation, Transaction } from '../types';
import {
  RESERVATION_POLICY_DEFAULTS,
  buildReservationAdvanceCashMovement,
  buildReservationCreditNoteTransaction,
  buildReservationStatusChangedEvent,
  buildReservationUpsertEvent,
  checkReservationActivation,
  normalizeReservationPolicy,
  readReservationErrorInfo,
  refundAlreadyExecuted,
  reservationRefundCashMovementId,
  validateReservationPolicy,
} from '../services/reservations/reservationContract';
import { buildReservationAdvancePaymentEntries, validateReservationAdvance } from '../utils/reservationAdvance';
import { buildEscPosReservationPayload } from '../services/printer/EscPosFormatter';

const posSource = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const lifecycleSource = readFileSync(new URL('../utils/erpSyncLifecycle.ts', import.meta.url), 'utf8');
const adapterSource = readFileSync(new URL('../services/sync/ApiSyncAdapter.ts', import.meta.url), 'utf8');
const flagsSource = readFileSync(new URL('../services/sync/SyncFeatureFlags.ts', import.meta.url), 'utf8');

const policy = { validityDays: 7, printCopies: 1, requireAdvance: true, minimumAdvancePercent: 20 };

const buildReservation = (overrides: Partial<Reservation> = {}): Reservation => ({
  id: 'RSV-1000',
  code: 'RSV-ABC123',
  qrPayload: '{"type":"RESERVATION_NOTE"}',
  customerId: 'CUST-1',
  customerName: 'Ana Pérez',
  total: 1000,
  balancePaid: 1000,
  expiryDate: '2026-12-08T00:00:00.000Z',
  deliveryDate: '2026-12-10T00:00:00.000Z',
  status: 'ACTIVE',
  items: [{
    cartId: 'line-1',
    id: 'SKU-1',
    name: 'Producto',
    price: 1000,
    quantity: 1,
  } as unknown as Reservation['items'][number]],
  warehouseId: 'wh_central',
  terminalId: 'T1',
  version: 1,
  createdAt: '2026-12-01T16:00:00.000Z',
  updatedAt: '2026-12-01T16:00:00.000Z',
  advancePayments: [
    {
      id: 'RA-1',
      method: 'CASH',
      methodId: 'cash',
      methodLabel: 'Efectivo',
      amount: 600,
      currencyCode: 'DOP',
      timestamp: '2026-12-01T16:00:00.000Z',
      terminalId: 'T1',
      userId: 'u1',
      userName: 'Ana',
      cashMovementId: 'CM-ADV-RA-1',
    },
    {
      id: 'RA-2',
      method: 'CARD',
      methodId: 'card',
      methodLabel: 'Tarjeta',
      amount: 400,
      currencyCode: 'DOP',
      reference: 'AUTH-1',
      timestamp: '2026-12-01T16:01:00.000Z',
      terminalId: 'T1',
      userId: 'u1',
      userName: 'Ana',
    },
  ],
  ...overrides,
});

const config = {
  companyInfo: { name: 'CLIC QA', rnc: '101010101' },
  currencySymbol: 'RD$',
  currencies: [{ code: 'DOP', symbol: 'RD$', isBase: true }],
  terminals: [{ id: 'T1', config: { terminalName: 'Caja 1' } }],
} as unknown as BusinessConfig;

/** Misma regla del Z: efectivo = pagos CASH + movimientos IN − OUT. */
const computeShiftCashExpected = (
  payments: PaymentEntry[],
  movements: Array<{ type: 'IN' | 'OUT'; amount: number }>,
): number => {
  const cashSales = payments
    .filter(payment => payment.method === 'CASH')
    .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
  const cashIn = movements.filter(m => m.type === 'IN').reduce((sum, m) => sum + m.amount, 0);
  const cashOut = movements.filter(m => m.type === 'OUT').reduce((sum, m) => sum + m.amount, 0);
  return Math.round((cashSales + cashIn - cashOut) * 100) / 100;
};

test('1. reserva 1000 con mínimo 20%: 199 se rechaza y 200 se acepta', () => {
  const rejected = validateReservationAdvance({
    payments: [{ method: 'CASH', amount: 199 }],
    total: 1000,
    policy,
    currencySymbol: 'RD$',
  });
  assert.match(String(rejected), /Anticipo insuficiente/);

  const accepted = validateReservationAdvance({
    payments: [{ method: 'CASH', amount: 200 }],
    total: 1000,
    policy,
  });
  assert.equal(accepted, null);

  assert.equal(checkReservationActivation({ total: 1000, balancePaid: 199, status: 'ACTIVE' }, policy).allowed, false);
  assert.equal(checkReservationActivation({ total: 1000, balancePaid: 200, status: 'ACTIVE' }, policy).allowed, true);
  // PENDING_DEPOSIT se permite sin mínimo.
  assert.equal(checkReservationActivation({ total: 1000, balancePaid: 0, status: 'PENDING_DEPOSIT' }, policy).allowed, true);
});

test('2. 600 efectivo + 400 tarjeta: un solo movimiento de caja y dos líneas de anticipo', () => {
  const reservation = buildReservation();
  const event = buildReservationUpsertEvent({
    reservation,
    eventId: '11111111-1111-4111-8111-111111111111',
    terminalId: 'T1',
    storeId: 'STORE-1',
    customerRef: 'CUST-1',
  });

  assert.equal(event.payload.advances.length, 2);
  const cash = event.payload.advances.find((a: any) => a.method === 'CASH');
  const card = event.payload.advances.find((a: any) => a.method === 'CARD');
  assert.equal(cash.cash_movement_id, 'CM-ADV-RA-1');
  assert.equal(card.cash_movement_id, undefined);

  const cashAdvance = reservation.advancePayments![0];
  const movement = buildReservationAdvanceCashMovement(cashAdvance, reservation, { terminalId: 'T1' });
  assert.equal(movement.type, 'IN');
  assert.equal(movement.movementKind, 'RESERVATION_ADVANCE');
  assert.equal(movement.amount, 600);
  assert.equal(movement.reservationCode, 'RSV-ABC123');
});

test('3. factura en el mismo turno: efectivo esperado 600, no 1600', () => {
  const reservation = buildReservation();
  const advancePayments = buildReservationAdvancePaymentEntries(reservation, 1000);
  const cashMovement = buildReservationAdvanceCashMovement(reservation.advancePayments![0], reservation);

  assert.equal(computeShiftCashExpected(advancePayments, [cashMovement]), 600);
});

test('4. factura en un turno posterior: no suma efectivo por esa reserva', () => {
  const reservation = buildReservation();
  const advancePayments = buildReservationAdvancePaymentEntries(reservation, 1000);
  // El movimiento del anticipo pertenece al turno A; el turno B solo ve la venta.
  assert.equal(computeShiftCashExpected(advancePayments, []), 0);
  advancePayments.forEach((payment) => {
    assert.equal(payment.method, 'ADVANCE');
    assert.notEqual(payment.method, 'CASH');
    assert.ok(payment.advanceId);
  });
});

test('5. reenvío del mismo evento/movimiento: ids estables y sin duplicar', () => {
  const reservation = buildReservation();
  const first = buildReservationUpsertEvent({ reservation, eventId: 'same-event', terminalId: 'T1' });
  const retry = buildReservationUpsertEvent({ reservation, eventId: 'same-event', terminalId: 'T1' });
  assert.equal(first.event_id, retry.event_id);
  assert.deepEqual(first.payload, retry.payload);

  const movementId = reservationRefundCashMovementId({ id: 'refund-1' });
  assert.equal(movementId, 'CM-REF-refund-1');
  assert.equal(refundAlreadyExecuted({ refunds: [] }, 'refund-1', [{ id: movementId }]), true);

  const executed = refundAlreadyExecuted(
    { refunds: [{ id: 'refund-1', mode: 'CASH', amount: 600, status: 'EXECUTED', executedAt: '2026-12-02T10:00:00.000Z' }] },
    'refund-1',
  );
  assert.equal(executed, true);
});

test('6. anticipo antes de la reserva: 409 RESERVATION_NOT_FOUND se reintenta', () => {
  const info = readReservationErrorInfo(new Error('Operational sync failed: 409 Conflict — {"code":"RESERVATION_NOT_FOUND"}'));
  assert.equal(info.status, 409);
  assert.equal(info.code, 'RESERVATION_NOT_FOUND');
  assert.equal(info.retryable, true);

  const terminal = readReservationErrorInfo(new Error('Operational sync failed: 422 Unprocessable — {"code":"RESERVATION_MINIMUM_ADVANCE_NOT_MET"}'));
  assert.equal(terminal.retryable, false);
  assert.equal(terminal.code, 'RESERVATION_MINIMUM_ADVANCE_NOT_MET');
});

test('7. cancelación antes de facturar: evento CANCELLED con versión y un solo reembolso', () => {
  const reservation = buildReservation();
  const event = buildReservationStatusChangedEvent({
    reservation,
    eventId: 'status-event',
    status: 'CANCELLED',
    reason: 'Cliente desiste',
    refundMode: 'CASH',
    authorizedBy: 'supervisor-1',
    version: 2,
  });

  assert.equal(event.event_type, 'RESERVATION_STATUS_CHANGED');
  assert.equal(event.payload.status, 'CANCELLED');
  assert.equal(event.payload.version, 2);
  assert.equal(event.payload.refund_mode, 'CASH');

  const refund = { id: 'refund-1', mode: 'CASH' as const, amount: 600, status: 'EXECUTED' as const, executedAt: '2026-12-02T10:00:00.000Z' };
  assert.equal(refundAlreadyExecuted({ refunds: [refund] }, 'refund-1'), true);
});

test('8. cancelación después de facturar: NC B04 sin movimiento de caja', () => {
  const reservation = buildReservation({ status: 'INVOICED', invoicedTransactionId: 'TX-1' });
  const invoice = {
    id: 'TX-1',
    displayId: 'T-0001',
    date: '2026-12-01T18:00:00.000Z',
    items: reservation.items,
    total: 1000,
    netAmount: 1000,
    taxAmount: 0,
    payments: [{ id: 'p1', method: 'ADVANCE', amount: 600 }],
    userId: 'u1',
    userName: 'Ana',
    status: 'COMPLETED',
    ncf: 'B0200000001',
  } as unknown as Transaction;

  const creditNote = buildReservationCreditNoteTransaction({
    event: { event_id: 'cn-event', reservation_code: reservation.code, total: 1000, reason: 'Devolución total' },
    reservation,
    invoice,
    ncf: 'B0400000001',
    userId: 'u1',
    userName: 'Ana',
    terminalId: 'T1',
  });

  assert.equal(creditNote.documentType, 'REFUND');
  assert.equal(creditNote.ncfType, 'B04');
  assert.equal(creditNote.ncf, 'B0400000001');
  assert.equal(creditNote.total, 1000);
  assert.equal(creditNote.originalTransactionId, 'TX-1');
  assert.equal((creditNote as any).cashMovementId, undefined);
});

test('9. anticipo en USD conserva moneda, tasa y equivalente', () => {
  const reservation = buildReservation({
    total: 1000,
    advancePayments: [{
      id: 'RA-USD',
      method: 'CASH',
      methodId: 'cash',
      methodLabel: 'Efectivo USD',
      amount: 571.43,
      currencyCode: 'USD',
      exchangeRate: 57.5,
      amountOriginal: 10,
      timestamp: '2026-12-01T16:00:00.000Z',
    }],
    balancePaid: 571.43,
  });

  const entries = buildReservationAdvancePaymentEntries(reservation, 1000);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].currencyCode, 'USD');
  assert.equal(entries[0].exchangeRate, 57.5);
  assert.equal(entries[0].amountOriginal, 10);
  assert.equal(entries[0].appliedAmount, 571.43);

  const event = buildReservationUpsertEvent({ reservation, eventId: 'usd-event', terminalId: 'T1' });
  assert.equal(event.payload.advances[0].currency_code, 'USD');
  assert.equal(event.payload.advances[0].exchange_rate, 57.5);
});

test('10. cierre Z: caja del turno = anticipos efectivo + ventas efectivo, sin ADVANCE', () => {
  const reservation = buildReservation();
  const advancePayments = buildReservationAdvancePaymentEntries(reservation, 1000);
  const cashMovement = buildReservationAdvanceCashMovement(reservation.advancePayments![0], reservation);

  // Venta del saldo (200) cobrada en efectivo en el mismo turno.
  const salePayment: PaymentEntry = { id: 'p-saldo', method: 'CASH', amount: 200, timestamp: new Date() };
  const expected = computeShiftCashExpected([...advancePayments, salePayment], [cashMovement]);
  assert.equal(expected, 800);
});

test('la política se normaliza y valida dentro de los límites del contrato', () => {
  assert.deepEqual(normalizeReservationPolicy(undefined), RESERVATION_POLICY_DEFAULTS);
  assert.deepEqual(normalizeReservationPolicy({}), RESERVATION_POLICY_DEFAULTS);

  const clamped = normalizeReservationPolicy({
    validityDays: 999,
    printCopies: 0,
    requireAdvance: true,
    minimumAdvancePercent: 140,
  });
  assert.equal(clamped.validityDays, 365);
  assert.equal(clamped.printCopies, 1);
  assert.equal(clamped.minimumAdvancePercent, 100);

  const invalid = validateReservationPolicy({ validityDays: 0, minimumAdvancePercent: 200 });
  assert.equal(invalid.errors.length, 2);
});

test('el POS envía reservas y estados al ERP con los eventos del contrato', () => {
  assert.match(posSource, /reservationSyncService\.enqueueUpsert/);
  assert.match(posSource, /reservationSyncService\.enqueueStatusChange/);
  assert.match(adapterSource, /pushReservationEvent/);
  assert.match(adapterSource, /postOperationalPayload\('\/reservations'/);
  assert.match(flagsSource, /reservations_sync/);

  const handlerSource = readFileSync(new URL('../services/reservations/reservationOutboxHandlers.ts', import.meta.url), 'utf8');
  for (const eventType of [
    'RESERVATION_APPROVED',
    'RESERVATION_ADVANCE_RECEIPT',
    'RESERVATION_CANCELLED',
    'RESERVATION_EXPIRED',
    'RESERVATION_REFUND_INSTRUCTED',
    'RESERVATION_CREDIT_NOTE_REQUIRED',
  ]) {
    assert.match(handlerSource, new RegExp(eventType));
  }
  assert.match(lifecycleSource, /applyReservationOutboxEvent/);
  assert.match(lifecycleSource, /eventType\.startsWith\('RESERVATION_'\)/);
});

test('la nota de reserva imprime el número de recibo RI del anticipo', () => {
  const reservation = buildReservation({
    advancePayments: [{
      id: 'RA-1',
      method: 'CASH',
      methodLabel: 'Efectivo',
      amount: 600,
      currencyCode: 'DOP',
      timestamp: '2026-12-01T16:00:00.000Z',
      receiptNumber: 'RI-000001',
    }],
    balancePaid: 600,
  });
  const payload = buildEscPosReservationPayload(reservation, config);
  const receipt = Buffer.from(payload, 'base64').toString('latin1');
  assert.match(receipt, /RI-000001/);
});
