/**
 * Guardia de orden de hooks en `App.tsx`.
 *
 * `App` tiene returns tempranos (visor de cliente, licencia, autorización de
 * terminal y carga de datos). Cualquier hook declarado DESPUÉS de esos returns
 * cambia el número de hooks entre renders y React lanza
 * "Rendered more hooks than during the previous render": la app queda en
 * pantalla en blanco justo cuando termina de cargar.
 *
 * Ese fue el bug de 1.1.429 (el sync de la PDA se declaró junto a `renderView`).
 * Esta prueba lee el archivo y falla si vuelve a pasar.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const HOOK_CALL = /\buse(?:State|Effect|Memo|Callback|Ref|LayoutEffect|Reducer|Context)\s*\(/g;

test('App.tsx no declara hooks después del primer return temprano', () => {
  const source = read('App.tsx');

  const markerIndex = source.indexOf('// --- VIEW RENDERING LOGIC ---');
  assert.ok(markerIndex > 0, 'No se encontró el marcador de renderizado de App.tsx');

  const afterMarker = source.slice(markerIndex);
  const hooksAfterMarker = afterMarker.match(HOOK_CALL) || [];

  assert.deepEqual(
    hooksAfterMarker,
    [],
    `Hay hooks declarados después del bloque de returns tempranos: ${hooksAfterMarker.join(', ')}`,
  );
});

test('todos los returns tempranos de App.tsx están después de las declaraciones de hooks', () => {
  const source = read('App.tsx');
  const lines = source.split('\n');

  const firstEarlyReturn = lines.findIndex((line) => line.startsWith('  if (isCustomerDisplaySurface())'));
  assert.ok(firstEarlyReturn > 0, 'No se encontró el primer return temprano de App.tsx');

  const tail = lines.slice(firstEarlyReturn).join('\n');
  const hooksInTail = tail.match(HOOK_CALL) || [];

  assert.deepEqual(hooksInTail, [], `Hooks después del return temprano: ${hooksInTail.join(', ')}`);
});

test('la recepción móvil tampoco declara hooks después de su return de listado', () => {
  const source = read('components/inventory/MobileReception.tsx');
  const lines = source.split('\n');

  const firstEarlyReturn = lines.findIndex((line) => line.startsWith('  if (!selectedDocument) {'));
  assert.ok(firstEarlyReturn > 0, 'No se encontró el return de listado en MobileReception.tsx');

  const tail = lines.slice(firstEarlyReturn).join('\n');
  const hooksInTail = tail.match(HOOK_CALL) || [];

  assert.deepEqual(hooksInTail, [], `Hooks después del return de listado: ${hooksInTail.join(', ')}`);
});
