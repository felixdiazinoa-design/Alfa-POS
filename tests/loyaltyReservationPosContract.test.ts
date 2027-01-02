import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const posInterface = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const loyaltyService = readFileSync(new URL('../services/loyalty/LoyaltyService.ts', import.meta.url), 'utf8');
const loyaltyModal = readFileSync(new URL('../components/LoyaltyRedeemModal.tsx', import.meta.url), 'utf8');
const transactionService = readFileSync(new URL('../services/transactionService.ts', import.meta.url), 'utf8');
const types = readFileSync(new URL('../types.ts', import.meta.url), 'utf8');

test('el POS reserva al iniciar el cobro, confirma antes de crear la venta y libera al cancelar', () => {
  assert.match(loyaltyService, /export const reserveLoyaltyPoints/);
  assert.match(loyaltyService, /export const confirmLoyaltyReservation/);
  assert.match(loyaltyService, /export const releaseLoyaltyReservation/);
  assert.match(loyaltyService, /'\/loyalty\/reservation\/reserve'/);
  assert.match(loyaltyService, /'\/loyalty\/reservation\/confirm'/);
  assert.match(loyaltyService, /'\/loyalty\/reservation\/release'/);

  assert.match(posInterface, /const ensureLoyaltyReservation = async/);
  assert.match(posInterface, /const confirmLoyaltyReservationForSale = async/);
  assert.match(posInterface, /points: loyaltyPointsApplied,\s*ticketTotal: amountBeforeRedemption/);
  assert.match(posInterface, /loyaltyReservationAttemptRef/);
  assert.match(posInterface, /clientReservationId: attempt\.clientReservationId/);
  assert.match(posInterface, /const loyaltySaleId = atomicLoyaltyRedemptionEnabled && loyaltyPointsApplied > 0/);
  assert.match(posInterface, /confirmLoyaltyReservationForSale\(loyaltySaleId\)/);
  assert.ok(
    posInterface.indexOf('confirmLoyaltyReservationForSale(loyaltySaleId)')
      < posInterface.indexOf('const txn = await withTimeout(transactionService.createTransaction({'),
    'la reserva debe confirmarse antes de registrar la venta',
  );
  assert.match(posInterface, /loyaltyReservationId: loyaltyReservationIdForSale/);
  assert.match(posInterface, /id: loyaltySaleId/);
  assert.match(posInterface, /releasePendingLoyaltyReservation\('Cobro cancelado'\)/);
  assert.match(posInterface, /releasePendingLoyaltyReservation\('No se pudo registrar la venta local', loyaltySaleId\)/);
  assert.match(posInterface, /loyaltyReservationRef\.current = null;/);
});

test('la reserva viaja en la transacción y la copia del POS muestra la nueva regla', () => {
  assert.match(types, /loyaltyReservationId\?: string/);
  assert.match(transactionService, /loyaltyReservationId: data\.loyaltyReservationId/);
  assert.match(loyaltyModal, /El saldo se reserva al iniciar el cobro y se descuenta al cobrar el ticket/);
  assert.match(loyaltyModal, /Si cancelas el cobro, se libera/);
});
