import assert from 'node:assert/strict';
import test from 'node:test';

if (!(globalThis as any).localStorage) {
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
}

import { DEFAULT_TERMINAL_CONFIG } from '../constants';
import {
  DEFAULT_FISCAL_PROVIDERS,
  getEffectiveFiscalComplianceConfig,
  getFiscalProviderConfig,
  getFiscalProviderLabel,
  normalizeFiscalProviderId,
} from '../utils/fiscal/fiscalHelpers';

const loadFiscalService = () => import('../services/fiscal/fiscalService');

test('normalizeFiscalProviderId and label support NUNEZ', () => {
  assert.equal(normalizeFiscalProviderId('NUNEZ'), 'NUNEZ');
  assert.equal(normalizeFiscalProviderId(' nunez '), 'NUNEZ');
  assert.equal(getFiscalProviderLabel('NUNEZ'), 'Nuñez Retail e-CF');

  const nunezDefault = DEFAULT_FISCAL_PROVIDERS.find((p) => p.id === 'NUNEZ');
  assert.ok(nunezDefault);
  assert.equal(nunezDefault.displayName, 'Nuñez Retail e-CF');
  assert.equal(nunezDefault.deliveryMode, 'DELEGATED_ERP');
});

test('getEffectiveFiscalComplianceConfig resolves NUNEZ terminal snapshot with environment 0/1/2 and DELEGATED_ERP', () => {
  const terminalConfig = {
    ...structuredClone(DEFAULT_TERMINAL_CONFIG),
    fiscal: {
      ...structuredClone(DEFAULT_TERMINAL_CONFIG.fiscal),
      enabled: true,
      mode: 'ECF',
      providerId: 'NUNEZ',
      environment: 2,
      credentialKey: '131000001',
    },
  } as any;

  const effective = getEffectiveFiscalComplianceConfig(null, terminalConfig);
  assert.equal(effective.mode, 'ECF');
  assert.equal(effective.defaultProvider, 'NUNEZ');

  const provider = getFiscalProviderConfig(effective, 'NUNEZ');
  assert.equal(provider.environment, 2);
  assert.equal(provider.deliveryMode, 'DELEGATED_ERP');
  assert.equal(provider.credentialKey, '131000001');
});

test('normalizeFiscalProviderResponse maps NUNEZ codigo 1/2/3/4 and response fields', async () => {
  const { normalizeFiscalProviderResponse } = await loadFiscalService();
  const accepted = normalizeFiscalProviderResponse(
    {
      success: true,
      trackId: 'TRK-100',
      codigoSeguridad: 'ABC123',
      estado: 'Aceptado',
      codigo: 1,
      encf: 'E310000000001',
      pdfBase64: 'JVBERi0xLjQ=',
      qrCode: 'https://dgii.gov.do/qr?1',
    },
    'NUNEZ'
  );
  assert.equal(accepted.success, true);
  assert.equal(accepted.pending, false);
  assert.equal(accepted.statusCode, 1);
  assert.equal(accepted.providerTransactionId, 'TRK-100');
  assert.equal(accepted.securityCode, 'ABC123');
  assert.equal(accepted.eNCF, 'E310000000001');
  assert.equal(accepted.pdfBase64, 'JVBERi0xLjQ=');
  assert.equal(accepted.qrCode, 'https://dgii.gov.do/qr?1');

  const pending = normalizeFiscalProviderResponse(
    {
      success: true,
      raw: {
        trackId: 'TRK-200',
        estado: 'EnProceso',
        codigo: 3,
      },
    },
    'NUNEZ'
  );
  assert.equal(pending.pending, true);
  assert.equal(pending.statusCode, 3);
  assert.equal(pending.providerTransactionId, 'TRK-200');

  const rejected = normalizeFiscalProviderResponse(
    {
      success: false,
      raw: {
        codigo: 2,
        estado: 'Rechazado',
        mensajesDGII: ['RNC emisor inválido'],
      },
    },
    'NUNEZ'
  );
  assert.equal(rejected.success, false);
  assert.equal(rejected.pending, false);
  assert.equal(rejected.statusCode, 2);
  assert.match(rejected.message || '', /RNC emisor inválido/);

  const conditional = normalizeFiscalProviderResponse(
    {
      success: false,
      codigo: 4,
      estado: 'Aceptado Condicional',
      trackId: 'TRK-400',
    },
    'NUNEZ'
  );
  assert.equal(conditional.success, true);
  assert.equal(conditional.pending, false);
  assert.equal(conditional.statusCode, 4);
});

test('issueFiscalDocument and getFiscalDocumentStatus route NUNEZ through ERP /api/fiscal without local credentials', async () => {
  const { getFiscalDocumentStatus, issueFiscalDocument } = await loadFiscalService();
  const prevWindow = (globalThis as any).window;
  const prevStorage = (globalThis as any).localStorage;
  const prevFetch = globalThis.fetch;

  const calls: Array<{ url: string; method: string; body?: any }> = [];

  (globalThis as any).window = {
    location: { origin: 'http://localhost:5173', protocol: 'http:', hostname: 'localhost' },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as any).localStorage = {
    getItem: (key: string) => (key === 'CLIC_ERP_BASE_URL' ? 'https://erp.example.com' : null),
    setItem: () => {},
    removeItem: () => {},
  };

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: urlStr, method, body });

    if (urlStr.includes('/documents/issue')) {
      return new Response(
        JSON.stringify({
          success: true,
          providerId: 'NUNEZ',
          environment: 2,
          documentCode: 'E31',
          providerTransactionId: 'TRK-NUNEZ-1',
          codigo: 3,
          estado: 'EnProceso',
          codigoSeguridad: 'SEC999',
          encf: 'E310000000010',
          message: 'EnProceso',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        providerId: 'NUNEZ',
        environment: 2,
        providerTransactionId: 'TRK-NUNEZ-1',
        codigo: 1,
        estado: 'Aceptado',
        codigoSeguridad: 'SEC999',
        message: 'Aceptado',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const issued = await issueFiscalDocument({
      providerId: 'NUNEZ',
      environment: 2,
      credentialKey: '131000001',
      deliveryMode: 'DELEGATED_ERP',
      companyInfo: { name: 'Alfa Demo', rnc: '131000001' } as any,
      transaction: {
        id: 'tx-1',
        date: '2026-12-13T10:00:00.000Z',
        total: 1180,
        ncfType: 'E31',
        electronicNcf: 'E310000000010',
        items: [{ id: 'p-1', name: 'Producto', quantity: 1, price: 1180 }],
        payments: [{ method: 'CASH', amount: 1180 }],
      } as any,
    });

    assert.equal(calls[0].url, 'https://erp.example.com/api/fiscal/documents/issue');
    assert.equal(calls[0].body.providerId, 'NUNEZ');
    assert.equal(calls[0].body.environment, 2);
    assert.equal(calls[0].body.authToken, undefined);
    assert.equal(issued.pending, true);
    assert.equal(issued.providerTransactionId, 'TRK-NUNEZ-1');
    assert.equal(issued.securityCode, 'SEC999');

    const status = await getFiscalDocumentStatus(
      'NUNEZ',
      2,
      'TRK-NUNEZ-1',
      { name: 'Alfa Demo', rnc: '131000001' } as any,
      '131000001',
      'DELEGATED_ERP'
    );

    assert.equal(calls[1].url, 'https://erp.example.com/api/fiscal/documents/status?providerId=NUNEZ&environment=2&providerTransactionId=TRK-NUNEZ-1&companyRnc=131000001&credentialKey=131000001');
    assert.equal(status.success, true);
    assert.equal(status.pending, false);
    assert.equal(status.statusCode, 1);

    // Allow any background db adapter init microtasks to settle while localStorage mock is active
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).localStorage = prevStorage ?? { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    globalThis.fetch = prevFetch;
  }
});
