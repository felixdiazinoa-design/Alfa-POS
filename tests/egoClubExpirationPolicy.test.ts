import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mapCustomerFromErp } from '../utils/egoClub';

test('la vigencia de EGO Cash es de 12 meses, se renueva y avisa a los 60, 30 y 7 días', () => {
    const dashboard = readFileSync(new URL('../components/LoyaltyDashboard.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(dashboard, /no tiene vencimiento/);
    assert.match(dashboard, /SALDO EGO CASH/);
    assert.match(dashboard, /Gana EGO Cash/);
    assert.match(dashboard, /Tu EGO Cash <span[^>]*>vence el \{expiryLabel\}/);
    assert.match(dashboard, /Se renueva con cada compra o canje válido/);
    assert.match(dashboard, /Avisos a los 60, 30 y 7 días/);

    const settings = readFileSync(new URL('../components/LoyaltySettings.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(settings, /Los puntos no vencen/);
    assert.match(settings, /Vigencia de 12 meses/);
    assert.match(settings, /se renueva con cada compra o canje válido/);
    assert.match(settings, /60, 30 y 7 días/);
    assert.match(settings, /loyalty: \{ \.\.\.loyaltyConfig, expirationMonths: 12 \}/);

    const legal = readFileSync(new URL('../constants/egoClubLegal.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(legal, /no tiene fecha de vencimiento/);
    assert.match(legal, /12 meses sin actividad válida/);
    assert.match(legal, /60, 30 y 7 días/);
});

test('la caja mapea la vigencia enviada por el ERP y la muestra en la tarjeta del socio', () => {
    const mapped = mapCustomerFromErp({
        id: 'customer-expiry',
        loyalty_points: 2000,
        loyalty_expires_at: '2028-01-02T12:00:00.000Z',
        loyalty_last_activity_at: '2027-01-02T12:00:00.000Z',
        tier: 'GOLD',
    });
    assert.equal(mapped.loyaltyPoints, 2000);
    assert.equal(mapped.loyaltyExpiresAt, '2028-01-02T12:00:00.000Z');
    assert.equal(mapped.loyaltyLastActivityAt, '2027-01-02T12:00:00.000Z');
    assert.equal((mapped as any).loyalty_expires_at, undefined);

    const card = readFileSync(new URL('../components/EgoClubCard.tsx', import.meta.url), 'utf8');
    assert.match(card, /Saldo EGO Cash/);
    assert.match(card, /Vence: \$\{expiry\}/);
    assert.match(card, /Gana EGO Cash en cada compra/);
    assert.match(card, /Utiliza tu EGO Cash en tu próxima visita/);
});

test('el saldo EGO Cash usa una unidad compacta para no montarse sobre el número', () => {
    const dashboard = readFileSync(new URL('../components/LoyaltyDashboard.tsx', import.meta.url), 'utf8');
    assert.match(dashboard, /SALDO EGO CASH/);
    assert.match(dashboard, /uppercase tracking-widest">PTS<\/span>/);
    assert.doesNotMatch(dashboard, /uppercase tracking-widest">EGO CASH<\/span>/);
});
