import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { BusinessConfig, CartItem } from '../types';
import { calculateLoyaltyPointsPreview } from '../utils/loyaltyEngine';

const config = {
    taxRate: 0.18,
    taxes: [{ id: 'itbis', code: 'ITBIS', name: 'ITBIS', rate: 0.18 }],
    loyalty: {
        isEnabled: true,
        earnMode: 'UNIFIED',
        earnRate: 0.05,
        redeemRate: 1,
        minRedemptionPoints: 1250,
        expirationMonths: 0,
        excludedCategories: [],
        tiers: [
            { id: 'STANDARD', name: 'EGO Club', spendThreshold: 0, earnUnitsPer100: 5, minRedemptionUnits: 1250 },
            { id: 'GOLD', name: 'Gold', spendThreshold: 47720, earnUnitsPer100: 10, minRedemptionUnits: 1250 },
            { id: 'BLACK', name: 'Black', spendThreshold: 70800, earnUnitsPer100: 15, minRedemptionUnits: 1250 },
        ],
    },
} as unknown as BusinessConfig;

const sneaker = {
    id: 'shoe-1',
    cartId: 'line-1',
    name: 'Sneaker clásico',
    price: 6500,
    quantity: 1,
    appliedTaxIds: ['itbis'],
} as unknown as CartItem;

const preview = (customerTier: string | null, items: CartItem[] = [sneaker], discountAmount = 0) => calculateLoyaltyPointsPreview({
    items,
    config,
    customerTier,
    isTaxIncluded: true,
    discountAmount,
    terminalConfig: null,
    taxExempt: false,
    allowedTaxIds: undefined,
    transactionNetAmount: 5508.47,
    transactionTaxAmount: 991.53,
    transactionTotal: 6500,
});

test('EGO-02: la vista previa usa la tasa del nivel y la base neta del asiento', () => {
    assert.deepEqual(
        ['STANDARD', 'GOLD', 'BLACK'].map((tier) => preview(tier).points),
        [275, 550, 826],
    );
    assert.equal(preview('BLACK').eligibleBase, 5508.47);
    assert.equal(preview('BLACK').earnRate, 0.15);
});

test('EGO-02: un cliente sin membresía no proyecta puntos', () => {
    assert.equal(preview(null).points, 0);
    assert.equal(preview('').points, 0);
});

test('EGO-02: una línea en oferta se excluye completa de la base', () => {
    const discountedLine = {
        ...sneaker,
        id: 'shoe-2',
        cartId: 'line-2',
        price: 1000,
        quantity: 1,
        discountAmount: 100,
        adjustmentSource: 'MANUAL_DISCOUNT',
    } as unknown as CartItem;
    const result = calculateLoyaltyPointsPreview({
        items: [sneaker, discountedLine],
        config,
        customerTier: 'BLACK',
        isTaxIncluded: true,
        discountAmount: 0,
        terminalConfig: null,
        taxExempt: false,
        allowedTaxIds: undefined,
        transactionNetAmount: 6355.93,
        transactionTaxAmount: 1144.07,
        transactionTotal: 7500,
    });

    assert.ok(result.onOfferNet > 0);
    assert.equal(result.eligibleBase, Math.round((result.netSubtotal - result.onOfferNet + Number.EPSILON) * 100) / 100);
    assert.equal(result.points, Math.floor(result.eligibleBase * 0.15));
});

test('EGO-02: la UI usa la proyección autoritativa y no la tasa global ni el bruto', () => {
    const pos = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
    const dashboard = readFileSync(new URL('../components/LoyaltyDashboard.tsx', import.meta.url), 'utf8');
    const engine = readFileSync(new URL('../utils/loyaltyEngine.ts', import.meta.url), 'utf8');

    assert.match(pos, /calculateLoyaltyPointsPreview/);
    assert.match(pos, /customerTier: selectedCustomer\?\.tier/);
    assert.match(pos, /transactionNetAmount: Math\.round\(\(\(cartTotal - cartTax\)/);
    assert.doesNotMatch(pos, /calculatePointsEarned\(/);
    assert.doesNotMatch(engine, /config\.loyalty\.earnRate/);
    assert.doesNotMatch(dashboard, /1 punto<\/span> por cada/);
    assert.match(dashboard, /tierEarnUnits/);
    assert.match(dashboard, /EGO Cash/);
});
