import assert from 'node:assert/strict';
import test from 'node:test';
import { installPosTestRuntime } from './helpers/posTestRuntime';

/**
 * Integración de la cola de reservas contra IndexedDB en memoria.
 * El transporte ERP se inyecta: se prueba el ciclo completo (encolar, enviar,
 * aplicar respuesta, reintentar, no duplicar) sin red ni credenciales.
 */

installPosTestRuntime();

import { ReservationSyncService, type ReservationEventTransport } from '../services/reservations/ReservationSyncService';
import { db } from '../utils/db';
import { initDatabase } from '../services/db';
import type { Reservation } from '../types';

class FakeTransport implements ReservationEventTransport {
  calls: Array<{ event_id: string; event_type: string; payload: Record<string, any> }> = [];
  handler: (event: { event_id: string; event_type: string; payload: Record<string, any> }) => Promise<any> = async () => ({});

  async pushReservationEvent(event: { event_id: string; event_type: string; payload: Record<string, any> }): Promise<any> {
    this.calls.push(event);
    return this.handler(event);
  }
}

const buildReservation = (): Reservation => ({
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
  terminalId: 'T1',
  createdAt: '2026-12-01T16:00:00.000Z',
  updatedAt: '2026-12-01T16:00:00.000Z',
  advancePayments: [{
    id: 'RA-1',
    method: 'CASH',
    methodId: 'cash',
    methodLabel: 'Efectivo',
    amount: 600,
    currencyCode: 'DOP',
    timestamp: '2026-12-01T16:00:00.000Z',
    cashMovementId: 'CM-ADV-RA-1',
  }],
});

const reset = async () => {
  localStorage.clear();
  await initDatabase();
  localStorage.setItem('clic_pos_feature_reservations_sync', 'true');
  await db.save('reservations', []);
  await db.save('reservationEvents', []);
};

const ctx = { terminalId: 'T1', storeId: 'STORE-1', customerRef: 'CUST-1' };

test('envía la reserva, guarda reservation_number y el recibo RI', async () => {
  await reset();
  const transport = new FakeTransport();
  transport.handler = async () => ({
    reservation_number: 'RSV-000001',
    advances: [{ advance_id: 'RA-1', receipt_number: 'RI-000001' }],
  });
  const service = new ReservationSyncService(transport);

  const reservation = buildReservation();
  await db.saveDocument('reservations', reservation);

  const event = await service.enqueueUpsert(reservation, ctx);
  assert.ok(event);
  assert.equal(event!.eventType, 'RESERVATION_UPSERT');

  const result = await service.flush();
  assert.equal(result.sent, 1);
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].event_type, 'RESERVATION_UPSERT');

  const stored = (await db.get('reservations') as Reservation[])[0];
  assert.equal(stored.reservationNumber, 'RSV-000001');
  assert.equal(stored.advancePayments?.[0].receiptNumber, 'RI-000001');

  const events = await db.get('reservationEvents') as any[];
  assert.equal(events[0].status, 'APPLIED');
});

test('dos cambios antes de enviar se coalescen en un solo evento', async () => {
  await reset();
  const transport = new FakeTransport();
  transport.handler = async () => ({ reservation_number: 'RSV-000001' });
  const service = new ReservationSyncService(transport);

  const reservation = buildReservation();
  await db.saveDocument('reservations', reservation);

  const first = await service.enqueueUpsert(reservation, ctx);
  const second = await service.enqueueUpsert({ ...reservation, updatedAt: '2026-12-01T17:00:00.000Z' }, ctx);

  assert.equal(first!.id, second!.id);
  assert.equal(second!.version, 2);

  await service.flush();
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].payload.version, 2);
});

test('409 RESERVATION_NOT_FOUND reintenta con backoff y luego aplica', async () => {
  await reset();
  const transport = new FakeTransport();
  let attempt = 0;
  transport.handler = async () => {
    attempt += 1;
    if (attempt === 1) {
      throw new Error('Operational sync failed: 409 Conflict — {"code":"RESERVATION_NOT_FOUND"}');
    }
    return { reservation_number: 'RSV-000001' };
  };
  const service = new ReservationSyncService(transport);

  const reservation = buildReservation();
  await db.saveDocument('reservations', reservation);
  await service.enqueueUpsert(reservation, ctx);

  const first = await service.flush();
  assert.equal(first.retried, 1);
  let events = await db.get('reservationEvents') as any[];
  assert.equal(events[0].status, 'RETRY_WAIT');
  assert.equal(events[0].attempts, 1);
  assert.ok(events[0].nextRetryAt);

  // Forzar el vencimiento del backoff sin esperar.
  events[0].nextRetryAt = new Date(Date.now() - 1000).toISOString();
  await db.save('reservationEvents', events);

  const second = await service.flush();
  assert.equal(second.sent, 1);
  const stored = (await db.get('reservations') as Reservation[])[0];
  assert.equal(stored.reservationNumber, 'RSV-000001');
});

test('422 RESERVATION_MINIMUM_ADVANCE_NOT_MET queda FAILED sin reintentar', async () => {
  await reset();
  const transport = new FakeTransport();
  transport.handler = async () => {
    throw new Error('Operational sync failed: 422 Unprocessable — {"code":"RESERVATION_MINIMUM_ADVANCE_NOT_MET"}');
  };
  const service = new ReservationSyncService(transport);

  const reservation = buildReservation();
  await db.saveDocument('reservations', reservation);
  await service.enqueueUpsert(reservation, ctx);

  const first = await service.flush();
  assert.equal(first.failed, 1);

  let events = await db.get('reservationEvents') as any[];
  assert.equal(events[0].status, 'FAILED');
  assert.equal(events[0].lastErrorCode, 'RESERVATION_MINIMUM_ADVANCE_NOT_MET');

  const stored = (await db.get('reservations') as Reservation[])[0];
  assert.match(String(stored.syncError), /RESERVATION_MINIMUM_ADVANCE_NOT_MET/);

  const second = await service.flush();
  assert.equal(second.sent + second.failed + second.retried, 0);
});

test('el cambio de estado viaja como RESERVATION_STATUS_CHANGED con versión', async () => {
  await reset();
  const transport = new FakeTransport();
  transport.handler = async () => ({ ok: true });
  const service = new ReservationSyncService(transport);

  const reservation = buildReservation();
  await db.saveDocument('reservations', reservation);
  await service.enqueueUpsert(reservation, ctx);
  await service.flush();

  await service.enqueueStatusChange({ ...reservation, status: 'CANCELLED' }, 'CANCELLED', {
    ...ctx,
    reason: 'Cliente desiste',
    refundMode: 'CASH',
  });
  await service.flush();

  const statusCall = transport.calls.find(call => call.event_type === 'RESERVATION_STATUS_CHANGED');
  assert.ok(statusCall);
  assert.equal(statusCall!.payload.status, 'CANCELLED');
  assert.equal(statusCall!.payload.version, 2);
  assert.equal(statusCall!.payload.reason, 'Cliente desiste');
});

test('con la bandera apagada no se encola nada', async () => {
  await reset();
  localStorage.setItem('clic_pos_feature_reservations_sync', 'false');
  const transport = new FakeTransport();
  const service = new ReservationSyncService(transport);

  const event = await service.enqueueUpsert(buildReservation(), ctx);
  assert.equal(event, null);
  const result = await service.flush();
  assert.equal(result.sent, 0);
});

test('la configuración de terminal tiene precedencia sobre el flag del build', async () => {
  await reset();
  const service = new ReservationSyncService(new FakeTransport());

  service.setTerminalEnabled(false);
  assert.equal(service.isEnabled(), false);

  service.setTerminalEnabled(true);
  assert.equal(service.isEnabled(), true);

  service.setTerminalEnabled(undefined);
  assert.equal(service.isEnabled(), true); // cae al flag del build (true en el test)
});
