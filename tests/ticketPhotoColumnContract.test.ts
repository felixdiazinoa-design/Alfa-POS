import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const posInterface = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
const ticketTable = readFileSync(new URL('../components/ProductTableSupermarket.tsx', import.meta.url), 'utf8');
const operationalSettings = readFileSync(new URL('../components/SettingsOperational.tsx', import.meta.url), 'utf8');
const types = readFileSync(new URL('../types.ts', import.meta.url), 'utf8');

test('la foto en las líneas del ticket es configurable y está apagada por defecto', () => {
  assert.equal(
    (types.match(/showProductImagesInTicket\?: boolean/g) || []).length >= 2,
    true,
    'la configuración debe existir en el tipo de terminal y en el tipo de negocio',
  );
  assert.match(posInterface, /showProductImagesInTicket: false/);
  assert.match(operationalSettings, /label="Visualizar imagen en el ticket"/);
  assert.match(operationalSettings, /config\.ux\?\.showProductImagesInTicket === true/);
  assert.match(operationalSettings, /onUpdate\('ux', 'showProductImagesInTicket', v\)/);
  assert.match(
    operationalSettings,
    /No cambia el ticket impreso/,
    'el ajuste debe aclarar que la foto es solo para el ticket en pantalla',
  );
});

test('la columna Foto solo se renderiza en pantalla cuando el ajuste está activo', () => {
  assert.match(ticketTable, /showProductImagesInTicket\?: boolean/);
  assert.match(ticketTable, /\{showProductImagesInTicket && \(/);
  assert.match(ticketTable, />Foto<\/th>/);
  assert.match(ticketTable, /resolveProductImageSrc\(item\)/);
  assert.match(ticketTable, /<img[\s\S]*?alt=\{item\.name\}/);
  assert.match(ticketTable, /<ImageOff size=\{15\} \/>/);
  assert.match(
    posInterface,
    /showProductImagesInTicket=\{uxConfig\.showProductImagesInTicket === true\}/,
    'el ticket debe recibir el ajuste efectivo de la terminal',
  );
});
