// Fixture visual: monta la recepción WMS con datos de muestra. Sin POS, sin red.
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../../index.css';
import WmsReceptionPanel from '../../components/inventory/WmsReceptionPanel';
import type { BusinessConfig, Product, User, Warehouse } from '../../types';

// El panel pide `?wms=mock` en la URL para usar los JSON de muestra.
if (!window.location.search.includes('wms=mock')) {
  window.history.replaceState(null, '', `${window.location.pathname}?wms=mock`);
}

const products = [
  { id: 'local-blusa', external_code: 'ITEM-BLUSA', name: 'Blusa manga corta', sku: 'BL', barcode: '7461230012', price: 1250, category: 'Blusas', variants: [] },
  { id: 'local-pantalon', external_code: 'ITEM-PANTALON', name: 'Pantalón cargo', sku: 'PC', barcode: '7461230098', price: 1890, category: 'Pantalones', variants: [] },
] as unknown as Product[];

const warehouses = [{ id: 'wh_local', name: 'Almacén Central', code: 'AC' }] as unknown as Warehouse[];

const config = {
  terminals: [
    {
      id: 'T-02',
      config: {
        inventoryScope: { defaultSalesWarehouseId: 'wh_local' },
        wms: { requireLocation: false, defaultLocationId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
      },
    },
  ],
  inventoryScope: { defaultSalesWarehouseId: 'wh_local' },
} as unknown as BusinessConfig;

const currentUser = { id: 'user-1', name: 'María Pérez' } as unknown as User;

// Automatización para capturas: ?auto=LOCATION | REVIEW encadena los pasos.
const auto = new URLSearchParams(window.location.search).get('auto');
const clickByText = (text: string) => {
  const button = Array.from(document.querySelectorAll('button'))
    .find((candidate) => (candidate.textContent || '').trim() === text
      || (candidate.textContent || '').includes(text));
  button?.click();
  return Boolean(button);
};
if (auto) {
  window.setTimeout(() => {
    clickByText('Abrir recepción');
    window.setTimeout(() => {
      // Sube unidades para que "Siguiente" deje de estar deshabilitado.
      clickByText('＋');
      clickByText('＋');
      clickByText('＋');
      window.setTimeout(() => clickByText('Siguiente'), 200);
      if (auto === 'REVIEW') {
        window.setTimeout(() => clickByText('Siguiente'), 250);
      }
    }, 350);
  }, 350);
}

createRoot(document.getElementById('root')!).render(
  <div className="mx-auto w-full max-w-md bg-gray-50 p-3">
    <WmsReceptionPanel
      products={products}
      warehouses={warehouses}
      config={config}
      currentUser={currentUser}
      terminalId="T-02"
      onClose={() => {}}
    />
  </div>,
);
