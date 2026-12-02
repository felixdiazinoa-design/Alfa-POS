# Integración ERP de reservas y anticipos

Implementa el lado POS del contrato ERP (`docs/reservas-anticipos-contrato-2026-12-01.md`,
PR #299 del ERP). El POS captura, cobra y reintenta; el ERP es la autoridad de numeración,
recibos, mínimo, caja y contabilidad.

## Feature flag

El canal de sync se enciende con `reservations_sync`:

```bash
VITE_RESERVATIONS_SYNC_ENABLED=true
```

También se puede encender por terminal: `operational.reservationsSyncEnabled` en la
configuración que empuja el ERP (o el toggle **Sincronizar reservas con el ERP** en
Settings → Políticas de Reserva). La terminal tiene precedencia sobre el flag del build.

Apagado (default), la reserva y su anticipo siguen funcionando localmente pero no se envían
al ERP. Encendido, cada alta/abono/estado se encola.

## POS → ERP

### `POST /api/sync/reservations`

Payload construido en `services/reservations/reservationContract.ts`
(`buildReservationUpsertEvent`): `event_id` UUID estable, `event_type: RESERVATION_UPSERT`,
`payload` con `reservation_id`, `reservation_code`, `version`, `updated_at`, `items` y
`advances` en snake_case.

- `reservation_code` es inmutable; nunca se renumera.
- Cada cambio de ítems/anticipos crea una **nueva** versión con **nuevo** `event_id`; si hay
  un upsert pendiente sin enviar, se actualiza ese mismo evento (mismo `event_id`) para no
  generar cola duplicada.
- `RESERVATION_STATUS_CHANGED` es un evento aparte (`buildReservationStatusChangedEvent`) para
  `CANCELLED`/`EXPIRED`, con `version` incremental.

### Cola local

`services/reservations/ReservationSyncService.ts` persiste eventos en la colección
`reservationEvents`:

| Estado | Significado |
| --- | --- |
| `PENDING` | listo para enviar |
| `SENDING` | en vuelo (se reintenta si el proceso muere) |
| `RETRY_WAIT` | error de red/5xx; backoff 15s → 5min |
| `APPLIED` | ERP lo aceptó (o `duplicate: true`) |
| `FAILED` | error de negocio (422/409); no se reintenta en loop |

Se dispara al crear/abonar/cancelar/vencer y en cada ciclo de `BackgroundSyncManager`.

### Respuesta

El servicio guarda `reservation_number` y los `receipt_number` (`RI-000001`) que devuelve el
ERP, emparejando por `advance_id`. La nota de reserva imprime el RI junto a cada anticipo y
la UI muestra `RI-…` y `Nº ERP`.

### Movimiento de caja

Solo anticipos `CASH` generan `CashMovement` tipo `IN` con `movementKind: RESERVATION_ADVANCE`,
`reservationId`, `reservationCode`, `paymentMethodId` y `reference`; se envía por el canal
existente `/cash/movements`. `CARD`/`TRANSFER` no tocan la caja.

### Venta con anticipo

La factura envía `total` completo, `priorAdvancePaid`, `balanceDueAtSale` y pagos `ADVANCE`
con `advanceId` y `cashMovementId` (si fue efectivo). El efectivo del anticipo se cuenta en
el turno en que entró; el pago `ADVANCE` nunca suma a la caja de la factura.

## ERP → POS

`utils/erpSyncLifecycle.ts` despacha los eventos del outbox a
`services/reservations/reservationOutboxHandlers.ts`:

| Evento | Acción |
| --- | --- |
| `RESERVATION_APPROVED` | guarda `reservation_number`, estado y versión |
| `RESERVATION_ADVANCE_RECEIPT` | guarda `receipt_number` del anticipo (match por `advance_id`) |
| `RESERVATION_CANCELLED` / `RESERVATION_EXPIRED` | estado terminal + libera stock comprometido |
| `RESERVATION_REFUND_INSTRUCTED` | `CASH` → movimiento OUT `RESERVATION_REFUND` con `reference`; `CARD_REVERSE`/`STORE_CREDIT` → `FAILED` con detalle (no hay pasarela/libro de saldo en el POS) |
| `RESERVATION_CREDIT_NOTE_REQUIRED` | NC `B04` desde la factura local (`documentType: REFUND`, `ncfType: B04`), sin movimiento de caja |

Idempotencia: reembolso por `CM-REF-<refund_id>` y `reference`; NC por
`reservation.creditNoteTransactionId`; recibos por `advance_id`. Un evento ya aplicado se
acusa `APPLIED` sin repetir efectos.

## Errores

`readReservationErrorInfo` clasifica:

- **Reintentable**: red, `5xx`, `503 RESERVATION_SEQUENCE_UNAVAILABLE/OUTBOX_UNAVAILABLE`,
  `409 RESERVATION_NOT_FOUND` (venta/anticipo antes que la reserva).
- **Terminal (no loop)**: `422 RESERVATION_MINIMUM_ADVANCE_NOT_MET`,
  `RESERVATION_ADVANCE_NOT_FOUND`, `RESERVATION_ADVANCE_OVERAPPLIED`,
  `RESERVATION_ADVANCE_CONFLICT`, `409 RESERVATION_STATUS_TRANSITION_INVALID`,
  `RESERVATION_EVENT_TYPE_INVALID`, `RESERVATION_SCOPE_REQUIRED`.

El error terminal queda en `reservation.syncError` para que el operador lo vea.

## Pruebas

- `tests/reservationErpContract.test.ts`: las 10 aceptaciones del contrato (mínimo, pago
  mixto, caja del turno, turno posterior, idempotencia, fuera de orden, cancelación
  antes/después de facturar, USD y cierre Z).
- `tests/reservationSyncService.test.ts`: integración real de la cola contra IndexedDB con
  transporte inyectado (envío, coalescencia, 409 con backoff, 422 terminal, estado, flag).
- `tests/reservationErpFixtures.test.ts`: arnés que descubre y valida los fixtures de
  `tests/fixtures/reservation-erp/`. Cuando lleguen los 8 fixtures reales del ERP se sueltan
  ahí y el test los valida sin tocar código.

## Límites conocidos

- El reembolso `CARD_REVERSE` y `STORE_CREDIT` se acusan `FAILED` con detalle: no hay pasarela
  ni libro de saldo a favor en el POS todavía.
- No hay botón de cancelación manual en la UI; la cancelación se ejercita por vencimiento y por
  el evento del ERP. El evento `RESERVATION_STATUS_CHANGED` ya está implementado.
- `invoice_document_id` debe corresponder a una factura local (`transactions`); si el ERP
  factura fuera del POS, la NC se acusa `FAILED` y requiere revisión manual.
