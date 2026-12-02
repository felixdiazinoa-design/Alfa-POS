# Anticipo de reservas: cobro real por caja

**Estado:** implementado (fase 1 y 2). Devoluciones/cancelación con reembolso y el bloque
separado de anticipos en el reporte Z quedan para la fase 3.

## Problema que resuelve

Antes, en `Reservas → Políticas de Reserva → Anticipo Obligatorio`, el abono era un número
tecleado en el modal de la reserva (`balancePaid`). Ese dinero entraba físicamente al cajón
pero el sistema nunca lo registraba como cobro:

- el cierre de caja (Z) solo suma pagos `CASH` de transacciones + movimientos `CASH_IN/OUT`,
  así que el turno cerraba con un sobrante igual a los anticipos en efectivo;
- no había forma de saber si el abono fue efectivo, tarjeta o transferencia;
- no se emitía comprobante del ingreso.

## Modelo

`Reservation` conserva `balancePaid` como **total** anticipado (compatibilidad) y agrega
`advancePayments: ReservationAdvancePayment[]` con el detalle:

```ts
{
  id, method, methodId, methodLabel,
  amount, currencyCode, reference?, timestamp,
  terminalId, userId, userName,
  cashMovementId?   // movimiento de caja que respalda el efectivo
}
```

`CashMovement` agrega `movementKind`, `reservationId`, `reservationCode`,
`paymentMethodId` y `reference` para que el ingreso quede trazado a la reserva y al turno.

## Flujo

1. **Nueva reserva.** `Reservar / Hold` → cliente y fecha de entrega → **Continuar al cobro**.
2. **Cobro del anticipo** (`components/ReservationAdvanceModal.tsx`):
   - métodos habilitados en la configuración (excluye crédito, canje y Uber: no son dinero recibido);
   - una o varias formas de pago (pago mixto) con monto y referencia/autorización;
   - el mínimo sale de `Políticas de Reserva` y se precarga; el botón queda bloqueado si no se alcanza;
   - si la política no exige anticipo se puede usar **Sin anticipo**.
3. **Caja.** Cada línea en efectivo llama a `onRegisterCashMovement('IN', …)` con
   `movementKind: 'RESERVATION_ADVANCE'` y la referencia de la reserva. Si el movimiento falla,
   la reserva **no** se guarda con un abono fantasma. Los métodos no efectivos no tocan la caja.
   Si `autoPrintCashMovementReceipt` está activo, se imprime el comprobante del ingreso.
4. **Reserva.** Se guarda como `ACTIVE` con el detalle de anticipos. La nota de reserva
   (pantalla y térmica) muestra el desglose por método: `ABONO EFECTIVO`, `ABONO TARJETA`, `SALDO`.
5. **Abono posterior.** En `Reservas y Pedidos`, cada reserva activa tiene **Registrar abono**.
   Suma un nuevo anticipo sin cargar el ticket; valida el mínimo sobre el total y registra su caja.
6. **Facturación.** Al recuperar la reserva y cobrar el saldo, los anticipos se aplican como
   líneas `method: 'ADVANCE'` con etiqueta `Anticipo <método>`.

## Regla de oro: no contar el efectivo dos veces

El anticipo en efectivo se cuenta en el turno en que **entró** (movimiento de caja). Al
facturar se aplica como `ADVANCE`, nunca como `CASH`, para que el Z del turno de facturación
no vuelva a sumar ese efectivo. Por eso los métodos reales viajan en `methodLabel`, no en
`method`.

Consecuencia operativa: si la reserva se cobra en el turno A y se factura en el turno B,
el efectivo del anticipo queda en el arqueo de A. Es el comportamiento correcto (el dinero
estuvo físicamente ahí), pero el reporte debe leerse como *ventas del turno* vs *recaudos del turno*.

## Criterio contable / fiscal

- El anticipo **no es una venta**: es un pasivo (anticipo de clientes). No genera ITBIS ni NCF
  al recibirse; por eso el comprobante que se entrega es la nota de reserva (no fiscal).
- Al facturar la reserva se emite el NCF por el **total** y el anticipo se convierte en forma de pago.
- Si contabilidad decide emitir NCF del anticipo, la cancelación exigirá nota de crédito (B04).
  Validar esa política antes de cambiarlo.

## Compatibilidad

- Reservas creadas antes de este cambio (`balancePaid` sin `advancePayments`) siguen funcionando:
  se leen como un anticipo sintético con etiqueta `Abono`.
- El efectivo de esas reservas antiguas **no** tiene movimiento de caja; su conciliación es manual.

## Pendiente (fase 3)

- Devolución/reverso al cancelar o vencer: efectivo → `CASH_OUT` con autorización; tarjeta →
  reverso o referencia externa; o saldo a favor.
- Bloque separado “Anticipos cobrados” en X/Z (hoy aparecen como entradas de caja con el motivo
  `Anticipo reserva RSV-XXXX`).
- Integración con pasarela para anticipos con tarjeta (hoy solo se registra la referencia).
