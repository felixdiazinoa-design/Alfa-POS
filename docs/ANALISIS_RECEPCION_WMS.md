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
