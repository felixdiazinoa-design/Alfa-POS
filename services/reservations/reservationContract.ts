import type {
  CashMovement,
  PaymentEntry,
  Reservation,
  ReservationAdvancePayment,
  ReservationRefund,
  ReservationStatus,
  Transaction,
} from '../../types';
import {
  computeMinimumAdvance,
  resolveReservationAdvances,
  sumReservationAdvances,
} from '../../utils/reservationAdvance';

/**
 * Contrato ERP de reservas y anticipos.
 *
 * Este módulo es puro a propósito: construye payloads, valida la política y
 * clasifica errores sin tocar base de datos ni red. Así el contrato se puede
 * probar sin levantar el POS y el servicio de sync queda como orquestador.
 */

export interface ReservationPolicy {
  validityDays: number;
  printCopies: number;
  requireAdvance: boolean;
  minimumAdvancePercent: number;
}

/** Defaults exactos acordados con el ERP cuando la terminal no trae política. */
export const RESERVATION_POLICY_DEFAULTS: ReservationPolicy = {
  validityDays: 7,
  printCopies: 1,
  requireAdvance: false,
  minimumAdvancePercent: 20,
};

export const RESERVATION_POLICY_LIMITS = {
  validityDays: { min: 1, max: 365 },
  printCopies: { min: 1, max: 10 },
  minimumAdvancePercent: { min: 0, max: 100 },
} as const;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const toNumber = (value: unknown, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const round2 = (value: number): number => Math.round((Number(value) || 0) * 100) / 100;

/** Normaliza la política del ERP dentro de los límites permitidos. */
export const normalizeReservationPolicy = (raw?: Partial<ReservationPolicy> | null): ReservationPolicy => ({
  validityDays: Math.round(clamp(
    toNumber(raw?.validityDays, RESERVATION_POLICY_DEFAULTS.validityDays),
    RESERVATION_POLICY_LIMITS.validityDays.min,
    RESERVATION_POLICY_LIMITS.validityDays.max,
  )),
  printCopies: Math.round(clamp(
    toNumber(raw?.printCopies, RESERVATION_POLICY_DEFAULTS.printCopies),
    RESERVATION_POLICY_LIMITS.printCopies.min,
    RESERVATION_POLICY_LIMITS.printCopies.max,
  )),
  requireAdvance: typeof raw?.requireAdvance === 'boolean'
    ? raw.requireAdvance
    : RESERVATION_POLICY_DEFAULTS.requireAdvance,
  minimumAdvancePercent: clamp(
    toNumber(raw?.minimumAdvancePercent, RESERVATION_POLICY_DEFAULTS.minimumAdvancePercent),
    RESERVATION_POLICY_LIMITS.minimumAdvancePercent.min,
    RESERVATION_POLICY_LIMITS.minimumAdvancePercent.max,
  ),
});

/** Valida los rangos SIN corregirlos, para señalizar configuración inválida. */
export const validateReservationPolicy = (
  raw?: Partial<ReservationPolicy> | null,
): { policy: ReservationPolicy; errors: string[] } => {
  const errors: string[] = [];
  const policy = normalizeReservationPolicy(raw);
  const source = raw || {};

  if (source.validityDays !== undefined) {
    const value = Number(source.validityDays);
    if (!Number.isFinite(value) || value < RESERVATION_POLICY_LIMITS.validityDays.min || value > RESERVATION_POLICY_LIMITS.validityDays.max) {
      errors.push(`validityDays debe estar entre ${RESERVATION_POLICY_LIMITS.validityDays.min} y ${RESERVATION_POLICY_LIMITS.validityDays.max}.`);
    }
  }
  if (source.printCopies !== undefined) {
    const value = Number(source.printCopies);
    if (!Number.isFinite(value) || value < RESERVATION_POLICY_LIMITS.printCopies.min || value > RESERVATION_POLICY_LIMITS.printCopies.max) {
      errors.push(`printCopies debe estar entre ${RESERVATION_POLICY_LIMITS.printCopies.min} y ${RESERVATION_POLICY_LIMITS.printCopies.max}.`);
    }
  }
  if (source.minimumAdvancePercent !== undefined) {
    const value = Number(source.minimumAdvancePercent);
    if (!Number.isFinite(value) || value < RESERVATION_POLICY_LIMITS.minimumAdvancePercent.min || value > RESERVATION_POLICY_LIMITS.minimumAdvancePercent.max) {
      errors.push(`minimumAdvancePercent debe estar entre ${RESERVATION_POLICY_LIMITS.minimumAdvancePercent.min} y ${RESERVATION_POLICY_LIMITS.minimumAdvancePercent.max}.`);
    }
  }

  return { policy, errors };
};

export interface ReservationActivationCheck {
  allowed: boolean;
  minimum: number;
  collected: number;
  shortfall: number;
  reason?: string;
}

/**
 * Regla local: una reserva ACTIVE/INVOICED no puede quedar por debajo del
 * mínimo. PENDING_DEPOSIT (y estados terminales) se permiten sin mínimo.
 */
export const checkReservationActivation = (
  reservation: Pick<Reservation, 'total' | 'balancePaid' | 'advancePayments' | 'status'>,
  policy?: Partial<ReservationPolicy> | null,
): ReservationActivationCheck => {
  const normalized = normalizeReservationPolicy(policy);
  const minimum = computeMinimumAdvance(reservation.total, normalized);
  const collected = resolveReservationAdvances(reservation as Reservation).length > 0
    ? sumReservationAdvances(resolveReservationAdvances(reservation as Reservation))
    : round2(Number(reservation.balancePaid) || 0);

  if (!normalized.requireAdvance) {
    return { allowed: true, minimum, collected, shortfall: 0 };
  }
  if (reservation.status === 'PENDING_DEPOSIT' || reservation.status === 'CANCELLED' || reservation.status === 'EXPIRED') {
    return { allowed: true, minimum, collected, shortfall: 0 };
  }
  const shortfall = round2(Math.max(0, minimum - collected));
  return {
    allowed: shortfall <= 0.009,
    minimum,
    collected,
    shortfall,
    reason: shortfall > 0.009 ? 'RESERVATION_MINIMUM_ADVANCE_NOT_MET' : undefined,
  };
};

export interface ReservationUpsertEvent {
  event_id: string;
  event_type: 'RESERVATION_UPSERT';
  payload: Record<string, any>;
}

export interface ReservationUpsertInput {
  reservation: Reservation;
  eventId: string;
  terminalId: string;
  storeId?: string;
  customerRef?: string;
  version?: number;
}

/** Payload `RESERVATION_UPSERT` con la forma exacta del contrato ERP. */
export const buildReservationUpsertEvent = ({
  reservation,
  eventId,
  terminalId,
  storeId,
  customerRef,
  version,
}: ReservationUpsertInput): ReservationUpsertEvent => {
  const baseCurrency = String(reservation.advancePayments?.find(payment => payment.currencyCode)?.currencyCode || 'DOP');
  const advances = resolveReservationAdvances(reservation).map((advance) => ({
    advance_id: advance.id,
    method: advance.method,
    method_id: advance.methodId,
    method_label: advance.methodLabel,
    amount: round2(advance.amount),
    currency_code: advance.currencyCode || baseCurrency,
    exchange_rate: advance.exchangeRate ?? 1,
    reference: advance.reference ?? null,
    collected_at: advance.timestamp,
    terminal_id: advance.terminalId || terminalId,
    cashier_id: advance.userId,
    cashier_name: advance.userName,
    ...(advance.method === 'CASH' && advance.cashMovementId
      ? { cash_movement_id: advance.cashMovementId }
      : {}),
  }));

  const items = (reservation.items || []).map((item) => ({
    source_item_id: item.cartId || item.id,
    product_ref: item.id || item.sku,
    name: item.name,
    quantity: Number(item.quantity) || 0,
    unit_price: round2(Number(item.price) || 0),
    total: round2((Number(item.price) || 0) * (Number(item.quantity) || 0)),
  }));

  return {
    event_id: eventId,
    event_type: 'RESERVATION_UPSERT',
    payload: {
      reservation_id: reservation.id,
      reservation_code: reservation.code,
      terminal_id: terminalId,
      store_id: storeId,
      customer_ref: customerRef || reservation.customerId,
      customer_name: reservation.customerName,
      status: reservation.status,
      currency_code: baseCurrency,
      exchange_rate: 1,
      total: round2(reservation.total),
      expiry_date: reservation.expiryDate,
      delivery_date: reservation.deliveryDate,
      created_at: reservation.createdAt,
      updated_at: reservation.updatedAt,
      version: version ?? reservation.version ?? 1,
      items,
      advances,
    },
  };
};

export interface ReservationStatusChangedInput {
  reservation: Reservation;
  eventId: string;
  status: ReservationStatus;
  reason?: string;
  refundMode?: ReservationRefund['mode'];
  authorizedBy?: string;
  version?: number;
  updatedAt?: string;
}

export interface ReservationStatusEvent {
  event_id: string;
  event_type: 'RESERVATION_STATUS_CHANGED';
  payload: Record<string, any>;
}

export const buildReservationStatusChangedEvent = ({
  reservation,
  eventId,
  status,
  reason,
  refundMode,
  authorizedBy,
  version,
  updatedAt,
}: ReservationStatusChangedInput): ReservationStatusEvent => ({
  event_id: eventId,
  event_type: 'RESERVATION_STATUS_CHANGED',
  payload: {
    reservation_id: reservation.id,
    reservation_code: reservation.code,
    status,
    ...(reason ? { reason } : {}),
    ...(refundMode ? { refund_mode: refundMode } : {}),
    ...(authorizedBy ? { authorized_by: authorizedBy } : {}),
    version: version ?? (reservation.version || 1) + 1,
    updated_at: updatedAt || new Date().toISOString(),
  },
});

export interface ReservationCashContext {
  terminalId?: string;
  currencyCode?: string;
  now?: Date;
}

/**
 * Movimiento de caja IN del anticipo. Solo se llama para `CASH`: tarjeta y
 * transferencia viajan en el detalle del anticipo, nunca como efectivo.
 */
export const buildReservationAdvanceCashMovement = (
  advance: ReservationAdvancePayment,
  reservation: Reservation,
  context: ReservationCashContext = {},
): CashMovement => {
  const movementId = advance.cashMovementId || `CM-ADV-${advance.id}`;
  return {
    id: movementId,
    source_cash_movement_id: movementId,
    type: 'IN',
    amount: round2(advance.amount),
    reason: `Anticipo reserva ${reservation.code}`,
    timestamp: advance.timestamp || (context.now || new Date()).toISOString(),
    userId: advance.userId || 'sys',
    userName: advance.userName || 'System',
    terminalId: advance.terminalId || context.terminalId,
    source_terminal_id: advance.terminalId || context.terminalId,
    currencyCode: advance.currencyCode || context.currencyCode || 'DOP',
    movementKind: 'RESERVATION_ADVANCE',
    reservationId: reservation.id,
    reservationCode: reservation.code,
    paymentMethodId: advance.methodId,
    reference: advance.reference || `Anticipo reserva ${reservation.code}`,
    source_channel: 'POS',
  };
};

/** Id determinista del movimiento de reembolso: reintentar no duplica. */
export const reservationRefundCashMovementId = (refund: Pick<ReservationRefund, 'id'>): string =>
  `CM-REF-${String(refund.id).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40)}`;

export const buildReservationRefundCashMovement = (
  refund: ReservationRefund,
  reservation: Reservation,
  context: ReservationCashContext = {},
): CashMovement => {
  const movementId = reservationRefundCashMovementId(refund);
  return {
    id: movementId,
    source_cash_movement_id: movementId,
    type: 'OUT',
    amount: round2(refund.amount),
    reason: `Reembolso reserva ${reservation.code}`,
    timestamp: (context.now || new Date()).toISOString(),
    userId: 'sys',
    userName: 'ERP',
    terminalId: context.terminalId || reservation.terminalId,
    source_terminal_id: context.terminalId || reservation.terminalId,
    currencyCode: refund.currencyCode || context.currencyCode || 'DOP',
    movementKind: 'RESERVATION_REFUND',
    reservationId: reservation.id,
    reservationCode: reservation.code,
    paymentMethodId: 'cash',
    reference: refund.reference,
    source_channel: 'POS',
  };
};

export const refundAlreadyExecuted = (
  reservation: Pick<Reservation, 'refunds'>,
  refundId: string,
  cashMovements: Array<Pick<CashMovement, 'id' | 'reference' | 'source_cash_movement_id'>> = [],
): boolean => {
  const recorded = (reservation.refunds || []).find(refund => refund.id === refundId);
  if (recorded?.status === 'EXECUTED') return true;
  const movementId = reservationRefundCashMovementId({ id: refundId });
  return cashMovements.some(movement => (
    movement.id === movementId
    || movement.source_cash_movement_id === movementId
    || (!!recorded?.reference && movement.reference === recorded.reference)
  ));
};

export interface CreditNoteInput {
  event: {
    event_id: string;
    reservation_code: string;
    invoice_document_id?: string;
    total?: number;
    currency?: string;
    reason?: string;
  };
  reservation: Reservation;
  invoice: Transaction;
  ncf: string;
  userId: string;
  userName: string;
  terminalId: string;
  now?: Date;
}

/**
 * Nota de crédito B04 a partir de la factura local. No genera movimiento de
 * caja: el reembolso, si aplica, llega aparte por RESERVATION_REFUND_INSTRUCTED.
 */
export const buildReservationCreditNoteTransaction = ({
  event,
  reservation,
  invoice,
  ncf,
  userId,
  userName,
  terminalId,
  now,
}: CreditNoteInput): Transaction => {
  const total = round2(Number(event.total ?? invoice.total) || 0);
  const items = (invoice.items || []).map((item) => ({
    ...item,
    quantity: Math.abs(Number(item.quantity) || 0),
    cartId: `${item.cartId || item.id}-NC`,
  }));

  return {
    id: `NC-${String(event.event_id).slice(0, 8)}-${reservation.code}`,
    displayId: `NC-${invoice.displayId || invoice.id}`,
    documentType: 'REFUND',
    ncfType: 'B04',
    ncf,
    date: (now || new Date()).toISOString(),
    status: 'REFUNDED',
    items,
    total,
    netAmount: round2(Number(invoice.netAmount) || total),
    taxAmount: round2(Number(invoice.taxAmount) || 0),
    payments: (invoice.payments || []).map((payment, index) => ({
      ...payment,
      id: `NCP-${payment.id || index}`,
    })),
    customerId: reservation.customerId,
    customerName: reservation.customerName,
    originalTransactionId: invoice.id,
    affectedInvoiceNumber: invoice.displayId || invoice.id,
    affectedNCF: invoice.ncf,
    reservationId: reservation.id,
    reservationCode: reservation.code,
    reason: event.reason,
    userId,
    userName,
    terminalId,
    syncStatus: 'PENDING',
  } as Transaction;
};

const KNOWN_ERROR_CODES = [
  'RESERVATION_MINIMUM_ADVANCE_NOT_MET',
  'RESERVATION_ADVANCE_NOT_FOUND',
  'RESERVATION_ADVANCE_OVERAPPLIED',
  'RESERVATION_ADVANCE_CONFLICT',
  'RESERVATION_STATUS_TRANSITION_INVALID',
  'RESERVATION_EVENT_TYPE_INVALID',
  'RESERVATION_SCOPE_REQUIRED',
  'RESERVATION_SEQUENCE_UNAVAILABLE',
  'OUTBOX_UNAVAILABLE',
  'RESERVATION_NOT_FOUND',
  'RESERVATION_MINIMUM_ADVANCE_UNMET',
] as const;

export type ReservationErrorCode = typeof KNOWN_ERROR_CODES[number];

export interface ReservationErrorInfo {
  status: number | null;
  code: ReservationErrorCode | string | null;
  retryable: boolean;
  message: string;
}

export const readReservationErrorInfo = (error: unknown): ReservationErrorInfo => {
  const message = error instanceof Error ? error.message : String(error || '');
  const statusMatch = message.match(/\b(4\d{2}|5\d{2})\b/);
  const status = Number((error as any)?.httpStatus || (error as any)?.status || statusMatch?.[1]) || null;
  const code = KNOWN_ERROR_CODES.find(candidate => message.includes(candidate))
    || (message.match(/\b(RESERVATION_[A-Z_]+|OUTBOX_UNAVAILABLE)\b/)?.[1] ?? null);

  const retryable = (() => {
    if (status === null) return true; // red caída: reintentar
    if (status >= 500) return true; // 503 secuencia/outbox
    if (status === 409 && code === 'RESERVATION_NOT_FOUND') return true;
    if (status === 408 || status === 429) return true;
    return false;
  })();

  return { status, code, retryable, message };
};

/** Errores que no deben reintentarse en loop (se muestran al operador). */
export const isTerminalReservationError = (error: unknown): boolean => !readReservationErrorInfo(error).retryable;

/** UUID v4 estable; si el entorno no expone crypto se genera con Math.random. */
export const createReservationEventId = (): string => {
  const globalCrypto = (globalThis as any)?.crypto;
  if (globalCrypto?.randomUUID) return globalCrypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalCrypto?.getRandomValues) {
    globalCrypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes).map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** Pagos ADVANCE del ticket con el id de anticipo para el match determinista. */
export { buildReservationAdvancePaymentEntries as buildAdvancePaymentEntries } from '../../utils/reservationAdvance';
