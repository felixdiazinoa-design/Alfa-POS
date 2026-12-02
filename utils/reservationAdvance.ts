import type {
  PaymentEntry,
  PaymentMethod,
  Reservation,
  ReservationAdvancePayment,
} from '../types';

/**
 * El anticipo de una reserva es un cobro real, no un monto tecleado.
 *
 * Este módulo concentra las reglas para que el POS, la impresión y el cobro
 * final trabajen con el mismo criterio:
 *  - el mínimo se calcula sobre el total de la reserva,
 *  - cada anticipo conserva su método de pago y su movimiento de caja,
 *  - al facturar, los anticipos se aplican como forma de pago (método ADVANCE)
 *    para no volver a contarlos como efectivo del turno.
 */

export const RESERVATION_ADVANCE_METHOD_ID = 'ADVANCE';

export interface ReservationAdvancePolicy {
  requireAdvance: boolean;
  minimumAdvancePercent: number;
}

export interface ReservationAdvanceDraft {
  method: PaymentMethod;
  methodId?: string;
  methodLabel?: string;
  amount: number;
  reference?: string;
  currencyCode?: string;
}

const round2 = (value: number): number => Math.round((Number(value) || 0) * 100) / 100;

const clampPercent = (value: number): number => Math.min(100, Math.max(0, Number(value) || 0));

const humanizeMethod = (method: PaymentMethod): string => {
  switch (method) {
    case 'CASH': return 'Efectivo';
    case 'CARD': return 'Tarjeta';
    case 'WALLET': return 'Billetera';
    case 'QR': return 'QR';
    case 'CREDIT': return 'Crédito';
    case 'STORE_CREDIT': return 'Saldo a favor';
    case 'LOYALTY': return 'Canje';
    default: return 'Otro';
  }
};

export const formatAdvanceMethodLabel = (payment: Pick<ReservationAdvancePayment, 'method' | 'methodLabel'>): string =>
  String(payment.methodLabel || humanizeMethod(payment.method) || 'Otro').trim();

/** Monto mínimo de anticipo exigido por la política vigente. */
export const computeMinimumAdvance = (total: number, policy?: ReservationAdvancePolicy | null): number => {
  if (!policy?.requireAdvance) return 0;
  return round2(Math.max(0, Number(total) || 0) * (clampPercent(policy.minimumAdvancePercent) / 100));
};

/**
 * Anticipos guardados en la reserva.
 *
 * Reservas anteriores al cobro con método solo tienen `balancePaid`; se
 * devuelve un registro sintético para no perder ese dinero en el cobro final.
 */
export const resolveReservationAdvances = (reservation?: Partial<Reservation> | null): ReservationAdvancePayment[] => {
  const stored = Array.isArray(reservation?.advancePayments) ? reservation!.advancePayments! : [];
  const valid = stored
    .filter((payment): payment is ReservationAdvancePayment => !!payment && Number(payment.amount) > 0)
    .map((payment) => ({
      ...payment,
      amount: round2(payment.amount),
      method: (payment.method || 'OTHER') as PaymentMethod,
    }));

  if (valid.length > 0) return valid;

  const legacyAmount = round2(Number(reservation?.balancePaid) || 0);
  if (legacyAmount <= 0) return [];

  return [{
    id: `LEGACY-${reservation?.id || 'RESERVATION'}`,
    method: 'ADVANCE',
    methodLabel: 'Abono',
    amount: legacyAmount,
    timestamp: reservation?.createdAt || new Date().toISOString(),
    terminalId: reservation?.terminalId,
  }];
};

export const sumReservationAdvances = (payments: Array<Pick<ReservationAdvancePayment, 'amount'>>): number =>
  round2(payments.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0));

/** Total anticipado real, con respaldo en `balancePaid` para datos antiguos. */
export const resolveReservationCollected = (reservation?: Partial<Reservation> | null): number =>
  sumReservationAdvances(resolveReservationAdvances(reservation));

export interface ReservationAdvanceValidationInput {
  payments: ReservationAdvanceDraft[];
  total: number;
  policy?: ReservationAdvancePolicy | null;
  alreadyCollected?: number;
  currencySymbol?: string;
}

/**
 * Devuelve el mensaje de error a mostrar, o `null` si el cobro es válido.
 */
export const validateReservationAdvance = ({
  payments,
  total,
  policy,
  alreadyCollected = 0,
  currencySymbol = '$',
}: ReservationAdvanceValidationInput): string | null => {
  const normalizedTotal = round2(total);
  if (!Number.isFinite(normalizedTotal) || normalizedTotal <= 0) {
    return 'La reserva no tiene un total válido para calcular el anticipo.';
  }

  const money = (value: number) =>
    `${currencySymbol}${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const invalidRow = payments.some((payment) => {
    const amount = Number(payment.amount);
    return !Number.isFinite(amount) || amount <= 0;
  });
  if (invalidRow) {
    return 'Cada forma de pago del anticipo debe tener un monto mayor que cero.';
  }

  const collected = round2(round2(alreadyCollected) + sumReservationAdvances(payments));
  if (collected > normalizedTotal + 0.009) {
    return alreadyCollected > 0
      ? `El anticipo no puede exceder el total de la reserva (${money(normalizedTotal)}); ya hay ${money(alreadyCollected)} cobrado.`
      : `El anticipo no puede exceder el total de la reserva (${money(normalizedTotal)}).`;
  }

  const minimum = computeMinimumAdvance(normalizedTotal, policy);
  if (policy?.requireAdvance && collected + 0.009 < minimum) {
    return `Anticipo insuficiente. Mínimo requerido: ${money(minimum)} (${clampPercent(policy.minimumAdvancePercent)}%).`;
  }

  return null;
};

/** Desglose agrupado por método, para recibos y listados. */
export const buildReservationAdvanceBreakdown = (
  payments: ReservationAdvancePayment[],
): Array<{ label: string; amount: number }> => {
  const grouped = new Map<string, number>();
  payments.forEach((payment) => {
    const label = formatAdvanceMethodLabel(payment);
    grouped.set(label, round2((grouped.get(label) || 0) + (Number(payment.amount) || 0)));
  });
  return Array.from(grouped.entries()).map(([label, amount]) => ({ label, amount }));
};

/**
 * Convierte los anticipos de una reserva en líneas de pago del ticket.
 *
 * Se usa el método `ADVANCE` a propósito: el efectivo ya se contó en el turno
 * en que se cobró (movimiento de caja), así que volver a marcarlo como CASH
 * duplicaría el efectivo esperado del cierre.
 */
export const buildReservationAdvancePaymentEntries = (
  reservation: Partial<Reservation> | null | undefined,
  amountToApply?: number,
): PaymentEntry[] => {
  const limited = typeof amountToApply === 'number' && Number.isFinite(amountToApply)
    ? Math.max(0, round2(amountToApply))
    : Number.POSITIVE_INFINITY;

  let remaining = limited;
  const entries: PaymentEntry[] = [];

  resolveReservationAdvances(reservation).forEach((advance) => {
    if (remaining <= 0.009) return;
    const amount = round2(Math.min(advance.amount, remaining));
    if (amount <= 0.009) return;
    remaining = round2(remaining - amount);

    entries.push({
      id: `ADV-${advance.id}`,
      method: 'ADVANCE',
      methodId: RESERVATION_ADVANCE_METHOD_ID,
      methodLabel: `Anticipo ${formatAdvanceMethodLabel(advance)}`,
      methodIcon: 'Wallet',
      amount,
      timestamp: advance.timestamp ? new Date(advance.timestamp) : new Date(),
      currencyCode: advance.currencyCode,
      exchangeRate: advance.exchangeRate,
      amountOriginal: advance.amountOriginal ?? amount,
      appliedAmount: amount,
      advanceId: advance.id,
      ...(advance.method === 'CASH' && advance.cashMovementId
        ? { cashMovementId: advance.cashMovementId }
        : {}),
    });
  });

  return entries;
};

export interface ReservationAdvanceRecordContext {
  terminalId?: string;
  userId?: string;
  userName?: string;
  currencyCode?: string;
}

/** Crea el registro persistible a partir de la fila capturada en el modal. */
export const buildReservationAdvanceRecord = (
  draft: ReservationAdvanceDraft,
  context: ReservationAdvanceRecordContext = {},
  idSuffix = '',
): ReservationAdvancePayment => ({
  id: `RA-${Date.now()}${idSuffix ? `-${idSuffix}` : ''}`,
  method: draft.method,
  methodId: draft.methodId,
  methodLabel: draft.methodLabel || humanizeMethod(draft.method),
  amount: round2(draft.amount),
  reference: draft.reference?.trim() || undefined,
  currencyCode: draft.currencyCode || context.currencyCode,
  timestamp: new Date().toISOString(),
  terminalId: context.terminalId,
  userId: context.userId,
  userName: context.userName,
});

/** Indica si la reserva todavía no alcanza el mínimo exigido por la política. */
export const reservationNeedsMoreAdvance = (
  reservation: Pick<Reservation, 'total' | 'balancePaid' | 'advancePayments' | 'status'>,
  policy?: ReservationAdvancePolicy | null,
): boolean => {
  if (!policy?.requireAdvance) return false;
  if (reservation.status === 'CANCELLED' || reservation.status === 'INVOICED') return false;
  return resolveReservationCollected(reservation) + 0.009 < computeMinimumAdvance(reservation.total, policy);
};
