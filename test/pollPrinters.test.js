import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePayload, PrinterPoller } from '../pollPrinters.js';
import { mergeKioskPrinterConfig, shopConfigStoragePath } from '../remoteConfig.js';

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

test('PrinterPoller bounds offline queue and hot-reloads Firebase Storage config', () => {
  const poller = new PrinterPoller({ hosts: ['192.168.125.101'] });
  for (let i = 0; i < 120; i++) {
    poller.enqueueOffline({ serial: 'KRMY02614', seq: i });
  }
  assert.equal(poller.offlineQueue.length, 100);
  assert.equal(poller.offlineQueue[0].seq, 20);
  assert.equal(poller.offlineQueue[99].seq, 119);

  poller.applyConfig({
    shopId: 'shop_scale_99',
    hosts: ['10.0.0.11', '10.0.0.12'],
    serialMap: { '10.0.0.11': 'SER11' },
    pollIdleMs: 20000,
    pollFastMs: 2000,
    bwPrinterHost: '10.0.0.12',
    colorPrinterHost: '10.0.0.11',
  });
  assert.equal(poller.shopId, 'shop_scale_99');
  assert.deepEqual(poller.hosts, ['10.0.0.11', '10.0.0.12']);
  assert.equal(poller.identityCache['10.0.0.11'].serial, 'SER11');
  assert.equal(poller.idleMs, 20000);
  assert.equal(poller.bwPrinterHost, '10.0.0.12');
});

test('mergeKioskPrinterConfig merges Firebase Storage defaults + shop overrides without accepting secrets from Storage', () => {
  assert.equal(shopConfigStoragePath('shop_abc'), 'kiosk-configs/shop_abc/printer-config.json');

  const merged = mergeKioskPrinterConfig({
    shopId: 'shop_abc',
    defaultCfg: {
      cloudIngestUrl: 'https://us-central1-printellectsystems.cloudfunctions.net/ingestPrinterReading',
      community: 'public',
      pollIdleMs: 15000,
      pollFastMs: 2500,
      hosts: ['192.168.1.10'],
    },
    shopCfg: {
      hosts: ['192.168.125.101', '192.168.125.133'],
      serialMap: { '192.168.125.101': 'KRMY02614' },
      ingestSecret: 'leaked-in-storage-should-be-ignored',
    },
    env: {
      PRINTER_INGEST_SECRET: 'real-secret-from-env',
    },
  });

  assert.equal(merged.shopId, 'shop_abc');
  assert.deepEqual(merged.hosts, ['192.168.125.101', '192.168.125.133']);
  assert.equal(merged.cloudIngestUrl, 'https://us-central1-printellectsystems.cloudfunctions.net/ingestPrinterReading');
  assert.equal(merged.ingestSecret, 'real-secret-from-env');
  assert.equal(merged.serialMap['192.168.125.101'], 'KRMY02614');
});
