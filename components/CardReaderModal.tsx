import React, { useEffect, useRef, useState } from 'react';
import { Check, Coins, CreditCard, Loader2, Search, X } from 'lucide-react';
import type { Customer } from '../types';
import { describeCardKind, identifyCard, type CardIdentity } from '../utils/cardIdentity';

interface CardReaderModalProps {
    customers: Customer[];
    /** Total que paga el cliente; sin ticket no se puede aplicar saldo. */
    ticketTotal?: number;
    /** Valor en dinero de 1 EgoCash según la config de lealtad (1 por defecto). */
    egoCashRate?: number;
    /** Estado del canal de canje en esta caja (el ERP es quien autoriza). */
    egoCashChannel?: { enabled: boolean; reason: string | null };
    /** Se invoca al resolver el socio: la tarjeta queda asignada al ticket. */
    onCustomer: (customer: Customer, identity: CardIdentity) => void;
    /** Se invoca cuando el cajero pide aplicar el saldo EgoCash al ticket. */
    onApplyEgoCash?: (customer: Customer, identity: CardIdentity) => void;
    /** Se invoca con el resultado cuando el código no es utilizable. */
    onUnknown: (identity: CardIdentity) => void;
    onClose: () => void;
}

/**
 * Lector de la tarjeta EGO Club / EGO CASH de la caja.
 *
 * Acepta el QR de la tarjeta física o digital (el ERP imprime el número
 * `EGO-XXXX-XXXX`), el código de barras del socio y el texto pegado a mano.
 * Al resolver el socio lo asigna al ticket y muestra su saldo EgoCash; desde
 * ahí el cajero puede aplicarlo al ticket (el canje lo autoriza el ERP, nunca
 * el POS por su cuenta).
 */
const CardReaderModal: React.FC<CardReaderModalProps> = ({
    customers,
    ticketTotal = 0,
    egoCashRate = 1,
    egoCashChannel = { enabled: false, reason: null },
    onCustomer,
    onApplyEgoCash,
    onUnknown,
    onClose,
}) => {
    const [value, setValue] = useState('');
    const [status, setStatus] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [resolved, setResolved] = useState<{ customer: Customer; identity: CardIdentity } | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        const timer = setTimeout(() => inputRef.current?.focus(), 60);
        return () => clearTimeout(timer);
    }, []);

    const handleRead = (rawValue: string) => {
        const raw = String(rawValue || '').trim();
        if (!raw) return;
        setBusy(true);
        setError(null);
        setResolved(null);
        try {
            const identity = identifyCard(raw, customers);
            if (identity.kind === 'UNKNOWN') {
                setStatus(null);
                setError(`${describeCardKind('UNKNOWN')}: ${raw}`);
                onUnknown(identity);
                return;
            }
            // `identifyCard` devuelve el id del socio cuando el código coincide
            // con su id o con cualquiera de sus tarjetas.
            const customer = customers.find(entry => String(entry.id) === identity.ref);
            if (!customer) {
                setStatus(null);
                setError(`${describeCardKind(identity.kind)} de otra caja: ${identity.ref}`);
                onUnknown(identity);
                return;
            }
            setResolved({ customer, identity });
            setStatus(`${describeCardKind(identity.kind)} · ${customer.name}`);
            // Igual que antes: leer la tarjeta asigna al socio. Aplicar el saldo
            // es una acción aparte, para que el cajero decida.
            onCustomer(customer, identity);
        } finally {
            setBusy(false);
        }
    };

    const points = resolved ? Math.max(0, Number(resolved.customer.loyaltyPoints || 0)) : 0;
    const egoCashValue = points * Math.max(0, Number(egoCashRate) || 0);
    const cardNumber = resolved?.identity.cardNumber
        || resolved?.customer.cards?.find(card => card.cardNumber)?.cardNumber
        || resolved?.customer.loyalty?.cardNumber
        || '';
    const canApply = Boolean(
        resolved
        && onApplyEgoCash
        && egoCashChannel.enabled
        && points > 0
        && Number(ticketTotal) > 0
    );
    const canSubmit = Boolean(value.trim()) && !busy;
    // Diagnóstico en caja: si la lista de clientes no trae tarjetas, el problema
    // está en la sincronización (snapshot del ERP), no en el lector.
    const customersWithCards = customers.filter((entry) => (
        (entry.cards?.length || 0) > 0
        || (((entry as unknown as { metadata?: { loyaltyCards?: unknown[] } }).metadata?.loyaltyCards?.length) || 0) > 0
        || Boolean(entry.loyalty?.cardNumber)
    )).length;

    return (
        <div className="fixed inset-0 z-[135] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
            <div className="w-full max-w-[460px] overflow-hidden rounded-[22px] bg-white shadow-[0_30px_80px_-30px_rgba(15,23,42,0.55)]">
                <div className="px-6 pb-5 pt-6">
                    <div className="flex items-start justify-between gap-3">
                        <h2 className="flex items-center gap-2.5 text-[20px] font-black leading-tight text-[#111827]">
                            <CreditCard size={22} className="shrink-0 text-[#2563eb]" />
                            Tarjeta de Lealtad
                        </h2>
                        <button
                            onClick={onClose}
                            className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[#9ca3af] transition-colors hover:bg-[#f3f4f6] hover:text-[#6b7280]"
                            aria-label="Cerrar"
                        >
                            <X size={18} />
                        </button>
                    </div>

                    <label
                        htmlFor="ego-cash-card-code"
                        className="mt-6 block text-[11px] font-black uppercase tracking-[0.14em] text-[#9ca3af]"
                    >
                        Número de tarjeta
                    </label>
                    <div className="relative mt-2">
                        <Search size={20} className="absolute left-4 top-1/2 -translate-y-1/2 text-[#9ca3af]" />
                        <input
                            id="ego-cash-card-code"
                            ref={inputRef}
                            value={value}
                            onChange={(event) => {
                                setValue(event.target.value);
                                setError(null);
                                setStatus(null);
                                setResolved(null);
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    if (canSubmit) handleRead(event.currentTarget.value);
                                }
                            }}
                            placeholder="Escanea o digita…"
                            inputMode="text"
                            autoComplete="off"
                            autoCapitalize="characters"
                            spellCheck={false}
                            className="h-14 w-full rounded-xl border-2 border-[#e5e7eb] bg-white pl-12 pr-4 text-center text-[16px] font-bold tracking-wide text-[#111827] outline-none transition-colors placeholder:font-semibold placeholder:tracking-normal placeholder:text-[#c7cbd1] focus:border-[#3b82f6] focus:ring-4 focus:ring-[#3b82f6]/10"
                        />
                    </div>

                    <button
                        type="button"
                        onClick={() => handleRead(value)}
                        disabled={!canSubmit}
                        className="mt-5 inline-flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-[#3b82f6] px-4 text-[17px] font-black text-white shadow-[0_16px_30px_-22px_rgba(37,99,235,1)] transition-colors hover:bg-[#2563eb] disabled:cursor-not-allowed disabled:bg-[#a9c4f8] disabled:shadow-none"
                    >
                        {busy ? <Loader2 size={18} className="animate-spin" /> : <Check size={19} />}
                        Buscar y Asignar
                    </button>

                    {resolved && (
                        <div className="mt-5 rounded-xl border border-[#dbeafe] bg-[#eff6ff] px-4 py-3.5">
                            <p className="text-[14px] font-black text-[#1e3a8a]">{resolved.customer.name}</p>
                            <p className="mt-0.5 text-[10.5px] font-bold uppercase tracking-[0.1em] text-[#60a5fa]">
                                {resolved.identity.cardNumber || resolved.identity.kind === 'EGO_CLUB' ? 'Socio EGO Club' : 'Cliente'}
                                {cardNumber ? ` · ${cardNumber}` : ''}
                            </p>
                            <p className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[15px] font-black text-[#1d4ed8]">
                                <span className="inline-flex items-center gap-1.5">
                                    <Coins size={16} className="text-[#2563eb]" />
                                    {points.toLocaleString('es-DO')} EgoCash
                                </span>
                                {egoCashValue > 0 && (
                                    <span className="text-[11.5px] font-bold text-[#6b7280]">
                                        ≈ RD$ {egoCashValue.toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                )}
                            </p>

                            {canApply ? (
                                <button
                                    type="button"
                                    onClick={() => onApplyEgoCash?.(resolved.customer, resolved.identity)}
                                    className="mt-3 inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#2563eb] px-4 text-[13.5px] font-black text-white transition-colors hover:bg-[#1d4ed8]"
                                >
                                    <Coins size={16} />
                                    Aplicar EGO CASH al ticket
                                </button>
                            ) : (
                                <p className="mt-2.5 text-[11px] font-bold leading-snug text-[#b45309]">
                                    {!egoCashChannel.enabled
                                        ? (egoCashChannel.reason || 'Aplicar saldo no está disponible en esta caja.')
                                        : points <= 0
                                            ? 'El socio no tiene saldo EgoCash para aplicar.'
                                            : 'Agrega artículos al ticket para aplicar saldo.'}
                                </p>
                            )}

                            <button
                                type="button"
                                onClick={onClose}
                                className="mt-2 inline-flex h-9 w-full items-center justify-center rounded-xl text-[12px] font-black text-[#1d4ed8] transition-colors hover:bg-[#dbeafe]"
                            >
                                Listo, solo asignar
                            </button>
                        </div>
                    )}

                    {status && !resolved && (
                        <p className="mt-3 rounded-xl bg-[#f5fbea] px-3 py-2 text-[12px] font-bold text-[#4c6b12]">{status}</p>
                    )}
                    {error && (
                        <div className="mt-3 rounded-xl bg-[#fef6f5] px-3 py-2">
                            <p className="text-[12px] font-bold text-[#c0392b]">{error}</p>
                            <p className="mt-0.5 text-[10.5px] font-semibold text-[#b08a87]">
                                Diagnóstico: {customers.length.toLocaleString('es-DO')} clientes · {customersWithCards.toLocaleString('es-DO')} con tarjeta
                            </p>
                        </div>
                    )}
                </div>

                <div className="border-t border-[#f3f4f6] bg-[#f9fafb] px-6 py-3">
                    <p className="text-center text-[12px] font-semibold text-[#9ca3af]">
                        Escanea el código de barras o QR de la tarjeta física o digital.
                    </p>
                </div>
            </div>
        </div>
    );
};

export default CardReaderModal;
