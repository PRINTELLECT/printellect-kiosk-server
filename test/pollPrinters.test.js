import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePayload, PrinterPoller } from '../pollPrinters.js';

test('preparePayload strips canon_raw unless sendRaw is true', () => {
  const snap = {
    serial: 'KRMY02614',
    counters: { total: 1348, print: 1029, canon_raw: { 'Total 1': 1348 } },
  };
  const stripped = preparePayload(snap, { shopId: 'shop_1', sendRaw: false });
  assert.equal('canon_raw' in stripped.counters, false);
  assert.equal(stripped.shopId, 'shop_1');

  const kept = preparePayload(snap, { shopId: 'shop_1', sendRaw: true });
  assert.deepEqual(kept.counters.canon_raw, { 'Total 1': 1348 });
});

test('PrinterPoller bounds offline queue cleanly', () => {
  const poller = new PrinterPoller({ hosts: ['192.168.125.101'] });
  for (let i = 0; i < 120; i++) {
    poller.enqueueOffline({ serial: 'KRMY02614', seq: i });
  }
  assert.equal(poller.offlineQueue.length, 100);
  assert.equal(poller.offlineQueue[0].seq, 20);
  assert.equal(poller.offlineQueue[99].seq, 119);
});
