import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const posInterface = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const productTable = readFileSync(new URL('../components/ProductTableSupermarket.tsx', import.meta.url), 'utf8');
const paymentModal = readFileSync(new URL('../components/PaymentModal.tsx', import.meta.url), 'utf8');
const summary = readFileSync(new URL('../components/SupermarketTicketSummary.tsx', import.meta.url), 'utf8');

test('Cobro en foco usa rail de acciones y coloca el cliente sobre el cobro', () => {
  assert.match(posInterface, /useCobroFocoLayout/);
  assert.match(posInterface, /className="pos-c-rail"/);
  assert.match(posInterface, /data-testid="pos-c-rail-seller"/);
  assert.match(posInterface, /data-testid="pos-c-rail-customer"/);
  assert.match(posInterface, /data-testid="pos-c-rail-cart"/);
  assert.match(posInterface, /data-testid="pos-c-rail-service"/);
  assert.match(posInterface, /className="pos-c-ticket-area"/);
  assert.match(posInterface, /className="pos-c-client"/);
  assert.match(posInterface, /pos-c-checkout-col/);
  assert.ok(
    posInterface.indexOf('className="pos-c-client"') < posInterface.indexOf('className="pos-c-checkout-head"'),
    'la ficha del cliente debe ir antes del bloque de cobro',
  );
  assert.doesNotMatch(posInterface, /Progreso del cobro/i);
  assert.doesNotMatch(posInterface, /PASO 3 DE 3/i);
  assert.match(posInterface, /ELIMINAR TICKET/);
  assert.match(posInterface, /pos-c-pay-danger/);
  assert.match(summary, /hideStatus\?: boolean/);
  assert.match(posInterface, /hideStatus=\{useCobroFocoLayout\}/);
});

test('el ticket compacto resume las variantes y conserva las acciones de línea', () => {
  assert.match(productTable, /compact\?: boolean/);
  assert.match(productTable, /supermarket-ticket-table--compact/);
  assert.match(productTable, /\{!compact && \(/);
  assert.match(productTable, /\{compact && \(variant\.color \|\| variant\.size \|\| variant\.material\) && \(/);
  assert.match(productTable, /Talla \$\{variant\.size\}/);
  assert.match(productTable, /compact \? '58px' : '52px'/);
});

test('el método elegido en la pantalla de venta se aplica al abrir el cobro', () => {
  assert.match(posInterface, /initialMethodType=\{preferredPaymentMethodType \|\| undefined\}/);
  assert.match(posInterface, /checkoutPaymentMethods/);
  assert.match(paymentModal, /initialMethodType\?: PaymentMethod/);
  assert.match(paymentModal, /configuredMethods\.find\(method => method\.type === initialMethodType\)/);
  assert.match(paymentModal, /setActiveMethodKey\(preferred\.key\)/);
});
