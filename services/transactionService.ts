import { withOriginal } from './recovery/OriginalCapture';
import { recordCheckoutDiagnostic } from './CheckoutDiagnostics';
import { Customer, Transaction, DocumentType, DocumentSeries } from '../types';
import { db } from '../utils/db';
import { normalizeTransactionForSync } from './sync/sourceIdentity';
import { isSyncFeatureEnabled } from './sync/SyncFeatureFlags';
import {
  isDocumentSeriesCompatibleWithType,
  mergeDocumentSeriesCollection,
  resolveDocumentAssignmentId,
  resolveEffectiveSeriesIdForDocumentType,
} from '../utils/documentSeriesIdentity';
import { normalizeDocumentSeries } from '../utils/terminalConfigSnapshot';
import { withCustomerNumberSnapshot } from './sync/customerIdentityContract';

const EPSILON = 0.01;

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

const toNumber = (value: unknown): number => {
    const parsed = Number(value || 0);
    return Number.isFinite(parsed) ? parsed : 0;
};

const resolveCurrentConfig = (configCollection: any): any => {
    if (Array.isArray(configCollection)) {
        return configCollection.find((entry: any) => entry?.id === 'current')
            || configCollection.find((entry: any) => entry?.id !== '_db_initialized' && entry?.id !== 'config_metadata')
            || configCollection[0]
            || null;
    }
    return configCollection || null;
};

const getItemTaxRate = (item: any, taxesById: Map<string, any>): number => {
    const taxIds = Array.isArray(item?.appliedTaxIds) ? item.appliedTaxIds : [];
    return taxIds.reduce((sum: number, taxId: string) => {
        const tax = taxesById.get(taxId);
        return sum + Math.max(0, toNumber(tax?.rate));
    }, 0);
};

const deriveFiscalAmountsFromItems = async (data: Partial<Transaction>): Promise<{ netAmount: number; taxAmount: number; total: number } | null> => {
    const items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) return null;

    const grossLineTotal = round2(items.reduce((sum, item: any) => {
        const price = Math.abs(toNumber(item?.price));
        const quantity = Math.abs(toNumber(item?.quantity));
        return sum + (price * quantity);
    }, 0));
    const discountAmount = round2(Math.abs(toNumber(data.discountAmount)));
    const totalAfterDiscount = round2(Math.max(0, grossLineTotal - discountAmount));
    if (totalAfterDiscount <= EPSILON) return null;

    const configCollection = await db.get('config' as any);
    const currentConfig = resolveCurrentConfig(configCollection);
    const taxesById = new Map<string, any>(
        (Array.isArray(currentConfig?.taxes) ? currentConfig.taxes : []).map((tax: any) => [tax.id, tax])
    );

    let netAmount = 0;
    let taxAmount = 0;

    items.forEach((item: any) => {
        const lineGross = Math.abs(toNumber(item?.price)) * Math.abs(toNumber(item?.quantity));
        if (lineGross <= EPSILON) return;

        const itemRatio = lineGross / (grossLineTotal || 1);
        const lineDiscount = discountAmount * itemRatio;
        const lineBaseAfterDiscount = round2(Math.max(0, lineGross - lineDiscount));
        const itemTaxRate = getItemTaxRate(item, taxesById);
        const lineNet = data.isTaxIncluded
            ? round2(lineBaseAfterDiscount / (1 + itemTaxRate))
            : lineBaseAfterDiscount;
        const lineTax = round2(Math.max(0, lineBaseAfterDiscount - lineNet));

        netAmount += lineNet;
        taxAmount += lineTax;
    });

    netAmount = round2(netAmount);
    taxAmount = round2(taxAmount);

    return {
        netAmount,
        taxAmount,
        total: round2(data.isTaxIncluded ? totalAfterDiscount : netAmount + taxAmount)
    };
};

const normalizeFiscalAmounts = async (data: Partial<Transaction>): Promise<{ netAmount?: number; taxAmount?: number }> => {
    const total = round2(Math.abs(toNumber(data.total)));
    if (total <= EPSILON) {
        return {
            netAmount: data.netAmount,
            taxAmount: data.taxAmount
        };
    }

    const providedNet = round2(Math.abs(toNumber(data.netAmount)));
    const providedTax = round2(Math.abs(toNumber(data.taxAmount)));
    if (Math.abs(round2(providedNet + providedTax) - total) <= 0.02) {
        return {
            netAmount: providedNet,
            taxAmount: providedTax
        };
    }

    const derived = await deriveFiscalAmountsFromItems(data);
    if (derived && derived.total > EPSILON) {
        return {
            netAmount: derived.netAmount,
            taxAmount: derived.taxAmount
        };
    }

    if (data.isTaxIncluded) {
        const taxAmount = round2(Math.max(0, total - (total / 1.18)));
        return {
            netAmount: round2(Math.max(0, total - taxAmount)),
            taxAmount
        };
    }

    if (providedTax > EPSILON && providedTax < total) {
        return {
            netAmount: round2(total - providedTax),
            taxAmount: providedTax
        };
    }

    if (providedNet > EPSILON && providedNet < total) {
        return {
            netAmount: providedNet,
            taxAmount: round2(total - providedNet)
        };
    }

    return {
        netAmount: total,
        taxAmount: 0
    };
};

const createTechnicalId = (prefix: string): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${prefix}-${crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
};

const normalizeSeriesKey = (value: unknown): string => String(value || '').trim().toUpperCase();

const getSeriesMatchKeys = (series: Partial<DocumentSeries> | null | undefined): string[] => {
    if (!series) return [];
    return [
        series.id,
        (series as any).code,
        (series as any).series_code,
        (series as any).seriesCode,
        series.prefix,
    ].map(normalizeSeriesKey).filter(Boolean);
};

const getTerminalMatchKeys = (terminal: any): string[] => {
    if (!terminal) return [];
    return [
        terminal?.id,
        terminal?.terminalId,
        terminal?.terminal_id,
        terminal?.localTerminalId,
        terminal?.local_terminal_id,
        terminal?.erpTerminalId,
        terminal?.erp_terminal_id,
        terminal?.config?.terminalId,
        terminal?.config?.terminal_id,
        terminal?.config?.localTerminalId,
        terminal?.config?.local_terminal_id,
        terminal?.config?.erpTerminalId,
        terminal?.config?.erp_terminal_id,
        terminal?.config?.erpBinding?.terminalId,
        terminal?.config?.erpBinding?.terminal_id,
    ].map(normalizeSeriesKey).filter(Boolean);
};

const findOperationalTerminal = (terminals: any[], terminalId?: string): any | undefined => {
    const requestedKeys = [
        terminalId,
        localStorage.getItem('active_terminal_id'),
        localStorage.getItem('CLIC_POS_TERMINAL_ID'),
        localStorage.getItem('clic_pos_terminal_id'),
    ].map(normalizeSeriesKey).filter(Boolean);

    const byRequestedId = (Array.isArray(terminals) ? terminals : []).find((terminal) => {
        const terminalKeys = getTerminalMatchKeys(terminal);
        return requestedKeys.some((key) => terminalKeys.includes(key));
    });
    if (byRequestedId) return byRequestedId;

    return (Array.isArray(terminals) ? terminals : []).find((terminal: any) =>
        Array.isArray(terminal?.config?.documentSeries) &&
        terminal.config.documentSeries.some((series: any) =>
            String(series?.source || '').toUpperCase() === 'ERP_TERMINAL_CONFIG'
        )
    );
};

const getPersistedTerminalSnapshotSeries = (terminal: any): DocumentSeries[] => {
    const snapshot = terminal?.config?.erpSnapshot || {};
    const resolved = snapshot?.resolved || {};
    const terminalFiscalConfig = resolved?.terminalFiscalConfig || resolved?.terminal_fiscal_config || {};
    const sources = [
        terminalFiscalConfig?.documentSeries,
        terminalFiscalConfig?.document_series,
        resolved?.documents?.documentSeries,
        resolved?.documents?.document_series,
    ].filter(Array.isArray) as unknown[][];

    return sources
        .flat()
        .map((row, index) => normalizeDocumentSeries(row, index))
        .filter((series): series is DocumentSeries => Boolean(series));
};

const mergeTerminalAuthoritativeSeries = (
    terminalSeries: DocumentSeries[],
    existingSeries: DocumentSeries[]
): DocumentSeries[] => {
    return mergeDocumentSeriesCollection((terminalSeries || []).map((incoming: any) => {
        const incomingKeys = getSeriesMatchKeys(incoming);
        const localMatch = (existingSeries || []).find((candidate) => {
            const candidateKeys = getSeriesMatchKeys(candidate);
            return incomingKeys.some((key) => candidateKeys.includes(key));
        });

        return {
            ...incoming,
            nextNumber: Math.max(Number(incoming.nextNumber) || 1, Number(localMatch?.nextNumber) || 1),
        };
    }));
};

/**
 * Transaction Service
 * Handles transaction ID generation with global sequence numbers
 */
let sequenceBroadcastQueue: Promise<void> = Promise.resolve();

const enqueueSequenceBroadcast = (seriesId: string, seriesConfig: any): void => {
    const sequenceSnapshot = { ...seriesConfig };
    sequenceBroadcastQueue = sequenceBroadcastQueue
        .catch(() => undefined)
        .then(async () => {
            const { syncManager } = await import('./sync/SyncManager');
            await syncManager.broadcastChange('internalSequences', sequenceSnapshot, 'UPDATE');
            console.log(`📡 Broadcasted sequence update for ${seriesId} (next: ${sequenceSnapshot.nextNumber})`);
        })
        .catch((e) => {
            console.warn(`⚠️ Failed to broadcast sequence update for ${seriesId}:`, e);
        });
};

class TransactionService {
    /**
     * Prefer terminal.config.documentAssignments[documentType] when present (merged with
     * internalSequences + terminal documentSeries); otherwise keep caller seriesId with
     * global resolveDocumentAssignmentId fallback.
     */
    private async resolveSeriesIdForEmission(
        documentType: DocumentType,
        terminalId: string | undefined,
        callerSeriesId: string
    ): Promise<string> {
        const rawSequences = ((await db.get('internalSequences')) as DocumentSeries[]) || [];
        const configRaw = await db.get('config' as any);
        const currentConfig = resolveCurrentConfig(configRaw);
        const terminals = Array.isArray(currentConfig?.terminals) ? currentConfig.terminals : [];
        const terminal = findOperationalTerminal(terminals, terminalId);
        const configuredTerminalSeries = (Array.isArray(terminal?.config?.documentSeries)
            ? terminal.config.documentSeries
            : []) as DocumentSeries[];
        const fromTerminalConfig = mergeDocumentSeriesCollection([
            ...configuredTerminalSeries,
            ...getPersistedTerminalSnapshotSeries(terminal),
        ]);
        const hasAuthoritativeTerminalSeries = fromTerminalConfig.some((series: any) =>
            String(series?.source || '').toUpperCase() === 'ERP_TERMINAL_CONFIG'
        );
        const merged = hasAuthoritativeTerminalSeries
            ? mergeTerminalAuthoritativeSeries(fromTerminalConfig, rawSequences)
            : mergeDocumentSeriesCollection([...rawSequences, ...fromTerminalConfig]);

        if (hasAuthoritativeTerminalSeries && JSON.stringify(rawSequences) !== JSON.stringify(merged)) {
            await db.save('internalSequences', merged);
            await db.save('documentSeries' as any, merged);
            window.dispatchEvent(new CustomEvent('internalSequencesUpdated'));
            window.dispatchEvent(new CustomEvent('documentSeriesUpdated'));
        }

        const assignment = terminal?.config?.documentAssignments?.[documentType];
        if (typeof assignment === 'string' && assignment.trim()) {
            const trimmed = assignment.trim();
            const effective = resolveEffectiveSeriesIdForDocumentType(documentType, merged, trimmed);
            if (effective) return effective;

            const rawAssignment = merged.find((series) => series.id === trimmed);
            if (rawAssignment && isDocumentSeriesCompatibleWithType(documentType, rawAssignment)) {
                return trimmed;
            }
        }

        return resolveDocumentAssignmentId(documentType, merged, callerSeriesId) || callerSeriesId;
    }

    /**
     * Generate next transaction ID with global sequence
     * Uses internal series counters as single source of truth.
     */
    async generateTransactionId(
        documentType: DocumentType,
        seriesId: string
    ): Promise<{
        globalSequence: number;
        displayId: string;
        seriesNumber: number;
    }> {
        // Get the series configuration
        const series = await db.get('internalSequences') as any[] || [];
        const seriesConfig = (series || []).find(s => s.id === seriesId);

        if (!seriesConfig) {
            throw new Error(`Series ${seriesId} not found in internalSequences`);
        }

        if (!isDocumentSeriesCompatibleWithType(documentType, seriesConfig)) {
            throw new Error(`Series ${seriesId} is not valid for ${documentType}`);
        }

        // Get next global sequence
        const globalSequence = await db.getNextGlobalSequence();

        // Get and increment the series nextNumber
        let seriesNumber = seriesConfig.nextNumber || 1;

        // Format display ID using series prefix and padding
        const padding = seriesConfig.padding || 6;
        const paddedNumber = seriesNumber.toString().padStart(padding, '0');
        const displayId = `${seriesConfig.prefix}${paddedNumber}`;

        // Update series nextNumber in the original array
        seriesConfig.nextNumber = seriesNumber + 1;
        await db.save('internalSequences', series);

        // The local sequence is already durable. Network propagation must never
        // keep the cashier waiting after the ticket number has been reserved.
        enqueueSequenceBroadcast(seriesId, seriesConfig);

        return {
            globalSequence,
            displayId,
            seriesNumber
        };
    }

    /**
     * Create a new transaction with auto-generated IDs
     */
    async createTransaction(
        data: Partial<Transaction>,
        options: { deferDurablePersistence?: boolean } = {},
    ): Promise<Transaction> {
        recordCheckoutDiagnostic('TRANSACTION_CREATE_INPUT', { items: data.items, total: data.total, transactionId: data.id, payments: data.payments, terminalId: data.terminalId });
        // Validate required fields
        if (!data.documentType) {
            throw new Error('documentType is required');
        }
        if (!data.seriesId) {
            throw new Error('seriesId is required');
        }

        if (data.customerId) {
            const customer = await db.getDocument('customers', data.customerId) as Customer | null;
            data = withCustomerNumberSnapshot(data, customer);
        }

        const resolvedSeriesId = await this.resolveSeriesIdForEmission(
            data.documentType,
            data.terminalId,
            data.seriesId
        );

        // Generate IDs
        const { globalSequence, displayId, seriesNumber } =
            await this.generateTransactionId(data.documentType, resolvedSeriesId);
        const normalizedFiscalAmounts = await normalizeFiscalAmounts(data);

        // Create transaction object
        const transaction: Transaction = {
            id: data.id || createTechnicalId('TXN'),
            globalSequence,
            displayId,
            documentType: data.documentType,
            seriesId: resolvedSeriesId,
            seriesNumber,

            // Required fields
            date: data.date || new Date().toISOString(),
            items: data.items || [],
            total: data.total || 0,
            payments: data.payments || [],
            userId: data.userId || '',
            userName: data.userName || '',
            status: data.status || 'COMPLETED',

            // Optional fields
            terminalId: data.terminalId,
            customerId: data.customerId,
            customerName: data.customerName,
            customerSnapshot: data.customerSnapshot,
            taxAmount: normalizedFiscalAmounts.taxAmount,
            netAmount: normalizedFiscalAmounts.netAmount,
            taxBreakdown: data.taxBreakdown,
            discountAmount: data.discountAmount,
            discountType: data.discountType,
            discountValue: data.discountValue,
            isTaxIncluded: data.isTaxIncluded,
            couponCode: data.couponCode,
            coupons: data.coupons,
            ncf: data.ncf,
            ncfType: data.ncfType,
            legacyNcf: data.legacyNcf,
            electronicNcf: data.electronicNcf,
            fiscalMode: data.fiscalMode,
            fiscalProvider: data.fiscalProvider,
            fiscalSyncStatus: data.fiscalSyncStatus,
            fiscalSyncError: data.fiscalSyncError,
            fiscalSyncedAt: data.fiscalSyncedAt,
            fiscalReferenceId: data.fiscalReferenceId,
            fiscalResponseMessage: data.fiscalResponseMessage,
            affectedInvoiceDate: data.affectedInvoiceDate,
            observations: data.observations,
            cloudSyncStatus: data.cloudSyncStatus,
            cloudSyncError: data.cloudSyncError,
            cloudSyncedAt: data.cloudSyncedAt,
            relatedTransactions: data.relatedTransactions,
            originalTransactionId: data.originalTransactionId,
            refundReason: data.refundReason,
            reservationId: data.reservationId,
            reservationCode: data.reservationCode,
            priorAdvancePaid: data.priorAdvancePaid,
            balanceDueAtSale: data.balanceDueAtSale,
            pendingBalance: data.pendingBalance,
            dueDate: data.dueDate,
            settlementCurrencyCode: data.settlementCurrencyCode,
            settlementExchangeRate: data.settlementExchangeRate,
            settlementReceivedOriginal: data.settlementReceivedOriginal,
            settlementReceivedBase: data.settlementReceivedBase,
            settlementAppliedBase: data.settlementAppliedBase,
            settlementChangeBase: data.settlementChangeBase,
            settlementChangeCurrencyCode: data.settlementChangeCurrencyCode,
            settlement_currency_code: data.settlement_currency_code,
            settlement_exchange_rate: data.settlement_exchange_rate,
            settlement_received_original: data.settlement_received_original,
            settlement_received_base: data.settlement_received_base,
            settlement_applied_base: data.settlement_applied_base,
            settlement_change_base: data.settlement_change_base,
            settlement_change_currency_code: data.settlement_change_currency_code,
            walletDepositAmount: data.walletDepositAmount,
            walletPaymentAmount: data.walletPaymentAmount,
            // EGO-11: el canje viaja con la venta y el ERP lo aplica en el asiento.
            loyaltyRedemption: data.loyaltyRedemption,
            loyaltyPointsUsed: data.loyaltyPointsUsed,
            loyaltyReservationId: data.loyaltyReservationId,
            serviceChargeAmount: data.serviceChargeAmount,
            serviceType: data.serviceType,
            serviceTaxPolicySnapshot: data.serviceTaxPolicySnapshot,
            service_tax_policy_snapshot: data.serviceTaxPolicySnapshot || data.service_tax_policy_snapshot,
            voluntaryTipAmount: data.voluntaryTipAmount,
            orderNumber: data.orderNumber,
            tableDisplayLabel: data.tableDisplayLabel,
            tableRoomLabel: data.tableRoomLabel,
            marketplaceSourceChannel: data.marketplaceSourceChannel,
            marketplaceSourceOrderId: data.marketplaceSourceOrderId,
            marketplaceSourceStoreId: data.marketplaceSourceStoreId,
            marketplaceTenantId: data.marketplaceTenantId,
            marketplaceCompanyId: data.marketplaceCompanyId,
            marketplaceStoreId: data.marketplaceStoreId,
            skipErpSaleSync: data.skipErpSaleSync,
            erpConfirmationStatus: data.erpConfirmationStatus,
            erpConfirmationError: data.erpConfirmationError,
            erpConfirmedAt: data.erpConfirmedAt,
            consignmentId: data.consignmentId,
            consignmentDocumentNo: data.consignmentDocumentNo,
            consignmentLineId: data.consignmentLineId,
            consignmentSyncStatus: data.consignmentSyncStatus,
            consignmentSyncError: data.consignmentSyncError,
            consignmentSyncedAt: data.consignmentSyncedAt,
            consignmentSyncResponse: data.consignmentSyncResponse
        };

        const normalizedTransaction = normalizeTransactionForSync(transaction);
        if (isSyncFeatureEnabled('pending_operations_recovery')) withOriginal(normalizedTransaction, transaction, data);
        recordCheckoutDiagnostic('TRANSACTION_CREATED', { items: normalizedTransaction.items, total: normalizedTransaction.total, transactionId: normalizedTransaction.id, displayId: normalizedTransaction.displayId, payments: normalizedTransaction.payments, terminalId: normalizedTransaction.terminalId });

        const deferToFinancialCommit = options.deferDurablePersistence === true
            && isSyncFeatureEnabled('sqlite_outbox_v2');
        if (!deferToFinancialCommit) {
            // Legacy persistence remains unchanged while POS-2A is dark.
            await db.saveDocument('transactions', normalizedTransaction);
            recordCheckoutDiagnostic('LEGACY_PERSIST_OK', { items: normalizedTransaction.items, total: normalizedTransaction.total, transactionId: normalizedTransaction.id, displayId: normalizedTransaction.displayId });
            try {
                await db.saveDocument('transactionHistory', {
                    ...normalizedTransaction,
                    syncStatus: normalizedTransaction.syncStatus || 'PENDING'
                } as any);
            } catch (historyMirrorError) {
                console.warn('⚠️ Transaction history mirror skipped:', historyMirrorError);
            }
        }

        return normalizedTransaction;
    }

    /**
     * Repair sequence counters based on existing transactions
     * This ensures that nextNumber is always higher than any existing seriesNumber
     * Also performs a self-healing deduplication of data
     */
    async repairSequences(): Promise<{ fixed: string[], details: string[] }> {
        // 1. Self-heal: Deduplicate transactions and inventory
        const healingResults = await this.selfHeal();

        // 2. Repair internal sequences
        const internalRepair = await this.repairInternalSequences();

        // 3. Repair fiscal sequences
        const fiscalRepair = await this.repairFiscalSequences();

        return {
            fixed: [...healingResults.fixed, ...internalRepair.fixed, ...fiscalRepair.fixed],
            details: [...healingResults.details, ...internalRepair.details, ...fiscalRepair.details]
        };
    }

    /**
     * Self-healing: Deduplicate transactions and inventory ledger entries
     */
    async selfHeal(): Promise<{ fixed: string[], details: string[] }> {
        const fixed: string[] = [];
        const details: string[] = [];

        // 1. Deduplicate Transactions
        const transactions = await db.get('transactions') as Transaction[] || [];
        const seenDisplayIds = new Set<string>();
        const cleanedTransactions: Transaction[] = [];
        let duplicateTxnsCount = 0;

        for (const txn of transactions) {
            if (!seenDisplayIds.has(txn.displayId)) {
                seenDisplayIds.add(txn.displayId);
                cleanedTransactions.push(txn);
            } else {
                duplicateTxnsCount++;
            }
        }

        if (duplicateTxnsCount > 0) {
            await db.save('transactions', cleanedTransactions);
            fixed.push('transactions');
            details.push(`Deduplicated transactions: removed ${duplicateTxnsCount} duplicates.`);
            console.log(`🧹 Self-Heal: Removed ${duplicateTxnsCount} duplicate transactions.`);
        }

        // 2. Deduplicate Inventory Ledger
        const ledger = await db.get('inventoryLedger') as any[] || [];
        const seenLedgerKeys = new Set<string>();
        const cleanedLedger: any[] = [];
        let duplicateLedgerCount = 0;

        for (const entry of ledger) {
            // Create a composite key for deduplication
            // Only deduplicate if it has a documentRef that looks like a sequence
            if (entry.documentRef && (entry.documentRef.startsWith('TCK') || entry.documentRef.startsWith('NC') || entry.documentRef.startsWith('TR'))) {
                const key = `${entry.documentRef}-${entry.productId}-${entry.qtyIn}-${entry.qtyOut}`;
                if (!seenLedgerKeys.has(key)) {
                    seenLedgerKeys.add(key);
                    cleanedLedger.push(entry);
                } else {
                    duplicateLedgerCount++;
                }
            } else {
                cleanedLedger.push(entry);
            }
        }

        if (duplicateLedgerCount > 0) {
            await db.save('inventoryLedger', cleanedLedger);
            fixed.push('inventoryLedger');
            details.push(`Deduplicated inventory ledger: removed ${duplicateLedgerCount} duplicates.`);
            console.log(`🧹 Self-Heal: Removed ${duplicateLedgerCount} duplicate inventory entries.`);
        }

        return { fixed, details };
    }

    /**
     * Repair internal sequence counters
     */
    private async repairInternalSequences(): Promise<{ fixed: string[], details: string[] }> {
        const transactions = await db.get('transactions') as Transaction[] || [];
        const series = await db.get('internalSequences') as any[] || [];
        const fixed: string[] = [];
        const details: string[] = [];

        for (const seriesConfig of series) {
            const seriesTransactions = transactions.filter(t => t.seriesId === seriesConfig.id);
            if (seriesTransactions.length === 0) continue;

            // Find max seriesNumber used
            const maxUsed = Math.max(...seriesTransactions.map(t => t.seriesNumber || 0));

            if (seriesConfig.nextNumber <= maxUsed) {
                const oldNext = seriesConfig.nextNumber;
                seriesConfig.nextNumber = maxUsed + 1;
                fixed.push(seriesConfig.id);
                details.push(`Internal ${seriesConfig.id}: ${oldNext} -> ${seriesConfig.nextNumber} (Max used: ${maxUsed})`);
            }
        }

        if (fixed.length > 0) {
            await db.save('internalSequences', series);
            console.log('✅ Internal sequence counters repaired:', details);
        }

        return { fixed, details };
    }

    /**
     * Repair fiscal sequence counters (NCF)
     */
    async repairFiscalSequences(): Promise<{ fixed: string[], details: string[] }> {
        const transactions = await db.get('transactions') as Transaction[] || [];
        const fiscalRanges = await db.get('fiscalRanges') as any[] || [];
        const fixed: string[] = [];
        const details: string[] = [];

        for (const range of fiscalRanges) {
            const ncfTransactions = transactions.filter(t => t.ncfType === range.type && t.ncf?.startsWith(range.prefix));
            if (ncfTransactions.length === 0) continue;

            // Extract numbers from NCFs (e.g., B0100000001 -> 1)
            const usedNumbers = ncfTransactions.map(t => {
                const numPart = t.ncf?.substring(range.prefix.length);
                return parseInt(numPart || '0', 10);
            });

            const maxUsed = Math.max(...usedNumbers);

            if (range.currentGlobal < maxUsed) {
                const oldGlobal = range.currentGlobal;
                range.currentGlobal = maxUsed;
                fixed.push(range.type);
                details.push(`Fiscal ${range.type}: ${oldGlobal} -> ${range.currentGlobal} (Max used: ${maxUsed})`);
            }
        }

        if (fixed.length > 0) {
            await db.save('fiscalRanges', fiscalRanges);
            console.log('✅ Fiscal sequence counters repaired:', details);
        }

        return { fixed, details };
    }

    /**
     * Validate sequence integrity
     * Checks for gaps or duplicates in globalSequence
     */
    async validateSequenceIntegrity(): Promise<{
        isValid: boolean;
        gaps: number[];
        duplicates: number[];
    }> {
        const transactions = await db.get('transactions') as Transaction[] || [];

        // Filter transactions with globalSequence
        const sequenced = transactions
            .filter(t => t.globalSequence !== undefined)
            .sort((a, b) => (a.globalSequence || 0) - (b.globalSequence || 0));

        const gaps: number[] = [];
        const duplicates: number[] = [];
        const seen = new Set<number>();

        for (let i = 0; i < sequenced.length; i++) {
            const seq = sequenced[i].globalSequence!;

            // Check for duplicates
            if (seen.has(seq)) {
                duplicates.push(seq);
            }
            seen.add(seq);

            // Check for gaps
            if (i > 0) {
                const prevSeq = sequenced[i - 1].globalSequence!;
                const expectedSeq = prevSeq + 1;
                if (seq !== expectedSeq) {
                    for (let missing = expectedSeq; missing < seq; missing++) {
                        gaps.push(missing);
                    }
                }
            }
        }

        return {
            isValid: gaps.length === 0 && duplicates.length === 0,
            gaps,
            duplicates
        };
    }

    /**
     * Get transactions by document type
     */
    async getTransactionsByType(documentType: DocumentType): Promise<Transaction[]> {
        const transactions = await db.get('transactions') as Transaction[] || [];
        return transactions.filter(t => t.documentType === documentType);
    }

    /**
     * Get transactions by series
     */
    async getTransactionsBySeries(seriesId: string): Promise<Transaction[]> {
        const transactions = await db.get('transactions') as Transaction[] || [];
        return transactions.filter(t => t.seriesId === seriesId);
    }

    /**
     * Create a split transaction (Sales + Returns)
     */
    async createSplitTransaction(
        data: {
            saleTransaction?: Partial<Transaction>,
            refundTransaction?: Partial<Transaction>,
            walletDeposit?: { customerId: string, amount: number },
            walletPayment?: { customerId: string, amount: number }
        },
        options: { deferDurableSalePersistence?: boolean } = {},
    ): Promise<{ sale?: Transaction, refund?: Transaction }> {
        const results: { sale?: Transaction, refund?: Transaction } = {};

        // 1. Process Refund (Credit Note B04) first to "free up" balance or apply to wallet
        if (data.refundTransaction) {
            results.refund = await this.createTransaction(data.refundTransaction);
        }

        // 2. Process Sale (Invoice B01/B02)
        if (data.saleTransaction) {
            // Link to the refund if it exists
            if (results.refund) {
                if (!data.saleTransaction.relatedTransactions) data.saleTransaction.relatedTransactions = [];
                data.saleTransaction.relatedTransactions.push(results.refund.id);
                data.saleTransaction.affectedNCF = results.refund.ncf;
                data.saleTransaction.affectedInvoiceNumber = results.refund.displayId;
            }
            results.sale = await this.createTransaction(data.saleTransaction, {
                deferDurablePersistence: options.deferDurableSalePersistence === true,
            });
        }

        // 3. Update Wallet if applicable
        if (data.walletDeposit) {
            await this.updateWalletBalance(data.walletDeposit.customerId, data.walletDeposit.amount, 'DEPOSIT', results.refund?.displayId);
        }

        if (data.walletPayment) {
            await this.updateWalletBalance(data.walletPayment.customerId, -data.walletPayment.amount, 'PAYMENT', results.sale?.displayId);
        }

        return results;
    }

    /**
     * applyRefundToWallet
     * Dispatched when a Credit Note (NC) has no associated sale in the same session.
     * Automatically adds the refund amount to the customer's wallet balance.
     */
    async applyRefundToWallet(
        customerId: string,
        amount: number,
        refundDisplayId: string
    ): Promise<void> {
        console.log(`💰 [Scenario B] Applying refund ${amount} to wallet for customer ${customerId}`);
        await this.updateWalletBalance(customerId, amount, 'DEPOSIT', refundDisplayId);
    }

    /**
     * Atomic Wallet Balance Update
     */
    async updateWalletBalance(
        customerId: string,
        amount: number,
        type: 'DEPOSIT' | 'PAYMENT' | 'REFUND',
        referenceId?: string
    ): Promise<void> {
        // In a real SQLite environment, this would be wrapped in a transaction
        // Since we are using an adapter, we rely on its internal handling or the server's lock

        const wallets = await db.get('wallets' as any) as any[] || [];
        let wallet = wallets.find(w => w.customerId === customerId);
        const now = new Date().toISOString();

        if (!wallet) {
            // Create wallet if not exists
            wallet = {
                id: `WLT-${customerId}`,
                customerId,
                balance: 0,
                currency: 'DOP',
                status: 'ACTIVE',
                lastActivity: now,
                updatedAt: now,
                transactions: []
            };
            wallets.push(wallet);
        }

        if ((type === 'DEPOSIT' || type === 'REFUND') && wallet.status !== 'ACTIVE') {
            wallet.status = 'ACTIVE';
        }

        if (wallet.status !== 'ACTIVE') {
            throw new Error(`Wallet for customer ${customerId} is not active.`);
        }

        const newBalance = toNumber(wallet.balance) + amount;
        if (newBalance < -0.01) { // Allow tiny precision diff
            throw new Error('Insufficient wallet balance');
        }

        wallet.balance = parseFloat(newBalance.toFixed(2));
        wallet.lastActivity = now;
        wallet.updatedAt = now;

        await db.save('wallets' as any, wallets);

        // Record wallet transaction
        const walletTxns = await db.get('wallet_transactions' as any) as any[] || [];
        const terminalId =
            typeof window !== 'undefined' ? localStorage.getItem('CLIC_POS_TERMINAL_ID') || undefined : undefined;
        walletTxns.push({
            id: createTechnicalId('WLT-TXN'),
            walletId: wallet.id,
            type,
            amount,
            referenceId,
            timestamp: now,
            createdAt: now,
            terminalId,
            operationalChannel: 'WALLET',
            syncStatus: 'PENDING' as const
        });
        await db.save('wallet_transactions' as any, walletTxns);

        const customers = await db.get('customers') as Customer[] || [];
        const customer = customers.find(c => c.id === customerId);
        if (customer) {
            const updatedCustomer: Customer = {
                ...customer,
                wallet: {
                    ...(customer.wallet || {}),
                    ...wallet,
                    id: wallet.id,
                    customerId,
                    balance: wallet.balance,
                    currency: wallet.currency || customer.wallet?.currency || 'DOP',
                    status: wallet.status || 'ACTIVE',
                    lastActivity: wallet.lastActivity || now,
                    transactions: customer.wallet?.transactions || []
                },
                updatedAt: now
            };

            await db.saveDocument('customers', updatedCustomer);
        }
    }

    /**
     * Get transaction by display ID
     */
    async getTransactionByDisplayId(displayId: string): Promise<Transaction | null> {
        const transactions = await db.get('transactions') as Transaction[] || [];
        return transactions.find(t => t.displayId === displayId) || null;
    }
}

export const transactionService = new TransactionService();
