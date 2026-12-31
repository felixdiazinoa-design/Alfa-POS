
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { BusinessConfig, DocumentSeries, FiscalAllocation, FiscalDocumentCode, FiscalRangeDGII, LocalFiscalBuffer, Transaction } from '../types';
import {
   FileText, Receipt, RotateCcw, FileSpreadsheet,
   Edit2, Check, X, AlertTriangle, ShieldAlert,
   ArrowRight, ArrowRightLeft, ArrowUpRight, Hash, Type, Landmark, Calendar,
   ShieldCheck, AlertOctagon, Plus, Trash2, ChevronRight,
   Save, AlignLeft, BarChart3, Activity, PieChart, ShoppingBag, Box
   , Eye, EyeOff
} from 'lucide-react';
import { db } from '../utils/db';
import { seriesSyncService } from '../services/sync/SeriesSyncService';
import { syncManager } from '../services/sync/SyncManager';
import { DEFAULT_DOCUMENT_SERIES } from '../constants';
import {
   deleteLocalFiscalCredential as deleteLocalFiscalCredentialRequest,
   deleteSupabaseFiscalCredential as deleteSupabaseFiscalCredentialRequest,
   FiscalCredentialMetaResponse,
   getFiscalCredentialMetadata,
   saveLocalFiscalCredential,
   saveSupabaseFiscalCredential,
   testFiscalProviderConnection
} from '../services/fiscal/fiscalService';
import {
   FISCAL_DOCUMENT_LABELS,
   getFiscalReserveAlert,
   getEffectiveFiscalComplianceConfig,
   getFiscalComplianceConfig,
   SUPPORTED_FISCAL_CODES
} from '../utils/fiscal/fiscalHelpers';
import { isFiscalDocumentSeries, resolveDocumentSeriesDisplayPrefix } from '../utils/documentSeriesIdentity';

interface DocumentSettingsProps {
   onClose: () => void;
   config?: BusinessConfig | null;
   terminalId?: string;
   currentDeviceId?: string;
}

const DOCUMENT_TYPE_ORDER = [
   'TICKET', 'REFUND', 'VOID',
   'TRANSFER', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'PURCHASE', 'PRODUCTION',
   'CASH_IN', 'CASH_OUT', 'CASH_DEPOSIT', 'CASH_WITHDRAWAL',
   'Z_REPORT', 'X_REPORT',
   'RECEIVABLE', 'PAYABLE', 'PAYMENT_IN', 'PAYMENT_OUT'
] as const;

const DOCUMENT_TYPE_SET = new Set<string>(DOCUMENT_TYPE_ORDER as readonly string[]);
const NCF_TYPES: FiscalDocumentCode[] = SUPPORTED_FISCAL_CODES;

const DOCUMENT_TYPE_CONFIG: Record<string, { label: string; icon: React.ComponentType<any>; color: string }> = {
   // Ventas
   TICKET: { label: 'Tickets de Venta', icon: Receipt, color: 'blue' },
   REFUND: { label: 'Devoluciones / Abonos', icon: RotateCcw, color: 'orange' },
   VOID: { label: 'Anulaciones', icon: X, color: 'red' },

   // Inventario
   TRANSFER: { label: 'Traspasos', icon: ArrowRightLeft, color: 'purple' },
   ADJUSTMENT_IN: { label: 'Ajustes Positivos', icon: Plus, color: 'green' },
   ADJUSTMENT_OUT: { label: 'Ajustes Negativos', icon: Trash2, color: 'red' },
   PURCHASE: { label: 'Compras', icon: ShoppingBag, color: 'indigo' },
   PRODUCTION: { label: 'Producción', icon: Box, color: 'cyan' },

   // Efectivo
   CASH_IN: { label: 'Entradas de Efectivo', icon: ArrowRight, color: 'emerald' },
   CASH_OUT: { label: 'Salidas de Efectivo', icon: ArrowRight, color: 'rose' },
   CASH_DEPOSIT: { label: 'Depósitos Bancarios', icon: Landmark, color: 'teal' },
   CASH_WITHDRAWAL: { label: 'Retiros', icon: Landmark, color: 'amber' },

   // Cierres
   Z_REPORT: { label: 'Cierres de Caja (Z)', icon: Save, color: 'slate' },
   X_REPORT: { label: 'Cortes Parciales (X)', icon: FileText, color: 'gray' },

   // Cuentas
   RECEIVABLE: { label: 'Cuentas por Cobrar', icon: ArrowUpRight, color: 'sky' },
   PAYABLE: { label: 'Cuentas por Pagar', icon: ArrowUpRight, color: 'violet' },
   PAYMENT_IN: { label: 'Cobros Recibidos', icon: Check, color: 'lime' },
   PAYMENT_OUT: { label: 'Pagos Realizados', icon: Check, color: 'fuchsia' }
};

const normalizeDocumentType = (value: unknown): string => {
   if (typeof value !== 'string') return '';
   return value.trim().toUpperCase().replace(/[\s-]+/g, '_');
};

const inferDocumentType = (series: any): string => {
   const documentTypeObject = series?.document_type && typeof series.document_type === 'object' ? series.document_type : null;
   const explicitType = normalizeDocumentType(
      series?.documentType ||
      series?.document_type ||
      series?.documentTypeCode ||
      series?.document_type_code ||
      series?.type ||
      series?.typeCode ||
      series?.type_code ||
      documentTypeObject?.code ||
      documentTypeObject?.name
   );
   if (DOCUMENT_TYPE_SET.has(explicitType)) return explicitType;

   const typeFromId = normalizeDocumentType(series?.id);
   if (DOCUMENT_TYPE_SET.has(typeFromId)) return typeFromId;

   const prefix = String(series?.prefix || '').trim().toUpperCase();
   if (prefix.startsWith('TCK')) return 'TICKET';
   if (prefix.startsWith('NC') || prefix.startsWith('REF')) return 'REFUND';
   if (prefix.startsWith('TR')) return 'TRANSFER';
   if (prefix.startsWith('VOID')) return 'VOID';
   if (prefix.startsWith('RCB') || prefix.startsWith('COB')) return 'PAYMENT_IN';
   if (prefix.startsWith('PAG')) return 'PAYMENT_OUT';

   return explicitType || typeFromId || 'TICKET';
};

const normalizeSequence = (raw: any): DocumentSeries | null => {
   if (!raw || typeof raw !== 'object') return null;

   const documentType = inferDocumentType(raw);
   const fallback = DEFAULT_DOCUMENT_SERIES.find(s =>
      normalizeDocumentType(s.documentType) === documentType ||
      normalizeDocumentType(s.id) === documentType
   );

   const prefix = String(resolveDocumentSeriesDisplayPrefix(raw) || fallback?.prefix || 'DOC').trim().toUpperCase();
   const safeId = String(raw.id || raw.uuid || raw.uid || raw.seriesId || raw.series_id || `${documentType}_${prefix}`).trim();
   if (!safeId) return null;

   const nextNumberRaw = Number(raw.nextNumber ?? raw.next_number ?? raw.currentNumber ?? raw.current_number ?? raw.next ?? raw.consecutive);
   const paddingRaw = Number(raw.padding ?? raw.digits ?? raw.length ?? raw.sequenceLength ?? raw.sequence_length);

   return {
      id: safeId,
      ...(raw.code ? { code: String(raw.code).trim() } : {}),
      ...(raw.source ? { source: String(raw.source).trim() } : {}),
      ...(raw.terminalId ? { terminalId: String(raw.terminalId).trim() } : {}),
      ...(raw.terminal_id ? { terminalId: String(raw.terminal_id).trim() } : {}),
      documentType: documentType as DocumentSeries['documentType'],
      name: String(raw.name || raw.label || fallback?.name || `Serie ${documentType}`).trim(),
      description: String(raw.description || raw.notes || fallback?.description || 'Documento interno.').trim(),
      prefix: prefix || 'DOC',
      nextNumber: Number.isFinite(nextNumberRaw) && nextNumberRaw > 0 ? Math.floor(nextNumberRaw) : (fallback?.nextNumber || 1),
      padding: Number.isFinite(paddingRaw) && paddingRaw >= 0 ? Math.floor(paddingRaw) : (fallback?.padding ?? 6),
      icon: String(raw.icon || fallback?.icon || 'FileText'),
      color: String(raw.color || fallback?.color || 'blue'),
      businessUnit: typeof raw.businessUnit === 'string' ? raw.businessUnit : undefined
   };
};

const normalizeSequenceCollection = (rows: any[]): DocumentSeries[] => {
   const map = new Map<string, DocumentSeries>();
   for (const row of Array.isArray(rows) ? rows : []) {
      const normalized = normalizeSequence(row);
      if (!normalized) continue;
      if (isFiscalDocumentSeries(normalized)) continue;
      const existing = map.get(normalized.id);
      if (!existing) {
         map.set(normalized.id, normalized);
         continue;
      }
      map.set(normalized.id, {
         ...existing,
         ...normalized,
         nextNumber: Math.max(existing.nextNumber || 1, normalized.nextNumber || 1)
      });
   }
   return Array.from(map.values());
};

const normalizeId = (value: unknown): string => String(value || '').trim().toUpperCase();

const findActiveTerminalConfig = (config?: BusinessConfig | null, terminalId?: string): any | null => {
   const terminals = Array.isArray(config?.terminals) ? config!.terminals : [];
   if (terminals.length === 0) return null;

   const candidates = [
      terminalId,
      localStorage.getItem('active_terminal_id'),
      localStorage.getItem('CLIC_POS_TERMINAL_ID'),
      localStorage.getItem('clic_pos_terminal_id'),
   ].map(normalizeId).filter(Boolean);

   const match = terminals.find((terminal: any) => {
      const ids = [
         terminal?.id,
         terminal?.terminalId,
         terminal?.terminal_id,
         terminal?.config?.erpTerminalId,
         terminal?.config?.erp_terminal_id,
         terminal?.config?.erpBinding?.terminalId,
         terminal?.config?.erpBinding?.terminal_id,
      ].map(normalizeId).filter(Boolean);
      return candidates.some(candidate => ids.includes(candidate));
   });

   return match || terminals.find((terminal: any) =>
      Array.isArray(terminal?.config?.documentSeries) &&
      terminal.config.documentSeries.some((series: any) =>
         String(series?.source || '').toUpperCase() === 'ERP_TERMINAL_CONFIG'
      )
   ) || terminals[0] || null;
};

const collectAssignedDocumentSeriesIds = (terminalConfig: any): Set<string> => {
   const assignments = terminalConfig?.documentAssignments || terminalConfig?.document_assignments || {};
   const ids = new Set<string>();
   Object.values(assignments || {}).forEach((value) => {
      const key = normalizeId(value);
      if (key) ids.add(key);
   });
   return ids;
};

const filterSeriesForActiveTerminal = (
   rows: DocumentSeries[],
   activeTerminalConfig: any | null
): DocumentSeries[] => {
   if (!activeTerminalConfig) return rows;
   const terminalSeries = normalizeSequenceCollection(
      Array.isArray(activeTerminalConfig?.config?.documentSeries)
         ? activeTerminalConfig.config.documentSeries
         : Array.isArray(activeTerminalConfig?.documentSeries)
            ? activeTerminalConfig.documentSeries
            : []
   );
   const terminalSeriesKeys = new Set(
      terminalSeries.flatMap((series: any) => [
         normalizeId(series.id),
         normalizeId(series.code),
         normalizeId(series.prefix),
      ]).filter(Boolean)
   );
   const assignedKeys = collectAssignedDocumentSeriesIds(activeTerminalConfig?.config || activeTerminalConfig);
   const allowedKeys = new Set([...terminalSeriesKeys, ...assignedKeys]);
   if (allowedKeys.size === 0) return rows;

   return rows.filter((series: any) => {
      const keys = [
         series.id,
         series.code,
         series.prefix,
         series.documentType,
      ].map(normalizeId).filter(Boolean);
      return keys.some(key => allowedKeys.has(key));
   });
};

const extractConfig = (raw: any): BusinessConfig | null => {
   if (!raw) return null;
   if (Array.isArray(raw)) {
      const current = raw.find((c: any) => c?.id === 'current');
      return (current || raw[0] || null) as BusinessConfig | null;
   }
   if (typeof raw === 'object') return raw as BusinessConfig;
   return null;
};

const pickRicherConfig = (primary?: BusinessConfig | null, secondary?: BusinessConfig | null): BusinessConfig | null => {
   const left = primary && typeof primary === 'object' ? primary : null;
   const right = secondary && typeof secondary === 'object' ? secondary : null;

   if (left && !right) return left;
   if (right && !left) return right;
   if (!left && !right) return null;

   const score = (config?: BusinessConfig | null) => {
      if (!config) return 0;
      let total = 0;
      if (config.companyInfo?.name) total += 3;
      if (config.companyInfo?.rnc) total += 4;
      if (config.currencySymbol) total += 1;
      if (Array.isArray(config.tariffs) && config.tariffs.length > 0) total += 2;
      if (Array.isArray(config.productGroups) && config.productGroups.length > 0) total += 2;
      if (Array.isArray(config.seasons) && config.seasons.length > 0) total += 2;
      const fiscal = config.fiscalCompliance;
      if (fiscal?.mode) total += 2;
      if (fiscal?.defaultProvider && fiscal.defaultProvider !== 'NONE') total += 5;
      if (Array.isArray(fiscal?.providers) && fiscal.providers.length > 0) {
         total += fiscal.providers.reduce((acc, provider) => acc + (provider.credentialKey ? 3 : 0) + (provider.environment !== undefined ? 1 : 0), 0);
      }
      return total;
   };

   return score(right) > score(left) ? right : left;
};

const buildRecoveredFiscalRanges = (transactions: Transaction[]): FiscalRangeDGII[] => {
   const maxUsedByType: Record<FiscalDocumentCode, number> = {
      B01: 0,
      B02: 0,
      B04: 0,
      B14: 0,
      B15: 0,
      E31: 0,
      E32: 0,
      E34: 0,
      E44: 0,
      E45: 0
   };

   for (const tx of Array.isArray(transactions) ? transactions : []) {
      if (!tx?.ncfType || !NCF_TYPES.includes(tx.ncfType)) continue;
      const ncf = String(tx.ncf || '').trim().toUpperCase();
      const numericPart = ncf.startsWith(tx.ncfType) ? ncf.slice(tx.ncfType.length) : '';
      const num = Number(numericPart);
      if (Number.isFinite(num) && num > maxUsedByType[tx.ncfType]) {
         maxUsedByType[tx.ncfType] = num;
      }
   }

   return NCF_TYPES.map((type) => {
      const maxUsed = maxUsedByType[type] || 0;
      return {
         id: `fr-recovered-${type}`,
         type,
         prefix: type,
         startNumber: 1,
         endNumber: Math.max(10000, maxUsed + 1000),
         currentGlobal: maxUsed,
         expiryDate: '2030-12-31',
         isActive: true
      };
   });
};

const FISCAL_CREDENTIAL_SOURCE_LABELS: Record<'env' | 'sqlite' | 'supabase', string> = {
   env: 'ENV',
   sqlite: 'SQLite',
   supabase: 'Supabase'
};

const normalizeKey = (value: unknown): string => String(value || '').trim().toUpperCase();

const isDemoFiscalValue = (value: unknown): boolean => {
   const text = String(value || '').trim().toUpperCase();
   return Boolean(text && (
      text.includes('DEMO') ||
      text.includes('XXXX') ||
      text.startsWith('FR-RECOVERED') ||
      text.startsWith('FR1') ||
      text.startsWith('FR2') ||
      text.startsWith('FR3') ||
      text.startsWith('FR4') ||
      text.startsWith('FR5')
   ));
};

const parseFiscalNumber = (value: unknown, prefix = ''): number => {
   if (typeof value === 'number' && Number.isFinite(value)) return value;
   const text = String(value || '').trim().toUpperCase();
   if (!text) return 0;
   const normalizedPrefix = String(prefix || '').trim().toUpperCase();
   const numericText = normalizedPrefix && text.startsWith(normalizedPrefix)
      ? text.slice(normalizedPrefix.length)
      : text.replace(/\D/g, '');
   const parsed = Number(numericText);
   return Number.isFinite(parsed) ? parsed : 0;
};

const pickFiscalNumber = (source: any, keys: string[], prefix = ''): number => {
   for (const key of keys) {
      const value = parseFiscalNumber(source?.[key], prefix);
      if (value > 0) return value;
   }
   return 0;
};

const pickFiscalString = (source: any, keys: string[]): string => {
   for (const key of keys) {
      const value = String(source?.[key] || '').trim();
      if (value) return value;
   }
   return '';
};

const normalizeFiscalRangeRecord = (raw: any, index: number): FiscalRangeDGII | null => {
   if (!raw || typeof raw !== 'object') return null;
   const type = normalizeKey(raw.type || raw.ncfType || raw.ncf_type || raw.documentType || raw.document_type || raw.code || raw.fiscal_type || raw.receipt_type) as FiscalDocumentCode;
   const normalizedType = NCF_TYPES.includes(type) ? type : 'B02';
   const prefix = normalizeKey(raw.prefix || raw.seriesPrefix || raw.series_prefix || raw.ncfPrefix || raw.ncf_prefix || normalizedType);
   const startNumber = pickFiscalNumber(raw, [
      'startNumber', 'start_number', 'rangeStart', 'range_start', 'fromNumber', 'from_number',
      'numberFrom', 'number_from', 'ncfStart', 'ncf_start', 'initialNumber', 'initial_number',
      'desde', 'secuencia_desde', 'range_from'
   ], prefix);
   const endNumber = pickFiscalNumber(raw, [
      'endNumber', 'end_number', 'rangeEnd', 'range_end', 'toNumber', 'to_number',
      'numberTo', 'number_to', 'ncfEnd', 'ncf_end', 'finalNumber', 'final_number',
      'hasta', 'secuencia_hasta', 'range_to'
   ], prefix);
   const currentGlobal = pickFiscalNumber(raw, [
      'currentGlobal', 'current_global', 'currentNumber', 'current_number', 'lastNumber',
      'last_number', 'lastUsedNumber', 'last_used_number', 'usedUntil', 'used_until',
      'consumedUntil', 'consumed_until'
   ], prefix);
   const expiryDate = pickFiscalString(raw, [
      'expiryDate', 'expiry_date', 'expirationDate', 'expiration_date', 'validUntil',
      'valid_until', 'validTo', 'valid_to', 'expiresAt', 'expires_at', 'fecha_vencimiento'
   ]);
   const status = normalizeKey(raw.status);
   const isActive = raw.isActive ?? raw.is_active ?? raw.active ?? !['INACTIVE', 'DISABLED', 'CANCELLED', 'EXPIRED'].includes(status);

   if (
      !prefix ||
      isDemoFiscalValue(prefix) ||
      isDemoFiscalValue(raw.id) ||
      isDemoFiscalValue(raw.name) ||
      isDemoFiscalValue(raw.description) ||
      startNumber <= 0 ||
      endNumber < startNumber
   ) return null;

   return {
      id: String(raw.id || raw.range_id || raw.uid || `${prefix}-${startNumber}-${endNumber}-${index}`).trim(),
      type: normalizedType,
      prefix,
      startNumber,
      endNumber,
      currentGlobal: Math.max(0, currentGlobal),
      expiryDate: expiryDate || '2030-12-31',
      isActive: Boolean(isActive)
   };
};

const buildFiscalRangesFromAllocations = (allocations: FiscalAllocation[], buffers: LocalFiscalBuffer[]): FiscalRangeDGII[] => {
   return (allocations || [])
      .map((allocation, index) => {
         const buffer = buffers.find(item =>
            item.fiscalRangeId === allocation.fiscalRangeId ||
            item.allocationId === allocation.id ||
            item.type === allocation.ncfType
         );
         const prefix = normalizeKey(allocation.prefix || buffer?.prefix || allocation.ncfType);
         const startNumber = Math.max(1, Number(allocation.reservedStart || buffer?.startNumber || 0));
         const endNumber = Math.max(startNumber, Number(allocation.reservedEnd || buffer?.endNumber || startNumber));
         if (
            !prefix ||
            !allocation.ncfType ||
            isDemoFiscalValue(prefix) ||
            isDemoFiscalValue(allocation.id) ||
            isDemoFiscalValue(allocation.fiscalRangeId) ||
            isDemoFiscalValue(buffer?.id) ||
            endNumber < startNumber
         ) return null;
         return {
            id: allocation.fiscalRangeId || `fr-allocation-${allocation.id || index}`,
            type: allocation.ncfType,
            prefix,
            startNumber,
            endNumber,
            currentGlobal: Math.max(startNumber - 1, Number(allocation.nextNumber || buffer?.currentNumber || startNumber) - 1),
            expiryDate: buffer?.expiryDate || '2030-12-31',
            isActive: ['ACTIVE', 'LEGACY'].includes(allocation.status)
         } as FiscalRangeDGII;
      })
      .filter(Boolean) as FiscalRangeDGII[];
};

const formatFiscalDate = (value: string): string => {
   const date = new Date(value);
   return Number.isNaN(date.getTime()) ? 'Sin vencimiento' : date.toLocaleDateString();
};

const DocumentSettings: React.FC<DocumentSettingsProps> = ({ onClose, config: configProp, terminalId }) => {
   const [activeSubTab, setActiveSubTab] = useState<'SERIES' | 'FISCAL_POOL'>('SERIES');

   // Data for Series
   const [seriesList, setSeriesList] = useState<DocumentSeries[]>([]);
   const [businessConfig, setBusinessConfig] = useState<BusinessConfig | null>(null);
   const [isSavingFiscalConfig, setIsSavingFiscalConfig] = useState(false);
   const [isTestingProvider, setIsTestingProvider] = useState(false);
   const [isSyncingFromErp, setIsSyncingFromErp] = useState(false);
   const [isSavingCredential, setIsSavingCredential] = useState(false);
   const [isSavingSupabaseCredential, setIsSavingSupabaseCredential] = useState(false);
   const [isSavingRange, setIsSavingRange] = useState(false);
   const [isDeletingLocalCredential, setIsDeletingLocalCredential] = useState(false);
   const [isDeletingSupabaseCredential, setIsDeletingSupabaseCredential] = useState(false);
   const [fiscalFeedback, setFiscalFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
   const [credentialDraft, setCredentialDraft] = useState('');
   const [credentialLabel, setCredentialLabel] = useState('');
   const [credentialMeta, setCredentialMeta] = useState<FiscalCredentialMetaResponse | null>(null);
   const [showCredentialDraft, setShowCredentialDraft] = useState(false);

   const [editingSeries, setEditingSeries] = useState<DocumentSeries | null>(null);

   // Data for Fiscal Pool & Transactions for Audit
   const [fiscalRanges, setFiscalRanges] = useState<FiscalRangeDGII[]>([]);
   const [fiscalAllocations, setFiscalAllocations] = useState<FiscalAllocation[]>([]);
   const [localFiscalBuffers, setLocalFiscalBuffers] = useState<LocalFiscalBuffer[]>([]);
   const [activeTerminalId, setActiveTerminalId] = useState('');
   const [fiscalRangeDetail, setFiscalRangeDetail] = useState<FiscalRangeDGII | null>(null);
   const [seriesCategoryFilter, setSeriesCategoryFilter] = useState<'ALL' | 'SALES' | 'INVENTORY' | 'CASH'>('ALL');
   const [seriesSearch, setSeriesSearch] = useState('');

   const [transactions, setTransactions] = useState<Transaction[]>([]);
   const credentialMetaRequestSeq = useRef(0);
   const hasAutoSyncedFromErp = useRef(false);
   const loadDataRef = useRef<((preferredConfig?: BusinessConfig | null) => Promise<void>) | null>(null);

   const handleSyncFromErp = async (silent = false) => {
      if (isSyncingFromErp) return;
      setIsSyncingFromErp(true);
      if (!silent) {
         setFiscalFeedback(null);
      }
      try {
         const refreshedConfig = await syncManager.refreshTerminalResolvedConfig(undefined, {
            forceRemoteFetch: true,
            resolvedScopes: ['identity', 'terminal', 'documents'],
            supplementalMode: 'inline',
         });
         if (loadDataRef.current) {
            await loadDataRef.current(refreshedConfig || undefined);
         }
         if (!silent) {
            setFiscalFeedback({
               kind: 'success',
               message: refreshedConfig
                  ? 'Configuración fiscal y series sincronizadas desde ERP.'
                  : 'No hubo cambios pendientes en la configuración fiscal del ERP.'
            });
         }
      } catch (error: any) {
         console.warn('⚠️ DocumentSettings: ERP fiscal config sync failed:', error?.message || error);
         if (!silent) {
            setFiscalFeedback({
               kind: 'error',
               message: error?.message || 'No se pudo sincronizar la configuración fiscal desde ERP.'
            });
         }
      } finally {
         setIsSyncingFromErp(false);
      }
   };

   useEffect(() => {
      const loadData = async (preferredConfig?: BusinessConfig | null) => {
         try {
            console.log('📖 DocumentSettings: Loading series data...');
            const [rawSequences, rawDocumentSeries, rawFiscalRanges, rawTransactions, rawConfig, rawFiscalAllocations, rawLocalFiscalBuffers] = await Promise.all([
               db.get('internalSequences'),
               db.get('documentSeries' as any),
               db.get('fiscalRanges'),
               db.get('transactions'),
               db.get('config'),
               db.get('fiscalAllocations'),
               db.get('localFiscalBuffer'),
            ]);

            const transactionsList = (Array.isArray(rawTransactions) ? rawTransactions : []) as Transaction[];
            setTransactions(transactionsList);

            const localSeries = normalizeSequenceCollection(rawSequences as any[]);
            const erpDocumentSeries = normalizeSequenceCollection(rawDocumentSeries as any[]);
            const dbConfig = extractConfig(rawConfig);
            const config = preferredConfig || dbConfig || pickRicherConfig(dbConfig, configProp) || configProp || null;
            const activeTerminalConfig = findActiveTerminalConfig(config, terminalId);
            const terminalSeries = normalizeSequenceCollection(
               Array.isArray(activeTerminalConfig?.config?.documentSeries)
                  ? activeTerminalConfig.config.documentSeries
                  : []
            );

            const authoritativeErpSeries = normalizeSequenceCollection([...localSeries, ...erpDocumentSeries, ...terminalSeries])
               .filter((series: any) => String(series?.source || '').toUpperCase() === 'ERP_TERMINAL_CONFIG');
            let finalSeries = authoritativeErpSeries.length > 0
               ? authoritativeErpSeries
               : normalizeSequenceCollection([...localSeries, ...erpDocumentSeries, ...terminalSeries]);
            finalSeries = filterSeriesForActiveTerminal(finalSeries, activeTerminalConfig);
            if (finalSeries.length === 0) {
               finalSeries = filterSeriesForActiveTerminal(normalizeSequenceCollection(DEFAULT_DOCUMENT_SERIES), activeTerminalConfig);
            }

            const localSeriesIds = new Set(localSeries.map(s => s.id));
            const shouldPersistRecoveredSeries =
               finalSeries.length > 0 &&
               (
                  localSeries.length === 0 ||
                  finalSeries.some(series => !localSeriesIds.has(series.id))
               );

            if (shouldPersistRecoveredSeries) {
               await db.save('internalSequences', finalSeries);
               console.warn(`🛠️ DocumentSettings: Sincronizadas/recuperadas ${finalSeries.length} series internas.`);
            }

            console.log(`📖 DocumentSettings: Loaded ${finalSeries.length} series after recovery.`);
            setSeriesList(finalSeries);
            setBusinessConfig(config);

            const rawRangeList = Array.isArray(rawFiscalRanges) ? rawFiscalRanges : [];
            const allocations = (Array.isArray(rawFiscalAllocations) ? rawFiscalAllocations : []) as FiscalAllocation[];
            const buffers = (Array.isArray(rawLocalFiscalBuffers) ? rawLocalFiscalBuffers : []) as LocalFiscalBuffer[];
            const ranges = rawRangeList
               .map((range, index) => normalizeFiscalRangeRecord(range, index))
               .filter(Boolean) as FiscalRangeDGII[];
            const rangesFromAllocations = buildFiscalRangesFromAllocations(allocations, buffers);
            setFiscalAllocations(allocations);
            setLocalFiscalBuffers(buffers);
            setActiveTerminalId(localStorage.getItem('active_terminal_id') || '');
            if (ranges.length > 0) {
               setFiscalRanges(ranges);
            } else if (rangesFromAllocations.length > 0) {
               setFiscalRanges(rangesFromAllocations);
               await db.save('fiscalRanges', rangesFromAllocations);
               console.warn('🛠️ DocumentSettings: fiscalRanges no tenía autorizaciones válidas. Se reconstruyó desde fiscalAllocations/localFiscalBuffer.');
            } else if (rawRangeList.length > 0) {
               setFiscalRanges([]);
               await db.save('fiscalRanges', []);
               console.warn('🧹 DocumentSettings: se eliminaron rangos DGII demo/placeholder inválidos. No se regeneraron autorizaciones ficticias.');
            } else {
               const recoveredRanges = buildRecoveredFiscalRanges(transactionsList);
               setFiscalRanges(recoveredRanges);
               await db.save('fiscalRanges', recoveredRanges);
               console.warn('🛠️ DocumentSettings: fiscalRanges estaba vacío. Se regeneraron rangos base por tipo NCF.');
            }
         } catch (error) {
            console.error('❌ DocumentSettings: Failed to load data:', error);
            setSeriesList([]);
            setFiscalRanges([]);
            setFiscalAllocations([]);
            setLocalFiscalBuffers([]);
            setTransactions([]);
            setBusinessConfig(null);
            setActiveTerminalId('');
         }
      };
      loadDataRef.current = loadData;
      loadData();

      if (!hasAutoSyncedFromErp.current) {
         hasAutoSyncedFromErp.current = true;
         void handleSyncFromErp(true);
      }

      // Listen for series and terminal config updates from sync
      const handleSeriesUpdate = (event?: Event) => {
         console.log('🔔 DocumentSettings: Received series/config update event, reloading...');
         const detailConfig = (event as CustomEvent)?.detail;
         const nextPreferredConfig = detailConfig && typeof detailConfig === 'object' && Array.isArray((detailConfig as BusinessConfig).terminals)
            ? detailConfig as BusinessConfig
            : undefined;
         void loadData(nextPreferredConfig);
         console.log('📥 Series list refreshed from sync');
      };

      window.addEventListener('seriesUpdated', handleSeriesUpdate);
      window.addEventListener('internalSequencesUpdated', handleSeriesUpdate);
      window.addEventListener('documentSeriesUpdated', handleSeriesUpdate);
      window.addEventListener('fiscalRangesUpdated', handleSeriesUpdate);
      window.addEventListener('configUpdated', handleSeriesUpdate);

      return () => {
         window.removeEventListener('seriesUpdated', handleSeriesUpdate);
         window.removeEventListener('internalSequencesUpdated', handleSeriesUpdate);
         window.removeEventListener('documentSeriesUpdated', handleSeriesUpdate);
         window.removeEventListener('fiscalRangesUpdated', handleSeriesUpdate);
         window.removeEventListener('configUpdated', handleSeriesUpdate);
      };
   }, [configProp]);

   const [isAddingRange, setIsAddingRange] = useState(false);
   const [newRange, setNewRange] = useState<Partial<FiscalRangeDGII>>({ type: 'B01', prefix: 'B01', startNumber: 1, endNumber: 1000, expiryDate: '2026-12-31' });
   const activeTerminalConfig = useMemo(
      () => findActiveTerminalConfig(businessConfig, activeTerminalId || terminalId),
      [businessConfig, activeTerminalId, terminalId]
   );
   const resolveTerminalLabel = (targetTerminalId?: string | null): string => {
      const normalizedTarget = normalizeId(targetTerminalId);
      const terminals = Array.isArray(businessConfig?.terminals) ? businessConfig!.terminals : [];
      const matched = normalizedTarget
         ? terminals.find((t: any) => {
            const ids = [
               t?.id,
               t?.terminalId,
               t?.terminal_id,
               t?.config?.erpTerminalId,
               t?.config?.erp_terminal_id,
               t?.config?.erpBinding?.terminalId,
            ].map(normalizeId).filter(Boolean);
            return ids.includes(normalizedTarget);
         })
         : activeTerminalConfig;
      const candidate = matched || (
         !normalizedTarget || normalizeId(activeTerminalId || terminalId) === normalizedTarget
            ? activeTerminalConfig
            : null
      );
      const snapshotMeta = normalizedTarget
         ? (businessConfig as any)?.terminalSnapshots?.[String(targetTerminalId)]?.resolved?.identity
         : null;
      const nameCandidate =
         candidate?.name
         || candidate?.config?.terminal_name
         || candidate?.config?.metadata?.terminal_name
         || candidate?.config?.metadata?.display_name
         || snapshotMeta?.terminal_name
         || snapshotMeta?.name
         || (!normalizedTarget || normalizeId(activeTerminalId || terminalId) === normalizedTarget
            ? (localStorage.getItem('CLIC_POS_TERMINAL_NAME') || localStorage.getItem('active_terminal_name') || (businessConfig as any)?.terminalName)
            : '')
         || candidate?.station_number;
      if (nameCandidate && String(nameCandidate).trim()) {
         return String(nameCandidate).trim();
      }
      const ticketSample = seriesList.find((s) => normalizeDocumentType((s as any).documentType) === 'TICKET')?.name || '';
      const cajaMatch = ticketSample.match(/(Caja\s+\S+)/i);
      if (cajaMatch) return cajaMatch[1];
      return targetTerminalId ? 'Terminal asignada' : 'Esta caja';
   };
   const fiscalCompliance = useMemo(
      () => getEffectiveFiscalComplianceConfig(
         businessConfig,
         activeTerminalConfig?.config || activeTerminalConfig
      ),
      [businessConfig, activeTerminalConfig]
   );
   const selectedFiscalProviderConfig = useMemo(
      () => fiscalCompliance.providers.find(provider => provider.id === fiscalCompliance.defaultProvider),
      [fiscalCompliance]
   );
   const isDelegatedErpProvider =
      fiscalCompliance.defaultProvider === 'NUNEZ'
      || (
         fiscalCompliance.defaultProvider === 'DIGIFACT'
         && selectedFiscalProviderConfig?.deliveryMode === 'DELEGATED_ERP'
      );

   const refreshCredentialMeta = async () => {
      const requestId = ++credentialMetaRequestSeq.current;
      if (!businessConfig || fiscalCompliance.defaultProvider === 'NONE') {
         if (requestId === credentialMetaRequestSeq.current) {
            setCredentialMeta(null);
            setCredentialLabel('');
         }
         return null;
      }

      const meta = await getFiscalCredentialMetadata(
         fiscalCompliance.defaultProvider,
         businessConfig.companyInfo,
         selectedFiscalProviderConfig?.credentialKey
      );
      if (requestId === credentialMetaRequestSeq.current) {
         setCredentialMeta(meta);
         setCredentialLabel(meta.label || '');
      }
      return meta;
   };

   const getCredentialRequestContext = () => {
      if (fiscalCompliance.defaultProvider === 'NONE') {
         setFiscalFeedback({ kind: 'error', message: 'Selecciona un proveedor fiscal antes de administrar credenciales.' });
         return null;
      }

      if (!businessConfig) {
         setFiscalFeedback({ kind: 'error', message: 'Configura primero la empresa antes de administrar credenciales.' });
         return null;
      }

      return {
         providerId: fiscalCompliance.defaultProvider,
         companyInfo: businessConfig.companyInfo,
         credentialKey: selectedFiscalProviderConfig?.credentialKey
      };
   };

   useEffect(() => {
      const loadCredentialMeta = async () => {
         try {
            await refreshCredentialMeta();
         } catch (error) {
            console.error('❌ Error loading fiscal credential metadata:', error);
            setCredentialMeta(null);
            setCredentialLabel('');
         }
      };

      loadCredentialMeta();
   }, [businessConfig, fiscalCompliance.defaultProvider, selectedFiscalProviderConfig?.credentialKey]);

   const resolvedTerminalId = useMemo(() => {
      const direct = String(terminalId || '').trim();
      if (direct) return direct;
      const active = String(activeTerminalId || '').trim();
      if (active) return active;
      return '';
   }, [terminalId, activeTerminalId]);
   const hasLockedLocalCredential = Boolean(credentialMeta?.hasLocalCredential);

   const terminalAllocations = useMemo(() => (
      (Array.isArray(fiscalAllocations) ? fiscalAllocations : []).filter((allocation) =>
         !resolvedTerminalId || normalizeKey(allocation.terminalId) === normalizeKey(resolvedTerminalId)
      )
   ), [fiscalAllocations, resolvedTerminalId]);

   const terminalBuffers = useMemo(() => (
      (Array.isArray(localFiscalBuffers) ? localFiscalBuffers : []).filter((buffer) =>
         !resolvedTerminalId || !buffer?.terminalId || normalizeKey(buffer.terminalId) === normalizeKey(resolvedTerminalId)
      )
   ), [localFiscalBuffers, resolvedTerminalId]);

   const allocationStatsByType = useMemo(() => {
      const stats = new Map<FiscalDocumentCode, {
         allocation: FiscalAllocation;
         buffer: LocalFiscalBuffer | null;
         currentNumber: number;
         consumed: number;
         remaining: number;
      }>();

      terminalAllocations.forEach((allocation) => {
         const buffer = terminalBuffers.find((candidate) => candidate.type === allocation.ncfType) || null;
         const allocationNextNumber = Math.max(
            allocation.reservedStart,
            Number(allocation.nextNumber || allocation.reservedStart)
         );
         const bufferCurrentNumber = Number(buffer?.currentNumber || 0);
         const staleExhaustedBuffer =
            Boolean(buffer) &&
            bufferCurrentNumber > allocation.reservedEnd + 1 &&
            allocationNextNumber <= allocation.reservedEnd;
         const currentNumber = buffer && !staleExhaustedBuffer
            ? Math.max(allocation.reservedStart, bufferCurrentNumber || allocationNextNumber)
            : allocationNextNumber;
         const boundedCurrent = Math.min(currentNumber, allocation.reservedEnd + 1);
         const consumed = Math.max(0, boundedCurrent - allocation.reservedStart);
         const remaining = Math.max(0, allocation.reservedEnd - boundedCurrent + 1);

         stats.set(allocation.ncfType, {
            allocation,
            buffer,
            currentNumber: boundedCurrent,
            consumed,
            remaining,
         });
      });

      return stats;
   }, [terminalAllocations, terminalBuffers]);

   const fiscalRangeDetailRows = useMemo(() => {
      if (!fiscalRangeDetail) return [];
      return (Array.isArray(fiscalAllocations) ? fiscalAllocations : [])
         .filter((allocation) => {
            if (allocation.fiscalRangeId && fiscalRangeDetail.id) {
               return allocation.fiscalRangeId === fiscalRangeDetail.id;
            }
            return allocation.ncfType === fiscalRangeDetail.type;
         })
         .map((allocation) => {
            const buffer = terminalBuffers.find((candidate) =>
               candidate.type === allocation.ncfType &&
               (!candidate.terminalId || normalizeKey(candidate.terminalId) === normalizeKey(allocation.terminalId))
            ) || null;
            const allocationNextNumber = Math.max(
               allocation.reservedStart,
               Number(allocation.nextNumber || allocation.reservedStart)
            );
            const bufferCurrentNumber = Number(buffer?.currentNumber || 0);
            const currentNumber = buffer
               ? Math.max(allocationNextNumber, bufferCurrentNumber || allocationNextNumber)
               : allocationNextNumber;
            const boundedCurrent = Math.min(currentNumber, allocation.reservedEnd + 1);
            const total = Math.max(0, allocation.reservedEnd - allocation.reservedStart + 1);
            const consumed = Math.max(0, boundedCurrent - allocation.reservedStart);
            const remaining = Math.max(0, allocation.reservedEnd - boundedCurrent + 1);
            const prefix = fiscalRangeDetail.prefix || allocation.prefix || allocation.ncfType;

            const padLength = String(prefix || allocation.ncfType || '').trim().toUpperCase().startsWith('E') ? 10 : 8;
            return {
               allocation,
               prefix,
               currentNumber: boundedCurrent,
               nextLabel: boundedCurrent <= allocation.reservedEnd
                  ? `${prefix}${boundedCurrent.toString().padStart(padLength, '0')}`
                  : 'Agotado',
               total,
               consumed,
               remaining,
               alert: getFiscalReserveAlert(remaining, total, fiscalCompliance),
            };
         })
         .sort((left, right) => normalizeKey(left.allocation.terminalId).localeCompare(normalizeKey(right.allocation.terminalId)));
   }, [fiscalAllocations, fiscalRangeDetail, fiscalCompliance, terminalBuffers]);

   // --- FISCAL AUDIT LOGIC ---
   const fiscalConsumption = useMemo(() => {
      const stats: Record<FiscalDocumentCode, number> = {
         B01: 0,
         B02: 0,
         B04: 0,
         B14: 0,
         B15: 0,
         E31: 0,
         E32: 0,
         E34: 0,
         E44: 0,
         E45: 0
      };

      if (Array.isArray(transactions)) {
         transactions.forEach(tx => {
            if (tx && tx.ncfType && stats[tx.ncfType] !== undefined) {
               stats[tx.ncfType] = (stats[tx.ncfType] || 0) + 1;
            }
         });
      }

      allocationStatsByType.forEach((details, type) => {
         stats[type] = details.consumed;
      });

      return stats;
   }, [transactions, allocationStatsByType]);

   const extraDocumentTypes = useMemo(() => {
      const extras = new Set<string>();
      for (const series of seriesList) {
         const normalizedType = normalizeDocumentType((series as any)?.documentType);
         if (normalizedType && !DOCUMENT_TYPE_SET.has(normalizedType)) {
            extras.add(normalizedType);
         }
      }
      return Array.from(extras);
   }, [seriesList]);

   const documentTypesToRender = useMemo(
      () => [...DOCUMENT_TYPE_ORDER, ...extraDocumentTypes],
      [extraDocumentTypes]
   );

   const handleAddNewSeries = () => {
      setEditingSeries({
         id: `DOC_${Date.now()}`,
         documentType: 'TICKET',
         name: '',
         description: 'Documento interno personalizado.',
         prefix: 'DOC',
         nextNumber: 1,
         padding: 6,
         icon: 'FileText',
         color: 'blue'
      });
   };

   const handleSaveInternalSeries = async () => {
      if (!editingSeries) return;

      let updated;
      const exists = seriesList.some(s => s.id === editingSeries.id);

      if (exists) {
         updated = seriesList.map(s => s.id === editingSeries.id ? editingSeries : s);
      } else {
         updated = [...seriesList, editingSeries];
      }

      setSeriesList(updated);
      await db.save('internalSequences', updated);

      // Broadcast change to other terminals via SeriesSyncService (Instant)
      await seriesSyncService.broadcastChange(
         exists ? 'UPDATE' : 'CREATE',
         editingSeries
      );

      // Push to SyncManager (Persistent/Manual Sync)
      await syncManager.pushCatalog('internalSequences');

      setEditingSeries(null);
   };

   const handleDeleteSeries = async (id: string) => {
      if (!await clicConfirm("¿Desea eliminar este tipo de documento? Las transacciones existentes no se verán afectadas pero no podrá emitir nuevos bajo esta serie.")) return;

      const updated = seriesList.filter(s => s.id !== id);
      setSeriesList(updated);
      await db.save('internalSequences', updated);

      // Broadcast deletion to other terminals
      await seriesSyncService.broadcastChange('DELETE', id);

      // Push to SyncManager (Persistent/Manual Sync)
      await syncManager.pushCatalog('internalSequences');
   };

   const handleSaveRange = async () => {
      if (isSavingRange) return;

      if (!newRange.prefix || !newRange.startNumber || !newRange.endNumber || !newRange.expiryDate) {
         setFiscalFeedback({ kind: 'error', message: 'Completa prefijo, rango y vencimiento antes de guardar la autorización.' });
         return;
      }

      if ((newRange.endNumber || 0) < (newRange.startNumber || 0)) {
         setFiscalFeedback({ kind: 'error', message: 'El número final no puede ser menor que el inicial.' });
         return;
      }

      try {
         setIsSavingRange(true);

         const duplicatedRange = fiscalRanges.find(range =>
            range.type === newRange.type &&
            range.prefix === newRange.prefix &&
            range.startNumber === newRange.startNumber &&
            range.endNumber === newRange.endNumber &&
            range.expiryDate === newRange.expiryDate
         );

         if (duplicatedRange) {
            setFiscalFeedback({ kind: 'error', message: `Ya existe una autorización ${duplicatedRange.type} con ese mismo rango.` });
            return;
         }

         const range: FiscalRangeDGII = {
            ...newRange as FiscalRangeDGII,
            id: `fr-${Date.now()}`,
            currentGlobal: (newRange.startNumber || 1) - 1,
            isActive: true
         };
         const updated = [...fiscalRanges, range];
         setFiscalRanges(updated);
         await db.save('fiscalRanges', updated);
         setIsAddingRange(false);
         setFiscalFeedback({ kind: 'success', message: `Autorizacion ${range.type} guardada localmente.` });

         try {
            await syncManager.pushCatalog('fiscalRanges');
         } catch (error) {
            console.warn('⚠️ DocumentSettings: fiscalRanges sync failed after local save:', error);
            setFiscalFeedback({
               kind: 'error',
               message: `Autorizacion ${range.type} guardada localmente, pero no se pudo sincronizar ahora mismo.`
            });
         }
      } finally {
         setIsSavingRange(false);
      }
   };

   const handleToggleRange = async (id: string) => {
      const updated = fiscalRanges.map(r => r.id === id ? { ...r, isActive: !r.isActive } : r);
      setFiscalRanges(updated);
      await db.save('fiscalRanges', updated);

      // Push to SyncManager (Persistent/Manual Sync)
      await syncManager.pushCatalog('fiscalRanges');
   };

   const handleDeleteRange = async (id: string) => {
      const range = fiscalRanges.find(item => item.id === id);
      if (!range) {
         setFiscalFeedback({ kind: 'error', message: 'No se encontró la autorización seleccionada.' });
         return;
      }

      const consumedCount = Math.max(0, range.currentGlobal - (range.startNumber - 1));
      if (consumedCount > 0) {
         setFiscalFeedback({ kind: 'error', message: `No se puede eliminar ${range.type} porque ya tiene comprobantes consumidos.` });
         return;
      }

      const [rawAllocations, rawBuffers] = await Promise.all([
         db.get('fiscalAllocations'),
         db.get('localFiscalBuffer')
      ]);

      const allocations = (Array.isArray(rawAllocations) ? rawAllocations : []).filter((allocation: any) =>
         allocation?.type === range.type &&
         allocation?.status === 'ACTIVE' &&
         Number(allocation?.rangeStart) <= range.endNumber &&
         Number(allocation?.rangeEnd) >= range.startNumber
      );

      if (allocations.length > 0) {
         setFiscalFeedback({ kind: 'error', message: `No se puede eliminar ${range.type} porque todavía tiene reservas asignadas a terminales.` });
         return;
      }

      const activeBuffers = (Array.isArray(rawBuffers) ? rawBuffers : []).filter((buffer: any) =>
         buffer?.type === range.type &&
         Number(buffer?.currentNumber) <= Number(buffer?.endNumber) &&
         Number(buffer?.currentNumber) <= range.endNumber &&
         Number(buffer?.endNumber) >= range.startNumber
      );

      if (activeBuffers.length > 0) {
         setFiscalFeedback({ kind: 'error', message: `No se puede eliminar ${range.type} porque hay una reserva activa en caja para ese rango.` });
         return;
      }

      if (!await clicConfirm(`¿Desea eliminar la autorización ${range.type} ${range.prefix}-${range.startNumber} a ${range.endNumber}?`)) {
         return;
      }

      const updated = fiscalRanges.filter(item => item.id !== id);
      setFiscalRanges(updated);
      await db.save('fiscalRanges', updated);
      setFiscalFeedback({ kind: 'success', message: `Autorizacion ${range.type} eliminada localmente.` });

      try {
         await syncManager.pushCatalog('fiscalRanges');
      } catch (error) {
         console.warn('⚠️ DocumentSettings: fiscalRanges sync failed after local delete:', error);
         setFiscalFeedback({
            kind: 'error',
            message: `Autorizacion ${range.type} eliminada localmente, pero no se pudo sincronizar ahora mismo.`
         });
      }
   };

   const updateFiscalCompliance = (updater: (current: NonNullable<BusinessConfig['fiscalCompliance']>) => NonNullable<BusinessConfig['fiscalCompliance']>) => {
      setFiscalFeedback(null);
      setBusinessConfig(prev => {
         if (!prev) return prev;
         const current = getFiscalComplianceConfig(prev);
         return {
            ...prev,
            fiscalCompliance: updater(current)
         };
      });
   };

   const updateSelectedProvider = (patch: Record<string, number | string | boolean | undefined>) => {
      updateFiscalCompliance(current => ({
         ...current,
         providers: current.providers.map(provider =>
            provider.id === current.defaultProvider
               ? { ...provider, ...patch }
               : provider
         )
      }));
   };

   const handleSaveFiscalConfig = async () => {
      if (!businessConfig) return;
      setIsSavingFiscalConfig(true);
      setFiscalFeedback(null);
      try {
         await db.save('config', businessConfig);
         window.dispatchEvent(new CustomEvent('configUpdated', { detail: businessConfig }));
         setFiscalFeedback({ kind: 'success', message: 'Politica fiscal guardada localmente.' });
      } catch (error: any) {
         console.error('❌ Error saving fiscal config:', error);
         setFiscalFeedback({ kind: 'error', message: error?.message || 'No se pudo guardar la política fiscal.' });
      } finally {
         setIsSavingFiscalConfig(false);
      }
   };

   const persistFiscalConfigSnapshot = async () => {
      if (!businessConfig) return;
      await db.save('config', businessConfig);
      window.dispatchEvent(new CustomEvent('configUpdated', { detail: businessConfig }));
   };

   const handleTestProvider = async () => {
      if (fiscalCompliance.defaultProvider === 'NONE') {
         setFiscalFeedback({ kind: 'error', message: 'Selecciona un proveedor fiscal antes de probar la conexión.' });
         return;
      }

      if (isDelegatedErpProvider) {
         const label = fiscalCompliance.defaultProvider === 'NUNEZ' ? 'Nuñez Retail e-CF' : 'DigiFact';
         setFiscalFeedback({
            kind: 'success',
            message: `${label} se valida desde ERP > Integraciones e-CF. El POS solo delega la emisión al backend ERP y no guarda token local.`
         });
         return;
      }

      setIsTestingProvider(true);
      setFiscalFeedback(null);
      try {
         const provider = fiscalCompliance.providers.find(item => item.id === fiscalCompliance.defaultProvider);
         const environment = provider?.environment ?? 0;
         const result = await testFiscalProviderConnection(
            fiscalCompliance.defaultProvider,
            environment,
            businessConfig?.companyInfo,
            provider?.credentialKey,
            {
               apiBaseUrl: provider?.apiBaseUrl,
               testUrl: provider?.testUrl,
               issueUrl: provider?.issueUrl,
               statusUrl: provider?.statusUrl
            }
         );
         setFiscalFeedback({
            kind: result.success ? 'success' : 'error',
            message: result.message || 'Prueba de conexión completada.'
         });
      } catch (error: any) {
         console.error('❌ Error testing fiscal provider:', error);
         setFiscalFeedback({ kind: 'error', message: error?.message || 'No se pudo probar el proveedor fiscal.' });
      } finally {
         setIsTestingProvider(false);
      }
   };

   const handleSaveCredential = async () => {
      const requestContext = getCredentialRequestContext();
      if (!requestContext) return;

      if (isDelegatedErpProvider) {
         const label = requestContext.providerId === 'NUNEZ' ? 'Nuñez Retail e-CF' : 'DigiFact';
         setFiscalFeedback({ kind: 'error', message: `${label} no guarda token en el POS. Administra la credencial segura desde ERP > Integraciones e-CF.` });
         return;
      }

      if (!credentialDraft.trim()) {
         setFiscalFeedback({ kind: 'error', message: 'Ingresa el Authentication Token del proveedor fiscal.' });
         return;
      }

      setIsSavingCredential(true);
      setFiscalFeedback(null);
      try {
         await persistFiscalConfigSnapshot();
         const response = await saveLocalFiscalCredential(
            requestContext.providerId,
            credentialDraft,
            requestContext.companyInfo,
            requestContext.credentialKey,
            credentialLabel
         );
         if (response.meta) {
            setCredentialMeta(response.meta);
            setCredentialLabel(response.meta.label || credentialLabel);
         } else {
            await refreshCredentialMeta();
         }
         setCredentialDraft('');
         setShowCredentialDraft(false);
         setFiscalFeedback({ kind: 'success', message: response.message || 'Credencial fiscal guardada.' });
      } catch (error: any) {
         console.error('❌ Error saving fiscal credential:', error);
         setFiscalFeedback({ kind: 'error', message: error?.message || 'No se pudo guardar la credencial fiscal.' });
      } finally {
         setIsSavingCredential(false);
      }
   };

   const handleSaveSupabaseCredential = async () => {
      const requestContext = getCredentialRequestContext();
      if (!requestContext) return;

      if (isDelegatedErpProvider) {
         const label = requestContext.providerId === 'NUNEZ' ? 'Nuñez Retail e-CF' : 'DigiFact';
         setFiscalFeedback({ kind: 'error', message: `${label} no guarda token desde el POS. Administra la credencial segura desde ERP > Integraciones e-CF.` });
         return;
      }

      if (!credentialDraft.trim()) {
         setFiscalFeedback({ kind: 'error', message: 'Ingresa el Authentication Token que deseas enviar a Supabase.' });
         return;
      }

      setIsSavingSupabaseCredential(true);
      setFiscalFeedback(null);
      try {
         await persistFiscalConfigSnapshot();
         const response = await saveSupabaseFiscalCredential(
            requestContext.providerId,
            credentialDraft,
            requestContext.companyInfo,
            requestContext.credentialKey
         );
         if (response.meta) {
            setCredentialMeta(response.meta);
            setCredentialLabel(response.meta.label || credentialLabel);
         } else {
            await refreshCredentialMeta();
         }
         setCredentialDraft('');
         setFiscalFeedback({ kind: 'success', message: response.message || 'Credencial fiscal guardada en Supabase.' });
      } catch (error: any) {
         console.error('❌ Error saving Supabase fiscal credential:', error);
         setFiscalFeedback({ kind: 'error', message: error?.message || 'No se pudo guardar la credencial en Supabase.' });
      } finally {
         setIsSavingSupabaseCredential(false);
      }
   };

   const handleDeleteLocalCredential = async () => {
      const requestContext = getCredentialRequestContext();
      if (!requestContext) return;

      if (isDelegatedErpProvider) {
         const label = requestContext.providerId === 'NUNEZ' ? 'Nuñez Retail e-CF' : 'DigiFact';
         setFiscalFeedback({ kind: 'error', message: `${label} no usa credenciales locales en el POS.` });
         return;
      }

      if (!credentialMeta?.hasLocalCredential) {
         setFiscalFeedback({ kind: 'error', message: 'No existe una credencial local para eliminar.' });
         return;
      }

      if (!await clicConfirm('¿Deseas eliminar la credencial local? Si existe una en Supabase o ENV, esa pasará a ser la fuente activa.')) {
         return;
      }

      setIsDeletingLocalCredential(true);
      setFiscalFeedback(null);
      try {
         const response = await deleteLocalFiscalCredentialRequest(
            requestContext.providerId,
            requestContext.companyInfo,
            requestContext.credentialKey
         );
         if (response.meta) {
            setCredentialMeta(response.meta);
            setCredentialLabel(response.meta.label || '');
         } else {
            await refreshCredentialMeta();
         }
         setFiscalFeedback({ kind: 'success', message: response.message || 'Credencial local eliminada.' });
      } catch (error: any) {
         console.error('❌ Error deleting local fiscal credential:', error);
         setFiscalFeedback({ kind: 'error', message: error?.message || 'No se pudo eliminar la credencial local.' });
      } finally {
         setIsDeletingLocalCredential(false);
      }
   };

   const handleDeleteSupabaseCredential = async () => {
      const requestContext = getCredentialRequestContext();
      if (!requestContext) return;

      if (isDelegatedErpProvider) {
         const label = requestContext.providerId === 'NUNEZ' ? 'Nuñez Retail e-CF' : 'DigiFact';
         setFiscalFeedback({ kind: 'error', message: `${label} no administra credenciales desde el POS.` });
         return;
      }

      if (!credentialMeta?.hasSupabaseCredential) {
         setFiscalFeedback({ kind: 'error', message: 'No existe una credencial en Supabase para eliminar.' });
         return;
      }

      if (!await clicConfirm('¿Deseas eliminar la credencial de Supabase para esta empresa/proveedor?')) {
         return;
      }

      setIsDeletingSupabaseCredential(true);
      setFiscalFeedback(null);
      try {
         const response = await deleteSupabaseFiscalCredentialRequest(
            requestContext.providerId,
            requestContext.companyInfo,
            requestContext.credentialKey
         );
         if (response.meta) {
            setCredentialMeta(response.meta);
            setCredentialLabel(response.meta.label || '');
         } else {
            await refreshCredentialMeta();
         }
         setFiscalFeedback({ kind: 'success', message: response.message || 'Credencial en Supabase eliminada.' });
      } catch (error: any) {
         console.error('❌ Error deleting Supabase fiscal credential:', error);
         setFiscalFeedback({ kind: 'error', message: error?.message || 'No se pudo eliminar la credencial en Supabase.' });
      } finally {
         setIsDeletingSupabaseCredential(false);
      }
   };

   return (
      <div className="flex flex-col h-full bg-gray-50 animate-in fade-in slide-in-from-right-10 duration-300">

         {/* Header */}
         <div className="bg-white px-8 py-6 border-b border-gray-200 flex justify-between items-center shrink-0">
            <div>
               <h1 className="text-2xl font-black text-gray-800 flex items-center gap-2">
                  <FileText className="text-slate-900" /> Document Center
               </h1>
               <p className="text-sm text-gray-500">Gestión de series y cumplimiento fiscal DGII.</p>
            </div>
            <button onClick={onClose} className="p-2 hover:bg-gray-100 rounded-full text-gray-400 transition-colors"><X size={24} /></button>
         </div>

         <div className="px-8 py-3 bg-white border-b border-gray-100 flex items-center justify-between gap-3 shrink-0">
            <div className="flex gap-3">
               <button 
                  onClick={() => setActiveSubTab('SERIES')} 
                  className={`px-5 py-2.5 text-sm font-bold rounded-xl transition-all flex items-center gap-2 outline-none focus:ring-2 focus:ring-blue-500/20 ${activeSubTab === 'SERIES' ? 'bg-blue-50 text-blue-700 shadow-sm border border-blue-200/60' : 'bg-white text-gray-500 hover:bg-gray-50 border border-gray-200 hover:border-gray-300 hover:text-gray-700'}`}
               >
                  <FileText size={18} />
                  Secuencias Internas
               </button>
               <button 
                  onClick={() => setActiveSubTab('FISCAL_POOL')} 
                  className={`px-5 py-2.5 text-sm font-bold rounded-xl transition-all flex items-center gap-2 outline-none focus:ring-2 focus:ring-indigo-500/20 ${activeSubTab === 'FISCAL_POOL' ? 'bg-indigo-50 text-indigo-700 shadow-sm border border-indigo-200/60' : 'bg-white text-gray-500 hover:bg-gray-50 border border-gray-200 hover:border-gray-300 hover:text-gray-700'}`}
               >
                  <Landmark size={18} /> 
                  Pool Fiscal DGII
               </button>
            </div>
            <button
               type="button"
               onClick={() => void handleSyncFromErp(false)}
               disabled={isSyncingFromErp}
               className="px-4 py-2 text-xs font-bold rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-60 flex items-center gap-2 transition-colors"
            >
               <RotateCcw size={14} className={isSyncingFromErp ? 'animate-spin' : ''} />
               {isSyncingFromErp ? 'Sincronizando ERP...' : 'Sincronizar ERP'}
            </button>
         </div>

         <div className="flex-1 overflow-hidden p-8">
            <div className="max-w-6xl mx-auto h-full overflow-y-auto custom-scrollbar">

               {activeSubTab === 'SERIES' && (() => {
                  const getSeriesCategory = (docTypeRaw: unknown): 'SALES' | 'INVENTORY' | 'CASH' => {
                     const dt = normalizeDocumentType(docTypeRaw);
                     if (dt === 'TICKET' || dt === 'CREDIT_NOTE' || dt === 'REFUND' || dt === 'SALE') return 'SALES';
                     if (dt.includes('INVENT') || dt.includes('ADJUST') || dt.includes('TRANSFER')) return 'INVENTORY';
                     return 'CASH';
                  };
                  const visibleSeries = seriesList.filter((series) => {
                     const cat = getSeriesCategory((series as any).documentType);
                     if (seriesCategoryFilter !== 'ALL' && cat !== seriesCategoryFilter) return false;
                     const q = seriesSearch.trim().toLowerCase();
                     if (q) {
                        const docType = normalizeDocumentType((series as any).documentType);
                        const label = DOCUMENT_TYPE_CONFIG[docType]?.label || docType;
                        const haystack = `${series.prefix || ''} ${series.name || ''} ${label}`.toLowerCase();
                        if (!haystack.includes(q)) return false;
                     }
                     return true;
                  });
                  const ticketSeries = seriesList.find((s) => normalizeDocumentType((s as any).documentType) === 'TICKET');
                  const nextTicketCode = ticketSeries
                     ? `${ticketSeries.prefix}${ticketSeries.nextNumber.toString().padStart(ticketSeries.padding || 1, '0')}`
                     : 'Sin asignar';
                  const hasErpSeries = seriesList.some((s: any) => String(s?.source || '').toUpperCase() === 'ERP_TERMINAL_CONFIG');
                  const terminalLabel = resolveTerminalLabel(activeTerminalId || terminalId);
                  const salesCount = seriesList.filter((s) => getSeriesCategory((s as any).documentType) === 'SALES').length;
                  const invCount = seriesList.filter((s) => getSeriesCategory((s as any).documentType) === 'INVENTORY').length;
                  const cashCount = seriesList.filter((s) => getSeriesCategory((s as any).documentType) === 'CASH').length;

                  return (
                  <div className="space-y-4 animate-in slide-in-from-bottom-4 pb-10">
                     {/* KPIs compactos */}
                     <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 shadow-sm">
                           <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Terminal Activa</p>
                           <p className="mt-0.5 truncate text-sm font-black text-gray-900">{terminalLabel}</p>
                        </div>
                        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 shadow-sm">
                           <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Series Asignadas</p>
                           <p className="mt-0.5 text-sm font-black text-gray-900 tabular-nums">{seriesList.length} activas</p>
                        </div>
                        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 shadow-sm">
                           <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Próximo Ticket</p>
                           <p className="mt-0.5 truncate font-mono text-sm font-black text-blue-600">{nextTicketCode}</p>
                        </div>
                        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 shadow-sm">
                           <p className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Estado Sync ERP</p>
                           <p className={`mt-0.5 text-sm font-black ${hasErpSeries ? 'text-emerald-600' : 'text-amber-600'}`}>
                              {hasErpSeries ? 'Sincronizado' : 'Local'}
                           </p>
                        </div>
                     </div>

                     {/* Barra de filtros, búsqueda y acción */}
                     <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white px-4 py-3 shadow-sm">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold">
                           {[
                              { id: 'ALL' as const, label: `Todas (${seriesList.length})` },
                              { id: 'SALES' as const, label: `Ventas y Notas (${salesCount})` },
                              { id: 'INVENTORY' as const, label: `Inventario (${invCount})` },
                              { id: 'CASH' as const, label: `Caja / Tesorería (${cashCount})` },
                           ].map((pill) => (
                              <button
                                 key={pill.id}
                                 type="button"
                                 onClick={() => setSeriesCategoryFilter(pill.id)}
                                 className={`rounded-lg px-3 py-1.5 transition ${
                                    seriesCategoryFilter === pill.id
                                       ? 'bg-blue-600 text-white shadow-sm'
                                       : 'border border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100'
                                 }`}
                              >
                                 {pill.label}
                              </button>
                           ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                           <input
                              type="text"
                              value={seriesSearch}
                              onChange={(e) => setSeriesSearch(e.target.value)}
                              placeholder="Buscar prefijo o tipo..."
                              className="h-9 w-52 rounded-xl border border-gray-200 bg-gray-50 px-3 text-xs font-semibold text-gray-800 outline-none focus:border-blue-500 focus:bg-white"
                           />
                           <button
                              type="button"
                              onClick={handleAddNewSeries}
                              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-blue-600 px-4 text-xs font-black text-white shadow-sm transition hover:bg-blue-700 active:scale-95"
                           >
                              <Plus size={16} /> Nueva Serie
                           </button>
                        </div>
                     </div>

                     {/* Grid moderno 2-3 columnas */}
                     {visibleSeries.length > 0 ? (
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                           {visibleSeries.map((series) => {
                              const docType = normalizeDocumentType((series as any).documentType);
                              const typeConfig = DOCUMENT_TYPE_CONFIG[docType] || {
                                 label: `Tipo ${docType}`,
                                 icon: FileText,
                                 color: 'slate',
                              };
                              const nextFormatted = `${series.prefix}${series.nextNumber.toString().padStart(series.padding || 1, '0')}`;
                              const originLabel = String((series as any)?.source || '').toUpperCase() === 'ERP_TERMINAL_CONFIG' ? 'ERP' : 'Local';

                              return (
                                 <div
                                    key={series.id}
                                    className="flex flex-col justify-between gap-3 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm transition hover:border-blue-300 hover:shadow-md"
                                 >
                                    <div className="flex items-start justify-between gap-2">
                                       <span className="inline-flex items-center rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 font-mono text-xs font-black text-blue-700">
                                          {series.prefix}
                                       </span>
                                       <div className="flex items-center gap-1">
                                          <span className="rounded-full border border-gray-200 bg-gray-50 px-2 py-0.5 text-[10px] font-bold text-gray-500">
                                             {typeConfig.label}
                                          </span>
                                          <button
                                             type="button"
                                             onClick={() => setEditingSeries({ ...series })}
                                             aria-label={`Editar ${series.name}`}
                                             style={{ backgroundColor: '#ffffff' }}
                                             className="rounded-lg border border-blue-200 bg-white p-1.5 text-blue-600 shadow-sm transition hover:bg-blue-50"
                                          >
                                             <Edit2 size={14} />
                                          </button>
                                          <button
                                             type="button"
                                             onClick={() => handleDeleteSeries(series.id)}
                                             aria-label={`Eliminar ${series.name}`}
                                             style={{ backgroundColor: '#ffffff' }}
                                             className="rounded-lg border border-rose-200 bg-white p-1.5 text-rose-600 shadow-sm transition hover:bg-rose-50"
                                          >
                                             <Trash2 size={14} />
                                          </button>
                                       </div>
                                    </div>
                                    <div>
                                       <h4 className="truncate text-sm font-black text-gray-900">{series.name}</h4>
                                       <p className="mt-0.5 text-[11px] font-medium text-gray-400">
                                          Longitud correlativo: {series.padding || 1} dígitos · Origen {originLabel}
                                       </p>
                                    </div>
                                    <div className="flex items-center justify-between border-t border-gray-100 pt-2.5 text-xs">
                                       <span className="font-bold text-gray-400">Próximo número</span>
                                       <span className="font-mono font-black text-blue-600">{nextFormatted}</span>
                                    </div>
                                 </div>
                              );
                           })}
                        </div>
                     ) : (
                        <div className="rounded-2xl border border-dashed border-gray-200 bg-white py-10 text-center text-sm font-medium text-gray-400">
                           No hay series internas que coincidan con el filtro actual.
                        </div>
                     )}
                  </div>
                  );
               })()}

               {activeSubTab === 'FISCAL_POOL' && (
                  <div className="space-y-8 animate-in slide-in-from-bottom-4">

                     <section className="bg-white rounded-[2.5rem] border border-gray-200 shadow-sm p-8 space-y-6">
                        <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-6">
                           <div>
                              <h3 className="text-xs font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Modo Fiscal</h3>
                              <p className="text-2xl font-black text-slate-900">Transición Legacy B a e-CF</p>
                              <p className="text-sm text-slate-500 mt-2 max-w-2xl">
                                 Define si esta empresa continúa operando con comprobantes tipo B o si los documentos nuevos deben emitirse como e-CF.
                                 El histórico existente no se altera.
                              </p>
                           </div>
                           <div className="flex gap-3">
                              <button
                                 onClick={handleTestProvider}
                                 disabled={isTestingProvider || fiscalCompliance.mode === 'NONE'}
                                 className="px-5 py-3 rounded-2xl border border-slate-200 font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                              >
                                 {isTestingProvider ? 'Probando proveedor...' : 'Probar Conexión'}
                              </button>
                              <button
                                 onClick={handleSaveFiscalConfig}
                                 disabled={!businessConfig || isSavingFiscalConfig}
                                 className="px-5 py-3 rounded-2xl bg-slate-900 text-white font-black shadow-lg hover:bg-slate-800 disabled:opacity-60"
                              >
                                 {isSavingFiscalConfig ? 'Guardando...' : 'Guardar Política Fiscal'}
                              </button>
                           </div>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                           <button
                              onClick={() => updateFiscalCompliance(current => ({ ...current, mode: 'NONE', defaultProvider: 'NONE' }))}
                              className={`p-6 rounded-[2rem] border-2 transition-all text-left ${fiscalCompliance.mode === 'NONE' ? 'bg-slate-100 border-slate-700 shadow-md ring-4 ring-slate-100' : 'bg-white border-gray-100 hover:border-slate-300'}`}
                           >
                              <p className="text-xs font-black text-slate-600 uppercase tracking-[0.2em] mb-3">Sin comprobantes</p>
                              <p className="text-lg font-black text-slate-900 mb-2">Documentos internos</p>
                              <p className="text-sm text-slate-500 leading-relaxed">
                                 Opera sin NCF, sin rangos DGII y sin bloqueo fiscal al cobrar.
                              </p>
                           </button>

                           <button
                              onClick={() => updateFiscalCompliance(current => ({ ...current, mode: 'LEGACY_B', defaultProvider: 'NONE' }))}
                              className={`p-6 rounded-[2rem] border-2 transition-all text-left ${fiscalCompliance.mode === 'LEGACY_B' ? 'bg-blue-50 border-blue-500 shadow-md ring-4 ring-blue-50' : 'bg-white border-gray-100 hover:border-blue-200'}`}
                           >
                              <p className="text-xs font-black text-blue-600 uppercase tracking-[0.2em] mb-3">Modo Actual</p>
                              <p className="text-lg font-black text-slate-900 mb-2">Comprobantes Legacy B</p>
                              <p className="text-sm text-slate-500 leading-relaxed">
                                 Mantiene `B01`, `B02` y `B04` para negocios que todavía no han migrado a e-CF.
                              </p>
                           </button>

                           <button
                              onClick={() => updateFiscalCompliance(current => ({
                                 ...current,
                                 mode: 'ECF',
                                 defaultProvider: current.defaultProvider === 'NONE' ? 'POLARIS' : current.defaultProvider
                              }))}
                              className={`p-6 rounded-[2rem] border-2 transition-all text-left ${fiscalCompliance.mode === 'ECF' ? 'bg-emerald-50 border-emerald-500 shadow-md ring-4 ring-emerald-50' : 'bg-white border-gray-100 hover:border-emerald-200'}`}
                           >
                              <p className="text-xs font-black text-emerald-600 uppercase tracking-[0.2em] mb-3">Migración</p>
                              <p className="text-lg font-black text-slate-900 mb-2">Emitir e-CF</p>
                              <p className="text-sm text-slate-500 leading-relaxed">
                                 Los documentos nuevos cambian a `E31`, `E32` y `E34`, manteniendo compatibilidad con el historial ya emitido.
                              </p>
                           </button>
                        </div>

                        {fiscalFeedback && (
                           <div className={`rounded-2xl px-4 py-3 text-sm font-bold ${fiscalFeedback.kind === 'success' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
                              {fiscalFeedback.message}
                           </div>
                        )}

                        {fiscalCompliance.mode !== 'NONE' && (
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                           <div className="md:col-span-1">
                              <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Proveedor por Defecto</label>
                              <select
                                 value={fiscalCompliance.defaultProvider}
                                 onChange={(e) => updateFiscalCompliance(current => ({ ...current, defaultProvider: e.target.value as any }))}
                                 className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                              >
                                 {fiscalCompliance.providers.map(provider => (
                                    <option key={provider.id} value={provider.id}>
                                       {provider.displayName} ({provider.id})
                                    </option>
                                 ))}
                              </select>
                           </div>

                           <div className="md:col-span-1">
                              <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Ambiente del Proveedor</label>
                              <select
                                 value={fiscalCompliance.providers.find(provider => provider.id === fiscalCompliance.defaultProvider)?.environment ?? 0}
                                 onChange={(e) => updateFiscalCompliance(current => ({
                                    ...current,
                                    providers: current.providers.map(provider =>
                                       provider.id === current.defaultProvider
                                          ? { ...provider, environment: Number(e.target.value) as any }
                                          : provider
                                    )
                                 }))}
                                 className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                              >
                                 {fiscalCompliance.defaultProvider === 'NUNEZ' ? (
                                    <>
                                       <option value={0}>0 - PreCertificación</option>
                                       <option value={1}>1 - Certificación</option>
                                       <option value={2}>2 - Producción</option>
                                    </>
                                 ) : (
                                    <>
                                       <option value={0}>Ambiente 0</option>
                                       <option value={1}>Ambiente 1</option>
                                       <option value={2}>Ambiente 2</option>
                                       <option value={3}>Ambiente 3</option>
                                    </>
                                 )}
                              </select>
                           </div>

                           {fiscalCompliance.defaultProvider === 'DIGIFACT' && (
                              <div className="md:col-span-1">
                                 <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Modo DigiFact</label>
                                 <select
                                    value={selectedFiscalProviderConfig?.deliveryMode || 'LOCAL_DIRECT'}
                                    onChange={(e) => updateSelectedProvider({ deliveryMode: e.target.value as any })}
                                    className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                 >
                                    <option value="LOCAL_DIRECT">Token local directo</option>
                                    <option value="DELEGATED_ERP">Delegado al ERP</option>
                                 </select>
                              </div>
                           )}

                           <label className="md:col-span-1 flex items-center gap-3 p-4 bg-slate-50 border border-slate-200 rounded-2xl">
                              <input
                                 type="checkbox"
                                 checked={fiscalCompliance.allowLegacyFallback}
                                 onChange={(e) => updateFiscalCompliance(current => ({ ...current, allowLegacyFallback: e.target.checked }))}
                                 className="w-5 h-5 rounded border-slate-300"
                              />
                              <div>
                                 <p className="text-sm font-black text-slate-900">Permitir fallback a Legacy</p>
                                 <p className="text-xs text-slate-500">Mantiene margen operativo mientras se completa la migración a e-CF.</p>
                              </div>
                           </label>
                        </div>
                        )}

                        {fiscalCompliance.mode !== 'NONE' && (
                        <div className="rounded-[2rem] border border-amber-200 bg-amber-50/70 p-5">
                           <div className="flex items-start justify-between gap-4">
                              <div>
                                 <p className="text-[11px] font-black text-amber-700 uppercase tracking-[0.2em] mb-2">Alertas de reserva fiscal</p>
                                 <h4 className="text-lg font-black text-slate-900">Aviso al cajero por comprobantes bajos</h4>
                                 <p className="mt-1 text-sm font-semibold text-amber-800">
                                    El aviso aparece en ventas cuando el carrito está vacío y se oculta al agregar artículos.
                                 </p>
                              </div>
                              <AlertTriangle className="h-6 w-6 shrink-0 text-amber-600" />
                           </div>

                           <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
                              <label>
                                 <span className="block text-[11px] font-black text-slate-500 uppercase tracking-[0.2em] mb-2">Avisar cuando queden</span>
                                 <input
                                    type="number"
                                    min={0}
                                    step={1}
                                    value={fiscalCompliance.reserveAlert?.quantity ?? 200}
                                    onChange={(e) => updateFiscalCompliance(current => ({
                                       ...current,
                                       reserveAlert: {
                                          ...(current.reserveAlert || {}),
                                          quantity: Math.max(0, Number(e.target.value) || 0)
                                       }
                                    }))}
                                    className="w-full p-4 bg-white border border-amber-200 rounded-2xl font-mono font-black text-slate-800"
                                 />
                                 <p className="mt-2 text-xs font-semibold text-amber-800">Cantidad de comprobantes. Usa 0 para desactivar este criterio.</p>
                              </label>

                              <label>
                                 <span className="block text-[11px] font-black text-slate-500 uppercase tracking-[0.2em] mb-2">O cuando quede menos de (%)</span>
                                 <input
                                    type="number"
                                    min={0}
                                    max={100}
                                    step={0.1}
                                    value={fiscalCompliance.reserveAlert?.percent ?? 10}
                                    onChange={(e) => updateFiscalCompliance(current => ({
                                       ...current,
                                       reserveAlert: {
                                          ...(current.reserveAlert || {}),
                                          percent: Math.max(0, Math.min(100, Number(e.target.value) || 0))
                                       }
                                    }))}
                                    className="w-full p-4 bg-white border border-amber-200 rounded-2xl font-mono font-black text-slate-800"
                                 />
                                 <p className="mt-2 text-xs font-semibold text-amber-800">Porcentaje del bloque terminal. Usa 0 para desactivar este criterio.</p>
                              </label>
                           </div>
                        </div>
                        )}

                        {selectedFiscalProviderConfig && fiscalCompliance.defaultProvider !== 'NONE' && (
                           <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                              <div className="md:col-span-4">
                                 <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Referencia de Credencial</label>
                                 <input
                                    type="text"
                                    value={selectedFiscalProviderConfig.credentialKey || ''}
                                    onChange={(e) => updateSelectedProvider({ credentialKey: e.target.value.toUpperCase() })}
                                    className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                    placeholder="Opcional. Si se deja vacío, se usará el RNC de la empresa."
                                 />
                              </div>
                              {fiscalCompliance.defaultProvider === 'DIGIFACT' && (
                                 <>
                                    <div className="md:col-span-2">
                                       <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Establecimiento / Sucursal</label>
                                       <input
                                          type="text"
                                          value={selectedFiscalProviderConfig.establishmentCode || selectedFiscalProviderConfig.branchCode || ''}
                                          onChange={(e) => updateSelectedProvider({
                                             establishmentCode: e.target.value.toUpperCase(),
                                             branchCode: e.target.value.toUpperCase()
                                          })}
                                          className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                          placeholder="Pruebas: 0001"
                                       />
                                    </div>
                                    <div className="md:col-span-2">
                                       <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Caja / Punto de Emisión</label>
                                       <input
                                          type="text"
                                          value={selectedFiscalProviderConfig.cashierCode || ''}
                                          onChange={(e) => updateSelectedProvider({ cashierCode: e.target.value.toUpperCase() })}
                                          className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                          placeholder="Pruebas: 1"
                                       />
                                    </div>
                                    <div className="md:col-span-4 rounded-2xl border border-blue-100 bg-blue-50 px-4 py-3 text-xs font-bold text-blue-800">
                                       En DigiFact pruebas solo está disponible el establecimiento <span className="font-mono">0001</span> / caja <span className="font-mono">1</span>. En producción deben coincidir con los códigos habilitados por DigiFact/Hacienda.
                                    </div>
                                 </>
                              )}
                              <div>
                                 <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Tipo Ingreso</label>
                                 <input
                                    type="number"
                                    min={1}
                                    value={selectedFiscalProviderConfig.tipoIngreso ?? 1}
                                    onChange={(e) => updateSelectedProvider({ tipoIngreso: Number(e.target.value) || 1 })}
                                    className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                 />
                              </div>
                              <div>
                                 <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Unidad Bienes</label>
                                 <input
                                    type="number"
                                    min={1}
                                    value={selectedFiscalProviderConfig.unitCodeGoods ?? 47}
                                    onChange={(e) => updateSelectedProvider({ unitCodeGoods: Number(e.target.value) || 47 })}
                                    className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                 />
                              </div>
                              <div>
                                 <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Unidad Servicios</label>
                                 <input
                                    type="number"
                                    min={1}
                                    value={selectedFiscalProviderConfig.unitCodeServices ?? 43}
                                    onChange={(e) => updateSelectedProvider({ unitCodeServices: Number(e.target.value) || 43 })}
                                    className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                 />
                              </div>
                              <div>
                                 <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Código NC</label>
                                 <input
                                    type="number"
                                    min={1}
                                    value={selectedFiscalProviderConfig.modificationCode ?? 2}
                                    onChange={(e) => updateSelectedProvider({ modificationCode: Number(e.target.value) || 2 })}
                                    className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                 />
                              </div>
                              <div className="md:col-span-4 p-4 rounded-2xl border border-dashed border-slate-200 bg-slate-50">
                                 <p className="text-xs font-bold text-slate-600">
                                    Estos defaults técnicos se envían con la venta al proveedor fiscal activo. Más adelante podremos sobrescribirlos por producto si un cliente necesita un catálogo fiscal más fino.
                                 </p>
                              </div>
                              {isDelegatedErpProvider ? (
                                 <div className="md:col-span-4 mt-2 p-5 rounded-[1.75rem] border border-emerald-200 bg-emerald-50 shadow-sm space-y-3">
                                    <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
                                       <div>
                                          <p className="text-[11px] font-black text-emerald-700 uppercase tracking-[0.2em] mb-2">Credencial administrada por ERP</p>
                                          <p className="text-sm font-bold text-emerald-900">
                                             {fiscalCompliance.defaultProvider === 'NUNEZ' ? 'Nuñez Retail e-CF' : 'DigiFact'} se configura en ERP &gt; Integraciones e-CF. El POS no guarda token ni contraseña; solo usa la referencia de credencial y delega la emisión al backend ERP.
                                          </p>
                                       </div>
                                       <div className="px-3 py-2 rounded-2xl bg-white border border-emerald-200 text-emerald-700 text-xs font-black">
                                          Delegado al ERP
                                       </div>
                                    </div>
                                    <p className="text-xs font-bold text-emerald-800">
                                       Referencia activa: <span className="font-mono">{selectedFiscalProviderConfig.credentialKey || businessConfig?.companyInfo?.rnc || 'N/D'}</span>
                                    </p>
                                 </div>
                              ) : (
                                 <div className="md:col-span-4 mt-2 p-5 rounded-[1.75rem] border border-slate-200 bg-white shadow-sm space-y-4">
                                    <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
                                       <div>
                                          <p className="text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Credenciales del Proveedor</p>
                                          <p className="text-sm font-bold text-slate-700">
                                             {fiscalCompliance.defaultProvider === 'DIGIFACT'
                                                ? 'DigiFact puede usar un token vigente o credenciales JSON para renovar token localmente. Incluye el código de establecimiento registrado en DigiFact/Hacienda. El valor nunca vuelve al navegador una vez guardado.'
                                                : <>La precedencia activa es <span className="font-mono">SQLite -&gt; Supabase -&gt; ENV</span>. El token nunca vuelve al navegador una vez guardado.</>}
                                          </p>
                                       </div>
                                       {credentialMeta?.hasCredential ? (
                                          <div className="px-3 py-2 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-black">
                                             Activa desde {credentialMeta.source || 'desconocido'}
                                          </div>
                                       ) : (
                                          <div className="px-3 py-2 rounded-2xl bg-amber-50 border border-amber-200 text-amber-700 text-xs font-black">
                                             Sin credencial resuelta
                                          </div>
                                       )}
                                    </div>

                                    <div className="flex flex-wrap gap-2">
                                       {(['sqlite', 'supabase', 'env'] as const).map(source => {
                                          const isAvailable = credentialMeta?.availableSources?.includes(source);
                                          return (
                                             <span
                                                key={source}
                                                className={`px-3 py-2 rounded-2xl text-[11px] font-black border ${isAvailable ? 'bg-slate-900 text-white border-slate-900' : 'bg-slate-50 text-slate-400 border-slate-200'}`}
                                             >
                                                {FISCAL_CREDENTIAL_SOURCE_LABELS[source]}
                                             </span>
                                          );
                                       })}
                                    </div>

                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                       <div>
                                          <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">Etiqueta</label>
                                          <input
                                             type="text"
                                             value={credentialLabel}
                                             onChange={(e) => setCredentialLabel(e.target.value)}
                                             className="w-full p-4 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-800"
                                             placeholder="Ej. Proveedor demo Naco"
                                          />
                                       </div>
                                       <div>
                                          <label className="block text-[11px] font-black text-slate-400 uppercase tracking-[0.2em] mb-2">
                                             {fiscalCompliance.defaultProvider === 'DIGIFACT' ? 'Token / Credenciales DigiFact' : 'Authentication Token'}
                                          </label>
                                          <div className="relative">
                                             <input
                                                type={showCredentialDraft ? 'text' : 'password'}
                                                value={credentialDraft}
                                                onChange={(e) => setCredentialDraft(e.target.value)}
                                                disabled={hasLockedLocalCredential || isSavingCredential}
                                                className={`w-full p-4 pr-14 rounded-2xl font-bold border transition-colors ${
                                                   hasLockedLocalCredential
                                                      ? 'bg-slate-100 border-slate-200 text-slate-400 cursor-not-allowed'
                                                      : 'bg-slate-50 border-slate-200 text-slate-800'
                                                }`}
                                                placeholder={hasLockedLocalCredential ? 'Credencial local activa. Usa Eliminar Local para reemplazarla.' : fiscalCompliance.defaultProvider === 'DIGIFACT' ? 'Token o {"taxId":"132752155","username":"USER","password":"...","establishmentCode":"0001","cashierCode":"1"}' : 'Pega aquí el token del proveedor'}
                                             />
                                             <button
                                                type="button"
                                                disabled={hasLockedLocalCredential}
                                                onClick={() => setShowCredentialDraft((prev) => !prev)}
                                                className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                                                aria-label={showCredentialDraft ? 'Ocultar token' : 'Mostrar token'}
                                             >
                                                {showCredentialDraft ? <EyeOff size={18} /> : <Eye size={18} />}
                                             </button>
                                          </div>
                                          {hasLockedLocalCredential && (
                                             <p className="mt-2 text-xs font-bold text-slate-500">
                                                La credencial ya está guardada en SQLite. Usa <span className="font-black">Eliminar Local</span> para ingresar un nuevo token.
                                             </p>
                                          )}
                                          {fiscalCompliance.defaultProvider === 'DIGIFACT' && !hasLockedLocalCredential && (
                                             <p className="mt-2 text-xs font-bold text-slate-500">
                                                Según la documentación DigiFact, el login usa <span className="font-mono">Username</span>/<span className="font-mono">Password</span>; <span className="font-mono">establishmentCode</span> y <span className="font-mono">cashierCode</span> deben coincidir con la sucursal/caja registrada en DigiFact/Hacienda.
                                             </p>
                                          )}
                                       </div>
                                    </div>

                                    {credentialMeta?.supportsSupabaseWrite === false && (
                                       <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-bold text-amber-700">
                                          El backend todavía no tiene `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY`, así que por ahora solo se puede guardar localmente.
                                       </div>
                                    )}

                                    <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
                                       <div className="text-xs text-slate-500 space-y-1">
                                          <p>Clave resuelta: {credentialMeta?.resolvedCredentialKey || selectedFiscalProviderConfig.credentialKey || businessConfig?.companyInfo?.rnc || 'N/D'}</p>
                                          <p>Fuentes detectadas: {credentialMeta?.availableSources?.length ? credentialMeta.availableSources.map(source => FISCAL_CREDENTIAL_SOURCE_LABELS[source]).join(', ') : 'Ninguna'}</p>
                                          <p>Última actualización local: {credentialMeta?.updatedAt ? new Date(credentialMeta.updatedAt).toLocaleString() : 'No registrada localmente'}</p>
                                       </div>
                                       <div className="flex flex-wrap gap-3">
                                          <button
                                             onClick={handleSaveCredential}
                                             disabled={isSavingCredential || hasLockedLocalCredential}
                                             className="px-5 py-3 rounded-2xl bg-emerald-600 text-white font-black shadow-lg hover:bg-emerald-700 disabled:opacity-60"
                                          >
                                             {isSavingCredential ? 'Guardando local...' : hasLockedLocalCredential ? 'Guardado en SQLite' : 'Guardar Local'}
                                          </button>
                                          <button
                                             onClick={handleSaveSupabaseCredential}
                                             disabled={isSavingSupabaseCredential || !credentialMeta?.supportsSupabaseWrite}
                                             className="px-5 py-3 rounded-2xl bg-slate-900 text-white font-black shadow-lg hover:bg-slate-800 disabled:opacity-60"
                                          >
                                             {isSavingSupabaseCredential ? 'Guardando en Supabase...' : 'Guardar en Supabase'}
                                          </button>
                                          <button
                                             onClick={handleDeleteLocalCredential}
                                             disabled={isDeletingLocalCredential || !credentialMeta?.hasLocalCredential}
                                             className="px-5 py-3 rounded-2xl border border-slate-200 font-black text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                                          >
                                             {isDeletingLocalCredential ? 'Eliminando local...' : 'Eliminar Local'}
                                          </button>
                                          <button
                                             onClick={handleDeleteSupabaseCredential}
                                             disabled={isDeletingSupabaseCredential || !credentialMeta?.hasSupabaseCredential}
                                             className="px-5 py-3 rounded-2xl border border-slate-200 font-black text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                                          >
                                             {isDeletingSupabaseCredential ? 'Eliminando Supabase...' : 'Eliminar Supabase'}
                                          </button>
                                       </div>
                                    </div>
                                 </div>
                              )}
                           </div>
                        )}

                     </section>

                     {/* SECCIÓN ÚNICA UNIFICADA: Consumo y Autorizaciones DGII Vigentes */}
                     <section className="rounded-3xl border border-gray-200 bg-white shadow-sm overflow-hidden mb-16">
                        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-6 py-4">
                           <div>
                              <h2 className="text-lg font-black text-gray-800">Consumo y Autorizaciones DGII Vigentes</h2>
                              <p className="text-xs text-gray-500">
                                 Vista unificada por tipo fiscal: bloque asignado a la terminal, consumidos, disponibles y vencimiento.
                              </p>
                           </div>
                           <button
                              type="button"
                              onClick={() => fiscalCompliance.mode !== 'NONE' && setIsAddingRange(true)}
                              disabled={fiscalCompliance.mode === 'NONE'}
                              className={`px-4 py-2 rounded-xl text-xs font-black flex items-center gap-1.5 transition-all ${
                                 fiscalCompliance.mode === 'NONE'
                                    ? 'bg-slate-200 text-slate-500 cursor-not-allowed'
                                    : 'bg-indigo-600 text-white shadow-sm hover:bg-indigo-700 active:scale-95'
                              }`}
                           >
                              <Plus size={16} /> {fiscalCompliance.mode === 'NONE' ? 'No Fiscal' : 'Cargar Nuevo Rango'}
                           </button>
                        </div>

                        {fiscalCompliance.mode === 'NONE' ? (
                           <div className="p-6">
                              <div className="bg-slate-900 text-white p-5 rounded-2xl flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
                                 <div className="flex items-center gap-3">
                                    <div className="p-3 rounded-xl bg-white/10 text-white">
                                       <ShieldCheck size={22} />
                                    </div>
                                    <div>
                                       <span className="px-2 py-0.5 bg-white text-slate-900 text-[10px] font-black rounded uppercase">No Fiscal</span>
                                       <h3 className="font-black text-base mt-1">Modo sin comprobantes fiscales</h3>
                                       <p className="text-xs text-slate-300">Esta terminal emite documentos internos y no requiere lotes DGII/NCF.</p>
                                    </div>
                                 </div>
                              </div>
                           </div>
                        ) : (
                           <>
                              <div className="overflow-x-auto">
                                 <table className="w-full min-w-[840px] border-collapse text-left text-xs tabular-nums">
                                    <thead className="border-b border-gray-100 bg-slate-50 text-[10px] font-black uppercase tracking-wider text-gray-500">
                                       <tr>
                                          <th className="px-4 py-3">Tipo</th>
                                          <th className="px-4 py-3">Bloque / Rango</th>
                                          <th className="px-4 py-3 text-right">Próximo</th>
                                          <th className="px-4 py-3 text-right">Consumidos</th>
                                          <th className="px-4 py-3 text-right">Disponibles</th>
                                          <th className="px-4 py-3">Uso</th>
                                          <th className="px-4 py-3">Vencimiento</th>
                                          <th className="px-4 py-3 text-center">Estado</th>
                                          <th className="px-4 py-3 text-right">Acciones</th>
                                       </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-100">
                                       {fiscalRanges.map((range) => {
                                          const allocationDetails = allocationStatsByType.get(range.type);
                                          const rawUsedInCajas = Math.max(0, range.currentGlobal - (range.startNumber - 1));
                                          const totalAutorizado = Math.max(0, range.endNumber - range.startNumber + 1);
                                          const usedInCajas = totalAutorizado > 0 ? Math.min(rawUsedInCajas, totalAutorizado) : 0;
                                          const disponiblesEnServidor = Math.max(0, totalAutorizado - usedInCajas);
                                          const canDeleteRange = rawUsedInCajas === 0;

                                          const blockStart = allocationDetails ? allocationDetails.allocation.reservedStart : range.startNumber;
                                          const blockEnd = allocationDetails ? allocationDetails.allocation.reservedEnd : range.endNumber;
                                          const blockTotal = Math.max(0, blockEnd - blockStart + 1);
                                          const consumed = allocationDetails ? allocationDetails.consumed : (fiscalConsumption[range.type] || usedInCajas);
                                          const remaining = allocationDetails ? allocationDetails.remaining : disponiblesEnServidor;
                                          const progressPct = blockTotal > 0 ? Math.min((consumed / blockTotal) * 100, 100) : 0;
                                          const padLength = String(range.prefix || range.type || '').trim().toUpperCase().startsWith('E') ? 10 : 8;
                                          const nextNumber = allocationDetails
                                             ? (allocationDetails.currentNumber <= blockEnd
                                                ? `${range.prefix}${allocationDetails.currentNumber.toString().padStart(padLength, '0')}`
                                                : 'Agotado')
                                             : `${range.prefix}${Math.max(range.startNumber, range.currentGlobal).toString().padStart(padLength, '0')}`;

                                          return (
                                             <tr key={range.id} className={`transition hover:bg-slate-50/70 ${range.isActive ? '' : 'opacity-55'}`}>
                                                <td className="px-4 py-3">
                                                   <div className="flex items-center gap-1.5">
                                                      <span className="rounded bg-indigo-600 px-2 py-0.5 text-[10px] font-black text-white">{range.type}</span>
                                                      {allocationDetails && (
                                                         <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[9px] font-black text-emerald-700">Bloque</span>
                                                      )}
                                                   </div>
                                                </td>
                                                <td className="px-4 py-3 font-mono font-bold text-gray-700">
                                                   {blockStart.toLocaleString()} — {blockEnd.toLocaleString()}
                                                </td>
                                                <td className="px-4 py-3 text-right font-mono font-black text-indigo-700">{nextNumber}</td>
                                                <td className="px-4 py-3 text-right font-bold text-gray-800">{consumed.toLocaleString()}</td>
                                                <td className={`px-4 py-3 text-right font-black ${remaining < Math.max(1, blockTotal * 0.1) ? 'text-rose-600' : 'text-emerald-600'}`}>
                                                   {remaining.toLocaleString()}
                                                </td>
                                                <td className="px-4 py-3 w-36">
                                                   <div className="flex items-center gap-2">
                                                      <div className="h-1.5 flex-1 rounded-full bg-gray-100 overflow-hidden">
                                                         <div className="h-full bg-indigo-600" style={{ width: `${progressPct}%` }} />
                                                      </div>
                                                      <span className="text-[11px] font-bold text-gray-600">{progressPct.toFixed(1)}%</span>
                                                   </div>
                                                </td>
                                                <td className="px-4 py-3 font-medium text-gray-600">{formatFiscalDate(range.expiryDate)}</td>
                                                <td className="px-4 py-3 text-center">
                                                   <button
                                                      type="button"
                                                      onClick={() => handleToggleRange(range.id)}
                                                      className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase transition ${
                                                         range.isActive
                                                            ? 'border border-emerald-200 bg-emerald-50 text-emerald-700'
                                                            : 'border border-gray-200 bg-gray-100 text-gray-500'
                                                      }`}
                                                   >
                                                      {range.isActive ? 'Activo' : 'Inactivo'}
                                                   </button>
                                                </td>
                                                <td className="px-4 py-3 text-right">
                                                   <div className="inline-flex items-center gap-1.5">
                                                      <button
                                                         type="button"
                                                         onClick={() => setFiscalRangeDetail(range)}
                                                         className="rounded-lg border border-gray-200 px-2 py-1 text-[10px] font-black text-blue-600 hover:bg-blue-50"
                                                      >
                                                         Detalle
                                                      </button>
                                                      <button
                                                         type="button"
                                                         onClick={() => handleDeleteRange(range.id)}
                                                         disabled={!canDeleteRange}
                                                         style={{ backgroundColor: '#ffffff' }}
                                                         title={canDeleteRange ? 'Eliminar autorización' : 'No se puede eliminar un rango con comprobantes consumidos'}
                                                         className={`rounded-lg border p-1.5 shadow-sm transition ${canDeleteRange ? 'border-rose-200 bg-white text-rose-600 hover:bg-rose-50' : 'border-gray-200 bg-white text-gray-300 cursor-not-allowed'}`}
                                                      >
                                                         <Trash2 size={15} />
                                                      </button>
                                                   </div>
                                                </td>
                                             </tr>
                                          );
                                       })}
                                       {fiscalRanges.length === 0 && (
                                          <tr>
                                             <td colSpan={9} className="px-4 py-10 text-center text-sm font-medium text-gray-400">
                                                No hay autorizaciones DGII cargadas para esta terminal.
                                             </td>
                                          </tr>
                                       )}
                                    </tbody>
                                 </table>
                              </div>
                              {fiscalRanges.map((range) => {
                                 const allocationDetails = allocationStatsByType.get(range.type);
                                 const terminalTotal = allocationDetails
                                    ? Math.max(0, allocationDetails.allocation.reservedEnd - allocationDetails.allocation.reservedStart + 1)
                                    : 0;
                                 const terminalReserveAlert = allocationDetails
                                    ? getFiscalReserveAlert(allocationDetails.remaining, terminalTotal, fiscalCompliance)
                                    : null;
                                 if (!terminalReserveAlert) return null;
                                 return (
                                    <div
                                       key={`alert-${range.id}`}
                                       className={`mx-4 my-3 flex items-start gap-2.5 rounded-2xl border px-4 py-3 text-xs font-bold ${
                                          terminalReserveAlert.tone === 'critical'
                                             ? 'border-rose-200 bg-rose-50 text-rose-700'
                                             : 'border-amber-200 bg-amber-50 text-amber-800'
                                       }`}
                                    >
                                       <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                                       <span>{range.type}: {terminalReserveAlert.message}</span>
                                    </div>
                                 );
                              })}
                           </>
                        )}
                     </section>
                  </div>
               )}

            </div>
         </div>

         {/* MODAL DETALLE DE RESERVAS FISCALES */}
         {fiscalRangeDetail && (
            <div className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
               <div className="bg-white rounded-[2.5rem] w-full max-w-5xl shadow-2xl overflow-hidden animate-in zoom-in-95">
                  <div className="p-6 border-b bg-gray-50 flex justify-between items-start gap-4">
                     <div>
                        <p className="text-[10px] font-black uppercase tracking-[0.2em] text-blue-600">Detalle de cajas</p>
                        <h3 className="mt-1 text-2xl font-black text-gray-800">
                           {fiscalRangeDetail.type} · {fiscalRangeDetail.prefix}-XXXXXXX
                        </h3>
                        <p className="mt-1 text-sm font-semibold text-gray-500">
                           Rango base {fiscalRangeDetail.startNumber.toLocaleString()} - {fiscalRangeDetail.endNumber.toLocaleString()} · Vence {new Date(fiscalRangeDetail.expiryDate).toLocaleDateString()}
                        </p>
                     </div>
                     <button onClick={() => setFiscalRangeDetail(null)} className="p-2 hover:bg-gray-200 rounded-full"><X size={20} /></button>
                  </div>

                  <div className="max-h-[70vh] overflow-auto p-6">
                     {fiscalRangeDetailRows.length === 0 ? (
                        <div className="rounded-3xl border border-dashed border-gray-200 bg-gray-50 p-8 text-center">
                           <p className="text-lg font-black text-gray-700">No hay reservas terminales para este tipo.</p>
                           <p className="mt-2 text-sm font-semibold text-gray-500">
                              Las reservas se crean desde ERP en Terminales &gt; Lotes Fiscales &gt; Reservar bloque por tipo.
                           </p>
                        </div>
                     ) : (
                        <div className="space-y-3">
                           {fiscalRangeDetailRows.map(({ allocation, nextLabel, total, consumed, remaining, alert }) => (
                              <div key={allocation.id} className="rounded-3xl border border-gray-100 bg-white p-5 shadow-sm">
                                 <div className="grid gap-4 md:grid-cols-6">
                                    <div>
                                       <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Terminal</p>
                                       <p className="mt-1 font-black text-gray-800">{resolveTerminalLabel(allocation.terminalId)}</p>
                                    </div>
                                    <div>
                                       <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Bloque</p>
                                       <p className="mt-1 font-mono font-black text-gray-800">
                                          {allocation.reservedStart.toLocaleString()} - {allocation.reservedEnd.toLocaleString()}
                                       </p>
                                    </div>
                                    <div>
                                       <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Próximo</p>
                                       <p className="mt-1 font-mono font-black text-emerald-700">{nextLabel}</p>
                                    </div>
                                    <div>
                                       <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Consumidos</p>
                                       <p className="mt-1 font-black text-gray-800">{consumed.toLocaleString()} / {total.toLocaleString()}</p>
                                    </div>
                                    <div>
                                       <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Restantes</p>
                                       <p className={`mt-1 font-black ${alert ? 'text-amber-600' : 'text-emerald-700'}`}>
                                          {remaining.toLocaleString()}
                                       </p>
                                    </div>
                                    <div>
                                       <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Estado</p>
                                       <p className="mt-1 font-black text-gray-800">{allocation.status}</p>
                                    </div>
                                 </div>

                                 {alert && (
                                    <div className={`mt-4 flex items-start gap-3 rounded-2xl border px-4 py-3 text-sm font-bold ${
                                       alert.tone === 'critical'
                                          ? 'border-rose-200 bg-rose-50 text-rose-700'
                                          : 'border-amber-200 bg-amber-50 text-amber-800'
                                    }`}>
                                       <AlertTriangle size={18} className="mt-0.5 shrink-0" />
                                       <span>{alert.message}</span>
                                    </div>
                                 )}
                              </div>
                           ))}
                        </div>
                     )}
                  </div>
               </div>
            </div>
         )}

         {/* MODAL EDITAR/NUEVA SERIE INTERNA */}
         {editingSeries && (
            <div className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
               <div className="bg-white rounded-[2.5rem] w-full max-w-lg shadow-2xl overflow-hidden animate-in zoom-in-95">
                  <div className="p-6 border-b bg-gray-50 flex justify-between items-center">
                     <h3 className="text-xl font-black text-gray-800">{seriesList.some(s => s.id === editingSeries.id) ? 'Editar Secuencia' : 'Nueva Secuencia'}</h3>
                     <button onClick={() => setEditingSeries(null)} className="p-2 hover:bg-gray-200 rounded-full"><X size={20} /></button>
                  </div>
                  <div className="p-8 space-y-6">
                     <div>
                        <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Tipo de Documento</label>
                        <select
                           value={editingSeries.documentType}
                           onChange={e => setEditingSeries({ ...editingSeries, documentType: e.target.value as any })}
                           className="w-full p-4 bg-gray-50 border border-gray-200 rounded-xl font-bold"
                        >
                           <optgroup label="Ventas">
                              <option value="TICKET">Ticket de Venta</option>
                              <option value="REFUND">Devolución / Abono</option>
                              <option value="VOID">Anulación</option>
                           </optgroup>
                           <optgroup label="Inventario">
                              <option value="TRANSFER">Traspaso entre Almacenes</option>
                              <option value="ADJUSTMENT_IN">Ajuste Positivo</option>
                              <option value="ADJUSTMENT_OUT">Ajuste Negativo</option>
                              <option value="PURCHASE">Compra a Proveedor</option>
                              <option value="PRODUCTION">Producción/Ensamblaje</option>
                           </optgroup>
                           <optgroup label="Efectivo">
                              <option value="CASH_IN">Entrada de Efectivo</option>
                              <option value="CASH_OUT">Salida de Efectivo</option>
                              <option value="CASH_DEPOSIT">Depósito Bancario</option>
                              <option value="CASH_WITHDRAWAL">Retiro de Caja</option>
                           </optgroup>
                           <optgroup label="Cierres">
                              <option value="Z_REPORT">Cierre de Caja (Z)</option>
                              <option value="X_REPORT">Corte Parcial (X)</option>
                           </optgroup>
                           <optgroup label="Cuentas">
                              <option value="RECEIVABLE">Cuenta por Cobrar</option>
                              <option value="PAYABLE">Cuenta por Pagar</option>
                              <option value="PAYMENT_IN">Cobro Recibido</option>
                              <option value="PAYMENT_OUT">Pago Realizado</option>
                           </optgroup>
                        </select>
                     </div>
                     <div>
                        <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Nombre de la Serie</label>
                        <input
                           type="text"
                           value={editingSeries.name}
                           onChange={e => setEditingSeries({ ...editingSeries, name: e.target.value })}
                           placeholder="Ej. Ticket Caja 1"
                           className="w-full p-4 bg-gray-50 border border-gray-200 rounded-xl font-bold"
                        />
                     </div>
                     <div className="grid grid-cols-2 gap-4">
                        <div>
                           <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Prefijo</label>
                           <input
                              type="text"
                              value={editingSeries.prefix}
                              onChange={e => setEditingSeries({ ...editingSeries, prefix: e.target.value.toUpperCase() })}
                              placeholder="Ej. TCK01"
                              className="w-full p-4 bg-gray-50 border border-gray-200 rounded-xl font-mono font-bold"
                           />
                        </div>
                        <div>
                           <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Próximo Número</label>
                           <input
                              type="number"
                              value={editingSeries.nextNumber}
                              onChange={e => setEditingSeries({ ...editingSeries, nextNumber: parseInt(e.target.value) || 1 })}
                              className="w-full p-4 bg-gray-50 border border-gray-200 rounded-xl font-mono font-bold text-blue-600"
                           />
                        </div>
                     </div>
                     <div>
                        <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Unidad de Negocio (Opcional)</label>
                        <input
                           type="text"
                           value={editingSeries.businessUnit || ''}
                           onChange={e => setEditingSeries({ ...editingSeries, businessUnit: e.target.value })}
                           placeholder="Ej. Tienda Norte, Caja Express"
                           className="w-full p-4 bg-gray-50 border border-gray-200 rounded-xl font-bold"
                        />
                     </div>
                     <div>
                        <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Relleno de ceros (Padding)</label>
                        <select
                           value={editingSeries.padding}
                           onChange={e => setEditingSeries({ ...editingSeries, padding: parseInt(e.target.value) })}
                           className="w-full p-4 bg-gray-50 border border-gray-200 rounded-xl font-bold"
                        >
                           <option value={0}>Sin ceros</option>
                           <option value={4}>4 dígitos (0001)</option>
                           <option value={6}>6 dígitos (000001)</option>
                           <option value={8}>8 dígitos (00000001)</option>
                        </select>
                     </div>
                  </div>
                  <div className="p-6 bg-gray-50 border-t flex gap-3">
                     <button onClick={() => setEditingSeries(null)} className="flex-1 py-3 text-gray-500 font-bold">Cancelar</button>
                     <button onClick={handleSaveInternalSeries} className="flex-[2] py-3 bg-blue-600 text-white rounded-xl font-black shadow-lg">Confirmar Serie</button>
                  </div>
               </div>
            </div>
         )}

         {/* MODAL AGREGAR RANGO FISCAL */}
         {isAddingRange && (
            <div className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
               <div className="bg-white rounded-[2.5rem] w-full max-w-lg shadow-2xl overflow-hidden animate-in zoom-in-95">
                  <div className="p-6 border-b bg-gray-50 flex justify-between items-center">
                     <h3 className="text-xl font-black text-gray-800">Cargar Autorización DGII</h3>
                     <button onClick={() => setIsAddingRange(false)} className="p-2 hover:bg-gray-200 rounded-full"><X size={20} /></button>
                  </div>
                  <div className="p-8 space-y-6">
                     <div className="grid grid-cols-2 gap-4">
                        <div>
                           <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Tipo Comprobante</label>
                           <select
                              value={newRange.type}
                              onChange={(e) => setNewRange({ ...newRange, type: e.target.value as any, prefix: e.target.value })}
                              className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl font-bold"
                           >
                              {SUPPORTED_FISCAL_CODES.map(type => (
                                 <option key={type} value={type}>{FISCAL_DOCUMENT_LABELS[type]} ({type})</option>
                              ))}
                           </select>
                        </div>
                        <div>
                           <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Prefijo</label>
                           <input type="text" value={newRange.prefix} disabled className="w-full p-3 bg-gray-100 border border-gray-200 rounded-xl font-mono text-gray-500" />
                        </div>
                     </div>
                     <div className="grid grid-cols-2 gap-4">
                        <div>
                           <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Del número (Inicio)</label>
                           <input type="number" value={newRange.startNumber} onChange={e => setNewRange({ ...newRange, startNumber: parseInt(e.target.value) })} className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl font-mono font-bold" />
                        </div>
                        <div>
                           <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Al número (Fin)</label>
                           <input type="number" value={newRange.endNumber} onChange={e => setNewRange({ ...newRange, endNumber: parseInt(e.target.value) })} className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl font-mono font-bold" />
                        </div>
                     </div>
                     <div>
                        <label className="block text-xs font-bold text-gray-400 uppercase mb-1">Vencimiento</label>
                        <input type="date" value={newRange.expiryDate} onChange={e => setNewRange({ ...newRange, expiryDate: e.target.value })} className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl font-bold" />
                     </div>
                  </div>
                  <div className="p-6 bg-gray-50 border-t flex gap-3">
                      <button onClick={() => setIsAddingRange(false)} className="flex-1 py-3 text-gray-500 font-bold">Cancelar</button>
                     <button
                        onClick={handleSaveRange}
                        disabled={isSavingRange}
                        className={`flex-[2] py-3 rounded-xl font-black shadow-lg transition-all ${isSavingRange ? 'bg-indigo-300 text-white cursor-wait' : 'bg-indigo-600 text-white'}`}
                     >
                        {isSavingRange ? 'Guardando...' : 'Guardar Autorización'}
                     </button>
                  </div>
               </div>
            </div>
         )}

      </div>
   );
};

export default DocumentSettings;
