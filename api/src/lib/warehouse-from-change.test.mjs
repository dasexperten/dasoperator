import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const dir = mkdtempSync(join(tmpdir(), 'warehouse-from-'));
await build({
  entryPoints: [fileURLToPath(new URL('./warehouse-from-change.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'lib.mjs'),
});
const { planSourceChange } = await import(pathToFileURL(join(dir, 'lib.mjs')));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const base = { fromWarehouseId: 'lbr', toWarehouseId: 'srn' };

test('no movements yet: nothing to move', () => {
  assert.deepEqual(planSourceChange({ ...base, movements: [], newOnHand: {} }), { specs: [], shortages: [] });
});

test('active order_fulfilment_reserve moves cleanly from old warehouse to new warehouse', () => {
  const { specs, shortages } = planSourceChange({
    ...base,
    movements: [
      { product_id: 'de201', movement_type: 'order_fulfilment_reserve', stock_state: 'in_production', quantity: -10008, performed_at: 1797582054 },
    ],
    newOnHand: {},
  });
  assert.deepEqual(shortages, []);
  assert.deepEqual(specs, [
    { warehouseId: 'lbr', productId: 'de201', movementType: 'order_fulfilment_reserve', stockState: 'in_production', qty: 10008, reason: 'source_corrected_release', performedAt: 1797582054 },
    { warehouseId: 'srn', productId: 'de201', movementType: 'order_fulfilment_reserve', stockState: 'in_production', qty: -10008, reason: 'source_corrected_reserve', performedAt: 1797582054 },
  ]);
});

test('shipped on_hand moves as a pair when new warehouse has enough stock', () => {
  const { specs, shortages } = planSourceChange({
    ...base,
    movements: [
      { product_id: 'de202', movement_type: 'shipment_out', stock_state: 'on_hand', quantity: -52, performed_at: 1797582054 },
    ],
    newOnHand: { de202: 39168 },
  });
  assert.deepEqual(shortages, []);
  assert.deepEqual(specs, [
    { warehouseId: 'lbr', productId: 'de202', movementType: 'shipment_out', stockState: 'on_hand', qty: 52, reason: 'source_corrected_in', performedAt: 1797582054 },
    { warehouseId: 'srn', productId: 'de202', movementType: 'shipment_out', stockState: 'on_hand', qty: -52, reason: 'source_corrected_out', performedAt: 1797582054 },
  ]);
});

test('shipped on_hand is refused if new warehouse lacks stock', () => {
  const { specs, shortages } = planSourceChange({
    ...base,
    movements: [
      { product_id: 'de110', movement_type: 'shipment_out', stock_state: 'on_hand', quantity: -10080, performed_at: 10 },
    ],
    newOnHand: { de110: 0 },
  });
  assert.deepEqual(specs, []);
  assert.deepEqual(shortages, [{ product_id: 'de110', on_hand: 0, needed: 10080 }]);
});

test('already released reserve or prior correction is netted to zero', () => {
  const { specs, shortages } = planSourceChange({
    ...base,
    movements: [
      { product_id: 'de205', movement_type: 'order_fulfilment_reserve', stock_state: 'in_production', quantity: -144, performed_at: 5 },
      { product_id: 'de205', movement_type: 'order_fulfilment_release', stock_state: 'in_production', quantity: 144, performed_at: 6 },
    ],
    newOnHand: {},
  });
  assert.deepEqual(shortages, []);
  assert.deepEqual(specs, []);
});
