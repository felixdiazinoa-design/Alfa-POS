/**
 * Recepción WMS por pasos (Fase 2).
 *
 * Flujo: abrir recepción del ERP → conteo (recibido / dañado) → ubicación
 * (opcional según la terminal) → revisión → confirmar.
 *
 * Hoy el ERP todavía no publica `receipts`, así que:
 * - con el puente apagado (por defecto) o `?wms=mock` trabaja con los JSON
 *   reales de muestra (`services/wms/wmsMock`);
 * - con `VITE_WMS_BRIDGE`/`ALFA_POS_WMS_BRIDGE` activo usa `wmsClient`.
 * La UI y la lógica son las mismas en ambos casos.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  CheckCircle2,
  ChevronRight,
  MapPin,
  Package,
  RefreshCw,
  ShieldAlert
} from 'lucide-react';
import type { BusinessConfig, Product, User, Warehouse } from '../../types';
import BarcodeScannerModal from '../BarcodeScannerModal';
import {
  WMS_RECEIPT_VISIBLE_STATUSES,
  WmsError,
  describeWmsError,
  resolveWmsReceptionConfig,
  type WmsLocation,
  type WmsReceipt
} from '../../services/wms/wmsContract';
import {
  buildWmsConfirmPayload,
  mapWmsReceiptToDocument,
  toLocationOptions,
  validateWmsConfirm,
  type LocationOption,
  type PosReceptionDocument,
  type PosReceptionLine
} from '../../services/wms/wmsMapping';
import {
  confirmWmsReceipt,
  isWmsBridgeEnabled,
  listOpenWmsReceipts,
  listWmsLocations,
  resolveWmsClientContext
} from '../../services/wms/wmsClient';
import {
  WMS_MOCK_CONFIRM_RESPONSE,
  WMS_MOCK_LOCATIONS,
  WMS_MOCK_RECEIPT,
  isWmsMockModeEnabled
} from '../../services/wms/wmsMock';

type Step = 'COUNT' | 'LOCATION' | 'REVIEW';

interface WmsReceptionPanelProps {
  products: Product[];
  warehouses: Warehouse[];
  config: BusinessConfig;
  currentUser?: User | null;
  terminalId?: string;
  onClose: () => void;
  onProcessed?: () => Promise<void> | void;
}

const STEP_LABELS: Array<{ id: Step; label: string }> = [
  { id: 'COUNT', label: 'Conteo' },
  { id: 'LOCATION', label: 'Ubicación' },
  { id: 'REVIEW', label: 'Confirmar' },
];

const money = (value: number): string => value.toFixed(2);

const WmsReceptionPanel: React.FC<WmsReceptionPanelProps> = ({
  products,
  config,
  currentUser,
  terminalId = 'LOCAL',
  onClose,
  onProcessed,
}) => {
  // Los datos de muestra SOLO con opt-in explícito (?wms=mock). Sin puente y sin
  // opt-in la pantalla queda vacía y lo explica: nunca se inventan recepciones.
  const mockMode = useMemo(() => isWmsMockModeEnabled(), []);
  const bridgeEnabled = useMemo(() => isWmsBridgeEnabled(), []);
  const receptionConfig = useMemo(() => {
    const terminal = (config?.terminals || []).find((entry) => entry.id === terminalId);
    return resolveWmsReceptionConfig(terminal?.config || config);
  }, [config, terminalId]);

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [documents, setDocuments] = useState<PosReceptionDocument[]>([]);
  const [locations, setLocations] = useState<LocationOption[]>([]);
  const [selected, setSelected] = useState<PosReceptionDocument | null>(null);
  const [lines, setLines] = useState<PosReceptionLine[]>([]);
  const [step, setStep] = useState<Step>('COUNT');
  const [scanOpen, setScanOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [confirmResult, setConfirmResult] = useState<string | null>(null);
  const [blockers, setBlockers] = useState<Array<{ code: string; message: string }>>([]);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      if (!mockMode && !bridgeEnabled) {
        setDocuments([]);
        setLocations([]);
        setLoadError('El puente WMS todavía no está activo para esta caja. La recepción la crea el ERP y aún no se publica a la PDA.');
        return;
      }

      if (mockMode) {
        setDocuments([mapWmsReceiptToDocument(WMS_MOCK_RECEIPT, products)]);
        setLocations(toLocationOptions(WMS_MOCK_LOCATIONS as WmsLocation[]));
        return;
      }

      const context = resolveWmsClientContext(terminalId);
      if (!context) {
        setLoadError('Esta caja no tiene URL del ERP configurada.');
        setDocuments([]);
        return;
      }

      const [receiptsResponse, locationsResponse] = await Promise.all([
        listOpenWmsReceipts(context, { limit: 50 }),
        listWmsLocations(context, { includeInactive: false, limit: 200 }),
      ]);
      setDocuments(
        (receiptsResponse.items || [])
          .filter((receipt: WmsReceipt) => WMS_RECEIPT_VISIBLE_STATUSES.includes(receipt.status))
          .map((receipt: WmsReceipt) => mapWmsReceiptToDocument(receipt, products)),
      );
      setLocations(toLocationOptions(locationsResponse.items || []));
    } catch (error) {
      const described = describeWmsError(error);
      setLoadError(described.message);
      setDocuments([]);
    } finally {
      setIsLoading(false);
    }
  }, [bridgeEnabled, mockMode, products]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openDocument = (document: PosReceptionDocument) => {
    setSelected(document);
    setLines(document.lines.map((line) => ({ ...line, receivedQty: 0, damagedQty: 0 })));
    setStep('COUNT');
    setBlockers([]);
    setConfirmResult(null);
  };

  const closeDocument = () => {
    setSelected(null);
    setLines([]);
    setStep('COUNT');
    setBlockers([]);
  };

  const totals = useMemo(() => {
    const received = lines.reduce((sum, line) => sum + Math.max(0, line.receivedQty), 0);
    const damaged = lines.reduce((sum, line) => sum + Math.max(0, line.damagedQty), 0);
    const pending = lines.filter((line) => line.receivedQty > 0).length;
    return { received, damaged, pending };
  }, [lines]);

  const updateLine = (key: string, patch: Partial<PosReceptionLine>) => {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  };

  const changeQuantity = (line: PosReceptionLine, field: 'receivedQty' | 'damagedQty', delta: number) => {
    const next = Math.max(0, Number(line[field] || 0) + delta);
    updateLine(line.key, { [field]: next } as Partial<PosReceptionLine>);
  };

  const applyLocationToAll = (locationId: string) => {
    setLines((current) => current.map((line) => ({ ...line, locationId: locationId || null })));
  };

  const goNext = () => {
    const found = validateWmsConfirm({ document: selected!, lines, config: receptionConfig })
      .filter((blocker) => (step === 'COUNT' ? blocker.code !== 'LOCATION_REQUIRED' && blocker.code !== 'MERMAS_LOCATION_MISSING' : true));
    setBlockers(found);
    if (found.length > 0) return;
    setStep(step === 'COUNT' ? 'LOCATION' : 'REVIEW');
  };

  const confirm = async () => {
    if (!selected || isSaving) return;
    const found = validateWmsConfirm({ document: selected, lines, config: receptionConfig });
    setBlockers(found);
    if (found.length > 0) return;

    setIsSaving(true);
    try {
      const payload = buildWmsConfirmPayload({
        document: selected,
        lines,
        config: receptionConfig,
        confirmedBy: { id: currentUser?.id || 'system', name: currentUser?.name || 'Sistema' },
        terminalId,
      });

      let message: string;
      if (mockMode) {
        message = `Recepción confirmada (simulada): ${WMS_MOCK_CONFIRM_RESPONSE.movements} movimientos, ${WMS_MOCK_CONFIRM_RESPONSE.damaged_qty} a mermas.`;
      } else {
        const context = resolveWmsClientContext(terminalId);
        if (!context) throw new WmsError('WMS_UNAVAILABLE');
        const response = await confirmWmsReceipt(context, payload);
        message = `Recepción confirmada: ${response.movements ?? 0} movimientos, ${response.damaged_qty ?? 0} a mermas.`;
      }

      setConfirmResult(message);
      await onProcessed?.();
      await loadData();
    } catch (error) {
      const described = describeWmsError(error);
      setBlockers([{ code: described.code, message: described.message }]);
    } finally {
      setIsSaving(false);
    }
  };

  const processScan = useCallback(async (rawCode: string): Promise<{ success: boolean; message?: string }> => {
    const code = String(rawCode || '').trim();
    if (!code) return { success: false, message: 'Código vacío' };
    const match = lines.find((line) => (
      line.sku === code ||
      line.variantSku === code ||
      line.itemId === code ||
      String(line.productId || '') === code
    ));
    if (!match) return { success: false, message: 'No está en esta recepción' };
    changeQuantity(match, 'receivedQty', 1);
    return { success: true, message: `${match.productName} +1` };
  }, [lines]);

  /* ------------------------------- Listado ------------------------------- */

  if (!selected) {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[10px] font-black uppercase tracking-[0.18em] text-gray-400">WMS del ERP</p>
              <h2 className="text-lg font-black leading-tight text-gray-900">Recepciones abiertas</h2>
              <p className="mt-1 text-[11px] font-bold text-gray-500">
                {mockMode
                  ? 'Datos de muestra (modo prueba).'
                  : bridgeEnabled
                    ? 'Documentos abiertos en el ERP.'
                    : 'Puente WMS apagado.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadData()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-gray-900 px-3 py-2 text-[10px] font-black uppercase tracking-wide text-white"
            >
              <RefreshCw size={14} className={isLoading ? 'animate-spin' : ''} />
              Recargar
            </button>
          </div>

          {receptionConfig.requireLocation ? (
            <p className="mt-3 rounded-xl border border-teal-100 bg-teal-50 px-3 py-2 text-[10.5px] font-bold text-teal-800">
              Esta caja exige ubicación al confirmar.
            </p>
          ) : (
            <p className="mt-3 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-[10.5px] font-bold text-gray-600">
              Ubicación opcional: lo que no se ubique queda en {receptionConfig.defaultLocationId ? 'la ubicación por defecto' : 'el muelle'}.
            </p>
          )}

          {loadError && (
            <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-[11px] font-bold text-amber-800">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>{loadError}</span>
            </div>
          )}
        </div>

        {isLoading && (
          <div className="rounded-2xl border border-gray-200 bg-white p-8 text-center text-sm font-black text-gray-400">
            Cargando recepciones…
          </div>
        )}

        {!isLoading && documents.length === 0 && !loadError && (
          <div className="rounded-2xl border border-gray-200 bg-white p-8 text-center">
            <Package className="mx-auto mb-3 text-gray-300" size={36} />
            <p className="font-black text-gray-500">No hay recepciones abiertas</p>
            <p className="mx-auto mt-2 max-w-[280px] text-[11px] font-semibold leading-snug text-gray-400">
              La recepción la crea el ERP. Si el camión ya llegó, pide que la registren en oficina.
            </p>
          </div>
        )}

        {documents.map((document) => (
          <button
            key={document.id}
            type="button"
            onClick={() => openDocument(document)}
            className="w-full rounded-2xl border border-gray-200 bg-white p-4 text-left shadow-sm active:scale-[0.99]"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[11px] font-black uppercase tracking-wide text-gray-400">#{document.code}</p>
                <h3 className="truncate font-black leading-tight text-gray-900">{document.supplierName}</h3>
                <p className="mt-0.5 text-[11px] font-bold text-gray-500">
                  {document.purchaseOrderCode ? `OC ${document.purchaseOrderCode} · ` : ''}
                  {document.lines.length} línea{document.lines.length === 1 ? '' : 's'}
                </p>
              </div>
              <span className={`shrink-0 rounded-lg px-2 py-1 text-[9.5px] font-black uppercase ${
                document.status === 'ARRIVED' ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-700'
              }`}>
                {document.status === 'ARRIVED' ? 'Llegó' : 'Recibiendo'}
              </span>
            </div>
            <div className="mt-3 flex items-center justify-between text-[10.5px] font-black text-teal-700">
              <span>Abrir recepción</span>
              <ChevronRight size={16} />
            </div>
          </button>
        ))}

        <button type="button" onClick={onClose} className="w-full rounded-2xl border-2 border-gray-200 bg-white py-3 text-xs font-black uppercase text-gray-600">
          Volver a recepción
        </button>
      </div>
    );
  }

  /* ------------------------------- Documento ------------------------------ */

  const stepIndex = STEP_LABELS.findIndex((entry) => entry.id === step);

  return (
    <div className="space-y-4 pb-28">
      <div className="sticky top-0 z-20 space-y-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={closeDocument}
            className="inline-flex items-center gap-1.5 rounded-xl border-2 border-gray-200 bg-white px-3 py-2 text-[10px] font-black uppercase text-gray-600"
          >
            <ArrowLeft size={14} /> Listado
          </button>
          <div className="min-w-0 text-right">
            <p className="truncate text-[11px] font-black text-gray-900">{selected.supplierName}</p>
            <p className="text-[9.5px] font-black uppercase tracking-wide text-gray-400">#{selected.code}</p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          {STEP_LABELS.map((entry, index) => (
            <div
              key={entry.id}
              className={`flex-1 rounded-lg py-1.5 text-center text-[9px] font-black uppercase tracking-wide ${
                index === stepIndex ? 'bg-gray-900 text-white' : index < stepIndex ? 'bg-emerald-50 text-emerald-700' : 'bg-gray-100 text-gray-400'
              }`}
            >
              {index + 1}. {entry.label}
            </div>
          ))}
        </div>
      </div>

      {step === 'COUNT' && (
        <>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setScanOpen(true)}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-blue-600 py-3 text-xs font-black uppercase text-white"
            >
              <Camera size={16} /> Escanear
            </button>
            <div className="flex flex-1 items-center justify-between rounded-xl bg-gray-100 px-3 py-2 text-[11px] font-black text-gray-600">
              <span>Recibido</span>
              <span className="text-sm text-gray-900">{totals.received}</span>
              <span>Dañado</span>
              <span className={totals.damaged > 0 ? 'text-sm text-amber-700' : 'text-sm text-gray-900'}>{totals.damaged}</span>
            </div>
          </div>

          {lines.map((line) => (
            <div
              key={line.key}
              className={`rounded-2xl border p-3 ${line.damagedQty > 0 ? 'border-amber-300 bg-amber-50/60' : 'border-gray-200 bg-white'}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-black text-gray-900">{line.productName}</p>
                  <p className="text-[10px] font-bold text-gray-500">
                    {line.sku} · esperado {line.expectedQty}
                    {line.previouslyReceivedQty > 0 ? ` · ya recibido ${line.previouslyReceivedQty}` : ''}
                  </p>
                </div>
                {!line.knownProduct && (
                  <span className="shrink-0 rounded bg-red-50 px-1.5 py-0.5 text-[8.5px] font-black uppercase text-red-600">
                    sin catálogo
                  </span>
                )}
              </div>

              <div className="mt-2 grid grid-cols-2 gap-2">
                <div className="rounded-xl border border-gray-200 bg-white p-2">
                  <p className="text-[8.5px] font-black uppercase tracking-wide text-gray-400">Recibido</p>
                  <div className="mt-1 flex items-center justify-between">
                    <button type="button" onClick={() => changeQuantity(line, 'receivedQty', -1)} className="h-8 w-8 rounded-lg border border-gray-200 bg-white font-black">−</button>
                    <span className="text-base font-black tabular-nums text-gray-900">{line.receivedQty}</span>
                    <button type="button" onClick={() => changeQuantity(line, 'receivedQty', 1)} className="h-8 w-8 rounded-lg border border-gray-200 bg-white font-black">＋</button>
                  </div>
                </div>
                <div className="rounded-xl border border-amber-200 bg-white p-2">
                  <p className="text-[8.5px] font-black uppercase tracking-wide text-amber-600">Dañado</p>
                  <div className="mt-1 flex items-center justify-between">
                    <button type="button" onClick={() => changeQuantity(line, 'damagedQty', -1)} className="h-8 w-8 rounded-lg border border-amber-200 bg-white font-black">−</button>
                    <span className={`text-base font-black tabular-nums ${line.damagedQty > 0 ? 'text-amber-700' : 'text-gray-300'}`}>{line.damagedQty}</span>
                    <button type="button" onClick={() => changeQuantity(line, 'damagedQty', 1)} className="h-8 w-8 rounded-lg border border-amber-200 bg-white font-black">＋</button>
                  </div>
                </div>
              </div>

              {(line.lotCode || line.expiresAt) && (
                <p className="mt-2 text-[9.5px] font-bold text-gray-400">
                  {line.lotCode ? `Lote ${line.lotCode}` : ''}{line.lotCode && line.expiresAt ? ' · ' : ''}{line.expiresAt ? `Vence ${line.expiresAt}` : ''}
                </p>
              )}
            </div>
          ))}
        </>
      )}

      {step === 'LOCATION' && (
        <>
          <div className="rounded-2xl border border-gray-200 bg-white p-3">
            <p className="text-[10px] font-black uppercase tracking-wide text-gray-400">Ubicar todo en…</p>
            <select
              value=""
              onChange={(event) => applyLocationToAll(event.target.value)}
              className="mt-2 w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2.5 text-sm font-bold"
            >
              <option value="">Elegir ubicación…</option>
              {locations.map((location) => (
                <option key={location.id} value={location.id}>
                  {location.code} · {location.label}{location.isTransit ? ' (tránsito)' : ''}
                </option>
              ))}
            </select>
            <p className="mt-2 text-[10px] font-semibold text-gray-500">
              {receptionConfig.requireLocation
                ? 'Esta caja exige ubicación: cada línea debe tener una.'
                : 'Opcional: sin ubicación, la mercancía queda en el muelle.'}
            </p>
          </div>

          {lines.filter((line) => line.receivedQty > 0 || line.damagedQty > 0).map((line) => (
            <div key={line.key} className="rounded-2xl border border-gray-200 bg-white p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 truncate text-sm font-black text-gray-900">
                  {line.productName} · {line.receivedQty}
                </p>
                <MapPin size={14} className="shrink-0 text-gray-300" />
              </div>
              <select
                value={line.locationId || ''}
                onChange={(event) => updateLine(line.key, { locationId: event.target.value || null })}
                className={`mt-2 w-full rounded-xl border px-3 py-2 text-[12px] font-bold ${
                  line.locationId ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-amber-200 bg-amber-50 text-amber-800'
                }`}
              >
                <option value="">Sin ubicación (muelle)</option>
                {locations.map((location) => (
                  <option key={location.id} value={location.id}>{location.code}</option>
                ))}
              </select>
            </div>
          ))}

          {lines.filter((line) => line.damagedQty > 0).length > 0 && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[10.5px] font-bold text-amber-800">
              <ShieldAlert size={14} className="mt-0.5 shrink-0" />
              <span>
                {lines.reduce((sum, line) => sum + line.damagedQty, 0)} unidad(es) dañada(s) se envían
                automáticamente al <b>almacén de mermas</b> del ERP.
              </span>
            </div>
          )}
        </>
      )}

      {step === 'REVIEW' && (
        <div className="rounded-2xl border border-gray-200 bg-white p-4">
          <p className="text-[10px] font-black uppercase tracking-wide text-gray-400">Resumen</p>
          <div className="mt-2 space-y-1 text-[12px] font-bold text-gray-700">
            <div className="flex justify-between"><span>Líneas con movimiento</span><span>{totals.pending}</span></div>
            <div className="flex justify-between"><span>Unidades recibidas</span><span>{money(totals.received)}</span></div>
            <div className="flex justify-between"><span>Unidades dañadas</span><span className="text-amber-700">{money(totals.damaged)}</span></div>
            <div className="flex justify-between"><span>Ubicación</span><span>{receptionConfig.requireLocation ? 'obligatoria' : 'opcional'}</span></div>
          </div>
          <p className="mt-3 border-t border-gray-100 pt-3 text-[10.5px] font-semibold leading-snug text-gray-500">
            Se envía al ERP como cantidades <b>de esta sesión</b> (incrementales) con clave de
            idempotencia, así un reintento no duplica el stock.
          </p>
        </div>
      )}

      {blockers.length > 0 && (
        <div className="space-y-1.5">
          {blockers.map((blocker, index) => (
            <div key={`${blocker.code}-${index}`} className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-2.5 text-[11px] font-bold text-red-700">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>{blocker.message}</span>
            </div>
          ))}
        </div>
      )}

      {confirmResult && (
        <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-[11px] font-bold text-emerald-800">
          <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
          <div>
            <p>{confirmResult}</p>
            <button type="button" onClick={closeDocument} className="mt-1 underline decoration-dotted">
              Volver al listado
            </button>
          </div>
        </div>
      )}

      <div className="fixed inset-x-0 bottom-0 z-30 flex gap-2 border-t border-gray-100 bg-white p-3 shadow-[0_-10px_30px_rgba(0,0,0,0.06)]">
        <button
          type="button"
          onClick={() => (step === 'COUNT' ? closeDocument() : setStep(step === 'REVIEW' ? 'LOCATION' : 'COUNT'))}
          className="flex-1 rounded-xl border-2 border-gray-200 bg-white py-3 text-[11px] font-black uppercase text-gray-600"
        >
          Atrás
        </button>
        <button
          type="button"
          onClick={() => (step === 'REVIEW' ? void confirm() : goNext())}
          disabled={isSaving || (step === 'COUNT' && totals.received + totals.damaged === 0)}
          className="flex-[1.4] rounded-xl bg-gray-900 py-3 text-[11px] font-black uppercase text-white disabled:opacity-40"
        >
          {step === 'REVIEW' ? (isSaving ? 'Confirmando…' : 'Confirmar') : 'Siguiente'}
        </button>
      </div>

      <BarcodeScannerModal
        isOpen={scanOpen}
        onClose={() => setScanOpen(false)}
        onScan={processScan}
      />
    </div>
  );
};

export default WmsReceptionPanel;
