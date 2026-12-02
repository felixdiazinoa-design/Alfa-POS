import type { CashMovement, Reservation, ReservationRefund, Transaction } from '../../types';
import { db } from '../../utils/db';
import { transferStockToCommitted } from '../../utils/inventoryEngine';
import {
  buildReservationCreditNoteTransaction,
  buildReservationRefundCashMovement,
  refundAlreadyExecuted,
} from './reservationContract';

/**
 * Handlers de los eventos que el ERP empuja al POS por el outbox.
 *
 * Regla: nunca ejecutar dos veces un reembolso ni una NC. Si el POS no puede
 * ejecutar la acción, se devuelve FAILED con detalle para que el operador lo
 * vea; no se borra ni se reintenta en loop.
 */

export interface ReservationOutboxEventInput {
  id?: string;
  event_type: string;
  payload: Record<string, any>;
}

export interface ReservationOutboxResult {
  status: 'APPLIED' | 'FAILED';
  error?: string;
}

const nowIso = (): string => new Date().toISOString();

const resolvePayload = (event: ReservationOutboxEventInput): Record<string, any> => {
  const payload = event?.payload || {};
  const nested = (payload as any)?.payload;
  return nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : payload;
};

const findReservation = async (code?: string, reservationId?: string): Promise<Reservation | null> => {
  const reservations = await db.get('reservations') as Reservation[] | undefined;
  return (reservations || []).find(reservation => (
    (code && reservation.code === code)
    || (reservationId && reservation.id === reservationId)
  )) || null;
};

const releaseReservationStock = async (reservation: Reservation): Promise<void> => {
  if (reservation.status === 'INVOICED') return;
  const products = await db.get('products') as any[] | undefined;
  const warehouseId = reservation.warehouseId || 'wh_central';
  await transferStockToCommitted(reservation.items || [], warehouseId, products || [], 'RELEASE');
};

const applyStatusChange = async (
  payload: Record<string, any>,
  status: Reservation['status'],
): Promise<ReservationOutboxResult> => {
  const reservation = await findReservation(payload.reservation_code, payload.reservation_id);
  if (!reservation) {
    return { status: 'FAILED', error: `RESERVATION_NOT_FOUND: ${payload.reservation_code || payload.reservation_id || 'sin código'}` };
  }
  if (reservation.status === status) {
    return { status: 'APPLIED' };
  }

  if (status === 'CANCELLED' || status === 'EXPIRED') {
    await releaseReservationStock(reservation);
  }

  await db.saveDocument('reservations', {
    ...reservation,
    status,
    version: Number(payload.version) || (reservation.version || 1) + 1,
    erpStatus: status,
    erpUpdatedAt: payload.updated_at || nowIso(),
    ...(payload.reason ? { cancellationReason: payload.reason } : {}),
    updatedAt: nowIso(),
  });
  return { status: 'APPLIED' };
};

const applyAdvanceReceipt = async (payload: Record<string, any>): Promise<ReservationOutboxResult> => {
  const advancePayload = payload.advance || payload;
  const reservation = await findReservation(payload.reservation_code, payload.reservation_id);
  if (!reservation) {
    return { status: 'FAILED', error: `RESERVATION_NOT_FOUND: ${payload.reservation_code || 'sin código'}` };
  }

  const advanceId = String(advancePayload.advance_id || advancePayload.advanceId || '');
  const receiptNumber = advancePayload.receipt_number || advancePayload.receiptNumber;
  if (!advanceId || !receiptNumber) {
    return { status: 'FAILED', error: 'RESERVATION_ADVANCE_RECEIPT_INVALID' };
  }

  const advancePayments = (reservation.advancePayments || []).map((advance) => (
    advance.id === advanceId
      ? {
          ...advance,
          receiptNumber: String(receiptNumber),
          receiptIssuedAt: advancePayload.collected_at || nowIso(),
        }
      : advance
  ));

  await db.saveDocument('reservations', {
    ...reservation,
    advancePayments,
    updatedAt: nowIso(),
  });
  return { status: 'APPLIED' };
};

const applyRefundInstruction = async (
  payload: Record<string, any>,
  context: { terminalId?: string; currencyCode?: string },
): Promise<ReservationOutboxResult> => {
  const refundPayload = payload.refund || payload;
  const reservation = await findReservation(payload.reservation_code, payload.reservation_id);
  if (!reservation) {
    return { status: 'FAILED', error: `RESERVATION_NOT_FOUND: ${payload.reservation_code || 'sin código'}` };
  }

  const refundId = String(refundPayload.id || refundPayload.refund_id || '');
  if (!refundId) {
    return { status: 'FAILED', error: 'RESERVATION_REFUND_ID_MISSING' };
  }

  const mode = String(refundPayload.mode || '').toUpperCase() as ReservationRefund['mode'];
  if (!['CASH', 'CARD_REVERSE', 'STORE_CREDIT'].includes(mode)) {
    return { status: 'FAILED', error: `RESERVATION_REFUND_MODE_INVALID: ${refundPayload.mode || 'vacío'}` };
  }

  const cashMovements = (await db.get('cashMovements') as CashMovement[] | undefined) || [];
  if (refundAlreadyExecuted(reservation, refundId, cashMovements)) {
    return { status: 'APPLIED' };
  }

  const refund: ReservationRefund = {
    id: refundId,
    mode,
    amount: Number(refundPayload.amount) || 0,
    currencyCode: refundPayload.currency || refundPayload.currency_code || context.currencyCode,
    reference: refundPayload.reference,
    advanceId: refundPayload.advance_id || refundPayload.advanceId,
    receiptNumber: refundPayload.receipt_number || refundPayload.receiptNumber,
    status: 'EXECUTED',
    executedAt: nowIso(),
  };

  if (mode === 'CASH') {
    const movement = buildReservationRefundCashMovement(refund, reservation, {
      terminalId: context.terminalId,
      currencyCode: context.currencyCode,
    });
    await db.saveDocument('cashMovements', movement);
    await db.saveDocument('reservations', {
      ...reservation,
      refunds: [...(reservation.refunds || []), { ...refund, cashMovementId: movement.id }],
      updatedAt: nowIso(),
    });
    return { status: 'APPLIED' };
  }

  // Sin pasarela integrada ni libro de saldo a favor, el POS no puede ejecutar
  // el reverso por sí solo: se deja constancia y se acusa FAILED para revisión.
  const error = mode === 'CARD_REVERSE'
    ? 'RESERVATION_REFUND_CARD_REVERSE_UNSUPPORTED: ejecutar el reverso en la pasarela y registrarlo manualmente'
    : 'RESERVATION_REFUND_STORE_CREDIT_UNSUPPORTED: abonar saldo a favor manualmente';

  await db.saveDocument('reservations', {
    ...reservation,
    refunds: [...(reservation.refunds || []), { ...refund, status: 'FAILED', error }],
    updatedAt: nowIso(),
  });
  return { status: 'FAILED', error };
};

const findInvoiceTransaction = async (
  reservation: Reservation,
  payload: Record<string, any>,
): Promise<Transaction | null> => {
  const transactions = (await db.get('transactions') as Transaction[] | undefined) || [];
  const candidates = [
    reservation.invoicedTransactionId,
    payload.invoice_document_id,
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    const match = transactions.find(transaction => transaction.id === candidate || transaction.displayId === candidate);
    if (match) return match;
  }
  return null;
};

const applyCreditNote = async (
  payload: Record<string, any>,
  context: { terminalId?: string; currencyCode?: string; userId?: string; userName?: string },
): Promise<ReservationOutboxResult> => {
  const reservation = await findReservation(payload.reservation_code, payload.reservation_id);
  if (!reservation) {
    return { status: 'FAILED', error: `RESERVATION_NOT_FOUND: ${payload.reservation_code || 'sin código'}` };
  }
  if (reservation.creditNoteTransactionId) {
    return { status: 'APPLIED' };
  }

  const invoice = await findInvoiceTransaction(reservation, payload);
  if (!invoice) {
    return { status: 'FAILED', error: 'RESERVATION_CREDIT_NOTE_INVOICE_NOT_FOUND' };
  }

  const terminalId = context.terminalId || reservation.terminalId || 'T1';
  let ncf: string | undefined;
  try {
    ncf = await db.getNextNCF('B04', terminalId, 50);
  } catch (error) {
    return { status: 'FAILED', error: `RESERVATION_CREDIT_NOTE_NCF_UNAVAILABLE: ${(error as Error)?.message || error}` };
  }
  if (!ncf) {
    return { status: 'FAILED', error: 'RESERVATION_CREDIT_NOTE_NCF_UNAVAILABLE: pool B04 agotado' };
  }

  const creditNote = buildReservationCreditNoteTransaction({
    event: {
      event_id: String(payload.event_id || payload.outbox_id || `NC-${Date.now()}`),
      reservation_code: reservation.code,
      invoice_document_id: payload.invoice_document_id,
      total: payload.total,
      currency: payload.currency || context.currencyCode,
      reason: payload.reason,
    },
    reservation,
    invoice,
    ncf,
    userId: context.userId || 'sys',
    userName: context.userName || 'ERP',
    terminalId,
  });

  await db.saveDocument('transactions', creditNote);
  await db.saveDocument('transactionHistory', creditNote);
  await db.saveDocument('reservations', {
    ...reservation,
    creditNoteTransactionId: creditNote.id,
    updatedAt: nowIso(),
  });
  return { status: 'APPLIED' };
};

export const applyReservationOutboxEvent = async (
  event: ReservationOutboxEventInput,
  context: { terminalId?: string; currencyCode?: string; userId?: string; userName?: string } = {},
): Promise<ReservationOutboxResult> => {
  const eventType = String(event?.event_type || '').toUpperCase();
  const payload = resolvePayload(event);

  switch (eventType) {
    case 'RESERVATION_APPROVED': {
      const reservation = await findReservation(payload.reservation_code, payload.reservation_id);
      if (!reservation) {
        return { status: 'FAILED', error: `RESERVATION_NOT_FOUND: ${payload.reservation_code || 'sin código'}` };
      }
      await db.saveDocument('reservations', {
        ...reservation,
        reservationNumber: payload.reservation_number || reservation.reservationNumber,
        status: (payload.status as Reservation['status']) || reservation.status,
        version: Number(payload.version) || reservation.version || 1,
        erpStatus: 'APPROVED',
        erpUpdatedAt: payload.updated_at || nowIso(),
        updatedAt: nowIso(),
      });
      return { status: 'APPLIED' };
    }

    case 'RESERVATION_ADVANCE_RECEIPT':
      return applyAdvanceReceipt(payload);

    case 'RESERVATION_CANCELLED':
      return applyStatusChange(payload, 'CANCELLED');

    case 'RESERVATION_EXPIRED':
      return applyStatusChange(payload, 'EXPIRED');

    case 'RESERVATION_REFUND_INSTRUCTED':
      return applyRefundInstruction(payload, context);

    case 'RESERVATION_CREDIT_NOTE_REQUIRED':
      return applyCreditNote(payload, context);

    default:
      return { status: 'FAILED', error: `RESERVATION_EVENT_TYPE_INVALID: ${eventType || 'UNKNOWN'}` };
  }
};
