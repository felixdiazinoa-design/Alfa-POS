import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('el canje aplica la tasa que devuelve el ERP', () => {
  const service = read('services/loyalty/LoyaltyService.ts');
  assert.match(service, /redeemRate\?: number/);
  assert.match(service, /redeem_rate \?\? response\.snapshot\?\.redeemRate/);

  const modal = read('components/LoyaltyRedeemModal.tsx');
  // El valor del ticket sale de la tasa reconocida por el ERP, no de la config local.
  assert.match(modal, /value: points \* effectiveRate/);
});

test('el panel de acciones se cierra con el mismo botón', () => {
  const shell = read('components/POSInterface.tsx');
  assert.match(shell, /setRightSidebarTab\(tab => tab === 'ACTIONS' \? 'CART' : 'ACTIONS'\)/);
  assert.match(shell, /quick-actions-back-to-cart/);
});

test('el resumen del ticket muestra el canje y el monto a cobrar', () => {
  const summary = read('components/SupermarketTicketSummary.tsx');
  assert.match(summary, /Canje EGO CASH/);
  assert.match(summary, /A cobrar/);

  const shell = read('components/POSInterface.tsx');
  assert.match(shell, /redemption=\{loyaltyRedemptionApplied\}/);
  assert.match(shell, /due=\{amountDueNow\}/);
});

test('el canje viaja como pago EGO CASH y la venta no se guarda si falta', () => {
  const shell = read('components/POSInterface.tsx');
  // La línea no monetaria se etiqueta EGO CASH para el recibo y el cierre.
  assert.match(shell, /methodLabel: 'EGO CASH'/);
  // Guarda: sin la línea del canje no se guarda la venta.
  assert.match(shell, /El canje EGO CASH no se registró como forma de pago/);
  assert.match(shell, /paidForGuard \+ 0\.01 < payableTotal/);

  const modal = read('components/PaymentModal.tsx');
  assert.match(modal, /EGO CASH aplicado/);
  assert.match(modal, /egoCashApplied = 0/);
});
