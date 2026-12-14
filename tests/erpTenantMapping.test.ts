import assert from 'node:assert/strict';
import test from 'node:test';
import { installPosTestRuntime } from './helpers/posTestRuntime';

installPosTestRuntime();

import { findMappedErpTenant } from '../services/setup/erpTerminalSetup';

/**
 * Regresión del tenant duplicado del ERP:
 * con dos tenants del mismo nombre, el match por slug (mal formado por la ñ)
 * elegía el que no tiene cajas y el POS rechazaba la lista por "tenant
 * distinto". El id ERP debe tener prioridad.
 */

const ERP_TENANT_ID = '76427806-3a64-450e-a875-12568eb486ba';
const CLOUD_ADMIN_TENANT_ID = '873ac7a8-2f88-4d1a-9019-d4184b77cb9a';

const tenants = [
  {
    id: ERP_TENANT_ID,
    name: 'Nuñez Retial Investment',
    company_ref: 'nunez_retail_investment',
    activation: { tenant_id: ERP_TENANT_ID, cloud_admin_tenant_id: CLOUD_ADMIN_TENANT_ID },
    terminals: 3,
  },
  {
    id: '033cdb67-54ec-4e8a-b4d9-3e89a7176b7a',
    name: 'Nuñez Retial Investment',
    company_ref: 'nu_ez_retial_investment',
    activation: { tenant_id: '033cdb67-54ec-4e8a-b4d9-3e89a7176b7a', cloud_admin_tenant_id: null },
    terminals: 0,
  },
];

test('el id ERP manda sobre el slug mal formado', () => {
  const matched = findMappedErpTenant(tenants, {
    tenantId: ERP_TENANT_ID,
    tenantSlug: 'nu_ez_retial_investment',
  });
  assert.equal(matched?.id, ERP_TENANT_ID);
});

test('también resuelve cuando la sesión trae el id de Cloud Admin', () => {
  const matched = findMappedErpTenant(tenants, { tenantId: CLOUD_ADMIN_TENANT_ID });
  assert.equal(matched?.id, ERP_TENANT_ID);
});

test('sin match por id cae al slug y devuelve el duplicado', () => {
  const matched = findMappedErpTenant(tenants, {
    tenantId: 'desconocido',
    tenantSlug: 'nu_ez_retial_investment',
  });
  assert.equal(matched?.id, '033cdb67-54ec-4e8a-b4d9-3e89a7176b7a');
});

test('sin identidad no inventa tenant', () => {
  assert.equal(findMappedErpTenant(tenants, {}), null);
});
