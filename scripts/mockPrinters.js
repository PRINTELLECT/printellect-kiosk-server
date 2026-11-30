import 'dotenv/config';
import { preparePayload } from '../pollPrinters.js';

/**
 * Kiosk mock script built from Spec Annexure D + simulation scenarios.
 *
 * Usage:
 *   node scripts/mockPrinters.js idle          # Healthy idle readings for GX6100 & MF460 II (Annexure D)
 *   node scripts/mockPrinters.js paper_jam     # Simulate paper_jam error on GX6100
 *   node scripts/mockPrinters.js door_open     # Simulate door_open error on MF460 II
 *   node scripts/mockPrinters.js low_ink       # Simulate Black ink dropping 18% -> 9%
 *   node scripts/mockPrinters.js unreachable   # Simulate GX6100 unreachable
 *   node scripts/mockPrinters.js recovery      # Recover both printers back to idle
 *   node scripts/mockPrinters.js demo          # Full timed walkthrough (idle -> jam -> recovery -> low_ink)
 */

const INGEST_URL = process.env.CLOUD_INGEST_URL;
const INGEST_SECRET = process.env.PRINTER_INGEST_SECRET || '';
const SHOP_ID = process.env.SHOP_ID || process.argv[3] || '';

function nowIso() {
  return new Date().toISOString();
}

function getAnnexureDGx6100(overrides = {}) {
  return {
    host: '192.168.125.101',
    checked_at: nowIso(),
    model: 'Canon GX6100 series /P',
    reachable: true,
    uptime_s: 2490,
    serial: 'KRMY02614',
    alerts: [],
    display: 'Ready to print.',
    hr_printer_status: 'idle',
    hr_device_status: 'running',
    state: 'idle',
    errors: [],
    warnings: [],
    counters: {
      marker_life_count: 1368,
      total: 1348,
      black_and_white: 626,
      colour: 722,
      two_sided: 154,
      print: 1029,
      copy: 319,
      scan: 237,
    },
    supplies: [
      { name: 'Canon Black Ink Tank', percent: 47 },
      { name: 'Canon Cyan Ink Tank', percent: 73 },
      { name: 'Canon Magenta Ink Tank', percent: 78 },
      { name: 'Canon Yellow Ink Tank', percent: 75 },
      { name: 'Maintenance Cartridge', percent: 62 },
    ],
    ...overrides,
  };
}

function getAnnexureDMf460(overrides = {}) {
  return {
    host: '192.168.125.133',
    checked_at: nowIso(),
    model: 'Canon MF460 II Series /P',
    reachable: true,
    uptime_s: 2528,
    serial: '5BW53481',
    alerts: [],
    display: 'ready',
    hr_printer_status: 'idle',
    hr_device_status: 'running',
    state: 'idle',
    errors: [],
    warnings: [],
    counters: {
      marker_life_count: 593,
      total: 593,
      black_and_white: 593,
      colour: 0,
      two_sided: 22,
      print: 327,
      copy: 266,
      scan: 234,
    },
    supplies: [
      { name: 'Canon Cartridge 070 Black Toner', percent: 73 },
    ],
    ...overrides,
  };
}

async function postSnapshot(snap) {
  const payload = preparePayload(snap, { shopId: SHOP_ID, sendRaw: false });
  if (!INGEST_URL) {
    console.log('[DRY-RUN] Would POST:', JSON.stringify(payload));
    return;
  }
  const res = await fetch(INGEST_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-ingest-secret': INGEST_SECRET,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  console.log(`POST ${payload.serial} (${payload.state}) -> HTTP ${res.status}: ${text}`);
}

async function runScenario(scenario) {
  switch (scenario) {
    case 'idle':
    case 'recovery':
      await postSnapshot(getAnnexureDGx6100());
      await postSnapshot(getAnnexureDMf460());
      break;
    case 'paper_jam':
      await postSnapshot(getAnnexureDGx6100({
        state: 'error',
        errors: ['paper_jam'],
        hr_printer_status: 'idle',
        hr_device_status: 'down',
        display: 'Paper jammed inside printer.',
        alerts: [{ severity: 'critical', text: 'Paper jam in rear tray.' }],
      }));
      break;
    case 'door_open':
      await postSnapshot(getAnnexureDMf460({
        state: 'error',
        errors: ['door_open'],
        hr_device_status: 'down',
        display: 'Close front cover.',
        alerts: [{ severity: 'critical', text: 'Front door open.' }],
      }));
      break;
    case 'low_ink':
      await postSnapshot(getAnnexureDGx6100({
        warnings: ['low_toner_or_ink'],
        hr_device_status: 'warning',
        supplies: [
          { name: 'Canon Black Ink Tank', percent: 18 },
          { name: 'Canon Cyan Ink Tank', percent: 73 },
          { name: 'Canon Magenta Ink Tank', percent: 78 },
          { name: 'Canon Yellow Ink Tank', percent: 75 },
          { name: 'Maintenance Cartridge', percent: 62 },
        ],
      }));
      await new Promise((r) => setTimeout(r, 2000));
      await postSnapshot(getAnnexureDGx6100({
        warnings: ['low_toner_or_ink'],
        hr_device_status: 'warning',
        supplies: [
          { name: 'Canon Black Ink Tank', percent: 9 },
          { name: 'Canon Cyan Ink Tank', percent: 73 },
          { name: 'Canon Magenta Ink Tank', percent: 78 },
          { name: 'Canon Yellow Ink Tank', percent: 75 },
          { name: 'Maintenance Cartridge', percent: 62 },
        ],
      }));
      break;
    case 'unreachable':
      await postSnapshot({
        host: '192.168.125.101',
        serial: 'KRMY02614',
        model: 'Canon GX6100 series /P',
        checked_at: nowIso(),
        reachable: false,
        state: 'unreachable',
        errors: ['no_response'],
        warnings: [],
      });
      break;
    case 'demo':
      console.log('1) Healthy idle...');
      await runScenario('idle');
      await new Promise((r) => setTimeout(r, 3000));
      console.log('2) Simulating paper_jam...');
      await runScenario('paper_jam');
      await new Promise((r) => setTimeout(r, 4000));
      console.log('3) Simulating recovery...');
      await runScenario('recovery');
      await new Promise((r) => setTimeout(r, 3000));
      console.log('4) Simulating low ink 18% -> 9%...');
      await runScenario('low_ink');
      break;
    default:
      console.error(`Unknown scenario: ${scenario}`);
      process.exit(1);
  }
}

const scenario = process.argv[2] || 'idle';
runScenario(scenario).catch((err) => {
  console.error(err);
  process.exit(1);
});
