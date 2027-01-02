import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const posInterface = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const productTable = readFileSync(new URL('../components/ProductTableSupermarket.tsx', import.meta.url), 'utf8');
const summary = readFileSync(new URL('../components/SupermarketTicketSummary.tsx', import.meta.url), 'utf8');

test('Cobro en foco coloca cliente y opciones en el rail y deja el ticket a todo el ancho', () => {
  assert.match(posInterface, /useCobroFocoLayout/);
  assert.match(posInterface, /className="pos-c-rail"/);
  assert.match(posInterface, /data-testid="pos-c-rail-seller"/);
  assert.match(posInterface, /data-testid="pos-c-rail-customer"/);
  assert.match(posInterface, /data-testid="pos-c-rail-cart"/);
  assert.match(posInterface, /data-testid="pos-c-rail-service"/);
  assert.match(posInterface, /className="pos-c-ticket-area"/);
  assert.match(posInterface, /className="pos-c-client"/);
  assert.match(posInterface, /pos-c-rail-options/);
  assert.match(posInterface, /pos-c-rail-delete/);
  assert.match(posInterface, /pos-c-checkout-col/);
  const railStart = posInterface.indexOf('className="pos-c-rail"');
  const railEnd = posInterface.indexOf('</aside>', railStart);
  const rail = posInterface.slice(railStart, railEnd);
  assert.ok(rail.indexOf('pos-c-rail-user') < rail.indexOf('pos-c-client'));
  assert.ok(rail.indexOf('pos-c-client') < rail.indexOf('pos-c-rail-actions'));
  assert.ok(rail.indexOf('pos-c-rail-actions') < rail.indexOf('pos-c-rail-options'));
  assert.doesNotMatch(rail, /pos-c-rail-bottom/, 'el estado de conexión ya no vive dentro del rail');
  assert.match(posInterface, /pos-c-rail-bottom pos-c-checkout-status/);
  assert.ok(
    posInterface.indexOf('supermarket-checkout-buttons') < posInterface.indexOf('pos-c-rail-bottom pos-c-checkout-status'),
    'el estado de conexión debe quedar debajo de Salir/COBRAR',
  );
  assert.match(posInterface, /className="pos-c-client-meta-label">Vendedor</);
  assert.match(posInterface, /className="pos-c-client-vendor"/);
  assert.doesNotMatch(posInterface, /Progreso del cobro/i);
  assert.doesNotMatch(posInterface, /PASO 3 DE 3/i);
  assert.match(posInterface, /ELIMINAR TICKET/);
  assert.doesNotMatch(posInterface, /checkoutPaymentMethods|preferredPaymentMethodType|pos-c-pay-section/);
  assert.doesNotMatch(posInterface, /Método de pago/);
  assert.match(summary, /hideStatus\?: boolean/);
  assert.match(summary, /fiscalBadgeStyle\?: 'compact' \| 'prominent'/);
  assert.match(posInterface, /hideStatus=\{useCobroFocoLayout\}/);
  assert.match(posInterface, /fiscalBadgeStyle=\{useCobroFocoLayout \? 'prominent' : 'compact'\}/);
});

test('el ticket conserva la variante compacta disponible para otros contextos', () => {
  assert.match(productTable, /compact\?: boolean/);
  assert.match(productTable, /supermarket-ticket-table--compact/);
  assert.match(productTable, /\{!compact && \(/);
  assert.match(productTable, /\{compact && \(variant\.color \|\| variant\.size \|\| variant\.material\) && \(/);
  assert.match(productTable, /Talla \$\{variant\.size\}/);
  assert.match(productTable, /compact \? '58px' : '64px'/);
});

test('la pantalla de venta conserva el cobro existente sin selector de métodos', () => {
  assert.match(posInterface, /validateTerminalDocument\(config, terminalId, 'TICKET'\)/);
  assert.match(posInterface, /canProceedWithOperationalSession\(\)/);
  assert.match(posInterface, /proceedToCheckout\(\)/);
  assert.match(posInterface, /supermarket-checkout-buttons/);
  assert.doesNotMatch(posInterface, /initialMethodType=/);
});
