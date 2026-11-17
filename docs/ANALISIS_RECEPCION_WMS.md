# Recepción de mercancía (PDA) — análisis antes de tocar código

Fecha: 2026-11-17 · Rama analizada: `feat/vendedor-ticket-cabecera` (HEAD `14d8e6a`)
Alcance: **solo lectura**, sin cambios de código.

---

## 1. Qué revisé

| Archivo | Qué aporta |
|---|---|
| `components/inventory/InventoryHome.tsx` | Menú de la PDA (entrada a Recepción, Conteo, Etiquetas, Auditoría) y botón “Sincronizar ahora”. |
| `components/inventory/MobileReception.tsx` (813 líneas) | Pantalla completa de recepción: lista, escaneo, cantidades, finalizar, cola offline. |
| `App.tsx` `case 'INVENTORY_RECEPTION'` (`12883`) y `onSyncNow` (`12830`) | Cómo se cargan y refrescan las OC/traspasos. |
| `utils/db.ts` `processReceipt` (`1270`) | Qué escribe la recepción: stock, kardex, OC/traspaso, colección `receptions`. |
| `hooks/useOfflineSync.ts` | Cola `offline_reception_queue`, conflictos e idempotencia. |
| `services/sync/ErpMasterSyncContract.ts`, `ApiSyncAdapter.ts`, `SyncManager.ts` | Qué colecciones llegan del ERP y cuáles solo se empujan. |
| `types.ts` (`Reception`, `InventoryLocation`, `ProductStock`, `InventoryLedgerEntry`) | Modelo de datos actual. |
| `docs/INVENTORY_COUNT_LOCK.md` | Límites ya documentados de ubicaciones y bloqueo. |

---

## 2. Cómo funciona hoy (AS-IS)

```
PDA → Inventario → Recepción de mercancía
        │
        ├─ Lista: purchaseOrders (status ORDERED | PARTIAL)
        │         transfers     (status IN_TRANSIT | PARTIALLY_RECEIVED)
        │         ← SOLO lo que ya está en la base local (IndexedDB/SQLite)
        │
        ├─ Selecciona documento → líneas con expectedQty = ordenado − recibido
        │
        ├─ Escanea / suma cantidades (todo en memoria)
        │     └─ offline: recordOfflineScan()
        │
        └─ “Finalizar”
              ├─ online  → db.processReceipt()
              │             ├─ idempotencia (RID-…) + assertInventoryMovementUnlocked()
              │             ├─ actualiza purchaseOrders | transfers (quantityReceived, status)
              │             ├─ stock por ALMACÉN + kardex
              │             ├─ crea `receptions` local
              │             └─ se empuja al ERP por la cola (colección `receptions`)
              └─ offline → offline_reception_queue (se envía al reconectar)
```

Puntos finos que ya están bien resueltos:

- **Idempotencia** real (`utils/receptionIdempotency.ts`, clave `RID-…`): repetir el
  mismo intento no duplica stock.
- **Candado de inventario**: si el almacén está cerrado/auditado, la recepción se
  bloquea antes de escribir (`assertInventoryMovementUnlocked`).
- **Modo offline** con cola, conflictos y bloqueo del documento ya encolado.
- **Exceso/faltante** obliga a motivo (`discrepancyReason`).

---

## 3. Por qué “no llama las recepciones del ERP”

Ordenado de más a menos probable, con la evidencia en código:

### 3.1 La pantalla no sincroniza nada al abrirse
`MobileReception` recibe `purchaseOrders` y `transfers` como props y **nunca
dispara una sincronización**. Solo se llena si antes se pulsó
“Sincronizar ahora” en `InventoryHome` o si el sync global ya corrió.
→ Si la PDA se abrió y entró directo a Recepción, la lista es la copia local
(vieja o vacía).

### 3.2 El pull de OC no es automático: depende del manifiesto del terminal
`purchaseOrders` y `transfers` están marcados **`supported: false`** en el
contrato de colecciones legacy (`ErpMasterSyncContract.ts:69-70`). Solo llegan
por los dominios de **CONFIG_PUSH_V2** (`purchase_orders`, `transfers`,
`ErpMasterSyncContract.ts:83-86`). El único sitio que los pide explícitamente es
el botón manual (`App.tsx:12836`:
`masterScopes: ['suppliers','purchase_orders','transfers']`).
→ Si el manifiesto que publica el ERP para esa caja no declara
`purchase_orders`, el POS **nunca** los pide solo.

### 3.3 El filtro por estado puede ocultar documentos abiertos
`MobileReception.tsx:235-257` lista únicamente `ORDERED` y `PARTIAL`. El normalizador
(`SyncManager.ts:4329`) mapea `COMPLETED | RECIBIDO | CERRADO` → `COMPLETED` y
**cualquier otro estado desconocido → `ORDERED`**. Casos que se pierden:
- OC que el ERP marca `COMPLETED` al despachar (aunque la tienda no haya recibido).
- OC `CANCELLED`, `DRAFT`, `APPROVED`, `SENT`… (estos sí caen en `ORDERED` y se ven,
  pero sin distinguir si ya se pueden recibir).

### 3.4 No hay pull de “recepciones del ERP”, solo push
`receptions` está en `ERP_OPERATION_PUSH_COLLECTIONS`
(`ApiSyncAdapter.ts:167`): el POS **escribe** recepciones hacia el ERP, pero
**no las lee**. Consecuencias:
- Lo que el ERP ya recibió por otra vía (oficina, otro canal) sigue apareciendo
  como pendiente en la PDA.
- Los documentos/pasos de recepción que viva el ERP son invisibles aquí.

### 3.5 No hay filtro por almacén de la PDA
`buildPurchaseOrderDocument` (`MobileReception.tsx:145`) usa el almacén de la OC
(o el de ventas por defecto) solo para **imputar** la recepción, pero la lista
muestra OC de **todos** los almacenes. Una PDA de Almacén A puede recibir una OC
de Almacén B.

### 3.6 La pantalla no dice por qué está vacía
No hay indicador de “última sincronización”, ni de si el ERP publica OC para esta
caja, ni de errores de pull. Un `0 documentos` es indistinguible entre:
“no hay pendientes”, “nunca sincronizó” y “el ERP no manda OC a esta terminal”.

---

## 4. “Los pasos para recibir”: qué hay y qué falta

Hoy la recepción es **un solo paso**: elegir documento → escanear → finalizar.

| Paso típico de recepción | ¿Existe? | Dónde / qué falta |
|---|---|---|
| Aviso de cita / llegada del camión | ❌ | No hay modelo de cita ni andén. |
| Check-in en puerta (quién, hora, transportista, placa) | ❌ | No hay cabecera de sesión de recepción. |
| Descarga / conteo por bulto o pallet | ⚠️ parcial | Solo cantidad por SKU; no hay bultos/pallets. |
| Verificación contra OC (faltante / exceso / dañado) | ⚠️ parcial | Faltante y exceso sí (con motivo). **Dañado/vencido no existe**. |
| Ubicación (put-away a zona/tramo) | ❌ | No se pide ubicación al recibir. Ver §5. |
| Evidencia (foto, firma, documento del proveedor) | ❌ | Solo `Camera` importado para escanear, no para evidencias. |
| Cierre + ACK del ERP con estado | ⚠️ parcial | Se empuja `receptions` con `syncStatus`; no hay estado de *paso*. |
| Recepción parcial en varias sesiones | ✅ | `quantityReceived` acumulado + `PARTIAL`. |

Modelo actual (`types.ts:2344`): `Reception { id, purchaseOrderId, date,
receivedBy, items[], idempotencyKey, syncStatus… }` — no tiene `status` de
proceso, ni ubicación, ni evidencia, ni número de recepción del ERP.

---

## 5. Ubicaciones y tramos (WMS): qué hay realmente

### Lo que hay
- `InventoryLocation` (`types.ts:324`): `id, warehouseId, name, code?, type
  (ZONA|PASILLO|ESTANTE|BIN|PISO), active`.
- Se usa **solo** en el conteo: `InventoryScopePicker` deja elegir zona o crear
  una al vuelo; el bloqueo por zona va por **nombre normalizado**
  (`docs/INVENTORY_COUNT_LOCK.md`).

### Lo que no hay (y es lo que pide WMS)
1. **Stock por ubicación**: `ProductStock` es `(productId, warehouseId)` —
   `types.ts:1635`. El kardex (`InventoryLedgerEntry`, `types.ts:406`) tampoco
   tiene `locationId`. *“Un conteo por zona ajusta el total del almacén”* (doc ya
   lo advierte).
2. **Catálogo administrable**: las ubicaciones se crean desde el selector de
   conteo; no hay pantalla de administración ni jerarquía (zona → pasillo →
   estante → bin).
3. **Sincronización con el ERP**: el catálogo `locations` **no se sincroniza**
   (no está en `ERP_MASTER_COLLECTION_CONTRACT`).
4. **Tramos**: no existe el concepto. `grep -ri tramo` no devuelve nada del
   dominio de inventario (solo textos sueltos en docs de otros temas).
5. **Put-away**: al recibir no se asigna ubicación; entra al almacén completo.
6. **Recepción contra estado del Master**: el candado no valida el estado del
   documento de recepción (pendiente reconocido en el doc).

---

## 6. Propuesta por fases

### Fase 0 — Diagnóstico en vivo (1 día, sin riesgo)
- Añadir en Recepción: botón **“Sincronizar”**, **última sincronización** y un
  contador `OC: N · Traspasos: M · llegada del ERP: hh:mm`.
- Panel de diagnóstico (colapsable) con: manifiesto del terminal, dominios
  pedidos, error del último pull.
- **Objetivo:** responder con datos si el ERP manda `purchase_orders` a esa caja.

### Fase 1 — Que la lista llame al ERP de verdad
- Sync al entrar (manifest + `purchase_orders` + `transfers`), con spinner y
  filtro por **almacén de la PDA**.
- Normalizar estados del ERP con tabla explícita (`SENT`/`APPROVED`/`IN_TRANSIT`…)
  y mostrar el estado real, no solo `ORDERED|PARTIAL`.
- Pull (no solo push) de recepciones: colección `erpReceptions` de solo lectura,
  o el progreso de recepción dentro de la OC.
- **Depende de:** contrato ERP (§7, pregunta 1).

### Fase 2 — Pasos de recepción
- Estado de sesión: `RECIBIENDO → VERIFICADA → UBICADA → ENVIADA/ACK`.
- UI con stepper; permitir guardar borrador y retomar (ya hay cola offline).
- Motivos ampliados: dañado, vencido, faltante de factura.
- Cabecera: transportista, placa, hora de llegada, persona que recibe.

### Fase 3 — WMS: ubicaciones y tramos
- Modelo: `WmsTramo { id, warehouseId, code, name, tipo }` +
  `InventoryLocation.tramoId` + jerarquía `zona/pasillo/estante/bin`.
- **Stock por ubicación** (nueva colección o `key = product|warehouse|location`)
  y `locationId` en el kardex.
- **Put-away en la recepción**: cada línea recibe ubicación; escanear el código
  de la ubicación/tramo en la PDA (mismo patrón que el escaneo de producto).
- Sync bidireccional del catálogo (dominios nuevos `wms_locations`,
  `wms_tramos`) y `locationId` por línea en la recepción que se empuja.
- Conteo por ubicación real (por `locationId`, no por nombre) y ajuste por zona.

### Fase 4 — Reportes
Recepción por tramo, diferencias por proveedor, tiempo de recepción, exactitud.

---

## 7. Preguntas que necesito cerradas antes de escribir código

1. **¿De dónde salen las “recepciones del ERP”?**
   ¿Son un documento propio (tipo GRN / entrada de mercancía) con su id y estado,
   o es la OC con su progreso? Necesito el **endpoint o un payload de ejemplo**
   (aunque sea un JSON pegado) para saber qué campos existen: número de recepción,
   pasos, ubicación, transportista, estado.
2. **¿Qué es un “tramo” en tu WMS?**
   (a) pasillo/sector del almacén, (b) rango de ubicaciones (tramo 1–5),
   (c) tramo de ruta de entrega. Cambia el modelo de datos.
3. **¿Quién administra ubicaciones y tramos?**
   ¿El ERP (el POS solo consume) o el POS debe crearlas/editaras y empujarlas?
4. **¿La PDA asigna ubicación al recibir (put-away) o solo registra la entrada?**
   Si es put-away, ¿se escanea la ubicación o se elige de una lista?
5. **¿Recepción por pallet/bulto o solo por SKU?** ¿Varias sesiones sobre la misma
   OC en distintos momentos?

---

## 8. Cómo lo confirmamos en 2 minutos (mientras tanto)

En la PDA: **Inventario → Sincronizar ahora** y dime el mensaje que aparece:

```
Sincronización completa: <N> OC y <M> traspasos disponibles.
```

- **N = 0** → el ERP no está publicando OC para esa caja (o el manifiesto no
  incluye el dominio). El problema no es la pantalla.
- **N > 0 pero la lista está vacía** → los estados no coinciden (ver §3.3) o hay
  OC de otro almacén.
- **N > 0 y la lista tiene documentos** → la pantalla funciona, pero solo con
  datos locales: falta el pull de recepciones del ERP y los pasos.

Con ese dato y las respuestas a las 5 preguntas armo el plan técnico definitivo
(modelo de datos + endpoints + pantallas) antes de tocar nada.

---

# 9. Decisiones (2026-11-17)

Respuestas del cliente y plan actualizado.

## 9.1 Lo que quedó definido

| # | Pregunta | Respuesta |
|---|---|---|
| 1 | ¿La recepción del ERP es un documento propio? | **Sí.** Existe como documento con su identidad y estado; el POS hoy no lo lee. |
| 2 | ¿Qué es un “tramo”? | Está definido en el ERP, pestaña **Ubicaciones de almacén**. |
| 3 | ¿Quién administra ubicaciones/tramos? | **El ERP.** El POS consume (no crea ni edita). |
| 4 | ¿Módulo aparte para ubicar? | Pide recomendación → ver §9.2. |
| 5 | ¿SKU o formato? | Depende de **los formatos (presentaciones) de cada producto**. |

## 9.2 Recomendación: **sí, módulo aparte de “Ubicar”**, alimentado por la recepción

**Recomiendo separar la ubicación (put-away) de la recepción**, con tres reglas
que evitan los dos extremos (recepción eterna / stock flotante):

1. **La recepción no obliga a ubicar.** Al cerrar, la mercancía queda asignada a
   una ubicación de tránsito del almacén (tipo `RECEPCION` / `MUELLE`) y se
   generan **tareas de ubicación** (una por línea o agrupadas por formato).
2. **El módulo “Ubicar”** resuelve esas tareas: escanear la etiqueta de la
   ubicación (el ERP ya genera el código `A-01-01-02-B` escaneable), escanear el
   producto, poner cantidad y confirmar. Con validaciones de **tipo** y
   **capacidad** de la ubicación.
3. **Nada queda sin ubicar para siempre:** el stock pendiente de ubicar se ve en
   un semáforo (badge por almacén) y **bloquea el cierre de inventario** del
   almacén mientras haya tareas abiertas.

**Por qué separado y no dentro de la recepción:**

- Son dos momentos y dos personas: descargar/contar en el muelle vs acomodar.
  Obligar a ubicar dentro del wizard convierte una recepción de 40 líneas en una
  hora con el proveedor esperando, y en la práctica se termina “poniendo
  cualquier ubicación” para salir — datos peores que no tenerlos.
- La ubicación tiene reglas propias (capacidad, tipo, activa para recepción) que
  no deben mezclarse con el conteo de la descarga.
- Se puede **interrumpir y retomar**; la recepción se cierra igual y el ERP
  recibe el documento.
- Permite el flujo real de WMS: muelle → tarea → ubicación, con trazabilidad de
  quién ubicó y cuándo.

**Atajo para que no moleste:** “auto-ubicación” opcional:
- Si el producto tiene **ubicación por defecto** en el ERP → se propone y se
  confirma en 1 toque.
- Si el almacén tiene **una sola zona activa** → “Ubicar todo en A-01-01-01-A”.
- El módulo Ubicar nunca es obligatorio para cobrar/vender: solo bloquea el
  **cierre de inventario** y se refleja en el semáforo.

## 9.3 Modelo de ubicaciones del ERP (según la pantalla)

```
ZONA (A) → PASILLO (01) → MÓDULO (01) → NIVEL (02) → POSICIÓN (B)
código escaneable = A-01-01-02-B        (el ERP lo genera; también admite uno propio)

tipo        = Almacenamiento | Recepción/Muelle | Picking | Devolución
capacidad   = unidades (opcional)
flags       = activa para recepción ✔ / activa para picking
```

En el código del POS, `InventoryLocation` (`types.ts:324`) se queda corto: hoy
solo tiene `name/code/type` y su `type` es `ZONA|PASILLO|ESTANTE|BIN|PISO`
(¡al revés de la jerarquía real!). Propuesta de reemplazo:

```ts
interface WmsLocation {
  id: string;                 // id del ERP
  warehouseId: string;
  zone: string; aisle: string; module: string; level: string; position: string;
  code: string;               // A-01-01-02-B (escaneable, único)
  customCode?: string;
  type: 'STORAGE' | 'RECEIVING' | 'PICKING' | 'RETURNS';
  capacity?: number;
  acceptsReception: boolean;
  acceptsPicking: boolean;
  active: boolean;
}
```

**Nota sobre “tramo”:** en la pantalla del ERP no aparece el campo “tramo”; la
jerarquía es Zona/Pasillo/Módulo/Nivel/Posición. Interpretación por defecto:
**“tramo” ≡ Zona + Pasillo** (lo que agrupa una fila de estanterías). Confirmar
antes de modelar; si “tramo” es el _Módulo_, cambia solo el nombre del campo.

## 9.4 Formatos del producto (punto 5)

Hoy el POS tiene **un solo** empaque por producto (`purchaseUnit` +
`conversionFactor`, `types.ts:1629-1631`) y conversión de unidades
(`utils/unitConversions.ts`). Eso no alcanza para “según el formato del
producto”. Propuesta:

```ts
interface ProductFormat {
  id: string;
  productId: string;
  name: string;        // Unidad | Caja | Bulto | Pallet
  factor: number;      // unidades base que contiene (1, 12, 120…)
  barcode?: string;    // código propio del formato (escaneable)
  isDefaultPurchase?: boolean;
  isDefaultReception?: boolean;
}
```

- La recepción **elige formato por línea** y convierte a unidades base para el
  stock (`qty × factor`).
- El escaneo resuelve formato por código de barras (hoy ya resuelve variantes).
- Si el ERP publica las presentaciones, se consumen (read-only, igual que
  ubicaciones); si no, se permite definirlas localmente como respaldo.

## 9.5 Plan por fases (actualizado)

| Fase | Alcance | Depende de |
|---|---|---|
| **0** | Sync al abrir Recepción + última sincronización + filtro por almacén + estados reales del ERP + diagnóstico de pull | — (código POS) |
| **1** | Catálogo **read-only** de ubicaciones y formatos desde el ERP (sync + picker + escaneo de código) | Contrato ERP de ubicaciones/formatos |
| **2** | Recepción por **pasos** (check-in → descarga por formato → verificación → cierre) + ubicación de tránsito + tareas | Contrato ERP de recepciones |
| **3** | Módulo **Ubicar** (put-away) con capacidad/tipo, auto-ubicación y semáforo | Fase 1 + 2 |
| **4** | **Stock por ubicación** + kardex con `locationId` + conteo por ubicación real + cierre bloqueado por tareas | Fase 3 |
| **5** | Picking / surtido por ubicación | Futuro |

## 9.6 Lo que necesito del ERP para arrancar

1. **Recepciones**: endpoint + un JSON de ejemplo (id, número, OC, proveedor,
   fecha, estado, líneas con producto/formato/cantidad, transportista).
2. **Ubicaciones**: endpoint/colección + JSON (zona, pasillo, módulo, nivel,
   posición, tipo, capacidad, flags, activa).
3. **Formatos**: ¿el ERP publica presentaciones con factor y código de barras?
   ¿Cómo se llaman las propiedades?
4. **Put-away**: ¿el POS debe **empujar** la ubicación por línea / confirmación
   de tarea, o basta con leer ubicaciones y el ERP se entera por la recepción?
5. **Tramo**: confirmar si es Zona+Pasillo o el Módulo.

Con esos 5 puntos cierro el contrato y arranco por la **Fase 0** (no rompe nada y
ya deja de “no llamar al ERP”).

---

# 10. Contrato del ERP recibido (2026-11-17)

El ERP confirmó el modelo WMS en base y aclaró qué expone hoy y qué falta. Esto
**cambia tres decisiones** del plan anterior.

## 10.1 Lo que queda claro

| Tema | Realidad del ERP |
|---|---|
| Recepciones | `erp_wms_receipts` + `erp_wms_receipt_items`. Estados: `DRAFT → ARRIVED → RECEIVING → COMPLETED` (+ `CANCELLED`). |
| Identidad | `id` uuid + `code` único (`REC-YYYYMMDD-HHMMSS`) **generado por el web**. |
| Put-away | **Embebido en la recepción**: cada línea lleva `location_id` y una RPC atómica genera movimientos con capacidad y cuarentena. **No existe `putaway_task`.** |
| Tramos | No son entidad: **“tramo” = la ubicación física** (`erp_warehouse_locations`). |
| Ubicaciones | `code`, `zone/aisle/module/level/position`, `location_type` (`STORAGE|PICKING|QUARANTINE|STAGING|DOCK`), `capacity_units` (base), `is_active`. Sin `deleted_at`. |
| Stock | Dos niveles: `erp_stock_balance` (item×almacén) y `erp_stock_by_location`. |
| Formatos | **No existen** presentaciones con factor+barcode. Solo `conversionFactor` por artículo y `erp_item_barcodes` (EAN-13). |
| Sync | **No hay puente POS↔WMS**. Ni dominios `locations`/`receptions`, ni endpoints. Hay que crearlos. |
| Scope | `local_id` (= el id que el POS ya recibe en `warehouses`) es la clave de inventario. `warehouse_id` es solo trazabilidad. |

## 10.2 Recomendación revisada sobre “módulo aparte para ubicar”

**Cambio mi recomendación anterior.** Con el contrato en mano:

- El ERP **no tiene tarea de ubicación**: el put-away **solo existe dentro de la
  recepción** (`location_id` por línea + RPC de confirmación). Si el POS difiere el
  ubicado, el stock queda “recibido” sin ubicación y **el ERP no tiene dónde
  guardar esa deuda** (no hay `putaway_task` ni estado `PENDING_LOCATION`).
- Un módulo separado obligaría a inventar en el POS un modelo de tareas que el ERP
  no conoce → riesgo de stock fantasma y conciliación manual.

**Recomendación nueva:** **put-away como PASO dentro de la recepción** (no módulo
aparte), con dos atajos para que no duela:

1. **“Ubicar todo en…”**: elige una ubicación y la aplica a todas las líneas.
2. **Ubicación sugerida** replicando la heurística del web (`PICKING → STORAGE →
   STAGING`), editable por línea.
3. Si el ERP más adelante expone tareas de put-away, se promueve a módulo. Hasta
   entonces, la recepción **no se puede confirmar sin ubicación** (o sin marcar
   explícitamente una ubicación de `STAGING`/`DOCK` si el ERP lo permite).

> Es más simple que lo que propuse y encaja con el ERP. Lo que **sí** mantengo es
> la necesidad de un flujo por pasos (llegada → conteo → verificación → ubicación
> → confirmar) y de un **semáforo** de recepciones abiertas.

## 10.3 Mapa POS ↔ WMS y huecos del contrato

| POS hoy (`Reception`) | WMS (`erp_wms_receipt_items` / cabecera) | Estado |
|---|---|---|
| `id` (generado por el POS) | `id` uuid + `code` (web) | ⚠️ **invertido**: la recepción nace en el ERP, la PDA solo la trabaja y confirma |
| `purchaseOrderId` | `purchase_order_id` / `_code` / `_ref` | ✅ |
| `date` | `received_at` | ✅ |
| `receivedBy` / `receivedByUserName` | **no existe** | ❌ falta: quién recibió (auditoría) |
| `terminalId` | no existe (scope por `local_id`) | ⚠️ usar `local_id` |
| `items[].productId` | `item_id` | ⚠️ mapear con `Product.external_code` |
| `items[].variantSku` | `variant_sku` | ✅ |
| `items[].expectedQty` | `expected_qty` | ✅ |
| `items[].receivedQty` | `received_qty` | ⚠️ definir **absoluto vs incremental** (§10.6) |
| — | `damaged_qty` | 🆕 dañados → cuarentena |
| — | `location_id` | 🆕 put-away en la línea |
| — | `lot_code`, `serial_code`, `expires_at` | 🆕 |
| `items[].cost` | **no existe** en la línea | ❌ el ERP lo resuelve del artículo; si el costo real de compra difiere, se pierde |
| `discrepancyReason` | **no existe** (iría a `notes`/`metadata`) | ❌ |
| `idempotencyKey` (`RID-…`) | **no existe** (el ERP lo propone como migración) | ❌ crítico para reintentos offline |

## 10.4 Qué se cae del plan anterior

- ❌ **Stock por ubicación en el POS**: el ERP ya lo lleva (`erp_stock_by_location`).
  La PDA solo **lee** ocupación. Se elimina la Fase 4 anterior.
- ❌ **Módulo “Ubicar” separado** (pasa a paso de la recepción, §10.2).
- ❌ **Formatos/presentaciones**: el ERP no los tiene. No se inventan en el POS: se
  recibe en **unidad base** y se usa el `conversionFactor` existente como “unidad
  de compra”. Queda como pendiente del ERP (`product_formats`).
- ✅ Se mantiene: sync al abrir + diagnóstico, filtro por almacén (`local_id`),
  estados reales, recepción por pasos, `location_id` por línea, dañados,
  lote/vencimiento, escaneo de ubicación.

## 10.5 Fases revisadas

| Fase | Alcance POS | Bloqueo |
|---|---|---|
| **0** | Sync al abrir Recepción + última sincronización + filtro por `local_id` + estados reales + panel de diagnóstico | — |
| **1** | Capa de contrato WMS (`services/wms/*`): tipos, cliente HTTP, mapeos POS↔WMS, `payload builder` de confirmación y **mocks** con los JSON del ERP | — (se construye ya, se prueba con mock) |
| **2** | Recepción por pasos con ubicación (picker + escaneo de `code`), dañados, lote/vencimiento | que el ERP publique `locations` |
| **3** | Confirmación real (`POST …/receipts/:id/confirm`) + manejo de errores `WMS_*` | que el ERP exponga el endpoint |
| **4** | Cola offline de confirmaciones con idempotencia | `idempotency_key` en el ERP |

## 10.6 Riesgos y preguntas bloqueantes

1. **`received_qty`: ¿absoluto o incremental?** El ERP dice “líneas acumuladas” y
   valida contra la OC sumando recepciones anteriores. Si la PDA manda absoluto,
   dos sesiones se pisan; si manda incremental, un reintento duplica. Definir:
   *“el confirm envía la cantidad de ESTA sesión y la RPC suma”* o *“envía el
   acumulado final”*.
2. **¿Quién crea la recepción?** El `code` lo genera el web. Si el operario llega
   con el camión y **no hay recepción creada**, ¿la PDA puede crearla desde la OC
   (`POST /receipts` con `purchase_order_id`) o queda bloqueado hasta que alguien
   en oficina la cree?
3. **`location_id` nullable:** ¿se puede confirmar sin ubicación (stock en
   `STAGING`)? Si sí, ¿cómo se ve la deuda de ubicación? Si no, el paso de
   ubicación es obligatorio.
4. **Cuarentena:** ¿`damaged_qty > 0` exige `quarantine_location_id` en la
   cabecera? ¿Qué pasa si el almacén no tiene ubicación `QUARANTINE`?
5. **Campos que el POS necesita y el WMS no tiene:** `received_by`,
   `cost` por línea, `discrepancy_reason`, `idempotency_key`. ¿Se agregan o se
   guardan en `metadata`?
6. **Permisos:** el ERP dice que los roles POS no incluyen recibir/ubicar
   (RBAC `LOGISTICS_WMS`). ¿Qué permiso debe tener el cajero/almacenista en la PDA?
7. **Borrados de ubicaciones:** sin `deleted_at` no podemos reconciliar; ¿publican
   `include_inactive` + tombstones?

## 10.7 Lo que necesito que el ERP construya (orden propuesto)

1. Dominios sync `locations` y `receptions` (como `purchase_orders`) + loaders.
2. `GET /api/sync/terminals/:terminalId/locations?include_inactive=`
3. `GET /api/sync/terminals/:terminalId/receipts?status=&cursor=&limit=`
4. `POST /api/sync/terminals/:terminalId/receipts/:id/confirm` (RPC + mapeo de
   `WMS_*` a HTTP 409/422/423).
5. `idempotency_key` en recepciones (reusar `RID-…`).
6. (Opcional) `received_by` / `discrepancy_reason` en cabecera.
7. (Futuro) `product_formats` + publicación en catálogo.

## 10.8 Respuestas (ronda 2, 2026-11-17)

| # | Pregunta | Respuesta | Consecuencia |
|---|---|---|---|
| 4.1 | ¿Quién crea / quién toma la recepción? | **Una PDA abre un documento; otra PDA no puede tomarlo.** | Requisito nuevo: **bloqueo exclusivo por documento**, con el mismo patrón que `audit_sessions` (`hooks/useInventoryCountClaim.ts`): claim → heartbeat → release. Tiene que imponerlo el **servidor**, no el POS. |
| 4.2 | ¿Quién crea la recepción? | **Debe existir, debe llegar del ERP.** | La PDA **no crea** recepciones. Si no hay documento, la PDA avisa y el operario no puede recibir. |
| 4.3 | ¿Se puede confirmar sin ubicación? | *Pendiente de explicar* | — |
| 4.4 | ¿Cuarentena obligatoria? | *Pendiente de explicar* | — |

### 10.8.1 Lo que 4.1 obliga a definir (para el ERP)

- ¿El lock vive en el ERP (recomendado) o en el Master local?
- TTL y renovación: propuesta **15 min + heartbeat 60 s** (igual que conteo).
- ¿Se libera al confirmar/cancelar? ¿Y si la PDA muere o se queda sin batería?
- ¿Se permite **tomar el control** con motivo (como el conteo) o queda bloqueado
  hasta que expire?
- Código de error propuesto: `409 WMS_RECEIPT_LOCKED` con `{ holder: { deviceId, userName, since } }`.

### 10.8.2 Efecto colateral bueno

Con exclusividad por documento, la pregunta de `received_qty` **absoluto vs
incremental** pierde riesgo: solo una PDA escribe. Aun así se mantiene la
recomendación de `idempotency_key` para reintentos offline.

### 10.9 Respuestas ronda 3 — ubicación configurable y mermas (2026-11-17)

**4.3 → opción B: la ubicación es OPCIONAL y CONFIGURABLE en la PDA.**
Motivo del cliente: *“el que recibe no sabe dónde la van a ubicar”*. Es coherente:
quien descarga no es quien acomoda.

Especificación derivada:

| Pieza | Definición |
|---|---|
| `requireLocation` | Bandera **por terminal**, en Ajustes → Recepción (como la tarifa). Por defecto **apagada**. |
| `defaultLocationId` | Ubicación de tránsito del local (tipo `STAGING`/`DOCK`, p. ej. `MUELLE-01`). Es donde caen las líneas que no se ubican. |
| Con `requireLocation = false` | Se puede confirmar sin ubicación. Las líneas sin ubicación se envían con `location_id` de la ubicación por defecto (o `null` si no hay). |
| Con `requireLocation = true` | No deja confirmar sin ubicación por línea (atajo “Ubicar todo en…”). |
| Consecuencia | Hace falta que el ERP exponga **“recibido sin ubicar”** (líneas con `location_id` nulo o en STAGING), si no la deuda de ubicación se vuelve invisible. |

**4.4 → los dañados van al ALMACÉN DE MERMAS**, configurado a nivel sucursal/empresa.

| Pieza | Definición |
|---|---|
| Quién elige la ubicación de mermas | **Nadie en la PDA**: se toma la configurada como merma de la sucursal o de la empresa. La PDA no la toca. |
| ¿Es obligatoria con dañados? | **Sí.** Si hay `damaged_qty > 0`, tiene que existir el almacén de mermas. |
| Si no existe | **Se bloquea** la confirmación y se pide crearlo (“Configura el almacén de mermas”). No se permite “avisar y seguir”. |
| Campo del contrato | `quarantine_location_id` de la cabecera = ubicación de mermas resuelta por el ERP. |

Estados de error que la PDA debe poder mostrar:

- `WMS_RECEIPT_NOT_FOUND` → “No hay recepción creada (la crea el ERP)”.
- `WMS_RECEIPT_LOCKED` → “Recepción tomada por otra PDA” (+ titular y antigüedad).
- `WMS_MERMAS_LOCATION_MISSING` → “Falta el almacén de mermas: créalo en el ERP”.
- `WMS_LOCATION_CAPACITY_EXCEEDED` → “La ubicación se llenó”.
- `WMS_RECEIPT_ALREADY_COMPLETED` → “Esta recepción ya se confirmó”.

### 10.10 Lo que sigue abierto (3 puntos, con recomendación)

| # | Tema | Recomendación |
|---|---|---|
| 1 | `received_qty` al confirmar: ¿incremental o absoluto? | **Incremental por sesión** + `idempotency_key` (el bloqueo por PDA ya evita escrituras concurrentes). |
| 2 | Bloqueo del documento | En el **ERP**, con `claim → heartbeat → release`, TTL 15 min, takeover con motivo, `409 WMS_RECEIPT_LOCKED`. |
| 3 | Campos que faltan en el WMS | `received_by`, `discrepancy_reason`, `idempotency_key`, `cost` por línea (o al menos los dos primeros en `metadata`). |

## 10.11 Estado de implementación (2026-11-17)

**Hecho (commit `7403298`, gate `prebuild` PASSED):**

- **Fase 0** en `components/inventory/MobileReception.tsx`:
  - sync al abrir + botón *Actualizar* + última sincronización visible;
  - filtro por almacén de la caja (`local_id`) con contador y “Ver todos”;
  - estado vacío que explica el motivo y permite reintentar;
  - panel *Diagnóstico* (caja, almacén, última sync, OC/traspasos del ERP, ocultos).
- **Capa de contrato WMS** en `services/wms/`:
  - `wmsContract.ts`: tipos del ERP, estados, tipos de ubicación, códigos `WMS_*`,
    mensajes de usuario y mapa a HTTP (409/422/503).
  - `wmsMapping.ts`: `external_code → item_id`, documento POS, validaciones
    (ubicación opcional, mermas obligatorias con dañados, catálogo faltante) y
    payload de confirmación **incremental** + idempotencia `WMS-…`.
  - `wmsClient.ts`: endpoints acordados, apagado por defecto
    (`VITE_WMS_BRIDGE` / `ALFA_POS_WMS_BRIDGE`) y `WMS_UNAVAILABLE` mientras no existan.
  - `wmsMock.ts`: los JSON reales del ERP para pruebas y demo (`?wms=mock`).
- **12 pruebas** nuevas: `tests/wmsReceptionContract.test.ts`.

**Pendiente de terceros (bloquea Fase 2–4):**
los endpoints `locations` / `receipts` / `receipts/:id/confirm`, el bloqueo del
documento en servidor, `idempotency_key` en recepciones y los campos
`received_by` / `discrepancy_reason`.
