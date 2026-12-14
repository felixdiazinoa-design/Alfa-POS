import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../services/setup/erpTerminalSetup.ts', import.meta.url), 'utf8');

/**
 * El takeover del ERP exige una solicitud PENDING para el terminal elegido.
 * `bootstrap/check` la crea para el terminal ligado al device, así que al
 * cambiar de caja el POS debe registrar el intento contra el terminal objetivo
 * antes de pedir el takeover.
 */
test('el POS registra la solicitud del terminal elegido antes del takeover', () => {
  const helperIndex = source.indexOf('const prewarmTerminalTakeoverRequest = async () => {');
  const callIndex = source.indexOf('await prewarmTerminalTakeoverRequest();');
  const takeoverIndex = source.indexOf('/takeover`');

  assert.ok(helperIndex >= 0, 'falta el helper prewarmTerminalTakeoverRequest');
  assert.ok(callIndex > helperIndex, 'el helper debe invocarse en el flujo de binding');
  assert.ok(takeoverIndex > callIndex, 'la solicitud debe registrarse antes del takeover');
});

test('la solicitud previa apunta al terminal seleccionado, no al del device', () => {
  const start = source.indexOf('const prewarmTerminalTakeoverRequest');
  const end = source.indexOf('await prewarmTerminalTakeoverRequest();', start);
  const body = source.slice(start, end);

  assert.match(body, /erp_terminal_id: targetErpTerminalId/);
  assert.match(body, /terminal_id: targetErpTerminalId/);
  assert.match(body, /device_id: input\.posDeviceId/);
  assert.match(body, /a\?\.httpStatus === 403|httpStatus === 403/);
});
