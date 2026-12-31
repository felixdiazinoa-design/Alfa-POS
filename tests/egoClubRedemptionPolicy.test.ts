import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { BusinessConfig } from '../types';
import { calculateRedemptionBounds, getMinRedemptionUnits } from '../utils/egoClub';

const tiers = [
    { id: 'STANDARD', name: 'Ego Club', minPoints: 0, minRedemptionUnits: 1250 },
    { id: 'GOLD', name: 'Gold', minPoints: 47720, minRedemptionUnits: 500 },
    { id: 'BLACK', name: 'Black', minPoints: 70800, minRedemptionUnits: 1250 },
];

const configWith = (minRedemptionPoints = 1250) => ({
    loyalty: {
        isEnabled: true,
        earnRate: 0.05,
        redeemRate: 1,
        minRedemptionPoints,
        expirationMonths: 0,
        excludedCategories: [],
        tiers,
    },
}) as unknown as BusinessConfig;

test('D1: con saldo sobre el umbral se puede canjear un monto menor al mínimo del nivel', () => {
    const bounds = calculateRedemptionBounds({
        availablePoints: 2000,
        ticketTotal: 500,
        config: configWith(),
        tier: 'STANDARD',
    });

    assert.equal(bounds.canRedeem, true);
    assert.equal(bounds.minUnits, 1250);
    assert.equal(bounds.minAmount, 1);
    assert.equal(bounds.max, 500);
});

test('D1: el saldo por debajo del umbral bloquea el canje', () => {
    const bounds = calculateRedemptionBounds({
        availablePoints: 1249,
        ticketTotal: 500,
        config: configWith(),
        tier: 'STANDARD',
    });

    assert.equal(bounds.canRedeem, false);
    assert.match(bounds.blockedReason || '', /1[.,]?250/);
});

test('D1: el umbral de canje sale del nivel del socio y no del mínimo global', () => {
    const config = configWith();
    assert.equal(getMinRedemptionUnits(config, 'GOLD'), 500);

    const bounds = calculateRedemptionBounds({
        availablePoints: 1000,
        ticketTotal: 500,
        config,
        tier: 'GOLD',
    });
    assert.equal(bounds.minUnits, 500);
    assert.equal(bounds.canRedeem, true);
    assert.equal(bounds.max, 500);
});

test('D1: si el nivel no declara mínimo, se usa el global', () => {
    const config = {
        loyalty: {
            isEnabled: true,
            earnRate: 0.05,
            redeemRate: 1,
            minRedemptionPoints: 1250,
            expirationMonths: 0,
            excludedCategories: [],
            tiers: [{ id: 'GOLD', name: 'Gold', minPoints: 47720 }],
        },
    } as unknown as BusinessConfig;

    assert.equal(getMinRedemptionUnits(config, 'GOLD'), 1250);
});

test('D1: el modal no trata el umbral como monto mínimo y explica la regla', () => {
    const source = readFileSync(new URL('../components/LoyaltyRedeemModal.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /serverMin|underMin|effectiveMin/);
    assert.match(source, /Saldo mínimo/);
    assert.match(source, /desde 1 punto/);
});
