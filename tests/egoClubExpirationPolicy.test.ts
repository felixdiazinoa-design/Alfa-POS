import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('D2: el POS no anuncia vencimiento de puntos y la política legal lo declara sin fecha', () => {
    const dashboard = readFileSync(new URL('../components/LoyaltyDashboard.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(dashboard, /31 de diciembre/);
    assert.match(dashboard, /no tiene vencimiento/);

    const settings = readFileSync(new URL('../components/LoyaltySettings.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(settings, /Vencimiento de Puntos \(Meses\)/);
    assert.match(settings, /Los puntos no vencen/);

    const legal = readFileSync(new URL('../constants/egoClubLegal.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(legal, /Los puntos tienen vigencia/);
    assert.match(legal, /no tiene fecha de vencimiento/);
});
