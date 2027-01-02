import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    EGO_CLUB_LEGAL_VERSION,
    EGO_CLUB_MARKETING_BODY,
    EGO_CLUB_PRIVACY,
    EGO_CLUB_TERMS,
} from '../constants/egoClubLegal';
import { buildEnrollPayload, isLegalTextVersionPublished } from '../services/loyalty/LoyaltyService';

test('EGO-01: los textos legales del POS son la versión aprobada y sin marcadores', () => {
    assert.equal(EGO_CLUB_LEGAL_VERSION, '2027-01-02');
    assert.equal(EGO_CLUB_TERMS.version, '2027-01-02');
    assert.equal(EGO_CLUB_PRIVACY.version, '2027-01-02');

    const visibleTexts = [
        EGO_CLUB_TERMS.title,
        EGO_CLUB_TERMS.summary,
        EGO_CLUB_PRIVACY.title,
        EGO_CLUB_PRIVACY.summary,
        EGO_CLUB_MARKETING_BODY,
    ];
    for (const text of visibleTexts) {
        assert.doesNotMatch(text, /\[MARCADOR\]|Texto pendiente|PLACEHOLDER/i);
    }

    assert.equal(EGO_CLUB_TERMS.path, '/legal/ego-club/terminos');
    assert.equal(EGO_CLUB_PRIVACY.path, '/legal/ego-club/privacidad');
    assert.match(EGO_CLUB_TERMS.summary, /12 meses sin actividad válida/);
    assert.match(EGO_CLUB_TERMS.summary, /60, 30 y 7 días/);
    assert.match(EGO_CLUB_TERMS.summary, /EGO Cash/);
    assert.match(EGO_CLUB_PRIVACY.summary, /info@ego\.do/);
    assert.match(EGO_CLUB_MARKETING_BODY, /retirar este consentimiento/);
});

test('EGO-01: cada consentimiento del alta guarda la versión legal vigente', () => {
    assert.equal(isLegalTextVersionPublished(), true);
    assert.equal(isLegalTextVersionPublished('PLACEHOLDER-2026-01'), false);

    const payload = buildEnrollPayload({
        nombre: 'Ana Pérez',
        cedula: '40212345678',
        celular: '8095551234',
        email: 'ana@example.com',
        birthDate: '2000-05-15',
        registrationStoreId: '22222222-2222-4222-a222-222222222222',
        consents: [
            { type: 'TERMS', granted: true },
            { type: 'PRIVACY', granted: true },
            { type: 'WHATSAPP', granted: true },
        ],
    });

    const consents = payload.consents as Array<{ type: string; granted: boolean; version?: string }>;
    assert.equal(consents.length, 3);
    for (const consent of consents) {
        assert.equal(consent.version, EGO_CLUB_LEGAL_VERSION);
    }
    assert.deepEqual(consents.map((consent) => consent.type), ['TERMS', 'PRIVACY', 'WHATSAPP']);
});

test('EGO-01: el modal muestra el resumen y abre el documento completo del ERP', () => {
    const source = readFileSync(new URL('../components/EgoClubEnrollModal.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /EGO_CLUB_TERMS\.body|EGO_CLUB_PRIVACY\.body/);
    assert.match(source, /document\.summary/);
    assert.match(source, /Ver documento/);
    assert.match(source, /openExternalUrl\(`\$\{legalBaseUrl\}\$\{path\}`\)/);
    assert.match(source, /EGO_CLUB_LEGAL_VERSION/);
});
