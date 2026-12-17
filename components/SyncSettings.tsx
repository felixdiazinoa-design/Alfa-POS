import PendingOperationsRecoveryPanel from './PendingOperationsRecoveryPanel';
import React, { useState, useEffect } from 'react';
import { RefreshCw, CheckCircle2, AlertCircle, Clock, UploadCloud, DownloadCloud, Database, Server, ArrowRight, ArrowLeft, MoreVertical, Activity, ShieldCheck, X, Wifi, WifiOff, Globe, Monitor, Laptop, Search, RotateCcw, Code, Copy, Check } from 'lucide-react';
import { durableOutboxRepository } from '../services/sync/DurableOutboxRepository';
import { syncManager } from '../services/sync/SyncManager';
import { permissionService } from '../services/sync/PermissionService';
import { backgroundSyncManager } from '../services/sync/BackgroundSyncManager';
import { BusinessConfig, RoleDefinition, User } from '../types';
import SyncProgressModal from './SyncProgressModal';
import { db } from '../utils/db';
import { dbAdapter } from '../services/db';
import { loadSyncProfile, resolveSyncTarget, SyncProfile, ResolvedSyncTarget } from '../services/sync/SyncProfile';
import { posCloudStagingService } from '../services/sync/PosCloudStagingService';
import { resetDeviceIdentityBySupport } from '../utils/deviceRevocation';
import { getConfigPushV2Diagnostics, triggerErpSyncOutbox } from '../utils/erpSyncLifecycle';
import { syncTriggerCoordinator } from '../services/sync/SyncTriggerCoordinator';
import { CATALOG_CONFLICT_PERMISSIONS, catalogEditQueue, hasCatalogConflictPermission, resolveCatalogConflict, shouldShowCatalogEditInSyncMonitor } from '../services/sync/catalogEdits';

const catalogFieldLabels: Record<string, string> = {
    tax_ids: 'Impuestos',
    measurement_unit: 'Unidad de inventario',
    purchase_unit: 'Unidad de compra',
    department_id: 'Departamento',
    section_id: 'Sección',
    family_id: 'Familia',
    subfamily_id: 'Subfamilia',
    brand_id: 'Marca',
    pos_category_id: 'Categoría POS',
    precio_venta: 'Precio',
};

export const resolveSyncDocumentDisplayId = (collection: string, document: any): string => {
    if (collection === 'catalogEdits') {
        const label = String(document?.label || '').trim();
        const field = catalogFieldLabels[String(document?.mutation?.field || '')]
            || String(document?.mutation?.field || '').trim();
        if (label && field) return `${label} · ${field}`;
        if (label) return label;
    }
    return document?.sequenceNumber
        || document?.displayId
        || document?.code
        || document?.documentRef
        || document?.reference
        || document?.id;
};

interface SyncSettingsProps {
    config: BusinessConfig;
    currentUser: User | null;
    roles: RoleDefinition[];
    onClose: () => void;
}

const SyncSettings: React.FC<SyncSettingsProps> = ({ config, currentUser, roles, onClose }) => {
    const [status, setStatus] = useState<any[]>([]);
    const [isSyncing, setIsSyncing] = useState(false);
    const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null);
    const [isMaster, setIsMaster] = useState(
        () => permissionService.isMasterTerminal() || loadSyncProfile().posRuntime === 'MASTER'
    );
    const [connectionStatus, setConnectionStatus] = useState<any>(null);
    const [masterUrl, setMasterUrl] = useState('');
    const [isTestingConnection, setIsTestingConnection] = useState(false);
    const [connectedTerminals, setConnectedTerminals] = useState<any[]>([]);
    const [activeTab, setActiveTab] = useState<'MONITOR' | 'CONNECTION' | 'TERMINALS' | 'HELP'>('MONITOR');
    const [searchTerm, setSearchTerm] = useState('');
    const [statusFilter, setStatusFilter] = useState<'ALL' | 'SYNCED' | 'PENDING' | 'ERROR'>('ALL');
    const [showMoreMenu, setShowMoreMenu] = useState(false);
    const [isReconciling, setIsReconciling] = useState(false);
    const [reconcileNotice, setReconcileNotice] = useState<string | null>(null);
    const [auditStatusCounts, setAuditStatusCounts] = useState({ synced: 0, pending: 0 });
    const [terminalFilter, setTerminalFilter] = useState('ALL');
    const [auditData, setAuditData] = useState<any[]>([]);
    const [auditLoadError, setAuditLoadError] = useState<string | null>(null);
    const [isLoadingAudit, setIsLoadingAudit] = useState(true);
    const [selectedJson, setSelectedJson] = useState<any>(null);
    const [isRefreshingAudit, setIsRefreshingAudit] = useState(false);
    const [erpForwardStatus, setErpForwardStatus] = useState<any>(null);
    const [isRetryingErpForward, setIsRetryingErpForward] = useState(false);
    const [jsonCopyStatus, setJsonCopyStatus] = useState<'COPIED' | 'ERROR' | null>(null);
    const retryInFlight = React.useRef(false);
    const auditLoadInFlight = React.useRef(false);
    const [retryingDocumentKey, setRetryingDocumentKey] = useState<string | null>(null);
    const [retryFeedback, setRetryFeedback] = useState<{ key: string; type: 'success' | 'error' | 'pending'; message: string } | null>(null);
    const [currentPage, setCurrentPage] = useState(1);
    const [rowsPerPage, setRowsPerPage] = useState(10);
    const [syncProfile, setSyncProfile] = useState<SyncProfile>(() => loadSyncProfile());
    const [syncTarget, setSyncTarget] = useState<ResolvedSyncTarget>(() => resolveSyncTarget());
    const [diagnosticCounts, setDiagnosticCounts] = useState<Record<string, number>>({});
    const [isSendingSnapshot, setIsSendingSnapshot] = useState(false);
    const [configPushDiagnostics, setConfigPushDiagnostics] = useState<{
        baseCurrency: string;
        enabledCurrencies: string[];
        versionHash: string | null;
        configVersion: number;
        appliedAt: string | null;
    } | null>(null);
    const [isRetryingConfigPush, setIsRetryingConfigPush] = useState(false);
    const [configPushRetryResult, setConfigPushRetryResult] = useState<{
        type: 'success' | 'error';
        message: string;
    } | null>(null);

    const nativePagination = typeof dbAdapter.getSyncMonitorPage === 'function';
    const [auditTotals, setAuditTotals] = useState({ total: 0, blocked: 0 });
    const auditReloadRequested = React.useRef(false);
    const activeAuditQuery = React.useRef<string | null>(null);
    const loadAuditRef = React.useRef<() => Promise<void>>(async () => {});
    const auditQueryKey = JSON.stringify([currentPage, rowsPerPage, searchTerm, statusFilter, terminalFilter]);
    const latestAuditQuery = React.useRef(auditQueryKey);
    latestAuditQuery.current = auditQueryKey;
    const localBlockedCount = nativePagination ? auditTotals.blocked : auditData.filter((item) => item.status === 'ERROR').length;
    const localSyncedCount = nativePagination ? auditStatusCounts.synced : auditData.filter((item) => item.status === 'SYNCED').length;
    const localPendingCount = nativePagination ? auditStatusCounts.pending : auditData.filter((item) => item.status === 'PENDING').length;
    const canViewCatalogConflicts = hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.view);
    const canRetryCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.retry);
    const canDiscardCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.discard);
    const canAcceptErpCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.acceptErp);
    const canForceCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.force);

    const resolveDocumentStatus = (raw: any): 'SYNCED' | 'PENDING' | 'ERROR' => {
        const status = String(raw?.syncStatus || raw?.cloudSyncStatus || '').toUpperCase();
        if (['COMPLETED', 'SYNCED', 'SYNCED_CLOUD', 'SYNCED_ACTIVE', 'SYNCED_MASTER', 'APPLIED_ERP'].includes(status)) return 'SYNCED';
        if (['ERROR', 'BLOCKED_FUNCTIONAL', 'FAILED_FINAL'].includes(status)) return 'ERROR';
        return 'PENDING';
    };

    const resolveDocumentError = (raw: any): string | undefined =>
        raw?.syncError || raw?.cloudSyncError || raw?.fiscalSyncError || undefined;

    const normalizeDocumentRef = (value: any): string => String(value || '').trim().toLowerCase();

    const collectDocumentRefs = (raw: any): string[] => [
        raw?.id,
        raw?.displayId,
        raw?.documentRef,
        raw?.reference,
        raw?.source_transaction_id,
        raw?.source_display_id,
        raw?.transactionId,
        raw?.saleId,
        raw?.ncf,
        raw?.electronicNcf
    ]
        .map(normalizeDocumentRef)
        .filter(Boolean);

    const isSaleInventoryMovement = (movement: any): boolean => {
        const concept = normalizeDocumentRef(movement?.concept || movement?.concepto || movement?.type);
        return concept === 'venta' || concept === 'sale';
    };

    const resolveRetryId = (item: any): string | undefined =>
        item?.raw?.source_transaction_id ||
        item?.raw?.id ||
        item?.raw?.displayId ||
        item?.id;

    const aggregateDocumentStatus = (items: any[]): 'SYNCED' | 'PENDING' | 'ERROR' => {
        const statuses = items.map(resolveDocumentStatus);
        if (statuses.includes('ERROR')) return 'ERROR';
        if (statuses.includes('PENDING')) return 'PENDING';
        return 'SYNCED';
    };

    const resolveTerminalDisplayName = (terminalId: any): string => {
        const rawId = String(terminalId || '').trim();
        if (!rawId || rawId === '-') return '-';
        const normalized = normalizeDocumentRef(rawId);
        const terminal = (config.terminals || []).find((candidate: any) => {
            const terminalConfig: any = candidate?.config || {};
            const refs = [
                candidate?.id,
                terminalConfig?.terminalName,
                terminalConfig?.terminalCode,
                terminalConfig?.stationNumber,
                terminalConfig?.erpTerminalId,
                terminalConfig?.erpBinding?.terminalId,
                terminalConfig?.erpBinding?.terminalName,
                terminalConfig?.erpBinding?.terminalCode,
            ].map(normalizeDocumentRef).filter(Boolean);
            return refs.includes(normalized);
        });
        const terminalConfig: any = terminal?.config || {};
        return String(
            terminalConfig?.terminalName ||
            terminalConfig?.erpBinding?.terminalName ||
            terminalConfig?.terminalCode ||
            terminalConfig?.stationNumber ||
            rawId
        ).trim();
    };

    const loadAuditData = async () => {
        if (activeTab !== 'MONITOR') return;
        if (auditLoadInFlight.current) {
            if (activeAuditQuery.current !== auditQueryKey) auditReloadRequested.current = true;
            return;
        }
        auditLoadInFlight.current = true;
        activeAuditQuery.current = auditQueryKey;
        setIsLoadingAudit(true);
        setAuditLoadError(null);
        try {
            // Load Audit Data for Data Monitor
            if (activeTab === 'MONITOR') {
                const page = nativePagination ? await dbAdapter.getSyncMonitorPage!({
                    page: currentPage, pageSize: rowsPerPage, search: searchTerm, status: statusFilter, terminal: terminalFilter,
                }) : null;
                if (auditQueryKey !== latestAuditQuery.current) return;
                if (page) {
                    setAuditTotals({ total: page.total, blocked: page.blocked });
                    if (typeof setAuditStatusCounts === 'function') {
                        setAuditStatusCounts({
                            synced: Number(page.synced ?? 0),
                            pending: Number(page.pending ?? 0),
                        });
                    }
                    const lastPage = Math.max(1, Math.ceil(page.total / rowsPerPage));
                    if (currentPage > lastPage) { setCurrentPage(lastPage); return; }
                }
                const readCollection = (name: string) => page ? Promise.resolve(page.collections[name] || []) : db.get(name as any);
                const [
                    txns,
                    reservations,
                    movements,
                    zReports,
                    cashMovements,
                    customerMutations,
                    posUserMutations,
                    catalogEdits,
                    walletTransactions,
                    loyaltyEvents,
                ] = await Promise.all([
                    readCollection('transactions'),
                    readCollection('reservations'),
                    readCollection('inventoryLedger'),
                    readCollection('zReports'),
                    readCollection('cashMovements'),
                    readCollection('customerMutations'),
                    readCollection('posUserMutations'),
                    readCollection('catalogEdits'),
                    readCollection('wallet_transactions'),
                    readCollection('loyalty_events'),
                ]);

                const transactionRefs = new Set<string>();
                (txns as any[] || []).forEach((t) => {
                    collectDocumentRefs(t).forEach((normalized) => transactionRefs.add(normalized));
                });

                const formattedTxns = (txns as any[] || []).map(t => ({
                    key: `transactions:${t.id}`,
                    collection: 'transactions',
                    id: t.displayId || t.id,
                    terminalId: t.terminalId || '-',
                    terminalLabel: resolveTerminalDisplayName(t.terminalId || t.source_terminal_id || '-'),
                    type: 'VENTA',
                    date: t.date || t.createdAt,
                    status: resolveDocumentStatus(t),
                    error: resolveDocumentError(t),
                    raw: t
                }));

                const formattedRes = (reservations as any[] || []).map(r => ({
                    key: `reservations:${r.id}`,
                    collection: 'reservations',
                    id: r.code || r.id,
                    terminalId: r.terminalId || '-',
                    terminalLabel: resolveTerminalDisplayName(r.terminalId || r.source_terminal_id || '-'),
                    type: 'RESERVA',
                    date: r.createdAt,
                    status: resolveDocumentStatus(r),
                    error: resolveDocumentError(r),
                    raw: r
                }));

                const inventoryGroups = new Map<string, any[]>();
                (movements as any[] || []).forEach((m) => {
                    const movementRefs = collectDocumentRefs(m);
                    const matchesKnownTransaction = movementRefs.some((movementRef) => {
                        if (transactionRefs.has(movementRef)) return true;
                        return Array.from(transactionRefs).some((transactionRef) =>
                            movementRef.length > transactionRef.length &&
                            (movementRef.startsWith(`${transactionRef}:`) ||
                                movementRef.startsWith(`${transactionRef}-`) ||
                                movementRef.startsWith(`${transactionRef}_`))
                        );
                    });

                    if (matchesKnownTransaction || isSaleInventoryMovement(m)) {
                        return;
                    }

                    const displayRef = m.documentRef || m.reference || m.source_display_id || m.id;
                    const normalizedGroupRef = normalizeDocumentRef(displayRef || m.id);
                    const normalizedTerminalId = normalizeDocumentRef(m.terminalId || '-');
                    const groupKey = `${normalizedGroupRef || normalizeDocumentRef(m.id)}::${normalizedTerminalId || '-'}`;
                    const group = inventoryGroups.get(groupKey) || [];
                    group.push(m);
                    inventoryGroups.set(groupKey, group);
                });

                const formattedMovs = Array.from(inventoryGroups.entries()).map(([groupKey, group]) => {
                    const first = group[0] || {};
                    const latest = group.reduce((current, movement) => {
                        const currentTime = new Date(current.createdAt || current.timestamp || 0).getTime();
                        const movementTime = new Date(movement.createdAt || movement.timestamp || 0).getTime();
                        return movementTime > currentTime ? movement : current;
                    }, first);
                    const id = first.documentRef || first.reference || first.source_display_id || first.id || groupKey;
                    return {
                        key: `inventoryLedger:${groupKey}`,
                        collection: 'inventoryLedger',
                        id,
                        terminalId: first.terminalId || '-',
                        terminalLabel: resolveTerminalDisplayName(first.terminalId || first.source_terminal_id || '-'),
                        type: 'INVENTARIO',
                        date: latest.createdAt || latest.timestamp || first.createdAt || first.timestamp,
                        status: aggregateDocumentStatus(group),
                        error: group.map(resolveDocumentError).find(Boolean),
                        movementCount: group.length,
                        raw: {
                            ...first,
                            id: first.id || groupKey,
                            documentRef: id,
                            movementCount: group.length,
                            movements: group
                        }
                    };
                });

                const formattedZs = (zReports as any[] || []).map(z => ({
                    key: `zReports:${z.id}`,
                    collection: 'zReports',
                    id: z.sequenceNumber || z.id,
                    terminalId: z.terminalId || '-',
                    terminalLabel: resolveTerminalDisplayName(z.terminalId || z.source_terminal_id || '-'),
                    type: 'CIERRE_Z',
                    date: z.closedAt,
                    status: resolveDocumentStatus(z),
                    error: resolveDocumentError(z),
                    raw: z
                }));

                const formatOperationalDocuments = (
                    collection: string,
                    type: string,
                    documents: any,
                ) => (Array.isArray(documents) ? documents : []).map((document: any) => ({
                    key: `${collection}:${document.id}`,
                    collection,
                    id: resolveSyncDocumentDisplayId(collection, document),
                    terminalId: document.terminalId || document.source_terminal_id || '-',
                    terminalLabel: resolveTerminalDisplayName(document.terminalId || document.source_terminal_id || '-'),
                    type,
                    date: document.syncBlockedAt
                        || document.updatedAt
                        || document.createdAt
                        || document.timestamp
                        || document.date
                        || '1970-01-01T00:00:00.000Z',
                    status: resolveDocumentStatus(document),
                    error: resolveDocumentError(document),
                    raw: document,
                }));

                const formattedOperational = [
                    ...formatOperationalDocuments('cashMovements', 'EFECTIVO', cashMovements),
                    ...formatOperationalDocuments('customerMutations', 'CLIENTE', customerMutations),
                    ...formatOperationalDocuments('posUserMutations', 'USUARIO', posUserMutations),
                    ...formatOperationalDocuments('catalogEdits', 'CATÁLOGO', (catalogEdits as any[] || []).filter(edit =>
                        shouldShowCatalogEditInSyncMonitor(edit, canViewCatalogConflicts)
                    )),
                    ...formatOperationalDocuments('wallet_transactions', 'WALLET', walletTransactions),
                    ...formatOperationalDocuments('loyalty_events', 'LEALTAD', loyaltyEvents),
                ];

                const combined = [...formattedTxns, ...formattedRes, ...formattedMovs, ...formattedZs, ...formattedOperational]
                    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

                setAuditData(combined);
            }
        } catch (error) {
            console.error('Error loading local sync documents:', error);
            setAuditLoadError('No se pudieron cargar los documentos locales. Pulsa Refrescar lista para reintentar.');
        } finally {
            auditLoadInFlight.current = false;
            activeAuditQuery.current = null;
            setIsLoadingAudit(false);
            if (auditReloadRequested.current) {
                auditReloadRequested.current = false;
                void loadAuditRef.current();
            }
        }
    };

    loadAuditRef.current = loadAuditData;

    const loadStatus = async () => {
        // Local documents must remain available when remote diagnostics fail or stall.
        await loadAuditData();
        try {
            const statuses = await syncManager.getSyncStatus();
            setStatus(statuses);
            const profile = loadSyncProfile();
            const target = resolveSyncTarget(profile);
            setSyncProfile(profile);
            setSyncTarget(target);
            const persistedValue = await db.get('config');
            const persistedConfig = persistedValue && !Array.isArray(persistedValue)
                ? persistedValue as unknown as BusinessConfig
                : null;
            const effectiveConfig = persistedConfig || config;
            const enabledCurrencies = (effectiveConfig.currencies || [])
                .filter((currency) => currency.isEnabled)
                .map((currency) => currency.code);
            const baseCurrency = (effectiveConfig.currencies || [])
                .find((currency) => currency.isBase)?.code
                || enabledCurrencies[0]
                || 'DOP';
            const configPushState = getConfigPushV2Diagnostics();
            setConfigPushDiagnostics({
                baseCurrency,
                enabledCurrencies,
                versionHash: configPushState.versionHash,
                configVersion: Number(configPushState.domainVersions.config || 0),
                appliedAt: configPushState.appliedAt,
            });

            // Get connection status
            const connStatus = syncManager.getSyncConnectionStatus();
            setConnectionStatus(connStatus);
            const effectiveIsMaster = permissionService.isMasterTerminal()
                || profile.posRuntime === 'MASTER'
                || String(connStatus?.mode || '').toUpperCase() === 'MASTER';
            setIsMaster(effectiveIsMaster);

            // Load connected terminals if Master
            let opStatus: any = null;
            if (effectiveIsMaster) {
                const terminals = await syncManager.getConnectedTerminals();
                opStatus = await syncManager.getOperationalStatus();
                setErpForwardStatus(opStatus?.erpForward || null);

                const allTerminalIds = new Set([
                    ...terminals.map(t => t.terminalId),
                    ...(opStatus?.terminals?.map((t: any) => t.terminalId) || [])
                ]);
                const [
                    products,
                    customers,
                    suppliers,
                    users,
                    warehouses,
                    paymentMethods,
                    internalSequences,
                    productStocks
                ] = await Promise.all([
                    db.get('products'),
                    db.get('customers'),
                    db.get('suppliers'),
                    db.get('users'),
                    db.get('warehouses'),
                    db.get('paymentMethods'),
                    db.get('internalSequences'),
                    db.get('productStocks')
                ]);
                setDiagnosticCounts({
                    products: Array.isArray(products) ? products.length : 0,
                    customers: Array.isArray(customers) ? customers.length : 0,
                    suppliers: Array.isArray(suppliers) ? suppliers.length : 0,
                    users: Array.isArray(users) ? users.length : 0,
                    warehouses: Array.isArray(warehouses) ? warehouses.length : 0,
                    paymentMethods: Array.isArray(paymentMethods) ? paymentMethods.length : 0,
                    internalSequences: Array.isArray(internalSequences) ? internalSequences.length : 0,
                    productStocks: Array.isArray(productStocks) ? productStocks.length : 0,
                });

                const mergedTerminals = Array.from(allTerminalIds)
                    .filter(tid => /^t\d+$/i.test(tid)) // Only show "real" terminals (t1, t2, t3...)
                    .map(tid => {
                        const connectedInfo = terminals.find(t => t.terminalId === tid);
                        const opInfo = opStatus?.terminals?.find((t: any) => t.terminalId === tid);
                        const isLocal = tid === permissionService.getTerminalId();

                        return {
                            terminalId: tid,
                            ip: isLocal ? 'Localhost' : (connectedInfo?.ip || '-'),
                            lastSeen: isLocal ? new Date().toISOString() : (connectedInfo?.lastSeen || null),
                            ...(connectedInfo || {}),
                            ...(opInfo || {}),
                            status: isLocal ? 'MASTER' : (connectedInfo?.status || 'OFFLINE')
                        };
                    });

                setConnectedTerminals(mergedTerminals);
            } else {
                setErpForwardStatus(null);
            }

        } catch (error) {
            console.error('Error loading sync status:', error);
        }
    };

    const initialLoadDone = React.useRef(false);

    // Initial load
    useEffect(() => {
        if (initialLoadDone.current) return;

        const connStatus = syncManager.getSyncConnectionStatus();
        if (!permissionService.isMasterTerminal() && connStatus.masterUrl) {
            setMasterUrl(connStatus.masterUrl);
        }
        loadStatus();
        initialLoadDone.current = true;
    }, []);

    // Memoized Filtered Content
    const filteredAuditData = React.useMemo(() => {
        if (nativePagination) return auditData;
        return auditData.filter(item => {
            const itemId = String(item.id || '').toLowerCase();
            const matchesSearch = itemId.includes(searchTerm.toLowerCase()) ||
                (item.raw?.ncf || '').toLowerCase().includes(searchTerm.toLowerCase());
            const matchesStatus = statusFilter === 'ALL' || item.status === statusFilter;
            const matchesTerminal = terminalFilter === 'ALL' || item.terminalId === terminalFilter;
            return matchesSearch && matchesStatus && matchesTerminal;
        });
    }, [auditData, searchTerm, statusFilter, terminalFilter]);

    // Reset pagination when filters change
    useEffect(() => {
        setCurrentPage(1);
    }, [searchTerm, statusFilter, terminalFilter, rowsPerPage]);

    const selectedJsonText = React.useMemo(() => {
        if (!selectedJson) return '';
        return JSON.stringify(selectedJson, null, 2);
    }, [selectedJson]);

    useEffect(() => {
        setJsonCopyStatus(null);
    }, [selectedJson]);

    const copyTextToClipboard = async (text: string): Promise<boolean> => {
        if (!text) return false;

        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch {
            // Fallback below handles Android WebView cases without Clipboard API permission.
        }

        try {
            const textarea = document.createElement('textarea');
            textarea.value = text;
            textarea.setAttribute('readonly', 'true');
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            textarea.style.left = '-9999px';
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();
            const copied = document.execCommand('copy');
            document.body.removeChild(textarea);
            return copied;
        } catch {
            return false;
        }
    };

    const handleCopySelectedJson = async () => {
        const copied = await copyTextToClipboard(selectedJsonText);
        setJsonCopyStatus(copied ? 'COPIED' : 'ERROR');
    };

    const resolveRetryResult = async (item: any): Promise<{ status: 'SYNCED' | 'PENDING' | 'ERROR'; error?: string }> => {
        if (!item?.collection) return { status: 'PENDING' };

        if (item.collection === 'inventoryLedger' && Array.isArray(item.raw?.movements)) {
            const movementIds = new Set(item.raw.movements.map((movement: any) => movement.id).filter(Boolean));
            const movements = (await Promise.all(Array.from(movementIds).map(id => db.getDocument('inventoryLedger', String(id))))).filter(Boolean);
            return {
                status: aggregateDocumentStatus(movements),
                error: movements.map(resolveDocumentError).find(Boolean)
            };
        }

        const document = await db.getDocument(item.collection as any, item.raw?.id);
        if (!document) return { status: 'PENDING' };

        return {
            status: resolveDocumentStatus(document),
            error: resolveDocumentError(document)
        };
    };

    // Pagination Logic
    const auditTotal = nativePagination ? auditTotals.total : filteredAuditData.length;
    const totalPages = Math.ceil(auditTotal / rowsPerPage);
    const paginatedData = nativePagination ? filteredAuditData : filteredAuditData.slice(
        (currentPage - 1) * rowsPerPage,
        currentPage * rowsPerPage
    );

    const startIndex = (currentPage - 1) * rowsPerPage;
    const endIndex = Math.min(startIndex + rowsPerPage, auditTotal);

    // Periodic polling
    useEffect(() => {
        const interval = setInterval(() => {
            if (!retryInFlight.current) void loadAuditData();
        }, 30000);
        return () => clearInterval(interval);
    }, [activeTab, currentPage, rowsPerPage, searchTerm, statusFilter, terminalFilter]);

    const firstAuditQuery = React.useRef(true);
    useEffect(() => {
        if (firstAuditQuery.current) { firstAuditQuery.current = false; return; }
        if (!nativePagination || activeTab !== 'MONITOR') return;
        const timer = window.setTimeout(() => void loadAuditRef.current(), 200);
        return () => window.clearTimeout(timer);
    }, [activeTab, currentPage, rowsPerPage, searchTerm, statusFilter, terminalFilter]);



    const handleSync = async () => {
        setIsSyncing(true);
        try {
            await syncTriggerCoordinator.request({ reason: 'MANUAL' });
            if (syncManager.isUsingConfigPushV2Primary()) {
                await syncManager.syncTerminalManifestInBackground(undefined, { reason: 'manual_sync' });
            } else {
                // Legacy/POS master modes preserve their existing catalog flow.
                await syncManager.syncAllCatalogs();
            }

            if (isMaster) {
                alert('✅ Sincronización completa. Catálogos enviados y datos operativos recibidos.');
            } else {
                alert('✅ Sincronización exitosa. Todos los catálogos han sido actualizados desde el Master.');
            }
            setLastSyncTime(new Date());
            await loadStatus();
        } catch (error) {
            console.error('Sync error:', error);
            alert('❌ Error durante la sincronización: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        } finally {
            setIsSyncing(false);
        }
    };

    const handleRetryConfigPush = async () => {
        setIsRetryingConfigPush(true);
        setConfigPushRetryResult(null);
        try {
            const result = await triggerErpSyncOutbox('manual_sync');
            await loadStatus();
            if (!result) {
                throw new Error('La terminal no tiene una identidad ERP activa para consultar configuración.');
            }
            if (result.failed > 0) {
                throw new Error(`${result.failed} evento(s) de configuración terminaron con error.`);
            }
            setConfigPushRetryResult({
                type: 'success',
                message: result.applied > 0
                    ? `Configuración aplicada correctamente (${result.applied} evento(s)).`
                    : 'Sin cambios pendientes. La configuración local ya está actualizada.',
            });
        } catch (error) {
            setConfigPushRetryResult({
                type: 'error',
                message: error instanceof Error ? error.message : 'No se pudo sincronizar la configuración.',
            });
        } finally {
            setIsRetryingConfigPush(false);
        }
    };

    const handleRetryDocument = async (item: any) => {
        if (retryInFlight.current) return;
        retryInFlight.current = true;
        const feedbackKey = item?.key || `${item?.collection || 'document'}:${item?.id || item?.raw?.id || Date.now()}`;
        try {
            if (!item?.collection || !item?.raw?.id) return;
            setRetryingDocumentKey(feedbackKey);
            setRetryFeedback({ key: feedbackKey, type: 'pending', message: 'Reintentando envio...' });

            if (item.collection === 'catalogEdits') {
                if (!canRetryCatalogConflicts) throw new Error('Tu rol no permite reintentar cambios de catálogo.');
                await db.saveDocument('catalogEdits', {
                    ...item.raw, status: 'PENDING', syncStatus: 'PENDING', syncError: undefined,
                    nextAttemptAt: 0, message: 'Reintento solicitado por un usuario autorizado.',
                });
                await catalogEditQueue.process();
            } else if (item.collection === 'zReports') {
                await backgroundSyncManager.retryZReport(item.raw.id);
            } else {
                if (item.collection === 'inventoryLedger' && Array.isArray(item.raw.movements)) {
                    await Promise.all(item.raw.movements.map((movement: any) =>
                        db.saveDocument('inventoryLedger' as any, {
                            ...movement,
                            syncStatus: 'PENDING',
                            syncError: undefined,
                            cloudSyncStatus: undefined,
                            cloudSyncError: undefined,
                            erpSyncStatus: undefined,
                            erpSyncResponse: undefined,
                            erpSyncedAt: undefined,
                            syncRetryAfter: undefined,
                            syncStartedAt: undefined,
                            syncBlockedReason: undefined,
                            syncBlockedAt: undefined
                        })
                    ));
                } else {
                    await db.saveDocument(item.collection as any, {
                        ...item.raw,
                        syncStatus: 'PENDING',
                        syncError: undefined,
                        cloudSyncStatus: undefined,
                        cloudSyncError: undefined,
                        syncResponse: undefined,
                        syncedAt: undefined,
                        erpSyncStatus: undefined,
                        erpSyncResponse: undefined,
                        erpSyncedAt: undefined,
                        syncRetryAfter: undefined,
                        syncStartedAt: undefined,
                        syncBlockedReason: undefined,
                        syncBlockedAt: undefined,
                        _forceSyncReplay: item.collection === 'transactions' ? true : item.raw?._forceSyncReplay
                    });
                }

                await backgroundSyncManager.triggerSyncAndWait();

                if (
                    item.collection === 'transactions' &&
                    permissionService.isMasterTerminal() &&
                    !syncManager.isUsingErpOperationalTarget()
                ) {
                    try {
                        await syncManager.retryErpForwardQueue([resolveRetryId(item)].filter(Boolean) as string[]);
                    } catch (error) {
                        console.warn('ERP forward queue retry failed after local requeue:', error);
                    }
                }

            }
            await loadAuditData();

            const result = await resolveRetryResult(item);
            if (result.status === 'SYNCED') {
                setRetryFeedback({ key: feedbackKey, type: 'success', message: 'Documento enviado correctamente.' });
            } else if (result.status === 'ERROR') {
                const message = result.error || 'El reintento termino con error.';
                setRetryFeedback({ key: feedbackKey, type: 'error', message });

            } else {
                setRetryFeedback({ key: feedbackKey, type: 'pending', message: 'Reintento solicitado. El documento sigue pendiente.' });

            }
        } catch (error) {
            console.error('Error retrying document sync:', error);
            setRetryFeedback({
                key: feedbackKey,
                type: 'error',
                message: error instanceof Error ? error.message : 'Error desconocido'
            });
            await loadAuditData();
        } finally {
            retryInFlight.current = false;
            setRetryingDocumentKey(null);
        }
    };

    const handleCatalogConflictAction = async (item: any, action: 'RETRY' | 'DISCARD' | 'ACCEPT_ERP' | 'FORCE') => {
        const permissions = {
            RETRY: canRetryCatalogConflicts,
            DISCARD: canDiscardCatalogConflicts,
            ACCEPT_ERP: canAcceptErpCatalogConflicts,
            FORCE: canForceCatalogConflicts,
        };
        if (!permissions[action] || !currentUser?.id) {
            setRetryFeedback({ key: item.key, type: 'error', message: 'Tu rol no permite ejecutar esta acción.' });
            return;
        }
        const warning = action === 'FORCE'
            ? 'Se intentará reemplazar el valor actual del ERP con el valor local. ¿Continuar?'
            : action === 'ACCEPT_ERP'
                ? 'Se abandonará el cambio local y se descargará el valor vigente del ERP. ¿Continuar?'
                : action === 'DISCARD'
                    ? 'Se descartará este cambio local pendiente. ¿Continuar?'
                    : null;
        if (warning && !window.confirm(warning)) return;
        setRetryingDocumentKey(item.key);
        setRetryFeedback({ key: item.key, type: 'pending', message: 'Resolviendo conflicto...' });
        try {
            await resolveCatalogConflict(item.raw, action, currentUser.id);
            if (action === 'ACCEPT_ERP') await triggerErpSyncOutbox('manual_sync');
            await loadAuditData();
            setRetryFeedback({ key: item.key, type: 'success', message: action === 'ACCEPT_ERP'
                ? 'Valor del ERP aceptado y actualización solicitada.'
                : action === 'DISCARD' ? 'Cambio local descartado.' : 'Nuevo intento guardado en la cola durable.' });
        } catch (error) {
            setRetryFeedback({ key: item.key, type: 'error', message: error instanceof Error ? error.message : 'No se pudo resolver el conflicto.' });
            await loadAuditData();
        } finally {
            setRetryingDocumentKey(null);
        }
    };

    const handleRefreshAudit = async () => {
        setIsRefreshingAudit(true);
        try {
            await loadAuditData();
        } finally {
            setIsRefreshingAudit(false);
        }
    };

    const handleRetryErpForward = async () => {
        setIsRetryingErpForward(true);
        try {
            if (syncManager.isUsingErpOperationalTarget()) {
                const requeued = await backgroundSyncManager.requeueBlockedOperationalDocuments();
                await backgroundSyncManager.triggerSyncAndWait();
                await loadStatus();
                alert(`✅ Reintento ejecutado. Documentos reencolados: ${requeued}. Revisa el monitor para confirmar si quedaron pendientes o con error.`);
                return;
            }

            const result = await syncManager.retryErpForwardQueue();
            await loadStatus();
            alert(`✅ Reintento ERP solicitado. En cola: ${result?.pending ?? 0}`);
        } catch (error) {
            console.error('Error retrying ERP forward:', error);
            alert('❌ No se pudo reintentar la cola ERP: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        } finally {
            setIsRetryingErpForward(false);
        }
    };

    const handleSendCloudSnapshot = async () => {
        setIsSendingSnapshot(true);
        try {
            const result = await posCloudStagingService.sendSnapshot('MANUAL_SYNC_SETTINGS');
            await loadStatus();
            const pushed = Object.entries(result.pushed)
                .map(([collection, count]) => `${collection}: ${count}`)
                .join(', ');
            alert(pushed
                ? `✅ Snapshot enviado a cloud staging.\n${pushed}`
                : `ℹ️ No se envió snapshot. Canal actual: ${result.targetKind}`);
        } catch (error) {
            console.error('Cloud staging snapshot failed:', error);
            alert('❌ No se pudo enviar snapshot de maestros: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        } finally {
            setIsSendingSnapshot(false);
        }
    };

    const handleTestConnection = async () => {
        if (!masterUrl) {
            alert('⚠️ Por favor ingresa la URL del Master terminal');
            return;
        }

        // Normalize URL (handle Https:// and trailing slashes)
        const normalizedUrl = masterUrl.trim().replace(/\/$/, '');
        const isHttpsOrigin = window.location.protocol === 'https:';
        const isTargetHttps = normalizedUrl.toLowerCase().startsWith('https:');
        const isTargetPort3001 = normalizedUrl.includes(':3001');

        // Mixed Content / Proxy Warning
        if (isHttpsOrigin && isTargetPort3001) {
            const usePort3000 = await clicConfirm(
                '⚠️ Estás usando HTTPS en el puerto 3001.\n\n' +
                'Debido a restricciones de seguridad (Mixed Content), es probable que la conexión falle directamente al puerto 3001.\n\n' +
                '¿Deseas intentar usar el puerto 3000? (Recomendado para usar el proxy de seguridad)'
            );
            if (usePort3000) {
                const newUrl = normalizedUrl.replace(':3001', ':3000');
                setMasterUrl(newUrl);
                alert(`URL actualizada a: ${newUrl}. Intenta probar la conexión de nuevo.`);
                return;
            }
        }

        setIsTestingConnection(true);
        try {
            // 1. Ping test
            const isReachable = await syncManager.testConnection(normalizedUrl);
            if (!isReachable) {
                let extraInfo = '';
                if (isHttpsOrigin && !isTargetHttps) {
                    extraInfo = '\n\n⚠️ NOTA: Tu App usa HTTPS, pero intentas conectar vía HTTP. El navegador bloqueará esta conexión por seguridad.';
                } else if (isTargetHttps && normalizedUrl.includes('192.168.')) {
                    extraInfo = '\n\n⚠️ NOTA: Usar HTTPS con IPs locales suele requerir certificados válidos o aceptar el riesgo en el navegador.';
                }

                alert(`❌ No se detecta el servidor en ${normalizedUrl}.\n\nAsegúrate de que:\n1. La IP es correcta (ej. 192.168.x.x)\n2. El puerto es 3000 (recomendado) o 3001\n3. El servidor backend está corriendo${extraInfo}`);
                return;
            }

            // 2. Auth test
            const response = await fetch(`${normalizedUrl}/api/sync/auth`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    terminalId: permissionService.getTerminalId() || 'test-conn',
                    deviceToken: 'test-probe'
                })
            });

            if (response.ok) {
                alert('✅ Conexión exitosa con el Master terminal (Ping + Auth OK)!');
            } else {
                alert(`⚠️ El servidor en ${normalizedUrl} responde, pero la autenticación falló: ${response.status} ${response.statusText}`);
            }
        } catch (error) {
            console.error('Connection test error:', error);
            alert(`❌ Error de conexión intentando contactar a ${normalizedUrl}:\n` +
                (error instanceof Error ? error.message : 'No se puede alcanzar el servidor') +
                '\n\nTip: Si usas HTTPS, intenta usar el puerto 3000 en lugar del 3001.');
        } finally {
            setIsTestingConnection(false);
        }
    };

    const getCollectionLabel = (collection: string) => {
        const labels: { [key: string]: string } = {
            products: 'Catálogo de Productos',
            customers: 'Base de Clientes',
            suppliers: 'Proveedores',
            internalSequences: 'Secuencias de Documentos',
            zReports: 'Reportes Z (Cierres)',
            transactions: 'Transacciones',
            inventoryLedger: 'Movimientos de Inventario'
        };
        return labels[collection] || collection;
    };

    // Sync Progress State
    const [showProgressModal, setShowProgressModal] = useState(false);
    const [syncModules, setSyncModules] = useState<any[]>([]);

    useEffect(() => {
        const handleSyncStart = (e: CustomEvent) => {
            setSyncModules(e.detail.modules.map((m: any) => ({ ...m, status: 'PENDING' })));
            setShowProgressModal(true);
        };

        const handleSyncProgress = (e: CustomEvent) => {
            setSyncModules(prev => prev.map(m => {
                if (m.id === e.detail.id) {
                    return { ...m, status: e.detail.status, message: e.detail.message, count: e.detail.count };
                }
                return m;
            }));
        };

        window.addEventListener('syncStart', handleSyncStart as EventListener);
        window.addEventListener('syncProgress', handleSyncProgress as EventListener);

        return () => {
            window.removeEventListener('syncStart', handleSyncStart as EventListener);
            window.removeEventListener('syncProgress', handleSyncProgress as EventListener);
        };
    }, []);

    const handleForcePull = async () => {
        if (!await clicConfirm('⚠️ ¿Estás seguro? Esto reiniciará la sincronización y descargará TODO del servidor nuevamente.')) return;

        // Modal will open via event listener
        try {
            await syncManager.forcePullAll();
            // Wait a bit before closing to let user see success
            // Modal handles its own close button which reloads
        } catch (error) {
            console.error('Force pull error:', error);
            alert('❌ Error crítico: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        }
    };

    const handleReconcileTickets = async () => {
        if (isReconciling) return;
        setIsReconciling(true);
        setReconcileNotice(null);
        setShowMoreMenu(false);
        try {
            const updated = await durableOutboxRepository.reconcileDocumentStatuses();
            await loadAuditData();
            setReconcileNotice(
                updated > 0
                    ? `Se actualizaron ${updated} ticket(s) ya confirmados en Outbox v2.`
                    : 'Todos los tickets locales ya coinciden con el estado de Outbox v2.'
            );
        } catch {
            setReconcileNotice('No se pudo ejecutar la reconciliación local en este entorno.');
        } finally {
            setIsReconciling(false);
        }
    };

    const isConnected = Boolean(
        connectionStatus && ((isMaster && connectionStatus.isOnline) || (connectionStatus.isOnline && connectionStatus.isAuthenticated))
    );
    const currencySymbol = config.currencySymbol || 'RD$';
    const formatDocumentTotal = (item: any): string | null => {
        const raw = item?.raw;
        const val = typeof raw?.total === 'number'
            ? raw.total
            : typeof raw?.totalSales === 'number'
                ? raw.totalSales
                : typeof raw?.amount === 'number'
                    ? raw.amount
                    : null;
        if (val === null || !Number.isFinite(val)) return null;
        return `${currencySymbol}${val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };

    return (
        <div className="flex flex-col h-full min-h-0 min-w-0 bg-[#f3f5f9] animate-in fade-in slide-in-from-right-10 duration-300 relative">
            <SyncProgressModal
                isOpen={showProgressModal}
                onClose={() => window.location.reload()}
                modules={syncModules}
            />

            {/* Compact POS Top Bar */}
            <div className="bg-white px-4 py-3 sm:px-6 border-b border-gray-200 flex items-center justify-between gap-3 shrink-0 relative z-20">
                <div className="flex items-center gap-3 min-w-0">
                    <button
                        onClick={onClose}
                        className="w-9 h-9 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-700 flex items-center justify-center shrink-0 transition-colors active:scale-95"
                        title="Volver"
                    >
                        <ArrowLeft size={18} />
                    </button>
                    <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                            <h1 className="text-sm sm:text-base font-black uppercase tracking-wide text-slate-900 flex items-center gap-2 truncate">
                                <RefreshCw size={17} className={`text-blue-600 shrink-0 ${isSyncing ? 'animate-spin' : ''}`} />
                                Centro de Sincronización
                            </h1>
                            {connectionStatus && (
                                <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold ${
                                    isConnected ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-700'
                                }`}>
                                    {isConnected ? <Wifi size={12} /> : <WifiOff size={12} />}
                                    {isConnected ? (isMaster ? 'En línea · Master' : 'En línea') : 'Desconectado'}
                                </span>
                            )}
                        </div>
                        <p className="text-[11px] font-semibold text-slate-500 truncate mt-0.5">
                            {isMaster ? 'Terminal Master' : 'Terminal Cliente'} · {lastSyncTime
                                ? `Última sincronización: ${lastSyncTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                                : `Canal ${syncTarget.kind}`}
                        </p>
                    </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                    <button
                        onClick={handleSync}
                        disabled={isSyncing}
                        className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs sm:text-sm font-extrabold shadow-sm shadow-blue-200 transition-all active:scale-95 disabled:opacity-60"
                    >
                        <RefreshCw size={15} className={isSyncing ? 'animate-spin' : ''} />
                        <span className="hidden sm:inline">{isSyncing ? 'Sincronizando...' : 'Sincronizar'}</span>
                    </button>

                    <div className="relative">
                        <button
                            onClick={() => setShowMoreMenu((prev) => !prev)}
                            className="w-10 h-10 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-gray-600 flex items-center justify-center transition-colors"
                            title="Acciones avanzadas"
                        >
                            <MoreVertical size={18} />
                        </button>
                        {showMoreMenu && (
                            <>
                                <div className="fixed inset-0 z-20" onClick={() => setShowMoreMenu(false)} />
                                <div className="absolute right-0 top-12 z-30 w-64 rounded-2xl border border-gray-200 bg-white p-1.5 shadow-xl">
                                    <button
                                        onClick={() => {
                                            setShowMoreMenu(false);
                                            void handleRetryConfigPush();
                                        }}
                                        disabled={isRetryingConfigPush}
                                        className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-left text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                                    >
                                        <RotateCcw size={14} className={isRetryingConfigPush ? 'animate-spin text-blue-600' : 'text-blue-600'} />
                                        Actualizar config (CONFIG_PUSH_V2)
                                    </button>
                                    <button
                                        onClick={() => void handleReconcileTickets()}
                                        disabled={isReconciling}
                                        className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-left text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                                    >
                                        <CheckCircle2 size={14} className="text-emerald-600" />
                                        {isReconciling ? 'Reconciliando...' : 'Reconciliar estados locales'}
                                    </button>
                                    <div className="my-1 border-t border-gray-100" />
                                    <button
                                        onClick={() => {
                                            setShowMoreMenu(false);
                                            void handleForcePull();
                                        }}
                                        disabled={isSyncing}
                                        className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-left text-xs font-bold text-red-600 hover:bg-red-50 disabled:opacity-50"
                                    >
                                        <DownloadCloud size={14} />
                                        {isMaster ? 'Restaurar respaldo del servidor' : 'Forzar descarga completa (Reset)'}
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            </div>

            <div className="flex-1 min-h-0 min-w-0 overflow-y-auto p-3 sm:p-5">
                <div className="max-w-6xl mx-auto space-y-4">
                    <PendingOperationsRecoveryPanel />

                    {reconcileNotice && (
                        <div className="flex items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-bold text-emerald-800">
                            <span>{reconcileNotice}</span>
                            <button onClick={() => setReconcileNotice(null)} className="text-emerald-600 hover:text-emerald-800">
                                <X size={14} />
                            </button>
                        </div>
                    )}

                    {/* 4 Clickable POS Touch KPIs */}
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                        <button
                            onClick={() => {
                                setActiveTab('MONITOR');
                                setStatusFilter('SYNCED');
                                setCurrentPage(1);
                            }}
                            className={`bg-white rounded-2xl p-3.5 border-2 text-left flex items-center gap-3 shadow-sm transition-all active:scale-[0.98] ${
                                activeTab === 'MONITOR' && statusFilter === 'SYNCED'
                                    ? 'border-emerald-500 bg-emerald-50/30'
                                    : 'border-transparent hover:border-gray-200'
                            }`}
                        >
                            <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                                <CheckCircle2 size={20} />
                            </div>
                            <div className="min-w-0">
                                <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Sincronizados</div>
                                <div className="text-xl font-black text-slate-900 leading-tight">{localSyncedCount}</div>
                                <div className="text-[10px] font-semibold text-slate-400 truncate">Confirmados</div>
                            </div>
                        </button>

                        <button
                            onClick={() => {
                                setActiveTab('MONITOR');
                                setStatusFilter('PENDING');
                                setCurrentPage(1);
                            }}
                            className={`bg-white rounded-2xl p-3.5 border-2 text-left flex items-center gap-3 shadow-sm transition-all active:scale-[0.98] ${
                                activeTab === 'MONITOR' && statusFilter === 'PENDING'
                                    ? 'border-amber-500 bg-amber-50/30'
                                    : 'border-transparent hover:border-gray-200'
                            }`}
                        >
                            <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-600 flex items-center justify-center shrink-0">
                                <Clock size={20} />
                            </div>
                            <div className="min-w-0">
                                <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">En cola</div>
                                <div className="text-xl font-black text-slate-900 leading-tight">{localPendingCount}</div>
                                <div className="text-[10px] font-semibold text-slate-400 truncate">Por enviar</div>
                            </div>
                        </button>

                        <button
                            onClick={() => {
                                setActiveTab('MONITOR');
                                setStatusFilter('ERROR');
                                setCurrentPage(1);
                            }}
                            className={`bg-white rounded-2xl p-3.5 border-2 text-left flex items-center gap-3 shadow-sm transition-all active:scale-[0.98] ${
                                activeTab === 'MONITOR' && statusFilter === 'ERROR'
                                    ? 'border-red-500 bg-red-50/30'
                                    : 'border-transparent hover:border-gray-200'
                            }`}
                        >
                            <div className="w-10 h-10 rounded-xl bg-red-100 text-red-600 flex items-center justify-center shrink-0">
                                <AlertCircle size={20} />
                            </div>
                            <div className="min-w-0">
                                <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Con error</div>
                                <div className="text-xl font-black text-slate-900 leading-tight">{localBlockedCount}</div>
                                <div className="text-[10px] font-semibold text-slate-400 truncate">Requieren atención</div>
                            </div>
                        </button>

                        <button
                            onClick={() => setActiveTab('CONNECTION')}
                            className={`bg-white rounded-2xl p-3.5 border-2 text-left flex items-center gap-3 shadow-sm transition-all active:scale-[0.98] ${
                                activeTab === 'CONNECTION'
                                    ? 'border-purple-500 bg-purple-50/30'
                                    : 'border-transparent hover:border-gray-200'
                            }`}
                        >
                            <div className="w-10 h-10 rounded-xl bg-purple-100 text-purple-600 flex items-center justify-center shrink-0">
                                <Activity size={20} />
                            </div>
                            <div className="min-w-0">
                                <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Motor Sync</div>
                                <div className="text-sm font-black text-slate-900 leading-tight truncate">
                                    {syncTarget.canPushOperations ? 'Outbox Activo' : 'Solo lectura'}
                                </div>
                                <div className="text-[10px] font-semibold text-slate-400 truncate">{syncTarget.kind}</div>
                            </div>
                        </button>
                    </div>

                    {/* Segmented POS Tabs */}
                    <div className="flex flex-wrap gap-1.5 p-1 bg-slate-200/75 rounded-2xl">
                        {[
                            { id: 'MONITOR', label: 'Documentos y Cola', icon: Database },
                            { id: 'CONNECTION', label: 'Estado y Conexión', icon: Globe },
                            { id: 'TERMINALS', label: 'Cajas', icon: Monitor, hidden: !isMaster },
                            { id: 'HELP', label: 'Ayuda', icon: ShieldCheck },
                        ].filter(t => !t.hidden).map(tab => (
                            <button
                                key={tab.id}
                                onClick={() => setActiveTab(tab.id as any)}
                                className={`flex-1 min-w-[120px] flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl font-extrabold text-xs sm:text-sm transition-all ${
                                    activeTab === tab.id
                                        ? 'bg-white text-blue-600 shadow-sm'
                                        : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
                                }`}
                            >
                                <tab.icon size={16} />
                                {tab.label}
                            </button>
                        ))}
                    </div>

                    {/* TAB 1: DOCUMENTOS Y COLA */}
                    {activeTab === 'MONITOR' && (
                        <div className="space-y-3 animate-in slide-in-from-bottom-2 duration-200">
                            {isMaster && erpForwardStatus && (erpForwardStatus.pending > 0 || localBlockedCount > 0 || erpForwardStatus.lastError) && (
                                <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                    <div className="min-w-0">
                                        <div className="text-xs font-black uppercase tracking-wider text-amber-800">
                                            Cola de envío ERP · {localBlockedCount > 0 ? `${localBlockedCount} bloqueado(s)` : `${erpForwardStatus.pending} pendiente(s)`}
                                        </div>
                                        {erpForwardStatus.lastError && (
                                            <p className="mt-1 truncate text-xs font-mono text-red-700" title={erpForwardStatus.lastError}>
                                                Último error: {erpForwardStatus.lastError}
                                            </p>
                                        )}
                                    </div>
                                    <button
                                        onClick={handleRetryErpForward}
                                        disabled={isRetryingErpForward}
                                        className="inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-black text-white hover:bg-slate-800 disabled:opacity-50 shrink-0"
                                    >
                                        <RotateCcw size={13} className={isRetryingErpForward ? 'animate-spin' : ''} />
                                        Reintentar envío
                                    </button>
                                </div>
                            )}

                            {/* Filter Strip */}
                            <div className="flex flex-wrap items-center gap-2.5 bg-white p-3 rounded-2xl border border-gray-200/80 shadow-sm">
                                <div className="flex-1 min-w-[200px] relative">
                                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
                                    <input
                                        type="text"
                                        placeholder="Buscar ticket (TCKS...), NCF..."
                                        value={searchTerm}
                                        onChange={(e) => setSearchTerm(e.target.value)}
                                        className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:bg-white focus:border-blue-500 focus:outline-none font-semibold"
                                    />
                                </div>

                                <div className="flex items-center gap-1.5 flex-wrap">
                                    {([
                                        { id: 'ALL', label: 'Todos' },
                                        { id: 'SYNCED', label: 'Sincronizados' },
                                        { id: 'PENDING', label: 'En cola' },
                                        { id: 'ERROR', label: 'Errores' },
                                    ] as const).map((chip) => (
                                        <button
                                            key={chip.id}
                                            onClick={() => setStatusFilter(chip.id)}
                                            className={`px-3 py-1.5 rounded-full text-xs font-extrabold transition-all ${
                                                statusFilter === chip.id
                                                    ? 'bg-slate-900 text-white shadow-sm'
                                                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                                            }`}
                                        >
                                            {chip.label}
                                        </button>
                                    ))}
                                </div>

                                {connectedTerminals.length > 1 && (
                                    <select
                                        value={terminalFilter}
                                        onChange={(e) => setTerminalFilter(e.target.value)}
                                        className="bg-slate-50 border border-slate-200 rounded-xl text-xs py-2 px-3 font-bold text-slate-700"
                                    >
                                        <option value="ALL">Todas las cajas</option>
                                        {connectedTerminals.map(t => (
                                            <option key={t.terminalId} value={t.terminalId}>{t.terminalId}</option>
                                        ))}
                                    </select>
                                )}

                                <button
                                    onClick={handleRefreshAudit}
                                    className="p-2 bg-slate-100 hover:bg-slate-200 rounded-xl text-blue-600 transition-colors"
                                    title="Refrescar lista"
                                >
                                    <RotateCcw size={17} className={isRefreshingAudit ? 'animate-spin' : ''} />
                                </button>
                            </div>

                            {auditLoadError && (
                                <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3.5 text-sm font-bold text-red-700">
                                    {auditLoadError}
                                </p>
                            )}

                            {/* POS Documents Table */}
                            <div className="audit-table-container overflow-auto rounded-2xl border border-gray-200/80 bg-white shadow-sm max-h-[540px]">
                                <table className="w-full border-collapse">
                                    <thead className="bg-slate-50 border-b border-gray-200 sticky top-0 z-10">
                                        <tr>
                                            <th className="text-left py-3 px-4 text-[10px] font-black text-slate-400 uppercase tracking-wider">Estado</th>
                                            <th className="text-left py-3 px-4 text-[10px] font-black text-slate-400 uppercase tracking-wider">Folio / Comprobante</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase tracking-wider">Tipo</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase tracking-wider hidden md:table-cell">Caja</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase tracking-wider">Fecha / Hora</th>
                                            <th className="text-right py-3 px-3 text-[10px] font-black text-slate-400 uppercase tracking-wider hidden sm:table-cell">Total</th>
                                            <th className="sticky right-0 z-10 bg-slate-50 text-right py-3 px-4 text-[10px] font-black text-slate-400 uppercase tracking-wider">Acciones</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {paginatedData.map((item, idx) => {
                                            const rowKey = item.key || item.raw.id || `${item.collection}-${idx}`;
                                            const isRetryingThisDocument = retryingDocumentKey === rowKey;
                                            const rowRetryFeedback = retryFeedback?.key === rowKey ? retryFeedback : null;
                                            const isCatalogDocument = item.collection === 'catalogEdits';
                                            const isCatalogConflict = isCatalogDocument
                                                && ['CONFLICT', 'REJECTED'].includes(String(item.raw?.status || '').toUpperCase())
                                                && !item.raw?.resolution;
                                            const isDiscardableCatalogFailure = isCatalogDocument
                                                && String(item.raw?.status || '').toUpperCase() === 'PENDING'
                                                && Boolean(item.error);
                                            const formattedTotal = formatDocumentTotal(item);
                                            const syncedAtLabel = item.raw?.syncedAt
                                                ? new Date(item.raw.syncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                                                : null;
                                            const hasEcfOk = Boolean(
                                                item.raw?.fiscalStatus === 'ACCEPTED' ||
                                                item.raw?.ecfStatus === 'ACCEPTED' ||
                                                (item.raw?.ncf && String(item.raw.ncf).startsWith('E'))
                                            );

                                            return (
                                                <tr key={rowKey} className="hover:bg-slate-50/70 transition-colors">
                                                    <td className="py-3 px-4 whitespace-nowrap">
                                                        {item.status === 'SYNCED' ? (
                                                            <div>
                                                                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black uppercase">
                                                                    <CheckCircle2 size={12} /> Sincronizado
                                                                </span>
                                                                {syncedAtLabel && (
                                                                    <div className="text-[10px] text-slate-400 font-semibold mt-0.5 pl-1">
                                                                        {syncedAtLabel}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        ) : item.status === 'ERROR' ? (
                                                            <span
                                                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-red-100 text-red-700 text-[10px] font-black uppercase cursor-help"
                                                                title={item.error || 'Error desconocido'}
                                                            >
                                                                <AlertCircle size={12} /> Error
                                                            </span>
                                                        ) : (
                                                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 text-[10px] font-black uppercase">
                                                                <Clock size={12} /> En cola
                                                            </span>
                                                        )}
                                                    </td>
                                                    <td className="py-3 px-4">
                                                        <div className="font-black text-slate-800 font-mono text-xs sm:text-sm">{item.id}</div>
                                                        <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                                                            {item.raw?.ncf && (
                                                                <span className="text-[10px] font-mono font-bold text-slate-500">{item.raw.ncf}</span>
                                                            )}
                                                            {hasEcfOk && (
                                                                <span className="inline-flex items-center px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-[9px] font-black">
                                                                    ✓ e-CF
                                                                </span>
                                                            )}
                                                            <span className="text-[9px] font-bold uppercase text-slate-400">{item.collection}</span>
                                                        </div>
                                                        {item.movementCount > 1 && (
                                                            <div className="text-[10px] text-slate-400 font-bold mt-0.5">
                                                                {item.movementCount} movimientos agrupados
                                                            </div>
                                                        )}
                                                        {item.error && (
                                                            <div className="mt-1 max-w-[320px] break-words text-[11px] font-semibold text-red-600">
                                                                {item.error}
                                                            </div>
                                                        )}
                                                    </td>
                                                    <td className="py-3 px-3 text-center whitespace-nowrap">
                                                        <span className={`text-[10px] font-black px-2 py-0.5 rounded-lg ${
                                                            item.type === 'VENTA' ? 'bg-emerald-50 text-emerald-700' :
                                                            item.type === 'RESERVA' ? 'bg-amber-50 text-amber-700' :
                                                            item.type === 'INVENTARIO' ? 'bg-blue-50 text-blue-700' :
                                                            'bg-purple-50 text-purple-700'
                                                        }`}>
                                                            {item.type}
                                                        </span>
                                                    </td>
                                                    <td className="py-3 px-3 text-center hidden md:table-cell whitespace-nowrap">
                                                        <span className="text-xs font-bold text-slate-600">
                                                            {item.terminalLabel || item.terminalId}
                                                        </span>
                                                    </td>
                                                    <td className="py-3 px-3 text-center whitespace-nowrap">
                                                        <div className="text-xs font-bold text-slate-700">
                                                            {new Date(item.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                        </div>
                                                        <div className="text-[10px] text-slate-400 font-medium">
                                                            {new Date(item.date).toLocaleDateString()}
                                                        </div>
                                                    </td>
                                                    <td className="py-3 px-3 text-right hidden sm:table-cell whitespace-nowrap">
                                                        <span className="text-xs font-black text-slate-800 tabular-nums">
                                                            {formattedTotal || '—'}
                                                        </span>
                                                    </td>
                                                    <td className="sticky right-0 bg-white py-3 px-4 text-right border-l border-slate-100">
                                                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                                                            <button
                                                                onClick={() => setSelectedJson(item.raw)}
                                                                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-extrabold text-slate-700 hover:bg-slate-50"
                                                                title="Ver detalle técnico y JSON"
                                                            >
                                                                <Code size={13} /> Detalle
                                                            </button>
                                                            {item.status !== 'SYNCED' && (!isCatalogDocument || (!isCatalogConflict && canRetryCatalogConflicts)) && (
                                                                <button
                                                                    onClick={() => handleRetryDocument(item)}
                                                                    disabled={retryingDocumentKey !== null}
                                                                    className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-extrabold text-white shadow-sm transition-all ${
                                                                        isRetryingThisDocument
                                                                            ? 'bg-slate-400'
                                                                            : item.status === 'ERROR'
                                                                                ? 'bg-red-600 hover:bg-red-700'
                                                                                : 'bg-amber-500 hover:bg-amber-600'
                                                                    }`}
                                                                >
                                                                    <RotateCcw size={12} className={isRetryingThisDocument ? 'animate-spin' : ''} />
                                                                    {isRetryingThisDocument ? '...' : item.status === 'ERROR' ? 'Reintentar' : 'Enviar'}
                                                                </button>
                                                            )}
                                                            {isCatalogConflict && canRetryCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'RETRY')} disabled={retryingDocumentKey !== null}
                                                                    className="rounded-xl bg-amber-500 px-2.5 py-1.5 text-[10px] font-black text-white hover:bg-amber-600 disabled:opacity-50">
                                                                    Reintentar
                                                                </button>
                                                            )}
                                                            {(isCatalogConflict || isDiscardableCatalogFailure) && canDiscardCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'DISCARD')} disabled={retryingDocumentKey !== null}
                                                                    className="rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-[10px] font-black text-slate-700 hover:bg-slate-100 disabled:opacity-50">
                                                                    Descartar
                                                                </button>
                                                            )}
                                                            {isCatalogConflict && canAcceptErpCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'ACCEPT_ERP')} disabled={retryingDocumentKey !== null}
                                                                    className="rounded-xl bg-blue-600 px-2.5 py-1.5 text-[10px] font-black text-white hover:bg-blue-700 disabled:opacity-50">
                                                                    Aceptar ERP
                                                                </button>
                                                            )}
                                                            {isCatalogConflict && canForceCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'FORCE')} disabled={retryingDocumentKey !== null || item.raw?.conflictCurrent === undefined}
                                                                    className="rounded-xl bg-red-700 px-2.5 py-1.5 text-[10px] font-black text-white hover:bg-red-800 disabled:opacity-40"
                                                                    title={item.raw?.conflictCurrent === undefined ? 'Refresca el conflicto para obtener el valor vigente del ERP.' : 'Forzar el valor local'}>
                                                                    Forzar
                                                                </button>
                                                            )}
                                                        </div>
                                                        {rowRetryFeedback && (
                                                            <div
                                                                className={`mt-1.5 text-[10px] font-bold ${
                                                                    rowRetryFeedback.type === 'success'
                                                                        ? 'text-emerald-600'
                                                                        : rowRetryFeedback.type === 'error'
                                                                            ? 'text-red-600'
                                                                            : 'text-amber-600'
                                                                }`}
                                                            >
                                                                {rowRetryFeedback.message}
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                        {filteredAuditData.length === 0 && (
                                            <tr>
                                                <td colSpan={7} className="py-12 text-center text-slate-400 text-sm font-semibold">
                                                    {isLoadingAudit ? 'Cargando documentos locales...' : auditLoadError ? 'Lista de documentos no disponible.' : 'No hay documentos para el filtro seleccionado.'}
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>

                            {/* Pagination Controls */}
                            {filteredAuditData.length > 0 && (
                                <div className="flex flex-col sm:flex-row items-center justify-between gap-3 py-1 px-1">
                                    <div className="text-xs font-semibold text-slate-500">
                                        Mostrando <span className="text-slate-800 font-bold">{startIndex + 1}</span> – <span className="text-slate-800 font-bold">{endIndex}</span> de <span className="text-slate-800 font-bold">{auditTotal}</span>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <div className="flex bg-white border border-gray-200 p-0.5 rounded-xl gap-0.5">
                                            {[10, 25, 50].map(val => (
                                                <button
                                                    key={val}
                                                    onClick={() => setRowsPerPage(val)}
                                                    className={`px-2.5 py-1 rounded-lg text-xs font-extrabold transition-all ${rowsPerPage === val
                                                        ? 'bg-slate-900 text-white'
                                                        : 'text-slate-500 hover:text-slate-800'}`}
                                                >
                                                    {val}
                                                </button>
                                            ))}
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <button
                                                disabled={currentPage === 1}
                                                onClick={() => {
                                                    setCurrentPage(prev => Math.max(1, prev - 1));
                                                    document.querySelector('.audit-table-container')?.scrollTo({ top: 0, behavior: 'smooth' });
                                                }}
                                                className="p-2 bg-white border border-gray-200 rounded-xl text-slate-600 hover:bg-slate-50 disabled:opacity-30"
                                            >
                                                <ArrowRight size={16} className="rotate-180" />
                                            </button>
                                            <span className="text-xs font-extrabold text-slate-600">
                                                {currentPage} / {totalPages || 1}
                                            </span>
                                            <button
                                                disabled={currentPage >= totalPages}
                                                onClick={() => {
                                                    setCurrentPage(prev => Math.min(totalPages, prev + 1));
                                                    document.querySelector('.audit-table-container')?.scrollTo({ top: 0, behavior: 'smooth' });
                                                }}
                                                className="p-2 bg-white border border-gray-200 rounded-xl text-slate-600 hover:bg-slate-50 disabled:opacity-30"
                                            >
                                                <ArrowRight size={16} />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* TAB 2: ESTADO Y CONEXIÓN */}
                    {activeTab === 'CONNECTION' && (
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 animate-in slide-in-from-bottom-2 duration-200">
                            {/* Channel & Sync Profile Card */}
                            <div className="bg-white rounded-2xl border border-gray-200/80 p-5 shadow-sm space-y-4">
                                <div className="flex items-start justify-between gap-3">
                                    <div>
                                        <h3 className="text-sm font-black uppercase tracking-wider text-slate-800">Conexión y Canal</h3>
                                        <p className="text-xs text-slate-500 mt-0.5">Perfil activo y destino de envío de operaciones.</p>
                                    </div>
                                    {syncTarget.kind === 'POS_CLOUD_STAGING' && (
                                        <button
                                            onClick={handleSendCloudSnapshot}
                                            disabled={isSendingSnapshot}
                                            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-2 text-[11px] font-extrabold text-white hover:bg-slate-800 disabled:opacity-40"
                                        >
                                            <UploadCloud size={14} className={isSendingSnapshot ? 'animate-pulse' : ''} />
                                            Snapshot
                                        </button>
                                    )}
                                </div>

                                <div className="grid grid-cols-2 gap-2.5">
                                    {[
                                        ['Producto', syncProfile.contractedProduct],
                                        ['Runtime POS', syncProfile.posRuntime],
                                        ['Canal cloud', syncTarget.kind],
                                        ['Fuente maestros', syncTarget.dataMaster],
                                        ['Envío ventas ERP', syncTarget.canPushOperations ? 'HABILITADO' : 'PAUSADO'],
                                        ['ERP listo ventas', syncProfile.erpReadyForSales ? 'LISTO' : 'NO'],
                                    ].map(([label, value]) => (
                                        <div key={label} className="rounded-xl bg-slate-50 border border-slate-100 p-3">
                                            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">{label}</div>
                                            <div className="mt-0.5 text-xs font-black text-slate-800 break-words">{value}</div>
                                        </div>
                                    ))}
                                </div>

                                {Object.keys(diagnosticCounts).length > 0 && (
                                    <div>
                                        <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mb-2">Registros locales</div>
                                        <div className="grid grid-cols-4 gap-2">
                                            {Object.entries(diagnosticCounts).map(([collection, count]) => (
                                                <div key={collection} className="rounded-xl bg-slate-50 px-2 py-2 text-center border border-slate-100">
                                                    <div className="text-[9px] font-bold uppercase text-slate-400 truncate">{collection}</div>
                                                    <div className="text-sm font-black text-slate-900">{count}</div>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* CONFIG_PUSH_V2 Card */}
                            <div className="bg-white rounded-2xl border border-gray-200/80 p-5 shadow-sm space-y-4">
                                <div className="flex items-start justify-between gap-3">
                                    <div>
                                        <h3 className="text-sm font-black uppercase tracking-wider text-slate-800">Configuración recibida</h3>
                                        <p className="text-xs text-slate-500 mt-0.5">Último paquete CONFIG_PUSH_V2 aplicado en esta caja.</p>
                                    </div>
                                    <button
                                        onClick={handleRetryConfigPush}
                                        disabled={isRetryingConfigPush}
                                        className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3 py-2 text-[11px] font-extrabold text-white hover:bg-blue-700 disabled:opacity-50"
                                    >
                                        <RotateCcw size={13} className={isRetryingConfigPush ? 'animate-spin' : ''} />
                                        Actualizar
                                    </button>
                                </div>

                                <div className="grid grid-cols-2 gap-2.5">
                                    {[
                                        ['Moneda base', configPushDiagnostics?.baseCurrency || 'N/D'],
                                        ['Monedas activas', configPushDiagnostics?.enabledCurrencies.join(', ') || 'N/D'],
                                        ['Versión config', String(configPushDiagnostics?.configVersion ?? 'N/D')],
                                        ['Última aplicación', configPushDiagnostics?.appliedAt
                                            ? new Date(configPushDiagnostics.appliedAt).toLocaleString()
                                            : 'N/D'],
                                    ].map(([label, value]) => (
                                        <div key={label} className="rounded-xl bg-slate-50 border border-slate-100 p-3">
                                            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">{label}</div>
                                            <div className="mt-0.5 text-xs font-black text-slate-800 break-words">{value}</div>
                                        </div>
                                    ))}
                                </div>

                                <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
                                    <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Hash CONFIG_PUSH_V2</div>
                                    <div className="mt-0.5 break-all font-mono text-[11px] font-bold text-slate-600">
                                        {configPushDiagnostics?.versionHash || 'N/D'}
                                    </div>
                                </div>

                                {configPushRetryResult && (
                                    <div className={`rounded-xl border px-3.5 py-2.5 text-xs font-bold ${
                                        configPushRetryResult.type === 'success'
                                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                            : 'border-red-200 bg-red-50 text-red-800'
                                    }`}>
                                        {configPushRetryResult.message}
                                    </div>
                                )}
                            </div>

                            {/* Slave Connection Config (Only when not Master) */}
                            {!isMaster && (
                                <div className="lg:col-span-2 bg-white rounded-2xl border border-blue-200 p-5 shadow-sm space-y-4">
                                    <div>
                                        <h3 className="text-sm font-black uppercase tracking-wider text-blue-900 flex items-center gap-2">
                                            <Globe size={16} /> Conexión a Terminal Master
                                        </h3>
                                        <p className="text-xs text-slate-500 mt-1">
                                            URL del Master en la red local (puerto <strong>3001</strong>). Ejemplo: <code className="bg-blue-50 px-1.5 py-0.5 rounded">https://192.168.1.100:3001</code>
                                        </p>
                                    </div>
                                    <div className="flex flex-col sm:flex-row gap-2.5">
                                        <input
                                            type="text"
                                            value={masterUrl}
                                            onChange={(e) => setMasterUrl(e.target.value)}
                                            placeholder="https://192.168.1.100:3001"
                                            className="flex-1 px-3.5 py-2.5 rounded-xl border border-blue-200 focus:border-blue-500 focus:outline-none font-mono text-sm"
                                        />
                                        <button
                                            onClick={handleTestConnection}
                                            disabled={isTestingConnection || !masterUrl}
                                            className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-2"
                                        >
                                            {isTestingConnection ? <><RefreshCw className="animate-spin" size={14} /> Probando...</> : 'Probar'}
                                        </button>
                                        <button
                                            onClick={async () => {
                                                try {
                                                    await syncManager.setMasterUrl(masterUrl);
                                                    alert('✅ Configuración guardada y conexión establecida exitosamente');
                                                    await loadStatus();
                                                } catch (error) {
                                                    console.error('Error saving config:', error);
                                                    alert('⚠️ Configuración guardada, pero no se pudo conectar con el Master: ' + (error instanceof Error ? error.message : 'Error desconocido'));
                                                    await loadStatus();
                                                }
                                            }}
                                            disabled={!masterUrl}
                                            className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-300 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-2"
                                        >
                                            <CheckCircle2 size={14} /> Guardar
                                        </button>
                                    </div>
                                    {connectionStatus?.masterUrl && (
                                        <p className="text-xs text-blue-600 font-semibold">✓ Configurado: {connectionStatus.masterUrl}</p>
                                    )}
                                    <div className="pt-3 border-t border-slate-100">
                                        <button
                                            onClick={async () => {
                                                if (await clicConfirm('⚠️ SOPORTE: ¿Deseas resetear la identidad física de este dispositivo?\n\nAl hacerlo:\n- Se generará un nuevo device_id DEV-*.\n- Alfa-Admin deberá reautorizar este equipo.\n- Se borrará la IP de la Maestra guardada.\n- Se reseteará la configuración local.\n\nNo uses esta opción para limpiar solo la BD local.')) {
                                                    try {
                                                        await resetDeviceIdentityBySupport();
                                                        localStorage.removeItem('pos_master_ip');
                                                        localStorage.removeItem('CLIC_POS_MASTER_URL');
                                                        localStorage.removeItem('pos_sync_status');
                                                        await db.deleteDocument('config', 'config' as any);
                                                        window.location.reload();
                                                    } catch (err) {
                                                        console.error("Error during reset:", err);
                                                        alert("Error al resetear. Se recomienda limpiar el caché del navegador manualmente.");
                                                    }
                                                }
                                            }}
                                            className="w-full py-2.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-xl font-bold text-xs flex items-center justify-center gap-2 border border-red-100"
                                        >
                                            <Monitor size={15} /> Resetear identidad del dispositivo (Soporte)
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* TAB 3: CAJAS (TERMINALS) */}
                    {activeTab === 'TERMINALS' && isMaster && (
                        <div className="space-y-4 animate-in slide-in-from-bottom-2 duration-200">
                            <div className="overflow-auto rounded-2xl border border-gray-200/80 bg-white shadow-sm">
                                <table className="w-full">
                                    <thead className="bg-slate-50 border-b border-gray-200">
                                        <tr>
                                            <th className="text-left py-3 px-4 text-[10px] font-black text-slate-400 uppercase">Caja / Terminal</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase">Ventas</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase">Inv.</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase">Cierres Z</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase">En cola</th>
                                            <th className="text-center py-3 px-3 text-[10px] font-black text-slate-400 uppercase">Errores</th>
                                            <th className="text-right py-3 px-4 text-[10px] font-black text-slate-400 uppercase">Estado</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {connectedTerminals.length === 0 ? (
                                            <tr>
                                                <td colSpan={7} className="py-10 text-center text-slate-400 text-sm font-semibold">
                                                    No hay cajas conectadas reportando actividad aún.
                                                </td>
                                            </tr>
                                        ) : (
                                            connectedTerminals.map((t) => (
                                                <tr key={t.terminalId} className="hover:bg-slate-50/60">
                                                    <td className="py-3 px-4">
                                                        <div className="font-bold text-slate-800 text-xs sm:text-sm flex items-center gap-2">
                                                            <Laptop size={15} className="text-slate-400" /> {t.terminalId}
                                                        </div>
                                                        {t.ip && <div className="text-[10px] font-mono text-slate-400 ml-6">{t.ip}</div>}
                                                    </td>
                                                    <td className="py-3 px-3 text-center"><span className="px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 font-extrabold text-xs">{t.transactions || 0}</span></td>
                                                    <td className="py-3 px-3 text-center"><span className="px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 font-extrabold text-xs">{t.movements || 0}</span></td>
                                                    <td className="py-3 px-3 text-center"><span className="px-2.5 py-0.5 rounded-full bg-purple-50 text-purple-700 font-extrabold text-xs">{t.zReports || 0}</span></td>
                                                    <td className="py-3 px-3 text-center"><span className={`px-2.5 py-0.5 rounded-full font-extrabold text-xs ${t.pending > 0 ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-400'}`}>{t.pending || 0}</span></td>
                                                    <td className="py-3 px-3 text-center"><span className={`px-2.5 py-0.5 rounded-full font-extrabold text-xs ${t.errors > 0 ? 'bg-red-100 text-red-700' : 'bg-slate-100 text-slate-400'}`}>{t.errors || 0}</span></td>
                                                    <td className="py-3 px-4 text-right">
                                                        <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold ${
                                                            t.status === 'MASTER'
                                                                ? 'bg-purple-100 text-purple-700'
                                                                : t.status === 'ONLINE'
                                                                    ? 'bg-emerald-100 text-emerald-700'
                                                                    : 'bg-slate-100 text-slate-500'
                                                        }`}>
                                                            {t.status === 'MASTER' ? <><Server size={12} /> Master</> : t.status === 'ONLINE' ? <><Wifi size={12} /> En línea</> : <><WifiOff size={12} /> Offline</>}
                                                        </span>
                                                    </td>
                                                </tr>
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )}

                    {/* TAB 4: AYUDA */}
                    {activeTab === 'HELP' && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 animate-in slide-in-from-bottom-2 duration-200">
                            <div className="bg-white rounded-2xl p-5 border border-gray-200/80 shadow-sm">
                                <h3 className="font-black text-slate-800 text-sm mb-2 flex items-center gap-2">
                                    <ShieldCheck size={17} className="text-blue-600" /> Cómo funciona la sincronización
                                </h3>
                                <p className="text-xs text-slate-600 leading-relaxed">
                                    Cada ticket se guarda primero localmente en SQLite y se encola en <strong>Outbox v2</strong>. Al confirmarse en el servidor, su estado cambia automáticamente a <strong>Sincronizado</strong> sin detener la facturación.
                                </p>
                            </div>
                            <div className="bg-white rounded-2xl p-5 border border-gray-200/80 shadow-sm">
                                <h3 className="font-black text-slate-800 text-sm mb-2 flex items-center gap-2">
                                    <AlertCircle size={17} className="text-amber-600" /> Si ves documentos con error
                                </h3>
                                <p className="text-xs text-slate-600 leading-relaxed">
                                    Toca la tarjeta <strong>Con error</strong> para filtrar los documentos bloqueados, revisa el motivo en <strong>Detalle</strong> y pulsa <strong>Reintentar</strong>. Si necesitas alinear tickets históricos, usa <strong>Reconciliar estados locales</strong> en el menú ⋯.
                                </p>
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* Document Detail / JSON Inspector Modal */}
            {selectedJson && (
                <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[100] flex items-end sm:items-center justify-center p-0 sm:p-6 animate-in fade-in duration-150">
                    <div className="bg-white rounded-t-3xl sm:rounded-3xl w-full max-w-2xl max-h-[88vh] shadow-2xl overflow-hidden flex flex-col">
                        <div className="px-5 py-4 border-b flex justify-between items-center bg-slate-50 shrink-0">
                            <div className="min-w-0">
                                <h3 className="text-base font-black text-slate-900 truncate">
                                    {selectedJson.displayId || selectedJson.id || selectedJson.code || 'Documento'}
                                </h3>
                                <p className="text-[11px] font-semibold text-slate-500 mt-0.5">
                                    Estado: {selectedJson.syncStatus || 'PENDING'} {selectedJson.outboxStatus ? `· Outbox: ${selectedJson.outboxStatus}` : ''}
                                </p>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                                <button
                                    onClick={handleCopySelectedJson}
                                    className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-extrabold transition-all ${
                                        jsonCopyStatus === 'COPIED'
                                            ? 'bg-emerald-100 text-emerald-700'
                                            : jsonCopyStatus === 'ERROR'
                                                ? 'bg-red-100 text-red-700'
                                                : 'bg-blue-600 text-white hover:bg-blue-700'
                                    }`}
                                >
                                    {jsonCopyStatus === 'COPIED' ? <Check size={14} /> : <Copy size={14} />}
                                    {jsonCopyStatus === 'COPIED' ? 'Copiado' : jsonCopyStatus === 'ERROR' ? 'Error' : 'Copiar'}
                                </button>
                                <button onClick={() => setSelectedJson(null)} className="p-2 hover:bg-gray-200 rounded-full text-slate-500"><X size={18} /></button>
                            </div>
                        </div>
                        <div className="p-5 overflow-y-auto flex-1 space-y-3">
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                                <div className="rounded-xl bg-slate-50 p-2.5 border border-slate-100">
                                    <div className="text-[9px] font-extrabold uppercase text-slate-400">Sync Status</div>
                                    <div className="text-xs font-black text-slate-800 truncate">{selectedJson.syncStatus || 'PENDING'}</div>
                                </div>
                                <div className="rounded-xl bg-slate-50 p-2.5 border border-slate-100">
                                    <div className="text-[9px] font-extrabold uppercase text-slate-400">Outbox v2</div>
                                    <div className="text-xs font-black text-slate-800 truncate">{selectedJson.outboxStatus || 'N/A'}</div>
                                </div>
                                <div className="rounded-xl bg-slate-50 p-2.5 border border-slate-100">
                                    <div className="text-[9px] font-extrabold uppercase text-slate-400">NCF / e-CF</div>
                                    <div className="text-xs font-black text-slate-800 truncate">{selectedJson.ncf || 'N/A'}</div>
                                </div>
                                <div className="rounded-xl bg-slate-50 p-2.5 border border-slate-100">
                                    <div className="text-[9px] font-extrabold uppercase text-slate-400">Sincronizado</div>
                                    <div className="text-xs font-black text-slate-800 truncate">
                                        {selectedJson.syncedAt ? new Date(selectedJson.syncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Pendiente'}
                                    </div>
                                </div>
                            </div>
                            <textarea
                                key={selectedJson.displayId || selectedJson.id || selectedJson.code || selectedJsonText.length}
                                defaultValue={selectedJsonText}
                                spellCheck={false}
                                onFocus={(event) => event.currentTarget.select()}
                                className="h-[360px] w-full resize-none rounded-2xl border border-slate-800 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-emerald-300 outline-none selection:bg-emerald-200 selection:text-slate-950"
                                style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
                            />
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default SyncSettings;
