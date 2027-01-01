import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const posSource = readFileSync(
  new URL('../components/POSInterface.tsx', import.meta.url),
  'utf8'
);
const modalSource = readFileSync(
  new URL('../components/PaymentModal.tsx', import.meta.url),
  'utf8'
);

test('el desglose de cobro muestra EGO CASH como forma de pago aplicada y no la deja eliminar', () => {
  assert.match(modalSource, /preAppliedPayments\?: PaymentEntry\[\];/);
  assert.ok(modalSource.includes('preAppliedPaymentsSafe.map(payment => ({ ...payment }))'));
  assert.match(modalSource, /preAppliedPaymentIds\.has\(id\)\) return;/);
  assert.match(modalSource, /isPreAppliedPayment \? \(/);
  assert.match(modalSource, /hasPreAppliedPayments \? 'Total del Ticket' : 'Total a Cobrar'/);
  assert.match(modalSource, /EGO CASH aplicado:/);
  assert.match(modalSource, /case 'LOYALTY':\s*return Coins;/);
  assert.match(modalSource, /case 'LOYALTY':\s*return 'EGO CASH';/);
});

test('el POS pasa el total previo al canje y la línea EGO CASH sin duplicarla en la venta', () => {
  assert.match(
    posSource,
    /const buildLoyaltyCashPaymentEntry = \(redemptionId: string, points: number, value: number\): PaymentEntry => \(\{[\s\S]*?method: 'LOYALTY',[\s\S]*?methodLabel: `EGO CASH \(\$\{points\.toLocaleString\('es-DO'\)\} pts\)`/
  );
  assert.match(
    posSource,
    /const loyaltyCashPaymentsForCheckout = useMemo<PaymentEntry\[\]>\(\(\) => \{[\s\S]*?buildLoyaltyCashPaymentEntry\(loyaltyRedemption\.id, loyaltyPointsApplied, loyaltyRedemptionApplied\)/
  );
  assert.match(posSource, /<UnifiedPaymentModal total=\{amountBeforeRedemption\}/);
  assert.match(posSource, /preAppliedPayments=\{loyaltyCashPaymentsForCheckout\}/);
  assert.match(posSource, /const hasPreAppliedLoyaltyPayment = Boolean\(expectedRedemptionPaymentId\)/);
  assert.match(posSource, /const redemptionPayment: PaymentEntry\[\] = loyaltyRedemptionApplied > 0 && loyaltyRedemption && !hasPreAppliedLoyaltyPayment/);
  assert.match(posSource, /const paymentsForTransaction = \[\s*\.\.\.incomingPayments,/);
});
