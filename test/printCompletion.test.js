import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCupsJobId } from '../printer.js';
import { waitForPhysicalCompletion } from '../printCompletion.js';

test('parseCupsJobId extracts queue-id from lp stdout', () => {
  assert.equal(parseCupsJobId('request id is Canon_GX6100-42 (1 file(s))'), 'Canon_GX6100-42');
  assert.equal(parseCupsJobId('request id is Canon_MF460-7 (1 file(s))\n'), 'Canon_MF460-7');
  assert.equal(parseCupsJobId('no match here'), null);
  assert.equal(parseCupsJobId(null), null);
});

test('waitForPhysicalCompletion waits for CUPS queue clear, error recovery, and SNMP idle + counter delta', async () => {
  let cupsChecks = 0;
  let snmpTick = 0;
  const stages = [];
  let triggerCount = 0;

  const result = await waitForPhysicalCompletion({
    jobs: [
      {
        host: '192.168.125.101',
        cupsJobId: 'Canon_GX6100-99',
        targetPrinter: 'Canon_GX6100',
        beforePrintCount: 100,
        totalFilePages: 3,
      },
    ],
    pollIntervalMs: 1,
    idleConfirmMs: 0,
    postActiveIdleMs: 0,
    sleep: async () => {},
    isCupsPending: async () => {
      cupsChecks++;
      return cupsChecks < 2; // pending on check 1, done on check 2
    },
    readSnapshot: async () => {
      snmpTick++;
      if (snmpTick === 1) {
        return {
          reachable: true,
          serial: 'KRMY02614',
          state: 'printing',
          errors: [],
          counters: { print: 101 },
        };
      }
      if (snmpTick === 2) {
        return {
          reachable: true,
          serial: 'KRMY02614',
          state: 'error',
          errors: ['paper_jam'],
          counters: { print: 101 },
        };
      }
      if (snmpTick === 3) {
        return {
          reachable: true,
          serial: 'KRMY02614',
          state: 'printing',
          errors: [],
          counters: { print: 102 },
        };
      }
      return {
        reachable: true,
        serial: 'KRMY02614',
        state: 'idle',
        errors: [],
        counters: { print: 103 },
      };
    },
    onStageChange: async (stage) => {
      stages.push(stage);
    },
    onTriggerPoll: () => {
      triggerCount++;
    },
  });

  assert.equal(result.timedOut, false);
  assert.deepEqual(result.serials, ['KRMY02614']);
  assert.deepEqual(result.counterDeltas['192.168.125.101'], {
    before: 100,
    after: 103,
    delta: 3,
    expected: 3,
    serial: 'KRMY02614',
  });
  assert.deepEqual(stages, [
    { stage: 'error', errors: ['paper_jam'] },
    { stage: 'printing', errors: [] },
  ]);
  assert.ok(triggerCount >= 2);
});

test('waitForPhysicalCompletion supports jobs without SNMP host (CUPS only)', async () => {
  let checks = 0;
  const result = await waitForPhysicalCompletion({
    jobs: [
      {
        host: null,
        cupsJobId: 'Printer-1',
        targetPrinter: 'Printer',
        beforePrintCount: null,
        totalFilePages: 2,
      },
    ],
    pollIntervalMs: 1,
    sleep: async () => {},
    isCupsPending: async () => {
      checks++;
      return checks < 3;
    },
  });

  assert.equal(result.timedOut, false);
  assert.equal(checks, 3);
  assert.deepEqual(result.serials, []);
});
