import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const syncManager = () => readFileSync(new URL('../services/sync/SyncManager.ts', import.meta.url), 'utf8');

test('la caja aplica los clientes del snapshot del ERP', () => {
  const source = syncManager();

  // Sin esta ingesta las tarjetas EGO CASH nacidas en el ERP nunca llegan al POS.
  assert.match(source, /private async applySnapshotCustomers\(rows: unknown\[\]\)/);
  assert.match(source, /mapCustomersFromErp\(rows\)/);
  assert.match(source, /this\.collectSnapshotMasterRows\(snapshot, \['customers'\]\)/);
});

test('el arranque pide los clientes al ERP', () => {
  const source = syncManager();
  assert.match(source, /masterScopes: \['pos_users', 'users', 'pos_roles', 'roles', 'customers'\]/);
});

test('la ingesta de clientes conserva lo local y avisa a la UI', () => {
  const source = syncManager();

  // Upsert por id: lo creado en la caja no se borra y el ERP manda en sus campos.
  assert.match(source, /current \? \{ \.\.\.current, \.\.\.customer \} : customer/);
  assert.match(source, /window\.dispatchEvent\(new CustomEvent\('customersUpdated'\)\)/);
});
