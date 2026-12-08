import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identifyCard } from '../utils/cardIdentity';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const customer = {
    id: 'cust-1',
    name: 'Ana Pérez',
    loyaltyPoints: 1250,
    metadata: { loyaltyCards: [{ cardNumber: 'EGO-4821-9930' }] },
} as any;

test('el lector resuelve la tarjeta EGO CASH del ERP (EGO-XXXX-XXXX)', () => {
    const identity = identifyCard('EGO-4821-9930', [customer]);
    assert.equal(identity.kind, 'CUSTOMER');
    assert.equal(identity.ref, 'cust-1');
    assert.equal(identity.cardNumber, 'EGO-4821-9930');
});

test('acepta el número dictado con espacios o en minúsculas', () => {
    for (const raw of ['ego 4821 9930', 'EGO48219930', ' EGO-4821-9930 ', 'ego-4821-9930']) {
        const identity = identifyCard(raw, [customer]);
        assert.equal(identity.ref, 'cust-1', `no resolvió "${raw}"`);
    }
});

test('resuelve la tarjeta que llega en cards[] del snapshot del ERP', () => {
    const withCards = {
        id: 'cust-2',
        name: 'Luis Socio',
        loyaltyPoints: 300,
        cards: [{ type: 'LOYALTY', cardNumber: 'EGO-TSET-HT6N', status: 'ACTIVE' }],
    } as any;
    const identity = identifyCard('EGO-TSET-HT6N', [withCards]);
    assert.equal(identity.ref, 'cust-2');
    assert.equal(identity.cardNumber, 'EGO-TSET-HT6N');
});

test('el QR de la tarjeta digital (EGOCLUB) también resuelve al socio', () => {
    const payload = `EGOCLUB:${JSON.stringify({ card: 'EGO-4821-9930', name: 'Ana Pérez', points: 1250 })}|EGO-4821-9930`;
    const identity = identifyCard(payload, [customer]);
    assert.equal(identity.kind, 'EGO_CLUB');
    assert.equal(identity.ref, 'cust-1');
    assert.equal(identity.cardNumber, 'EGO-4821-9930');
});

test('colapsa el código que el lector entrega duplicado', () => {
    for (const raw of [
        'EGO-4821-9930EGO-4821-9930',
        'EGO-4821-9930 EGO-4821-9930',
        'ego-4821-9930ego-4821-9930',
    ]) {
        const identity = identifyCard(raw, [customer]);
        assert.equal(identity.ref, 'cust-1', `no colapsó "${raw}"`);
    }
    // El duplicado no debe romper un código que sí existe.
    const doubled = identifyCard('EGO-4821-9930EGO-4821-9930', [customer]);
    assert.equal(doubled.kind, 'CUSTOMER');
});

test('un código ajeno sigue siendo no reconocido', () => {
    assert.equal(identifyCard('99999999999', [customer]).kind, 'UNKNOWN');
});

test('el modal de la tarjeta muestra saldo y ofrece aplicar EGO CASH', () => {
    const modal = read('components/CardReaderModal.tsx');
    assert.match(modal, /Tarjeta de Lealtad/);
    assert.match(modal, /Buscar y Asignar/);
    assert.match(modal, /Aplicar EGO CASH al ticket/);
    assert.match(modal, /EgoCash/);
    // El canje lo autoriza el ERP: el botón depende del canal.
    assert.match(modal, /egoCashChannel\.enabled/);
});

test('la caja encadena aplicar EGO CASH al canje del ticket', () => {
    const shell = read('components/POSInterface.tsx');
    assert.match(shell, /onApplyEgoCash=\{\(customer\) => \{/);
    assert.match(shell, /setShowLoyaltyRedeemModal\(true\)/);
    assert.match(shell, /egoCashChannel=\{loyaltyRedeemChannel\}/);
});
