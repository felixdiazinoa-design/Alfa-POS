/**
 * Muestras del WMS tal como las entregó el ERP (2026-11-17).
 *
 * Sirven para construir y probar el lado POS mientras el puente sync no exista:
 * la UI de recepción por pasos y los mapeos se ejercitan contra estos objetos.
 * Se activan con `?wms=mock` en la URL o `ALFA_POS_WMS_MOCK=1`.
 */

import type { WmsLocation, WmsReceipt } from './wmsContract';

export const WMS_MOCK_TENANT_ID = '11111111-1111-1111-1111-111111111111';
export const WMS_MOCK_COMPANY_ID = '22222222-2222-2222-2222-222222222222';
export const WMS_MOCK_LOCAL_ID = '33333333-3333-3333-3333-333333333333';

export const WMS_MOCK_RECEIPT: WmsReceipt = {
  id: '9f8e7d6c-0000-0000-0000-000000000001',
  tenant_id: WMS_MOCK_TENANT_ID,
  company_id: WMS_MOCK_COMPANY_ID,
  local_id: WMS_MOCK_LOCAL_ID,
  warehouse_id: null,
  code: 'REC-20261117-140000',
  supplier_id: '44444444-4444-4444-4444-444444444444',
  supplier_name: 'Textiles del Norte S.A.',
  purchase_order_ref: 'OC-123',
  purchase_order_id: '55555555-5555-5555-5555-555555555555',
  purchase_order_code: 'OC-123',
  quarantine_location_id: '66666666-6666-6666-6666-666666666666',
  status: 'RECEIVING',
  expected_at: '2026-11-17T14:00:00.000Z',
  received_at: null,
  completed_at: null,
  notes: 'Camión llegó con un bulto roto',
  metadata: {},
  items: [
    {
      id: '77777777-7777-7777-7777-777777777777',
      item_id: 'ITEM-BLUSA',
      variant_sku: 'BL-M',
      purchase_order_item_id: '99999999-9999-9999-9999-999999999999',
      line_no: 1,
      expected_qty: 10,
      received_qty: 0,
      damaged_qty: 0,
      location_id: null,
      lot_code: 'L-2026-11-17',
      serial_code: null,
      expires_at: '2027-05-17',
      metadata: {},
    },
    {
      id: '88888888-8888-8888-8888-888888888888',
      item_id: 'ITEM-PANTALON',
      variant_sku: 'PC-32',
      line_no: 2,
      expected_qty: 8,
      received_qty: 0,
      damaged_qty: 0,
      location_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      lot_code: null,
      serial_code: null,
      expires_at: null,
      metadata: {},
    },
  ],
};

export const WMS_MOCK_LOCATIONS: WmsLocation[] = [
  {
    id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    tenant_id: WMS_MOCK_TENANT_ID,
    company_id: WMS_MOCK_COMPANY_ID,
    local_id: WMS_MOCK_LOCAL_ID,
    warehouse_id: null,
    code: 'MUELLE-01',
    zone: 'MUELLE',
    aisle: '01',
    module: null,
    level: null,
    position: null,
    location_type: 'DOCK',
    capacity_units: null,
    is_active: true,
    updated_at: '2026-11-17T10:00:00.000Z',
  },
  {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    tenant_id: WMS_MOCK_TENANT_ID,
    company_id: WMS_MOCK_COMPANY_ID,
    local_id: WMS_MOCK_LOCAL_ID,
    warehouse_id: null,
    code: 'A-01-01-02-B',
    zone: 'A',
    aisle: '01',
    module: '01',
    level: '02',
    position: 'B',
    location_type: 'STORAGE',
    capacity_units: 120,
    is_active: true,
    updated_at: '2026-11-17T10:00:00.000Z',
  },
  {
    id: '66666666-6666-6666-6666-666666666666',
    tenant_id: WMS_MOCK_TENANT_ID,
    company_id: WMS_MOCK_COMPANY_ID,
    local_id: WMS_MOCK_LOCAL_ID,
    warehouse_id: null,
    code: 'MERMAS-01',
    zone: 'MERMAS',
    aisle: '01',
    module: null,
    level: null,
    position: null,
    location_type: 'QUARANTINE',
    capacity_units: null,
    is_active: true,
    updated_at: '2026-11-17T10:00:00.000Z',
  },
];

/** Respuesta de la RPC de confirmación (tal como la describió el ERP). */
export const WMS_MOCK_CONFIRM_RESPONSE = {
  status: 'success',
  receipt_id: WMS_MOCK_RECEIPT.id,
  movements: 2,
  damaged_qty: 1,
  quarantine_movements: 1,
};

/** ¿El operario pidió trabajar con datos de muestra? */
export const isWmsMockModeEnabled = (): boolean => {
  try {
    if (typeof window === 'undefined') return false;
    if (window.location?.search?.includes('wms=mock')) return true;
    return window.localStorage.getItem('ALFA_POS_WMS_MOCK') === '1';
  } catch {
    return false;
  }
};
