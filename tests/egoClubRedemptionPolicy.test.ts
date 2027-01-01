import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { BusinessConfig } from '../types';
import {
    calculateAppliedRedemption,
    calculateRedemptionBounds,
    getMinRedemptionUnits,
} from '../utils/egoClub';
import { getAtomicLoyaltyRedemptionAvailability } from '../utils/erpDiagnostics';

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

test('EGO-11: el canje aplicado se limita al importe pendiente y a los puntos confirmados', () => {
    const applied = calculateAppliedRedemption({
        redemption: { customerId: 'c-1', points: 1000, redeemRate: 1 },
        customerId: 'c-1',
        amountBeforeRedemption: 500,
    });
    assert.deepEqual(applied, { points: 500, value: 500 });
});

test('EGO-11: con tasa distinta de 1 se aplican sólo puntos completos', () => {
    const applied = calculateAppliedRedemption({
        redemption: { customerId: 'c-1', points: 1000, redeemRate: 1.5 },
        customerId: 'c-1',
        amountBeforeRedemption: 100,
    });
    assert.deepEqual(applied, { points: 66, value: 99 });
});

test('EGO-11: un canje de otro cliente o sin importe pendiente no se aplica', () => {
    assert.deepEqual(calculateAppliedRedemption({
        redemption: { customerId: 'c-1', points: 100, redeemRate: 1 },
        customerId: 'c-2',
        amountBeforeRedemption: 500,
    }), { points: 0, value: 0 });
    assert.deepEqual(calculateAppliedRedemption({
        redemption: { customerId: 'c-1', points: 100, redeemRate: 1 },
        customerId: 'c-1',
        amountBeforeRedemption: 0,
    }), { points: 0, value: 0 });
});

test('EGO-11: el modal atómico deja el canje pendiente al cobrar', () => {
    const modal = readFileSync(new URL('../components/LoyaltyRedeemModal.tsx', import.meta.url), 'utf8');
    assert.match(modal, /pending:\s*true/);
    assert.match(modal, /isErpAtomicLoyaltyRedemptionFlagEnabled/);
    assert.match(modal, /Si abandonas el ticket, no se descuentan/);
});

test('EGO-11: la bandera del canje atómico exige conexión', () => {
    const previous = process.env.VITE_ERP_SUPPORTS_ATOMIC_LOYALTY_REDEMPTION;
    delete process.env.VITE_ERP_SUPPORTS_ATOMIC_LOYALTY_REDEMPTION;
    assert.equal(getAtomicLoyaltyRedemptionAvailability(true).enabled, false);

    process.env.VITE_ERP_SUPPORTS_ATOMIC_LOYALTY_REDEMPTION = 'true';
    const offline = getAtomicLoyaltyRedemptionAvailability(false);
    assert.equal(offline.enabled, false);
    assert.match(offline.reason || '', /Sin conexión/);
    assert.equal(getAtomicLoyaltyRedemptionAvailability(true).enabled, true);

    if (previous === undefined) delete process.env.VITE_ERP_SUPPORTS_ATOMIC_LOYALTY_REDEMPTION;
    else process.env.VITE_ERP_SUPPORTS_ATOMIC_LOYALTY_REDEMPTION = previous;
});

test('EGO-11: la venta persiste el canje y envía los puntos usados', () => {
    const transactionService = readFileSync(
        new URL('../services/transactionService.ts', import.meta.url),
        'utf8',
    );
    const posInterface = readFileSync(
        new URL('../components/POSInterface.tsx', import.meta.url),
        'utf8',
    );
    assert.match(transactionService, /loyaltyRedemption: data\.loyaltyRedemption/);
    assert.match(transactionService, /loyaltyPointsUsed: data\.loyaltyPointsUsed/);
    assert.match(posInterface, /loyaltyPointsUsed: loyaltyPointsApplied > 0 \? loyaltyPointsApplied : undefined/);
    assert.match(posInterface, /const hasReturnLines = cart\.some/);
    assert.match(posInterface, /!hasReturnLines/);
});
