// printerStatus.js - read page counters and live status from network printers over SNMP v1.
// Requires: npm install net-snmp
"use strict";
const snmp = require("net-snmp");

const OID = {
  sysDescr: "1.3.6.1.2.1.1.1.0",
  sysUpTime: "1.3.6.1.2.1.1.3.0",
  hrDeviceStatus: "1.3.6.1.2.1.25.3.2.1.5",
  hrPrinterStatus: "1.3.6.1.2.1.25.3.5.1.1",
  hrPrinterErrors: "1.3.6.1.2.1.25.3.5.1.2",
  serial: "1.3.6.1.2.1.43.5.1.1.17",
  markerLifeCount: "1.3.6.1.2.1.43.10.2.1.4",
  consoleText: "1.3.6.1.2.1.43.16.5.1.2",
  alertSeverity: "1.3.6.1.2.1.43.18.1.1.2",
  alertDescr: "1.3.6.1.2.1.43.18.1.1.8",
  supplyDescr: "1.3.6.1.2.1.43.11.1.1.6",
  supplyMax: "1.3.6.1.2.1.43.11.1.1.8",
  supplyLevel: "1.3.6.1.2.1.43.11.1.1.9",
  canonCounters: "1.3.6.1.4.1.1602.1.11.2.1.1", // .2.N = name, .3.N = value
};

const PRINTER_STATUS = { 1: "other", 2: "unknown", 3: "idle", 4: "printing", 5: "warmup" };
const DEVICE_STATUS = { 1: "unknown", 2: "running", 3: "warning", 4: "testing", 5: "down" };
const ALERT_SEVERITY = { 1: "other", 3: "critical", 4: "warning", 5: "warning" };

// hrPrinterDetectedErrorState bits: [byte, mask, name, blocksPrinting]
const ERROR_BITS = [
  [0, 0x80, "low_paper", false],
  [0, 0x40, "no_paper", true],
  [0, 0x20, "low_toner_or_ink", false],
  [0, 0x10, "no_toner_or_ink", true],
  [0, 0x08, "door_open", true],
  [0, 0x04, "paper_jam", true],
  [0, 0x02, "offline", true],
  [0, 0x01, "service_requested", true],
  [1, 0x80, "input_tray_missing", true],
  [1, 0x40, "output_tray_missing", true],
  [1, 0x20, "marker_supply_missing", true],
  [1, 0x10, "output_near_full", false],
  [1, 0x08, "output_full", true],
  [1, 0x04, "input_tray_empty", true],
  [1, 0x02, "overdue_maintenance", false],
];

const CANON_SUMMARY = {
  total: ["Total 1"],
  black_and_white: ["Total (Black 1)"],
  colour: ["Total (Full Color + Single Color/Large)", "Total (Full Color + Single Color/Small)"],
  two_sided: ["Total 1 (2-Sided)"],
  print: ["Print (Total 1)"],
  copy: ["Copy (Total 1)"],
  scan: ["Scan (Total 1)"],
};

const text = (v) => (Buffer.isBuffer(v) ? v.toString("utf8").replace(/\0/g, "").trim() : v == null ? "" : String(v));
const first = (table) => Object.values(table)[0];

function get(session, oid) {
  return new Promise((resolve, reject) =>
    session.get([oid], (err, vbs) => (err ? reject(err) : resolve(snmp.isVarbindError(vbs[0]) ? undefined : vbs[0].value))));
}

// Walk one subtree; returns { "<suffix after root>": value }. Uses GETNEXT on SNMP v1.
function walk(session, root) {
  return new Promise((resolve, reject) => {
    const out = {};
    session.subtree(
      root,
      (vbs) => {
        for (const vb of vbs) if (!snmp.isVarbindError(vb)) out[vb.oid.slice(root.length + 1)] = vb.value;
      },
      (err) => (err ? reject(err) : resolve(out))
    );
  });
}

async function readPrinter(host, { community = "public", timeout = 1500, retries = 2 } = {}) {
  const snap = { host, checked_at: new Date().toISOString() };
  const session = snmp.createSession(host, community, { version: snmp.Version1, timeout, retries });
  try {
    try {
      snap.model = text(await get(session, OID.sysDescr));
    } catch (e) {
      return { ...snap, reachable: false, state: "unreachable", errors: ["no_response"], warnings: [] };
    }
    snap.reachable = true;
    snap.uptime_s = Math.floor(((await get(session, OID.sysUpTime)) || 0) / 100);
    snap.serial = text(first(await walk(session, OID.serial)));

    // ---- status ----
    const printerStatus = first(await walk(session, OID.hrPrinterStatus));
    const deviceStatus = first(await walk(session, OID.hrDeviceStatus));
    const errBytes = first(await walk(session, OID.hrPrinterErrors));
    const errors = [];
    const warnings = [];
    if (Buffer.isBuffer(errBytes)) {
      for (const [byte, mask, name, blocking] of ERROR_BITS) {
        if (byte < errBytes.length && errBytes[byte] & mask) (blocking ? errors : warnings).push(name);
      }
    }
    const sev = await walk(session, OID.alertSeverity);
    const descr = await walk(session, OID.alertDescr);
    snap.alerts = Object.entries(descr)
      .filter(([, v]) => text(v))
      .map(([k, v]) => ({ severity: ALERT_SEVERITY[sev[k]] || String(sev[k]), text: text(v) }));
    snap.display = text(first(await walk(session, OID.consoleText)));
    snap.hr_printer_status = PRINTER_STATUS[printerStatus] || String(printerStatus);
    snap.hr_device_status = DEVICE_STATUS[deviceStatus] || String(deviceStatus);
    if (deviceStatus === 3) warnings.push("device_warning");

    let state = "unknown";
    if (errors.length || deviceStatus === 5 || snap.alerts.some((a) => a.severity === "critical")) state = "error";
    else if (printerStatus === 4) state = "printing";
    else if (printerStatus === 5) state = "warming_up";
    else if (printerStatus === 3) state = "idle";
    Object.assign(snap, { state, errors, warnings });

    // ---- counters ----
    const counters = { marker_life_count: first(await walk(session, OID.markerLifeCount)) };
    const canon = await walk(session, OID.canonCounters);
    const raw = {};
    for (const [k, v] of Object.entries(canon)) {
      if (k.startsWith("2.") && canon["3." + k.slice(2)] !== undefined) raw[text(v)] = canon["3." + k.slice(2)];
    }
    if (Object.keys(raw).length) {
      for (const [key, labels] of Object.entries(CANON_SUMMARY)) {
        if (labels.some((l) => l in raw)) counters[key] = labels.reduce((sum, l) => sum + (raw[l] || 0), 0);
      }
      counters.canon_raw = raw;
    }
    if (counters.total === undefined) counters.total = counters.marker_life_count;
    snap.counters = counters;

    // ---- supplies ----
    const sd = await walk(session, OID.supplyDescr);
    const sm = await walk(session, OID.supplyMax);
    const sl = await walk(session, OID.supplyLevel);
    snap.supplies = Object.entries(sd).map(([k, d]) => ({
      name: text(d),
      percent: sm[k] > 0 && sl[k] >= 0 ? Math.round((100 * sl[k]) / sm[k]) : null,
    }));
    return snap;
  } finally {
    session.close();
  }
}

module.exports = { readPrinter };

// CLI: node printerStatus.js 192.168.125.101 192.168.125.133
if (require.main === module) {
  Promise.all(process.argv.slice(2).map((h) => readPrinter(h)))
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
