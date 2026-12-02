// Bridge-created Shopee/Lazada retail operations: hidden from Home and the
// default Operations list, shown on an explicit filter, never deleted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { vnRetailFilter } from './vn-retail-operations.mjs';

function db() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE operations (id TEXT, partner_id TEXT, contract_id TEXT, deleted_at INTEGER);
    CREATE TABLE vn_einvoice_documents (id TEXT, operation_id TEXT, normalized_order_json TEXT);`);
  const op = sql.prepare('INSERT INTO operations VALUES (?,?,?,NULL)');
  const doc = sql.prepare('INSERT INTO vn_einvoice_documents VALUES (?,?,?)');
  op.run('op_ru', 'p_partner', 'ct1');
  op.run('op_vn_1', 'p_consumer', null);
  op.run('op_vn_2', 'p_consumer', null);
  op.run('op_lazada_no1', 'p_jomu', null);
  doc.run('d1', 'op_vn_1', JSON.stringify({ channel: 'shopee', source_evidence_ref: 'marketplace-bridge; shopee src; order A' }));
  doc.run('d2', 'op_vn_2', JSON.stringify({ channel: 'lazada', source_evidence_ref: 'marketplace-bridge; lazada src; order B' }));
  // Manually imported business invoice (Lazada No 1): an ordinary operation.
  doc.run('d3', 'op_lazada_no1', JSON.stringify({ channel: 'lazada', source_evidence_ref: 'Order 530124445322445 business buyer' }));
  const list = (q) => {
    const f = vnRetailFilter(q);
    let where = 'WHERE o.deleted_at IS NULL';
    const binds = [];
    if (q.partner_id) { where += ' AND o.partner_id = ?'; binds.push(q.partner_id); }
    return sql.prepare(`SELECT o.id FROM operations o ${where}${f.sql} ORDER BY o.id`).all(...binds, ...f.binds).map((r) => r.id);
  };
  return { sql, list };
}

test('default list (Home recent operations and its active count, Operations page) leaves bridge retail operations out', () => {
  const { list } = db();
  assert.deepEqual(list({}), ['op_lazada_no1', 'op_ru']);
});

test('an explicit Vietnam marketplace or partner filter shows them', () => {
  const { list } = db();
  assert.deepEqual(list({ vn_marketplace: 'shopee' }), ['op_vn_1']);
  assert.deepEqual(list({ vn_marketplace: 'lazada' }), ['op_lazada_no1', 'op_vn_2']);
  assert.deepEqual(list({ vn_marketplace: 'all' }), ['op_lazada_no1', 'op_ru', 'op_vn_1', 'op_vn_2']);
  assert.deepEqual(list({ partner_id: 'p_consumer' }), ['op_vn_1', 'op_vn_2']);
  assert.deepEqual(list({ vn_marketplace: 'tiktok' }), ['op_lazada_no1', 'op_ru']);
});

test('hiding changes only what is shown: no row is deleted or changed', () => {
  const { sql, list } = db();
  list({});
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM operations').get().n, 4);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM vn_einvoice_documents').get().n, 3);
});
