import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeLoyaltyConfig } from '../utils/terminalConfigSnapshot';

test('la configuración de lealtad conserva la tasa y los umbrales de cada nivel', () => {
  const config = normalizeLoyaltyConfig({
    isEnabled: true,
    earnRate: 0.05,
    redeemRate: 1,
    minRedemptionPoints: 1250,
    expirationMonths: 12,
    tiers: [
      { id: 'STANDARD', name: 'EGO Club', spendThreshold: 0, earnUnitsPer100: 5, minRedemptionUnits: 1250 },
      { id: 'BLACK', name: 'Black', spendThreshold: 70800, earnUnitsPer100: 15, minRedemptionUnits: 1250 },
    ],
  });
  assert.equal(config?.expirationMonths, 12);
  assert.equal(config?.tiers?.[0]?.earnUnitsPer100, 5);
  assert.equal(config?.tiers?.[1]?.spendThreshold, 70800);
  assert.equal(config?.tiers?.[1]?.earnUnitsPer100, 15);
  assert.equal(config?.tiers?.[1]?.minRedemptionUnits, 1250);
});
