import type { Reservation, ReservationSyncEvent } from '../../types';
import { db } from '../../utils/db';
import { isSyncFeatureEnabled } from '../sync/SyncFeatureFlags';
import { apiSyncAdapter } from '../sync/ApiSyncAdapter';
import {
  buildReservationStatusChangedEvent,
  buildReservationUpsertEvent,
  createReservationEventId,
  readReservationErrorInfo,
} from './reservationContract';

/**
 * Cola local idempotente POS→ERP para reservas.
 *
 * - Cada evento guarda su `event_id` (UUID) una sola vez.
 * - Reintentar reenvía el MISMO evento, nunca regenera el id.
 * - Los errores de negocio (422/409) se marcan FAILED y no se reintentan en loop.
 * - Los errores de red/5xx se reintentan con backoff.
 */

export interface ReservationSyncContext {
  terminalId: string;
  storeId?: string;
  customerRef?: string;
}

/** Transporte mínimo que necesita la cola (inyectable en pruebas). */
export interface ReservationEventTransport {
  pushReservationEvent(event: {
    event_id: string;
    event_type: string;
    payload: Record<string, any>;
  }): Promise<any>;
}

const TERMINAL_SYNC_KEY = 'clic_pos_reservations_sync_terminal';

const MAX_BACKOFF_MS = 5 * 60 * 1000;
const BASE_BACKOFF_MS = 15 * 1000;

const nowIso = (): string => new Date().toISOString();

const backoffFor = (attempts: number): string =>
  new Date(Date.now() + Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1))).toISOString();

const isDue = (event: ReservationSyncEvent, now: number): boolean => {
  if (event.status === 'PENDING') return true;
  if (event.status !== 'RETRY_WAIT') return false;
  if (!event.nextRetryAt) return true;
  return new Date(event.nextRetryAt).getTime() <= now;
};

export class ReservationSyncService {
  private flushing = false;

  constructor(private readonly transport: ReservationEventTransport = apiSyncAdapter) {}

  /**
   * Precedencia: la terminal manda (config del ERP); si no hay valor explícito,
   * aplica el feature flag del build/entorno.
   */
  isEnabled(): boolean {
    const terminalValue = (() => {
      try {
        return globalThis.localStorage?.getItem(TERMINAL_SYNC_KEY) ?? null;
      } catch {
        return null;
      }
    })();
    if (terminalValue === 'true') return true;
    if (terminalValue === 'false') return false;
    return isSyncFeatureEnabled('reservations_sync');
  }

  /** Publica el valor de `operational.reservationsSyncEnabled` de la terminal. */
  setTerminalEnabled(value: boolean | undefined): void {
    try {
      if (typeof value === 'boolean') {
        globalThis.localStorage?.setItem(TERMINAL_SYNC_KEY, String(value));
      } else {
        globalThis.localStorage?.removeItem(TERMINAL_SYNC_KEY);
      }
    } catch {
      // storage no disponible: se queda el flag del build
    }
  }

  private async loadEvents(): Promise<ReservationSyncEvent[]> {
    const events = await db.get('reservationEvents') as ReservationSyncEvent[] | undefined;
    return Array.isArray(events) ? events : [];
  }

  private async saveEvent(event: ReservationSyncEvent): Promise<void> {
    await db.saveDocument('reservationEvents', event);
  }

  private async loadReservation(reservationId: string): Promise<Reservation | null> {
    const reservations = await db.get('reservations') as Reservation[] | undefined;
    return (reservations || []).find(reservation => reservation.id === reservationId) || null;
  }

  private async saveReservation(reservation: Reservation): Promise<void> {
    await db.saveDocument('reservations', reservation);
  }

  private async persistReservationVersion(reservation: Reservation, version: number): Promise<Reservation> {
    if ((reservation.version || 0) >= version) return reservation;
    const updated: Reservation = { ...reservation, version, updatedAt: nowIso() };
    await this.saveReservation(updated);
    return updated;
  }

  /** Encola (o actualiza) la reserva para el ERP. */
  async enqueueUpsert(reservation: Reservation, context: ReservationSyncContext): Promise<ReservationSyncEvent | null> {
    if (!this.isEnabled()) return null;

    const events = await this.loadEvents();
    const pending = events.find(event => (
      event.reservationId === reservation.id
      && event.eventType === 'RESERVATION_UPSERT'
      && (event.status === 'PENDING' || event.status === 'RETRY_WAIT')
    ));

    const lastVersion = events
      .filter(event => event.reservationId === reservation.id)
      .reduce((max, event) => Math.max(max, Number(event.version) || 0), 0);
    const version = Math.max(Number(reservation.version) || 1, lastVersion + 1);

    const current = await this.persistReservationVersion(reservation, version);
    const eventId = pending?.id || createReservationEventId();
    const payload = buildReservationUpsertEvent({
      reservation: current,
      eventId,
      terminalId: context.terminalId,
      storeId: context.storeId,
      customerRef: context.customerRef,
      version,
    }).payload;

    const event: ReservationSyncEvent = pending
      ? {
          ...pending,
          version,
          payload,
          status: 'PENDING',
          nextRetryAt: undefined,
          updatedAt: nowIso(),
        }
      : {
          id: eventId,
          reservationId: reservation.id,
          reservationCode: reservation.code,
          eventType: 'RESERVATION_UPSERT',
          version,
          payload,
          status: 'PENDING',
          attempts: 0,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };

    await this.saveEvent(event);
    return event;
  }

  /** Encola un cambio de estado (cancelación/vencimiento) como evento propio. */
  async enqueueStatusChange(
    reservation: Reservation,
    status: Reservation['status'],
    context: ReservationSyncContext & { reason?: string; refundMode?: 'CASH' | 'CARD_REVERSE' | 'STORE_CREDIT'; authorizedBy?: string },
  ): Promise<ReservationSyncEvent | null> {
    if (!this.isEnabled()) return null;

    const events = await this.loadEvents();
    const lastVersion = events
      .filter(event => event.reservationId === reservation.id)
      .reduce((max, event) => Math.max(max, Number(event.version) || 0), 0);
    const version = Math.max(Number(reservation.version) || 1, lastVersion) + 1;
    const eventId = createReservationEventId();
    const event = buildReservationStatusChangedEvent({
      reservation,
      eventId,
      status,
      reason: context.reason,
      refundMode: context.refundMode,
      authorizedBy: context.authorizedBy,
      version,
    });

    const record: ReservationSyncEvent = {
      id: eventId,
      reservationId: reservation.id,
      reservationCode: reservation.code,
      eventType: 'RESERVATION_STATUS_CHANGED',
      version,
      payload: event.payload,
      status: 'PENDING',
      attempts: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };

    await this.saveEvent(record);
    return record;
  }

  /** Envía los eventos pendientes/vigentes. Devuelve conteos para diagnóstico. */
  async flush(): Promise<{ sent: number; failed: number; retried: number }> {
    if (!this.isEnabled()) return { sent: 0, failed: 0, retried: 0 };
    if (this.flushing) return { sent: 0, failed: 0, retried: 0 };

    this.flushing = true;
    let sent = 0;
    let failed = 0;
    let retried = 0;

    try {
      const events = (await this.loadEvents())
        .filter(event => event.status === 'PENDING' || event.status === 'RETRY_WAIT' || event.status === 'SENDING')
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      const now = Date.now();

      for (const event of events) {
        if (event.status !== 'SENDING' && !isDue(event, now)) continue;

        const sending: ReservationSyncEvent = { ...event, status: 'SENDING', updatedAt: nowIso() };
        await this.saveEvent(sending);
        try {
          const response = await this.transport.pushReservationEvent({
            event_id: sending.id,
            event_type: sending.eventType,
            payload: sending.payload,
          });

          if (sending.eventType === 'RESERVATION_UPSERT') {
            await this.applyUpsertResponse(sending, response);
          }

          await this.saveEvent({
            ...sending,
            status: 'APPLIED',
            lastError: undefined,
            lastErrorCode: undefined,
            nextRetryAt: undefined,
            updatedAt: nowIso(),
          });
          sent += 1;
        } catch (error) {
          const info = readReservationErrorInfo(error);
          if (info.retryable) {
            retried += 1;
            await this.saveEvent({
              ...sending,
              status: 'RETRY_WAIT',
              attempts: sending.attempts + 1,
              nextRetryAt: backoffFor(sending.attempts + 1),
              lastError: info.message.slice(0, 400),
              lastErrorCode: info.code || undefined,
              updatedAt: nowIso(),
            });
            // No seguir: preserva el orden por reserva hasta el próximo ciclo.
            break;
          }

          failed += 1;
          await this.saveEvent({
            ...sending,
            status: 'FAILED',
            attempts: sending.attempts + 1,
            lastError: info.message.slice(0, 400),
            lastErrorCode: info.code || undefined,
            nextRetryAt: undefined,
            updatedAt: nowIso(),
          });
          await this.markReservationSyncError(sending.reservationId, info.message, info.code);
          if (info.code === 'RESERVATION_MINIMUM_ADVANCE_NOT_MET' || info.code === 'RESERVATION_MINIMUM_ADVANCE_UNMET') {
            // Error de negocio: no tiene sentido seguir con más eventos de la misma reserva.
            continue;
          }
        }
      }
    } finally {
      this.flushing = false;
    }

    return { sent, failed, retried };
  }

  private async markReservationSyncError(reservationId: string, message: string, code: string | null): Promise<void> {
    const reservation = await this.loadReservation(reservationId);
    if (!reservation) return;
    await this.saveReservation({
      ...reservation,
      syncError: code ? `${code}: ${message}` : message,
      updatedAt: nowIso(),
    });
  }

  /** Guarda reservation_number y los recibos de ingreso devueltos por el ERP. */
  private async applyUpsertResponse(event: ReservationSyncEvent, response: any): Promise<void> {
    const reservation = await this.loadReservation(event.reservationId);
    if (!reservation) return;

    const data = response?.data && typeof response.data === 'object' ? response.data : response || {};
    const reservationNumber = data.reservation_number || data.reservationNumber || data.number;
    const advances: any[] = Array.isArray(data.advances)
      ? data.advances
      : Array.isArray(data.receipts)
        ? data.receipts
        : [];

    const receiptByAdvanceId = new Map<string, any>();
    advances.forEach((advance) => {
      const advanceId = advance?.advance_id || advance?.advanceId;
      if (advanceId) receiptByAdvanceId.set(String(advanceId), advance);
    });

    const nextAdvances = (reservation.advancePayments || []).map((advance) => {
      const receipt = receiptByAdvanceId.get(advance.id);
      const receiptNumber = receipt?.receipt_number || receipt?.receiptNumber;
      if (!receiptNumber) return advance;
      return {
        ...advance,
        receiptNumber: String(receiptNumber),
        receiptIssuedAt: receipt?.issued_at || receipt?.issuedAt || nowIso(),
      };
    });

    const updated: Reservation = {
      ...reservation,
      ...(reservationNumber ? { reservationNumber: String(reservationNumber) } : {}),
      advancePayments: nextAdvances,
      syncStatus: 'APPLIED_ERP',
      syncError: undefined,
      updatedAt: nowIso(),
    };
    await this.saveReservation(updated);
  }

  async pendingCount(): Promise<number> {
    if (!this.isEnabled()) return 0;
    const events = await this.loadEvents();
    return events.filter(event => event.status === 'PENDING' || event.status === 'RETRY_WAIT' || event.status === 'SENDING').length;
  }
}

export const reservationSyncService = new ReservationSyncService();
