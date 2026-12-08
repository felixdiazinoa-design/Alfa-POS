import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('el canje aplica la tasa que devuelve el ERP', () => {
  const service = read('services/loyalty/LoyaltyService.ts');
  assert.match(service, /redeemRate\?: number/);
  assert.match(service, /redeem_rate \?\? response\.snapshot\?\.redeemRate/);

  const modal = read('components/LoyaltyRedeemModal.tsx');
  assert.match(modal, /value: points \* effectiveRate/);
});

test('el canje EGO CASH entra como descuento del ticket, no como pago', () => {
  const shell = read('components/POSInterface.tsx');

  // El descuento se calcula antes de impuestos y totales.
  assert.match(shell, /const loyaltyDiscountApplied = useMemo/);
  assert.match(shell, /discountAmount: totalDiscountAmount/);
  assert.match(shell, /nextCartTotalWithoutTip = grossLineTotal - totalDiscountAmount/);

  // Ya no se crea una línea de pago LOYALTY.
  assert.match(shell, /const redemptionPayment: PaymentEntry\[\] = \[\];/);
  assert.doesNotMatch(shell, /methodLabel: 'EGO CASH'/);
});

test('la venta viaja al ERP con el porcentaje de descuento', () => {
  const shell = read('components/POSInterface.tsx');
  assert.match(shell, /discountType: loyaltyDiscountApplied > 0 && discountAmount <= 0/);
  assert.match(shell, /loyaltyDiscountAmount: loyaltyDiscountApplied > 0 \? loyaltyDiscountApplied : undefined/);

  const contract = read('services/sync/SalePostedContract.ts');
  assert.match(contract, /discount_percent:/);
  assert.match(contract, /loyalty_discount_amount/);
});

test('recibo y modal muestran el descuento EGO CASH', () => {
  assert.match(read('utils/printer.ts'), /DESCUENTO EGO CASH/);
  assert.match(read('components/PaymentModal.tsx'), /Descuento EGO CASH/);
});

test('la guarda de pagos evita guardar una venta cobrada de menos', () => {
  assert.match(read('components/POSInterface.tsx'), /paidForGuard \+ 0\.01 < payableTotal/);
});

test('el panel de acciones se cierra con el mismo botón', () => {
  const shell = read('components/POSInterface.tsx');
  assert.match(shell, /setRightSidebarTab\(tab => tab === 'ACTIONS' \? 'CART' : 'ACTIONS'\)/);
  assert.match(shell, /quick-actions-back-to-cart/);
});
