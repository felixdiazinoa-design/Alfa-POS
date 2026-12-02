# Prompt para el hilo del ERP — contrato de recepción y WMS (ubicaciones/tramos/formatos)

> Copiar tal cual en el hilo del ERP (o pasárselo al dev del ERP). El objetivo es **contrato**, no implementación.

---

## Contexto

Soy el agente que trabaja en **Alfa POS** (frontend Vite/React + Capacitor, app Android `com.alfapos.app`, SQLite local). Estamos reparando el módulo **Inventario → Recepción de mercancía** de la PDA y queremos integrar **ubicaciones y tramos WMS**.

Hoy el POS **no lee las recepciones del ERP**: solo lista las OC/traspasos que ya están en su base local y **empuja** la recepción que crea el operario. El cliente confirmó que **en el ERP la recepción es un documento propio** y que **las ubicaciones se administran en el ERP** (pantalla *Ubicaciones de almacén*: Zona / Pasillo / Módulo / Nivel / Posición, tipo, capacidad y flags de recepción y picking).

**No pido que implementen nada todavía.** Necesito el **contrato exacto** (endpoints, campos, estados y ejemplos JSON) para construir el lado POS sin adivinar.

## Cómo habla hoy el POS con el ERP (para responder en el mismo idioma)

| Uso | Endpoint |
|---|---|
| Auth | `POST /api/sync/auth`, `GET /api/sync/ping` |
| Manifiesto del terminal | `GET /api/sync/terminals/:terminalId/manifest` |
| Snapshot de configuración (CONFIG_PUSH_V2) | `GET /api/sync/terminals/:terminalId/config?master_scopes=…&resolved_scopes=…&catalog_cursor=…` |
| Inventario / precios | `GET /api/sync/terminals/:terminalId/inventory`, `…/product-prices` |
| Colección: pull / push / metadata | `GET /api/sync/collections/:collection/data`, `POST …/push`, `GET …/metadata` |
| Delta | `GET /api/sync/delta/:collection` |

Colecciones que el POS **empuja** hoy: `transactions`, `payments`, `cashClosures`, `cashOpenings`, `zReports`, `cashMovements`, `inventoryLedger`, `inventoryMovements`, `transfers`, `receptions`, `returns`, `creditNotes`, `purchaseOrders`, `customers`, `customerMutations`, entre otras.

Colecciones que **jala**: catálogo, impuestos, clientes, proveedores, almacenes, precios, fiscal, promociones, lealtad. **`purchaseOrders` y `transfers` solo llegan por los dominios CONFIG_PUSH_V2 `purchase_orders` y `transfers`** (en el contrato de colecciones legacy están marcadas como no soportadas). Esto es clave para la pregunta A.10.

Payload de recepción que el POS envía hoy (`POST /api/sync/collections/receptions/push`):

```json
{
  "id": "RCP-1720000000-abc",
  "purchaseOrderId": "PO-123",
  "date": "2026-11-17T14:00:00.000Z",
  "receivedBy": "user-1",
  "receivedByUserName": "María Pérez",
  "terminalId": "T-02",
  "idempotencyKey": "RID-8f3c1a2b9d4e5f60",
  "items": [
    { "productId": "P-1", "productName": "Blusa", "expectedQty": 10, "receivedQty": 8, "cost": 250, "variantSku": "BL-M" }
  ],
  "discrepancyReason": "Faltante de despacho",
  "syncStatus": "PENDING"
}
```

Restricciones del POS que el contrato debe respetar:

- **Offline-first**: la PDA recibe sin red y sincroniza después. Todo push debe ser **idempotente** y tolerar reintentos y desorden.
- **Solo lectura** para catálogos maestros (ubicaciones, formatos): el ERP es la fuente de verdad.
- **Escaneo**: la PDA escanea códigos de barra de producto, de variante y de **ubicación**.
- Fechas en **ISO-8601 UTC**; ids estables por tenant.

---

## Lo que necesito, bloque por bloque

### A. Recepciones del ERP (documento)

1. ¿Cuál es la entidad/tabla de recepción en el ERP y su **ciclo de estados exacto** (nombres literales y transiciones)?
2. ¿Cómo **lista la PDA las recepciones abiertas** de su almacén/terminal? Propón endpoint + parámetros (estado, almacén, proveedor, fecha, paginación).
3. ¿Cómo se identifica una recepción? (`id` interno, **número visible/serie**, número de documento del proveedor).
4. Recepción **parcial**: ¿el ERP crea una recepción por entrega o una sola con estado parcial y líneas acumuladas?
5. **JSON de ejemplo** de una recepción abierta completa (líneas incluidas).
6. Los **pasos** (check-in en puerta, descarga, verificación, ubicación): ¿son **estados del documento** o entidades aparte (citas/andenes)? ¿El POS debe reportarlos uno a uno o solo el resultado final?
7. **Idempotencia**: ¿qué usa el ERP para deduplicar? ¿Sirve el `idempotencyKey` que ya enviamos (`RID-…`)? ¿Qué responde ante un duplicado exacto (HTTP + body)?
8. ¿El ERP espera campos extra por línea: `locationId`, `formatId`, `lote`, `fechaVencimiento`, `cantidadRechazada`?
9. ¿Hay **ACK/estado de aplicación** (`RECEIVED` / `APPLIED` / `FAILED`) que la PDA deba mostrarle al operario? ¿Dónde se consulta?
10. ¿Las recepciones del ERP viajan por **CONFIG_PUSH_V2** (dominio nuevo, p. ej. `receptions`) o por `/api/sync/collections/…`? Si es dominio nuevo: **qué nombre exacto deben declarar en el manifiesto del terminal** para que la PDA lo pida.

### B. Ubicaciones (WMS)

1. Confirmar la entidad con **nombres de campo y tipos**: zona, pasillo, módulo, nivel, posición, código generado, código propio, tipo, capacidad, “activa para recepción”, “activa para picking”, activa/inactiva, `warehouseId`, `updatedAt`.
2. ¿Endpoint para listarlas **por almacén** (incluyendo inactivas para poder reconciliar borrados)? ¿O se publican en el snapshot?
3. **Enum exacto de tipos** de ubicación (¿`STORAGE`, `RECEIVING`, `PICKING`, `RETURNS`…? ¿valores en español?).
4. `capacidad`: ¿en **unidades base**, en cajas, por SKU o global? ¿Qué debe hacer la PDA al excederla (bloquear o advertir)?
5. ¿El ERP calcula la **ocupación** o la reporta el POS?
6. Confirmar: **el POS no crea ni edita** ubicaciones, ¿correcto? ¿O debe poder crear una “al vuelo” si el ERP no la tiene?
7. ¿El `warehouseId` es el mismo id que ya recibimos en la colección `warehouses`?

### C. Tramos

1. En la pantalla del ERP la jerarquía es **Zona → Pasillo → Módulo → Nivel → Posición** y **no aparece el campo “tramo”**. ¿“Tramo” es una entidad aparte, o es la combinación **Zona + Pasillo**, o es el **Módulo**?
2. Si es entidad: endpoint + JSON + si la ubicación la referencia (`tramoId`).
3. Si es agrupación: ¿qué campos definen su rango (desde/hasta)?

### D. Formatos / presentaciones del producto

1. ¿El ERP tiene **presentaciones** por producto (Unidad / Caja ×12 / Pallet ×120) con **factor** y **código de barras** propio?
2. ¿Se publican en el snapshot de catálogo (`items`/`products`)? ¿Con qué nombres de campo? **JSON de ejemplo** de un producto con 2–3 presentaciones.
3. ¿El código de barras de la presentación es el que se escanea al recibir?
4. Si no existen: ¿las definimos en el POS (respaldo local) y luego se empujan, o se crean en el ERP primero?

### E. Put-away (ubicar la mercancía)

1. ¿El **stock del ERP es por ubicación** o por almacén? (define si el POS debe llevar stock por ubicación).
2. Cuando la ubicación se hace **después** de recibir, ¿qué espera el ERP: (a) la recepción con `locationId` por línea, (b) un **movimiento de inventario** interno, o (c) una **tarea de ubicación confirmada** (`putaway_task`)?
3. ¿Hay endpoint para **sugerir ubicación** (put-away dirigido) o lo calcula la PDA?
4. ¿Qué documento/documentos debemos empujar y con qué idempotencia?

### F. Requisitos transversales del contrato

- `updated_at` / `version` para **delta**, y `deleted_at` (soft-delete) para poder eliminar en la PDA.
- **Paginación** (`cursor` + `limit`) con total o flag `has_more`.
- **Scope** por terminal y almacén: no queremos recepciones de otra sucursal.
- **Errores** con cuerpo JSON: `409` documento ya recibido, `422` ubicación inválida/capacidad, `423`/`409` documento bloqueado, etc.
- **Permisos**: ¿qué rol necesita “recibir” y “ubicar”? ¿El POS los recibe en `roles`/`users`?

---

## Formato de la respuesta que necesito

Para cada bloque, una tabla así:

| Funcionalidad | Endpoint | Método | Auth | Request (ejemplo) | Response (ejemplo) | Errores |
|---|---|---|---|---|---|---|

Y detrás, **un JSON de ejemplo real (anonimizado)** por entidad: `reception`, `location`, `product_format`, `putaway_task`.

Si algo **no existe** en el ERP, dilo explícitamente y propón la **forma mínima** de crearlo (nombre de tabla/colección y campos), indicando si requiere migración.

## Preguntas cerradas (responde Sí/No + una línea)

1. ¿Existe una entidad de recepción propia en el ERP? 
2. ¿La lista de recepciones abiertas se puede filtrar por almacén y terminal?
3. ¿El stock del ERP está por ubicación?
4. ¿“Tramo” es una entidad propia?
5. ¿Las ubicaciones se publican al POS por snapshot (CONFIG_PUSH_V2) o por colección?
6. ¿El POS puede crear ubicaciones o formatos, o solo leerlos?
7. ¿Existe presentación/empaque con factor y código de barras en el ERP?

## Lo que NO necesito en esta respuesta

- No hace falta implementación, migraciones, ni UI del ERP.
- No hace falta que decidas el flujo de la PDA: eso lo proponemos nosotros (recepción por pasos + **módulo Ubicar** separado, alimentado por tareas de ubicación).
- Con el contrato + los JSON de ejemplo yo armo el plan técnico del POS y vuelvo con dudas puntuales.
