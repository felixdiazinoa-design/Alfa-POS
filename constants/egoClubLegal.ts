/**
 * Textos legales del alta de socio EGO Club.
 *
 * Versión aprobada 2026-11-01. El texto completo vive en el ERP, en
 * `docs/legal/ego-club/*.md`, y se publica en `/legal/ego-club/terminos` y
 * `/legal/ego-club/privacidad`. Este archivo conserva el resumen que ve la caja,
 * la ruta del documento completo y la versión que viaja con cada consentimiento.
 *
 * Al cambiar los documentos hay que subir la versión aquí y en el ERP, y
 * actualizar el texto que se envía en el alta.
 */

export const EGO_CLUB_LEGAL_VERSION = '2026-11-01';

export interface LoyaltyLegalDocument {
    /** Identificador que viaja como `consents[].type` al ERP. */
    type: 'TERMS' | 'PRIVACY';
    title: string;
    version: string;
    /** Resumen legible en la pantalla de alta. */
    summary: string;
    /** Ruta pública del documento completo en el ERP. */
    path: string;
}

export const EGO_CLUB_TERMS: LoyaltyLegalDocument = {
    type: 'TERMS',
    title: 'Términos y condiciones del programa EGO Club',
    version: EGO_CLUB_LEGAL_VERSION,
    summary: 'Al inscribirse, el socio acepta estos Términos y Condiciones y la Política de Privacidad. La membresía es personal y gratuita, para mayores de 18 años. El nivel se determina por el gasto anual sin ITBIS y el cashback no se genera en artículos en oferta o con descuento. El saldo EgoCash no tiene fecha de vencimiento.',
    path: '/legal/ego-club/terminos',
};

export const EGO_CLUB_PRIVACY: LoyaltyLegalDocument = {
    type: 'PRIVACY',
    title: 'Política de privacidad y tratamiento de datos',
    version: EGO_CLUB_LEGAL_VERSION,
    summary: 'NRI usa sus datos para administrar su membresía, calcular su nivel, acreditar y canjear su EgoCash y, si lo autoriza, enviarle promociones. Puede solicitar acceso, rectificación, supresión u oposición escribiendo a info@ego.do.',
    path: '/legal/ego-club/privacidad',
};

/** Canales de marketing opcionales: cada uno es un consentimiento separado en el ERP. */
export const EGO_CLUB_MARKETING_CHANNELS = [
    { type: 'EMAIL' as const, label: 'Correo electrónico' },
    { type: 'SMS' as const, label: 'SMS' },
    { type: 'WHATSAPP' as const, label: 'WhatsApp' },
];

export type LoyaltyMarketingChannel = typeof EGO_CLUB_MARKETING_CHANNELS[number]['type'];

export const EGO_CLUB_MARKETING_TITLE = 'Comunicaciones de marketing';

/** Consentimiento opcional alineado con la Política de Privacidad 2026-11-01. */
export const EGO_CLUB_MARKETING_BODY =
    'Acepto recibir promociones y novedades de las marcas de NRI por los canales que seleccione. Puedo retirar este consentimiento en cualquier momento. Darme de baja de promociones no cancela mi membresía.';
