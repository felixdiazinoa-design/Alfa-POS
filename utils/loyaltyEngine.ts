import { CartItem, BusinessConfig, Product, PaymentMethod, TerminalConfig } from '../types';
import { freezeAuthoritativeLineFiscalAmounts } from './fiscalBreakdown';
import { getTierDefinition } from './egoClub';

const LOYALTY_REDEEM_MARKERS = new Set([
    'LOYALTY',
    'LOYALTY_POINTS',
    'POINTS',
    'PUNTOS',
    'REWARD',
    'REWARDS'
]);

const normalizeLoyaltyMarker = (value: unknown): string =>
    typeof value === 'string' ? value.trim().toUpperCase() : '';

export const isLoyaltyRedeemMethod = (
    methodType?: PaymentMethod | string,
    label?: string,
    methodId?: string
): boolean => {
    return [methodType, label, methodId].some(value =>
        LOYALTY_REDEEM_MARKERS.has(normalizeLoyaltyMarker(value))
    );
};

export interface LoyaltyPointsPreviewInput {
    items: CartItem[];
    config: BusinessConfig;
    customerTier?: string | null;
    isTaxIncluded: boolean;
    discountAmount: number;
    terminalConfig?: TerminalConfig | null;
    taxExempt?: boolean;
    allowedTaxIds?: string[];
    transactionNetAmount: number;
    transactionTaxAmount: number;
    transactionTotal: number;
}

export interface LoyaltyPointsPreview {
    points: number;
    eligibleBase: number;
    earnRate: number;
    tier: string | null;
    netSubtotal: number;
    onOfferNet: number;
}

const round2 = (value: number) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

/**
 * La base del cashback es la del asiento del ERP: subtotal sin ITBIS menos las
 * líneas en oferta o con descuento. La tasa se toma del nivel del socio. Así la
 * vista previa y el abono real usan exactamente los mismos insumos; los medios de
 * pago (wallet, tarjeta de regalo) no alteran los puntos según la política vigente.
 */
const isLineOnOffer = (item: CartItem): boolean => {
    const discountAmount = Math.max(0, Number(item.discountAmount || 0));
    const discountRate = Math.max(0, Number(item.discountRate || 0));
    const adjustmentSource = String(item.adjustmentSource || '').toUpperCase();
    return discountAmount > 0
        || discountRate > 0
        || Boolean(item.appliedPromotionId || item.appliedPromotionCode)
        || adjustmentSource === 'PROMOTION'
        || adjustmentSource === 'MANUAL_DISCOUNT';
};

/**
 * Calcula la proyección de puntos del carrito con la regla autoritativa del ERP.
 * Devuelve 0 si el cliente no es socio o si el programa está apagado; el monto
 * final siempre lo confirma el asiento del servidor al completar la venta.
 */
export const calculateLoyaltyPointsPreview = (input: LoyaltyPointsPreviewInput): LoyaltyPointsPreview => {
    const empty = { points: 0, eligibleBase: 0, earnRate: 0, tier: null, netSubtotal: 0, onOfferNet: 0 };
    const { items, config, customerTier } = input;
    if (!config.loyalty?.isEnabled || !customerTier || !Array.isArray(items) || items.length === 0) {
        return empty;
    }

    const tierDefinition = getTierDefinition(config, customerTier);
    const tier = tierDefinition ? String(tierDefinition.id || '').toUpperCase() : null;
    const earnRate = Number(tierDefinition?.earnUnitsPer100 || 0) / 100;
    if (!tier || !(earnRate > 0)) return empty;

    const frozenItems = freezeAuthoritativeLineFiscalAmounts(items, config, {
        discountAmount: input.discountAmount,
        isTaxIncluded: input.isTaxIncluded,
        terminalConfig: input.terminalConfig,
        taxExempt: input.taxExempt,
        allowedTaxIds: input.allowedTaxIds,
        transactionNetAmount: input.transactionNetAmount,
        transactionTaxAmount: input.transactionTaxAmount,
        transactionTotal: input.transactionTotal,
    });
    const netSubtotal = Number.isFinite(Number(input.transactionNetAmount))
        ? round2(Number(input.transactionNetAmount))
        : round2(frozenItems.reduce((sum, item) => sum + Number(item.netAmount || 0), 0));
    const onOfferNet = round2(frozenItems.reduce((sum, item) => (
        isLineOnOffer(item) ? sum + Math.max(0, Number(item.netAmount || 0)) : sum
    ), 0));
    const eligibleBase = Math.max(0, round2(netSubtotal - onOfferNet));

    return {
        points: Math.floor(eligibleBase * earnRate),
        eligibleBase,
        earnRate,
        tier,
        netSubtotal,
        onOfferNet,
    };
};

/**
 * Calculates the monetary value of a given number of points.
 * 
 * @param points The number of points to redeem.
 * @param config The business configuration.
 * @returns The monetary value in the base currency.
 */
export const calculateRedemptionValue = (points: number, config: BusinessConfig): number => {
    if (!config.loyalty?.isEnabled) return 0;

    const { redeemRate } = config.loyalty;

    // Value = Points * Rate
    // Example: 100 Points * 0.10 ($/Point) = $10.00
    return points * redeemRate;
};

/**
 * Checks if a product is eligible for loyalty points.
 */
export const isProductEligibleForLoyalty = (product: Product, config: BusinessConfig): boolean => {
    if (!config.loyalty?.isEnabled) return false;
    if (product.operationalFlags?.excludeFromLoyalty) return false;
    if (config.loyalty.excludedCategories?.includes(product.category)) return false;
    return true;
};


/**
 * Finds the primary loyalty card for a customer.
 * Prioritizes 'LOYALTY' type and 'ACTIVE' status.
 */
export const getPrimaryLoyaltyCard = (customer: { cards?: any[], loyalty?: any }): any | undefined => {
    if (customer.cards && customer.cards.length > 0) {
        return customer.cards.find(c => c.type === 'LOYALTY' && c.status === 'ACTIVE') || customer.cards[0];
    }
    return customer.loyalty;
};
