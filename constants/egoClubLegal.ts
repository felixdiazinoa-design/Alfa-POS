/**
 * Textos legales del alta de socio EGO Club.
 *
 * Versión aprobada 2027-01-02. El texto completo vive en el ERP, en
 * `docs/legal/ego-club/*.md`, y se publica en `/legal/ego-club/terminos` y
 * `/legal/ego-club/privacidad`. Este archivo conserva el resumen que ve la caja,
 * la ruta del documento completo y la versión que viaja con cada consentimiento.
 *
 * Al cambiar los documentos hay que subir la versión aquí y en el ERP, y
 * actualizar el texto que se envía en el alta.
 */

export const EGO_CLUB_LEGAL_VERSION = '2027-01-02';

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
    title: 'Términos y condiciones del programa EGO Club y EGO Cash',
    version: EGO_CLUB_LEGAL_VERSION,
    summary: 'Al inscribirse, el socio acepta estos Términos y Condiciones y la Política de Privacidad. La membresía es personal y gratuita, para mayores de 18 años. El nivel se determina por el gasto anual sin ITBIS y los artículos en oferta o con descuento no generan EGO Cash. El saldo completo de EGO Cash se renueva con cada compra o canje válido y vence tras 12 meses sin actividad válida; antes recibirás avisos a los 60, 30 y 7 días.',
    path: '/legal/ego-club/terminos',
};

export const EGO_CLUB_PRIVACY: LoyaltyLegalDocument = {
    type: 'PRIVACY',
    title: 'Política de privacidad y tratamiento de datos',
    version: EGO_CLUB_LEGAL_VERSION,
    summary: 'NRI usa sus datos para administrar su membresía, calcular su nivel, acreditar y canjear su EGO Cash y enviarle avisos de servicio sobre su saldo y su vencimiento. Si lo autoriza, también le enviará promociones. Puede solicitar acceso, rectificación, supresión u oposición escribiendo a info@ego.do.',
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

/** Consentimiento opcional alineado con la Política de Privacidad 2027-01-02. */
export const EGO_CLUB_MARKETING_BODY =
    'Acepto recibir promociones y novedades de las marcas de NRI por los canales que seleccione. Puedo retirar este consentimiento en cualquier momento. Darme de baja de promociones no cancela mi membresía.';
