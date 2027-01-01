import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mapCustomerFromErp } from '../utils/egoClub';

test('EGO-03: el POS no convierte la clasificación comercial ni metadata en nivel EGO Club', () => {
    const mapped = mapCustomerFromErp({
        id: 'c-1',
        name: 'Cliente VIP',
        tier: null,
        loyalty_points: 0,
        metadata: {
            customerTier: 'VIP Gold',
            loyaltyPoints: 9999,
            loyaltyBalance: 9999,
        },
    });

    assert.equal(mapped.tier, undefined);
    assert.equal(mapped.loyaltyPoints, 0);
    assert.equal((mapped as any).metadata.customerTier, 'VIP Gold');
});

test('EGO-03: el POS conserva el nivel real y el progreso que entrega el ERP', () => {
    const progress = {
        tier: 'BLACK',
        tierName: 'Black',
        eligibleSpend: 26096.71,
        spendThreshold: 70800,
        nextTier: null,
        progressPercent: 100,
        isMaxTier: true,
    };
    const mapped = mapCustomerFromErp({
        id: 'c-2',
        name: 'Socio Black',
        tier: 'black',
        loyalty_points: 29115,
        loyaltyProgress: progress,
    });

    assert.equal(mapped.tier, 'BLACK');
    assert.equal(mapped.loyaltyPoints, 29115);
    assert.deepEqual(mapped.loyaltyProgress, progress);
});

test('EGO-03: el dashboard usa el progreso de gasto del ERP y no recalcula por puntos', () => {
    const dashboard = readFileSync(new URL('../components/LoyaltyDashboard.tsx', import.meta.url), 'utf8');
    const mapper = readFileSync(new URL('../utils/egoClub.ts', import.meta.url), 'utf8');

    assert.match(dashboard, /customer\.loyaltyProgress/);
    assert.match(dashboard, /remainingSpend/);
    assert.match(dashboard, /de gasto para alcanzar el nivel/);
    assert.doesNotMatch(dashboard, /minPointsOf|currentTierIdx|puntos para alcanzar|defaultLoyaltyTiers/);
    assert.doesNotMatch(mapper, /meta\.customerTier|meta\.loyaltyPoints|meta\.loyaltyBalance|metaCard/);
});
