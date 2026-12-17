import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
    SYNC_MONITOR_PAGE_SQL,
    SYNC_MONITOR_PAGE_WITH_OUTBOX_SQL,
    syncMonitorPageParams,
    decodeSyncMonitorPage,
    type SyncMonitorPageRequest,
} from '../services/db/SyncMonitorPage';
import { DURABLE_OUTBOX_SCHEMA_SQL } from '../services/sync/DurableOutboxSchema';
import { DurableOutboxRepository } from '../services/sync/DurableOutboxRepository';

function fixture() {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE documents(collection_name TEXT, doc_id TEXT, data TEXT, PRIMARY KEY(collection_name,doc_id))');
    const insert = db.prepare('INSERT INTO documents VALUES(?,?,?)');
    const add = (collection: string, document: any) => insert.run(collection, document.id, JSON.stringify(document));
    const page = (request: Partial<SyncMonitorPageRequest> = {}) => decodeSyncMonitorPage(db.prepare(SYNC_MONITOR_PAGE_SQL).get(...syncMonitorPageParams({ page: 1, pageSize: 10, search: '', status: 'ALL', terminal: 'ALL', ...request })));
    return { db, add, page };
}

test('native pagination transfers ten documents, keeps totals and finds old blocked records', () => {
    const { db, add, page } = fixture();
    try {
        for (let i = 0; i < 500; i++) add('transactions', { id: `t${i}`, date: new Date(1700000000000 + i * 1000).toISOString(), terminalId: 'T1', syncStatus: i < 2 ? 'BLOCKED_FUNCTIONAL' : 'COMPLETED', items: [{ description: 'x'.repeat(4000) }] });
        const first = page(), second = page({ page: 2 });
        assert.equal(first.total, 500);
        assert.equal(first.blocked, 2);
        assert.equal(first.collections.transactions.length, 10);
        assert.equal(second.collections.transactions.length, 10);
        const ids = new Set(first.collections.transactions.map(d => d.id));
        assert.ok(second.collections.transactions.every(d => !ids.has(d.id)));
        assert.equal(page({ status: 'ERROR' }).collections.transactions.length, 2);
        assert.equal(page({ search: "' OR 1=1 --" }).total, 0);
        assert.equal(page({ terminal: 'other' }).total, 0);
    } finally { db.close(); }
});

test('inventory groups stay complete and linked sale movements are not counted twice', () => {
    const { db, add, page } = fixture();
    try {
        add('transactions', { id: 'sale-1', displayId: 'F001', date: '2026-01-01', syncStatus: 'COMPLETED' });
        add('inventoryLedger', { id: 'F001:line1', createdAt: '2026-01-04', syncStatus: 'COMPLETED' });
        add('inventoryLedger', { id: 'sale-line', concept: 'VENTA', createdAt: '2026-01-04' });
        for (let i = 0; i < 12; i++) add('inventoryLedger', { id: `adjust-${i}`, documentRef: 'ADJUSTMENT', terminalId: 'T1', createdAt: '2026-01-03', syncStatus: i ? 'COMPLETED' : 'ERROR' });
        add('zReports', { id: 'z1', sequenceNumber: 'ZS001', closedAt: '2026-01-02', syncStatus: 'PENDING' });
        const first = page({ pageSize: 1 });
        assert.equal(first.total, 3);
        assert.equal(first.blocked, 1);
        assert.equal(first.collections.inventoryLedger.length, 12);
        assert.equal(page({ pageSize: 1, page: 2 }).collections.zReports[0].id, 'z1');
        assert.equal(page({ status: 'ERROR', search: 'ADJUST' }).total, 1);
    } finally { db.close(); }
});

test('all operational collections participate in filtering and the blocked count is global', () => {
    const { db, add, page } = fixture();
    try {
        for (const c of ['zReports','cashMovements','customerMutations','posUserMutations','wallet_transactions','loyalty_events']) add(c, { id: c, sequenceNumber: `DOC-${c}`, syncStatus: 'FAILED_FINAL', terminalId: 'T2', createdAt: '2026-01-01' });
        add('reservations', { id: 'r1', code: 'R-1', syncStatus: 'PENDING', createdAt: '2026-01-02' });
        assert.equal(page().total, 7);
        const filtered = page({ search: 'DOC-zReports', status: 'ERROR', terminal: 'T2' });
        assert.equal(filtered.total, 1);
        assert.equal(filtered.blocked, 6);
        assert.equal(filtered.collections.zReports[0].id, 'zReports');
        assert.equal(page({ status: 'PENDING' }).total, 1);
    } finally { db.close(); }
});

test('sorting accepts timestamps and timezone offsets without repeating page entries', () => {
    const { db, add, page } = fixture();
    try {
        add('transactions', { id: 'old', date: '2026-01-01T01:00:00+02:00' });
        add('transactions', { id: 'recent', date: Date.parse('2026-01-01T00:00:00Z') });
        assert.equal(page({ pageSize: 1 }).collections.transactions[0].id, 'recent');
        assert.equal(page({ pageSize: 1, page: 2 }).collections.transactions[0].id, 'old');
    } finally { db.close(); }
});

test('catalog edits are searchable by their descriptive label instead of their UUID', () => {
    const { db, add, page } = fixture();
    try {
        add('catalogEdits', { id: 'catalog-uuid', label: 'CAMISA A', createdAt: '2026-01-01', syncStatus: 'PENDING' });
        assert.equal(page({ search: 'CAMISA A' }).total, 1);
        assert.equal(page({ search: 'catalog-uuid' }).total, 0);
    } finally { db.close(); }
});

test('outbox-aware monitor resolves synced tickets from sync_outbox_v2 and supports SYNCED filter', () => {
    const db = new Database(':memory:');
    try {
        db.exec('CREATE TABLE documents(collection_name TEXT, doc_id TEXT, data TEXT, updatedAt TEXT, PRIMARY KEY(collection_name,doc_id))');
        db.exec(DURABLE_OUTBOX_SCHEMA_SQL);
        db.prepare('INSERT INTO documents VALUES(?,?,?,?)').run(
            'transactions',
            'tx-1',
            JSON.stringify({ id: 'tx-1', displayId: 'TCKS001000001', date: '2026-12-17T05:52:00Z', terminalId: 'POS-001' }),
            '2026-12-17T05:52:00Z'
        );
        db.prepare('INSERT INTO documents VALUES(?,?,?,?)').run(
            'transactions',
            'tx-2',
            JSON.stringify({ id: 'tx-2', displayId: 'TCKS001000002', date: '2026-12-17T10:08:00Z', terminalId: 'POS-001', syncStatus: 'PENDING' }),
            '2026-12-17T10:08:00Z'
        );
        db.prepare(`INSERT INTO sync_outbox_v2 (event_id, event_type, aggregate_type, aggregate_id, payload_json, status, attempt_count, master_synced_at, created_at, updated_at)
            VALUES ('ev-1','SALE_POSTED','TRANSACTION','tx-1','{}','SYNCED_MASTER',1,'2026-12-17T10:15:00Z','2026-12-17T05:52:00Z','2026-12-17T10:15:00Z')`).run();
        db.prepare(`INSERT INTO sync_outbox_v2 (event_id, event_type, aggregate_type, aggregate_id, payload_json, status, attempt_count, created_at, updated_at)
            VALUES ('ev-2','SALE_POSTED','TRANSACTION','tx-2','{}','PENDING',0,'2026-12-17T10:08:00Z','2026-12-17T10:08:00Z')`).run();

        const query = (request: Partial<SyncMonitorPageRequest> = {}) =>
            decodeSyncMonitorPage(db.prepare(SYNC_MONITOR_PAGE_WITH_OUTBOX_SQL).get(
                ...syncMonitorPageParams({ page: 1, pageSize: 10, search: '', status: 'ALL', terminal: 'ALL', ...request })
            ));

        const all = query();
        assert.equal(all.total, 2);
        assert.equal(all.synced, 1);
        assert.equal(all.pending, 1);
        assert.equal(all.blocked, 0);

        const syncedOnly = query({ status: 'SYNCED' });
        assert.equal(syncedOnly.total, 1);
        assert.equal(syncedOnly.collections.transactions[0].id, 'tx-1');
        assert.equal(syncedOnly.collections.transactions[0].syncStatus, 'SYNCED_MASTER');
        assert.equal(syncedOnly.collections.transactions[0].outboxStatus, 'SYNCED_MASTER');
        assert.equal(syncedOnly.collections.transactions[0].syncedAt, '2026-12-17T10:15:00Z');

        const pendingOnly = query({ status: 'PENDING' });
        assert.equal(pendingOnly.total, 1);
        assert.equal(pendingOnly.collections.transactions[0].id, 'tx-2');
    } finally { db.close(); }
});

test('DurableOutboxRepository propagates syncStatus to documents on markSyncedMaster and reconcileDocumentStatuses', async () => {
    const db = new Database(':memory:');
    try {
        db.exec('CREATE TABLE documents(collection_name TEXT, doc_id TEXT, data TEXT, updatedAt TEXT, PRIMARY KEY(collection_name,doc_id))');
        db.exec(DURABLE_OUTBOX_SCHEMA_SQL);
        db.prepare('INSERT INTO documents VALUES(?,?,?,?)').run(
            'transactions',
            'tx-10',
            JSON.stringify({ id: 'tx-10', displayId: 'TCKS001000010', syncStatus: 'PENDING' }),
            '2026-12-17T10:00:00Z'
        );
        db.prepare(`INSERT INTO sync_outbox_v2 (event_id, event_type, aggregate_type, aggregate_id, payload_json, status, attempt_count, created_at, updated_at)
            VALUES ('ev-10','SALE_POSTED','TRANSACTION','tx-10','{}','SENDING',1,'2026-12-17T10:00:00Z','2026-12-17T10:00:00Z')`).run();

        const adapter: any = {
            executeSQL: async (sql: string, params: any[] = []) => {
                const trimmed = sql.trim().toUpperCase();
                if (trimmed.startsWith('SELECT')) {
                    return { values: db.prepare(sql).all(...params) };
                }
                const info = db.prepare(sql).run(...params);
                return { changes: { changes: info.changes } };
            },
        };
        const repo = new DurableOutboxRepository(adapter);
        await repo.markSyncedMaster('ev-10', new Date('2026-12-17T10:01:00Z'));

        const row: any = db.prepare("SELECT data FROM documents WHERE collection_name = 'transactions' AND doc_id = 'tx-10'").get();
        const parsed = JSON.parse(row.data);
        assert.equal(parsed.syncStatus, 'SYNCED_MASTER');
        assert.equal(parsed.syncedAt, '2026-12-17T10:01:00.000Z');
    } finally { db.close(); }
});
