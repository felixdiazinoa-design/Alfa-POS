# Fixtures del contrato de reservas y anticipos

Estos JSON son los ejemplos del contrato ERP (`docs/reservas-anticipos-contrato-2026-12-01.md`)
y sirven como arnés de validación del lado POS. El test los descubre automáticamente:

```bash
node node_modules/tsx/dist/cli.mjs --test tests/reservationErpFixtures.test.ts
```

## Cómo usarlos

Cada archivo declara `case` y `kind`:

| `kind` | Qué valida |
| --- | --- |
| `reservation_upsert` | Evento `RESERVATION_UPSERT` (POS→ERP) |
| `reservation_status` | Evento `RESERVATION_STATUS_CHANGED` |
| `outbox_approved` | `RESERVATION_APPROVED` (ERP→POS) |
| `outbox_advance_receipt` | `RESERVATION_ADVANCE_RECEIPT` |
| `outbox_refund` | `RESERVATION_REFUND_INSTRUCTED` |
| `outbox_credit_note` | `RESERVATION_CREDIT_NOTE_REQUIRED` |
| `erp_error` | Código HTTP + código de error + si es reintentable |

El test valida que la forma mínima exista y que los payloads POS→ERP no filtren
camelCase. Los errores se comparan con `readReservationErrorInfo`.

## Cuando lleguen los 8 fixtures reales del ERP

1. Copiarlos a esta carpeta (cualquier nombre `*.json`, con `case` y `kind`).
2. Si traen un `kind` nuevo, agregarlo a `SHAPES` en el test.
3. Correr el test: cualquier campo faltante o camelCase filtrado falla con el nombre del fixture.

No se deben copiar datos personales de producción: usar los fixtures anonimizados del ERP.
