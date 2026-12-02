import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, CreditCard, Plus, Trash2, Wallet, X } from 'lucide-react';
import type { BusinessConfig, PaymentMethodDefinition } from '../types';
import {
  type ReservationAdvanceDraft,
  type ReservationAdvancePolicy,
  computeMinimumAdvance,
  validateReservationAdvance,
} from '../utils/reservationAdvance';

/**
 * Cobro del anticipo de una reserva.
 *
 * Sustituye al campo numérico libre: el abono siempre entra por una forma de
 * pago real (efectivo, tarjeta, transferencia...) y admite pago mixto.
 */

interface AdvanceRow {
  key: string;
  methodId: string;
  amount: string;
  reference: string;
}

interface ReservationAdvanceModalProps {
  total: number;
  alreadyCollected: number;
  policy: ReservationAdvancePolicy;
  currencySymbol: string;
  config: BusinessConfig;
  canRegisterCash: boolean;
  isSaving: boolean;
  mode?: 'CREATE' | 'ADD';
  reservationCode?: string;
  onClose: () => void;
  onConfirm: (payments: ReservationAdvanceDraft[]) => void | Promise<void>;
}

// Crédito, canje y Uber no son dinero recibido: no pueden validar un anticipo.
const NON_ADVANCE_METHOD_TYPES = new Set(['CREDIT', 'ADVANCE', 'LOYALTY', 'UBER_EATS']);

const sanitizeAmountInput = (raw: string): string => {
  const cleaned = String(raw || '').replace(/[^\d.]/g, '');
  const [whole, ...rest] = cleaned.split('.');
  if (rest.length === 0) return whole;
  return `${whole}.${rest.join('').slice(0, 2)}`;
};

const parseAmount = (raw: string): number => {
  const value = Number.parseFloat(String(raw || '').replace(',', '.'));
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
};

const formatMoney = (symbol: string, value: number): string =>
  `${symbol}${(Number(value) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

let rowSequence = 0;
const nextRowKey = (): string => {
  rowSequence += 1;
  return `advance-row-${rowSequence}`;
};

const ReservationAdvanceModal: React.FC<ReservationAdvanceModalProps> = ({
  total,
  alreadyCollected,
  policy,
  currencySymbol,
  config,
  canRegisterCash,
  isSaving,
  mode = 'CREATE',
  reservationCode,
  onClose,
  onConfirm,
}) => {
  const methods = useMemo<PaymentMethodDefinition[]>(() => {
    const enabled = (config.paymentMethods || []).filter(
      (method) => method?.isEnabled && !NON_ADVANCE_METHOD_TYPES.has(String(method.type)),
    );
    const cashFirst = [...enabled].sort((a, b) => {
      if (a.type === 'CASH' && b.type !== 'CASH') return -1;
      if (b.type === 'CASH' && a.type !== 'CASH') return 1;
      return 0;
    });
    return cashFirst;
  }, [config.paymentMethods]);

  const minimum = computeMinimumAdvance(total, policy);
  const requiredNow = Math.max(0, Math.round((minimum - alreadyCollected) * 100) / 100);
  const remainingToCollect = Math.max(0, Math.round((total - alreadyCollected) * 100) / 100);

  const defaultMethodId = methods.find((method) => method.type === 'CASH')?.id || methods[0]?.id || '';

  const [rows, setRows] = useState<AdvanceRow[]>(() => [{
    key: nextRowKey(),
    methodId: defaultMethodId,
    amount: requiredNow > 0 ? requiredNow.toFixed(2) : '',
    reference: '',
  }]);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!defaultMethodId) return;
    setRows((current) => current.map((row) => (row.methodId ? row : { ...row, methodId: defaultMethodId })));
  }, [defaultMethodId]);

  const resolveMethod = (row: AdvanceRow): PaymentMethodDefinition | undefined =>
    methods.find((method) => method.id === row.methodId) || methods[0];

  const buildDrafts = (): ReservationAdvanceDraft[] => rows
    .map((row) => {
      const method = resolveMethod(row);
      const amount = parseAmount(row.amount);
      return {
        method: method?.type || 'OTHER',
        methodId: method?.id,
        methodLabel: method?.name,
        amount,
        reference: row.reference,
        currencyCode: (config.currencies || []).find((currency) => currency.isBase)?.code,
      } satisfies ReservationAdvanceDraft;
    })
    .filter((draft) => draft.amount > 0);

  const capturedNow = rows.reduce((sum, row) => sum + parseAmount(row.amount), 0);
  const collectedTotal = Math.round((alreadyCollected + capturedNow) * 100) / 100;

  const cashRowWithNoPermission = rows.some(
    (row) => resolveMethod(row)?.type === 'CASH' && parseAmount(row.amount) > 0 && !canRegisterCash,
  );

  const validationError = validateReservationAdvance({
    payments: buildDrafts(),
    total,
    policy,
    alreadyCollected,
    currencySymbol,
  });

  const hasPositiveAmount = buildDrafts().length > 0;
  const blockReason = methods.length === 0
    ? 'No hay formas de pago habilitadas para cobrar el anticipo.'
    : cashRowWithNoPermission
      ? 'No tienes permiso para registrar ingresos de caja. Usa otro método o solicita autorización.'
      : !hasPositiveAmount && policy.requireAdvance
        ? 'Debes cobrar el anticipo mínimo para confirmar la reserva.'
        : !hasPositiveAmount
          ? 'Ingresa el monto del anticipo o usa «Sin anticipo».'
          : validationError;

  const canSubmit = !isSaving && !blockReason;
  const canSkipAdvance = !policy.requireAdvance && alreadyCollected <= 0 && mode === 'CREATE';

  const updateRow = (key: string, patch: Partial<AdvanceRow>) => {
    setSubmitError(null);
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const addRow = () => {
    setSubmitError(null);
    const pendingMinimum = Math.max(0, Math.round((requiredNow - capturedNow) * 100) / 100);
    const available = Math.max(0, Math.round((remainingToCollect - capturedNow) * 100) / 100);
    const suggested = pendingMinimum > 0 ? Math.min(pendingMinimum, available) : available;
    setRows((current) => [...current, {
      key: nextRowKey(),
      methodId: defaultMethodId,
      amount: suggested > 0 ? suggested.toFixed(2) : '',
      reference: '',
    }]);
  };

  const removeRow = (key: string) => {
    setSubmitError(null);
    setRows((current) => (current.length === 1 ? current : current.filter((row) => row.key !== key)));
  };

  const handleConfirm = async () => {
    setSubmitError(null);
    const drafts = buildDrafts();
    const error = validateReservationAdvance({ payments: drafts, total, policy, alreadyCollected, currencySymbol });
    if (error) {
      setSubmitError(error);
      return;
    }
    await onConfirm(drafts);
  };

  const progressPercent = minimum > 0
    ? Math.min(100, Math.round((collectedTotal / minimum) * 100))
    : 100;

  return (
    <div className="fixed inset-0 z-[125] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white rounded-[2rem] w-full max-w-lg shadow-2xl overflow-hidden">
        <div className="p-6 border-b bg-emerald-50 flex justify-between items-center">
          <div>
            <h3 className="font-black text-xl text-emerald-900 flex items-center gap-2">
              <Wallet size={20} />
              {mode === 'ADD' ? 'Registrar abono' : 'Cobrar anticipo'}
            </h3>
            <p className="text-[11px] font-bold uppercase tracking-widest text-emerald-700/70 mt-1">
              {reservationCode ? `Reserva ${reservationCode}` : 'Ingreso a caja por adelantado'}
            </p>
          </div>
          <button
            onClick={onClose}
            disabled={isSaving}
            className="p-2 hover:bg-emerald-100 rounded-full text-emerald-700 disabled:opacity-40"
            aria-label="Cerrar"
          >
            <X size={18} />
          </button>
        </div>

        <div className="p-6 space-y-4 max-h-[70vh] overflow-y-auto">
          <div className="p-4 rounded-2xl border border-slate-100 bg-slate-50 text-sm space-y-1.5">
            <div className="flex justify-between text-slate-600">
              <span>Total reserva</span>
              <span className="font-bold">{formatMoney(currencySymbol, total)}</span>
            </div>
            {policy.requireAdvance && (
              <div className="flex justify-between text-slate-600">
                <span>Anticipo mínimo ({policy.minimumAdvancePercent}%)</span>
                <span className="font-bold">{formatMoney(currencySymbol, minimum)}</span>
              </div>
            )}
            {alreadyCollected > 0 && (
              <div className="flex justify-between text-slate-600">
                <span>Ya cobrado</span>
                <span className="font-bold">{formatMoney(currencySymbol, alreadyCollected)}</span>
              </div>
            )}
            <div className="flex justify-between border-t border-slate-200 pt-1.5 mt-1.5 text-slate-800">
              <span className="font-bold">Cobrar ahora</span>
              <span className="font-black">{formatMoney(currencySymbol, capturedNow)}</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>Saldo pendiente</span>
              <span className="font-bold">{formatMoney(currencySymbol, Math.max(0, total - collectedTotal))}</span>
            </div>
            {policy.requireAdvance && (
              <div className="pt-1">
                <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${progressPercent >= 100 ? 'bg-emerald-500' : 'bg-amber-400'}`}
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <p className={`mt-1 text-[11px] font-bold ${progressPercent >= 100 ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {progressPercent >= 100
                    ? 'Anticipo cubierto'
                    : `Faltan ${formatMoney(currencySymbol, Math.max(0, Math.round((minimum - collectedTotal) * 100) / 100))} para el mínimo`}
                </p>
              </div>
            )}
          </div>

          <div className="space-y-3">
            {rows.map((row, index) => {
              const method = resolveMethod(row);
              const isCash = method?.type === 'CASH';
              return (
                <div key={row.key} className="rounded-2xl border border-slate-200 p-3 space-y-2 bg-white">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                      Pago {index + 1}
                    </span>
                    {rows.length > 1 && (
                      <button
                        onClick={() => removeRow(row.key)}
                        disabled={isSaving}
                        className="p-1.5 rounded-full text-slate-400 hover:text-rose-600 hover:bg-rose-50 disabled:opacity-40"
                        aria-label="Quitar forma de pago"
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <label className="block">
                      <span className="block text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">Método</span>
                      <select
                        value={row.methodId}
                        onChange={(event) => updateRow(row.key, { methodId: event.target.value })}
                        disabled={isSaving || methods.length === 0}
                        className="w-full p-2.5 rounded-xl border border-slate-200 bg-white text-sm font-bold text-slate-700 outline-none focus:ring-2 focus:ring-emerald-100 disabled:opacity-50"
                      >
                        {methods.map((option) => (
                          <option key={option.id} value={option.id}>{option.name}</option>
                        ))}
                      </select>
                    </label>

                    <label className="block">
                      <span className="block text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">Monto</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={row.amount}
                        placeholder="0.00"
                        onChange={(event) => updateRow(row.key, { amount: sanitizeAmountInput(event.target.value) })}
                        disabled={isSaving}
                        className="w-full p-2.5 rounded-xl border border-slate-200 bg-white text-sm font-bold text-slate-700 outline-none focus:ring-2 focus:ring-emerald-100 disabled:opacity-50"
                      />
                    </label>
                  </div>

                  {!isCash && (
                    <label className="block">
                      <span className="block text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">
                        Referencia / Autorización (opcional)
                      </span>
                      <input
                        type="text"
                        value={row.reference}
                        onChange={(event) => updateRow(row.key, { reference: event.target.value })}
                        disabled={isSaving}
                        placeholder="Últimos dígitos, aprobación o transferencia"
                        className="w-full p-2.5 rounded-xl border border-slate-200 bg-white text-sm font-medium text-slate-700 outline-none focus:ring-2 focus:ring-emerald-100 disabled:opacity-50"
                      />
                    </label>
                  )}

                  {isCash && (
                    <p className="text-[11px] font-medium text-slate-500 flex items-center gap-1">
                      <CreditCard size={13} className="text-emerald-600" />
                      Se registra como ingreso de caja del turno y respalda el efectivo del cierre.
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          <button
            onClick={addRow}
            disabled={isSaving || methods.length === 0}
            className="w-full py-2.5 rounded-xl border border-dashed border-slate-300 text-slate-600 text-xs font-black uppercase tracking-widest hover:border-emerald-300 hover:text-emerald-700 hover:bg-emerald-50/50 transition-all disabled:opacity-40 flex items-center justify-center gap-2"
          >
            <Plus size={15} /> Agregar forma de pago
          </button>

          {blockReason && (
            <div className="flex items-start gap-2 p-3 rounded-xl border border-amber-200 bg-amber-50">
              <AlertTriangle size={16} className="text-amber-600 mt-0.5 shrink-0" />
              <p className="text-[11px] font-semibold text-amber-800 leading-relaxed">{blockReason}</p>
            </div>
          )}

          {submitError && (
            <div className="flex items-start gap-2 p-3 rounded-xl border border-rose-200 bg-rose-50">
              <AlertTriangle size={16} className="text-rose-600 mt-0.5 shrink-0" />
              <p className="text-[11px] font-semibold text-rose-700 leading-relaxed">{submitError}</p>
            </div>
          )}

          {capturedNow > 0 && policy.requireAdvance && progressPercent >= 100 && (
            <div className="flex items-center gap-2 text-[11px] font-bold text-emerald-700">
              <CheckCircle2 size={15} /> La reserva quedará confirmada al cobrar.
            </div>
          )}
        </div>

        <div className="px-6 pb-6 pt-2 flex flex-col sm:flex-row justify-between items-stretch sm:items-center gap-3">
          <button
            onClick={onClose}
            disabled={isSaving}
            className="px-4 py-2.5 rounded-xl border border-slate-200 text-slate-600 font-bold hover:bg-slate-50 disabled:opacity-50"
          >
            Cancelar
          </button>
          <div className="flex gap-2 justify-end">
            {canSkipAdvance && (
              <button
                onClick={() => onConfirm([])}
                disabled={isSaving}
                className="px-4 py-2.5 rounded-xl border border-slate-200 text-slate-600 font-bold hover:bg-slate-50 disabled:opacity-50"
              >
                Sin anticipo
              </button>
            )}
            <button
              onClick={handleConfirm}
              disabled={!canSubmit}
              className="px-5 py-2.5 rounded-xl bg-emerald-600 text-white font-black hover:bg-emerald-700 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-2"
            >
              <Wallet size={17} />
              {isSaving
                ? 'Registrando...'
                : mode === 'ADD'
                  ? 'Registrar abono'
                  : 'Cobrar y reservar'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ReservationAdvanceModal;
