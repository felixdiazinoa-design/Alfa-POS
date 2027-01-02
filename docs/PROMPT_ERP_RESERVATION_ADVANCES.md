# Prompt para el hilo ERP — anticipos de reserva cobrados en caja

Copia el bloque siguiente como instrucción del hilo **Alfa ERP / CLIC-ERP**. Es autosuficiente:
describe lo que el POS ya implementa (commit `30a7a4b`) y lo que el ERP debe implementar y
devolver al POS. El detalle funcional del lado POS está en
[`RESERVATION_ADVANCE_COLLECTION.md`](./RESERVATION_ADVANCE_COLLECTION.md).

---

Trabaja exclusivamente en el repositorio **ERP**, en una rama nueva. No modifiques el repo del
POS. No hagas deploy ni escrituras en producción. Antes de implementar, audita el modelo actual
de reservas, cobros, caja y contabilidad del ERP y entrega el contrato propuesto con evidencia
de código y esquema. No inventes endpoints: distingue lo existente de lo nuevo.

## 1. Contexto

El POS ya dejó de tratar el anticipo de una reserva como un monto tecleado. Ahora:

- El anticipo se cobra con una o varias formas de pago reales (efectivo, tarjeta, transferencia).
- Cada abono en efectivo genera un **movimiento de caja IN** ligado a la reserva.
- El cobro final de la reserva aplica los anticipos como pagos `method: "ADVANCE"` con su método
  original en `methodLabel`.
- El anticipo **no** es una venta: no emite NCF ni genera ITBIS al recibirse.

El ERP debe reflejar lo mismo: anticipo = **pasivo** (anticipo de clientes), caja correcta en el
turno donde entra el dinero, y reclasificación a ingreso + ITBIS cuando se factura la reserva.

## 2. Contrato que el POS ya envía

### 2.1 Movimiento de caja (ruta actual `POST /cash/movements`, `{ items: [...] }`)

El POS envía camelCase y agrega `movement_type`, `currency_code`, `exchange_rate`. Los campos
nuevos viajan como `movementKind`, `reservationId`, `reservationCode`, `paymentMethodId`,
`reference`; el ERP debe normalizarlos a snake_case:

```json
{
  "items": [{
    "id": "CM-1764620400000",
    "source_cash_movement_id": "CM-1764620400000",
    "source_channel": "POS",
    "source_terminal_id": "T1",
    "device_id": "dev-...",
    "type": "IN",
    "movement_type": "IN",
    "amount": 600,
    "currency_code": "DOP",
    "reason": "Anticipo reserva RSV-ABC123",
    "timestamp": "2026-12-01T16:00:00.000Z",
    "created_at": "2026-12-01T16:00:00.000Z",
    "user_id": "u1",
    "user_name": "Ana",
    "terminal_id": "T1",
    "movementKind": "RESERVATION_ADVANCE",
    "reservationId": "RSV-1764620399000",
    "reservationCode": "RSV-ABC123",
    "paymentMethodId": "cash",
    "syncStatus": "PENDING"
  }]
}
```

Regla: `movement_kind = RESERVATION_ADVANCE` identifica el recaudo de un anticipo. Los métodos
que no son efectivo **no** generan movimiento de caja; viajan en el detalle del anticipo.

### 2.2 Venta con anticipo aplicado (`POST /transactions`)

La venta ya incluye:

```json
{
  "reservationId": "RSV-1764620399000",
  "reservationCode": "RSV-ABC123",
  "priorAdvancePaid": 1000,
  "balanceDueAtSale": 0,
  "total": 1000,
  "payments": [
    { "id": "ADV-RA-1", "method": "ADVANCE", "methodId": "ADVANCE", "methodLabel": "Anticipo Efectivo", "amount": 600 },
    { "id": "ADV-RA-2", "method": "ADVANCE", "methodId": "ADVANCE", "methodLabel": "Anticipo Tarjeta", "amount": 400 }
  ]
}
```

Regla de oro: **el efectivo del anticipo se cuenta en el turno en que entró** (movimiento de
caja), nunca otra vez en el turno donde se factura. Si el ERP suma `payments` con
`method = "ADVANCE"` como efectivo, descuadra el cierre.

### 2.3 Reserva (canal nuevo, a definir con el POS)

El POS aún no sincroniza reservas. Este hilo debe publicar el contrato para que el POS lo abra
después. Propuesta mínima:

```json
{
  "event_id": "uuid",
  "event_type": "RESERVATION_UPSERT",
  "payload": {
    "reservation_id": "RSV-1764620399000",
    "reservation_code": "RSV-ABC123",
    "terminal_id": "T1",
    "store_id": "...",
    "customer_ref": "...",
    "customer_name": "Ana Pérez",
    "status": "ACTIVE | PENDING_DEPOSIT | INVOICED | EXPIRED | CANCELLED",
    "currency_code": "DOP",
    "total": 1000,
    "expiry_date": "2026-12-08T00:00:00.000Z",
    "delivery_date": "2026-12-10T00:00:00.000Z",
    "created_at": "2026-12-01T16:00:00.000Z",
    "updated_at": "2026-12-01T16:00:00.000Z",
    "items": [
      { "source_item_id": "line-1", "product_ref": "SKU-1", "name": "Producto", "quantity": 1, "unit_price": 1000, "total": 1000 }
    ],
    "advances": [
      {
        "advance_id": "RA-1764620400001",
        "method": "CASH",
        "method_id": "cash",
        "method_label": "Efectivo",
        "amount": 600,
        "currency_code": "DOP",
        "reference": null,
        "collected_at": "2026-12-01T16:00:00.000Z",
        "terminal_id": "T1",
        "cashier_id": "u1",
        "cashier_name": "Ana",
        "cash_movement_id": "CM-1764620400000"
      }
    ]
  }
}
```

## 3. Lo que debes entregar (por fases, cada una verificable)

### Fase 0 — Auditoría (solo lectura, sin cambios)

- Modelo actual de reservas/pedidos/anticipos: tablas, estados y numeración. ¿Existe ya un
  concepto de anticipo de cliente? ¿Cómo se registra hoy un abono?
- Cómo se aplican los pagos `method = "ADVANCE"` en la venta (¿los ignora, los suma a caja,
  los rechaza?).
- Cómo calcula el ERP el efectivo esperado de una jornada y qué eventos consume
  (`/inbox`, `/cash/movements`, `/z-reports`).
- Plan de cuentas: cuenta de pasivo disponible para anticipos y cuenta de ingresos/ITBIS.
- Diferencias entre lo propuesto aquí y lo que ya exista. Entrega matriz
  `dato → tabla/columna/payload → transformación → gap`.

### Fase 1 — Recepción y caja

- Aceptar `movement_kind = RESERVATION_ADVANCE` con `reservation_id`, `reservation_code`,
  `payment_method_id` y `reference`; persistirlos y no perderlos en reintentos.
- Idempotencia por `source_cash_movement_id` / `event_id`; un reenvío no duplica el ingreso.
- Aceptar eventos fuera de orden (anticipo antes de la reserva, reserva antes del cierre) y
  crear el registro puente que corresponda.
- Caja: el anticipo en efectivo **suma** al esperado del turno en que se recibió, con su método.
- No contar dos veces: el pago `ADVANCE` de la venta no es efectivo ni recaudo nuevo.

### Fase 2 — Contabilidad

- Asiento del anticipo: débito caja (o banco si es transferencia/tarjeta) / crédito **anticipos
  de clientes** (pasivo). Sin ingreso ni ITBIS.
- Asiento de la factura: débito anticipos de clientes por el monto aplicado, crédito ingresos +
  ITBIS por el total facturado; el resto según el pago del saldo.
- Multimoneda: conservar moneda original, tasa y equivalente en base; el pasivo debe expresarse
  en la moneda del documento y su equivalente, sin recalcular con tasas actuales.
- Cierre: el pasivo pendiente debe cuadrar con reservas activas (`total - anticipos`).
- Si la política del ERP exige factura de anticipo con NCF, decláralo explícitamente: cambia el
  tratamiento de la cancelación y debe coordinarse con el POS antes de implementarlo.

### Fase 3 — Ciclo de vida y devoluciones

- Endpoint/eventos de estado de reserva y de reembolso hacia el POS.
- Cancelación o vencimiento antes de facturar: reverso del anticipo (efectivo → salida de caja;
  tarjeta → reverso o referencia; o saldo a favor), con motivo, usuario y autorización.
- Cancelación después de facturar: nota de crédito (B04) por el total y reverso del pasivo.
- Reintentos idempotentes del reverso: nunca dos devoluciones por el mismo anticipo.

### Fase 4 — Reportes y conciliación

- Ventas vs recaudos: ventas del turno, anticipos cobrados y cobros de saldo, separados.
- Anticipos por método y por turno; cruce contra movimientos de caja y contra el Z del POS.
- Antigüedad de anticipos (reservas activas/vencidas) y pasivo total.
- Conciliación reserva ↔ anticipos ↔ factura ↔ movimientos de caja, con diferencias explicadas.

## 4. Lo que el ERP debe enviar al POS

1. **Política de reserva** en la configuración de terminal (`operational.reservationPolicy`):
   `{ "validityDays": 7, "printCopies": 1, "requireAdvance": true, "minimumAdvancePercent": 20 }`.
   Debe ser la fuente autoritativa y validarse también en el servidor: el POS bloquea localmente,
   pero el ERP no debe aceptar una reserva por debajo del mínimo.
2. **Numeración**, si el ERP es la autoridad: `reservation_number` estable para mapear el
   `RSV-XXXXXX` del POS; no renumerar en cada sincronización.
3. **Acuse del anticipo** con número de recibo de ingreso (`RI-000001`) para reimprimir y conciliar.
4. **Cambios de estado** (`RESERVATION_APPROVED`, `RESERVATION_CANCELLED`, `RESERVATION_EXPIRED`)
   con `event_id`, versión y `updated_at`, para que el POS actualice su copia local.
5. **Instrucción de reembolso** cuando corresponda:
   `{ "mode": "CASH | CARD_REVERSE | STORE_CREDIT", "amount": 600, "currency": "DOP", "reference": "..." }`
   y el POS ejecuta el movimiento de caja o el abono a favor.

## 5. Criterios de aceptación

| # | Caso | Resultado esperado |
|---|---|---|
| 1 | Reserva 1000, mínimo 20%, anticipo 199 | Rechazada por debajo del mínimo |
| 2 | Anticipo 600 efectivo + 400 tarjeta | 2 líneas de anticipo; 1 movimiento de caja de 600; 0 de 400 |
| 3 | Factura mismo turno | Efectivo esperado del turno = 600, no 1600 |
| 4 | Factura en turno posterior | El turno B no suma efectivo por esa reserva |
| 5 | Reenvío del mismo `event_id` / `source_cash_movement_id` | Sin duplicar anticipo ni caja |
| 6 | Evento de anticipo antes del documento de reserva | Se crea puente y se reconcilia al llegar la reserva |
| 7 | Cancelación antes de facturar | Pasivo en cero, devolución registrada una sola vez |
| 8 | Cancelación después de facturar | Nota de crédito B04 y reverso del pasivo |
| 9 | Anticipo en USD | Pasivo en USD con tasa original y equivalente en base |
| 10 | Cierre Z | Pasivo de reservas activas = Σ(total − anticipos); caja del turno = Σ anticipos efectivo + ventas efectivo |

## 6. Prohibiciones

- No reconocer ingreso ni ITBIS al recibir el anticipo.
- No emitir NCF de venta por el anticipo (salvo decisión fiscal explícita y coordinada).
- No sumar el pago `ADVANCE` como efectivo de caja.
- No duplicar anticipos por reintentos, eventos fuera de orden ni recuperación de jornada.
- No modificar cierres Z ya aplicados ni renumerar reservas existentes.
- No usar `UPDATE`/`DELETE` masivos ni backfills sin aprobación y respaldo.

## 7. Entrega esperada del hilo ERP

1. Auditoría con evidencia (tablas, rutas, servicios, commit).
2. Contrato final propuesto (endpoints/eventos, campos exactos, códigos de error, idempotencia).
3. Migración de esquema (si aplica) y plan de contabilidad con cuentas concretas.
4. PR con pruebas: recepción duplicada, fuera de orden, caja del turno, reclasificación al
   facturar, cancelación y nota de crédito.
5. Lista de lo que el POS debe implementar en el segundo hilo (canal de reservas, manejo de
   acuses y reembolsos) y ejemplos/fixtures listos para sus pruebas.
