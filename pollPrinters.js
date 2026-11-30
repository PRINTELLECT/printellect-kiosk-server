import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';

const require = createRequire(import.meta.url);
const { readPrinter } = require('./printerStatus.cjs');

const DEFAULT_HOSTS = (process.env.PRINTER_HOSTS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const DEFAULT_COMMUNITY = process.env.SNMP_COMMUNITY || 'public';
const DEFAULT_INGEST_URL = process.env.CLOUD_INGEST_URL || '';
const DEFAULT_INGEST_SECRET = process.env.PRINTER_INGEST_SECRET || '';
const DEFAULT_SHOP_ID = process.env.SHOP_ID || '';
const SEND_RAW_COUNTERS = String(process.env.SEND_RAW_COUNTERS || 'false').toLowerCase() === 'true';

const POLL_IDLE_MS = Number(process.env.POLL_IDLE_MS || 15000);
const POLL_FAST_MS = Number(process.env.POLL_FAST_MS || 2500);
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS || 300000);
const OFFLINE_QUEUE_MAX = Number(process.env.OFFLINE_QUEUE_MAX || 100);
const UNREACHABLE_THRESHOLD = 2;

const LOG_DIR = process.env.PRINTER_LOG_DIR || path.join(process.cwd(), 'logs');
const LOG_FILE = path.join(LOG_DIR, 'printer-poller.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_MAX_FILES = 3;
const CACHE_FILE = path.join(process.cwd(), '.printer-cache.json');

// Optional static serial map from env: "192.168.125.101=KRMY02614,192.168.125.133=5BW53481"
function parseStaticSerialMap() {
  const map = {};
  const raw = process.env.PRINTER_SERIAL_MAP || '';
  for (const entry of raw.split(',')) {
    const [host, serial] = entry.split('=').map((s) => s && s.trim());
    if (host && serial) map[host] = { serial };
  }
  return map;
}

function rotateLogIfNeeded() {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    if (!fs.existsSync(LOG_FILE)) return;
    const stats = fs.statSync(LOG_FILE);
    if (stats.size < LOG_MAX_BYTES) return;

    for (let i = LOG_MAX_FILES - 1; i >= 1; i--) {
      const src = `${LOG_FILE}.${i}`;
      const dst = `${LOG_FILE}.${i + 1}`;
      if (fs.existsSync(src)) {
        if (i + 1 > LOG_MAX_FILES) fs.unlinkSync(src);
        else fs.renameSync(src, dst);
      }
    }
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch (_) {
    // Non-fatal logging rotation failure
  }
}

function log(level, message, meta) {
  const line = `${new Date().toISOString()} [${level}] ${message}${meta ? ' ' + JSON.stringify(meta) : ''}`;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);

  try {
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (_) {
    // Ignore disk log errors
  }
}

function loadIdentityCache() {
  const merged = parseStaticSerialMap();
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      for (const [host, info] of Object.entries(parsed)) {
        merged[host] = { ...(merged[host] || {}), ...info };
      }
    }
  } catch (_) {}
  return merged;
}

function saveIdentityCache(cache) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
  } catch (_) {}
}

/**
 * Strips canon_raw unless SEND_RAW_COUNTERS=true and attaches shopId if set.
 */
export function preparePayload(snapshot, { shopId = DEFAULT_SHOP_ID, sendRaw = SEND_RAW_COUNTERS } = {}) {
  const payload = structuredClone(snapshot);
  if (!sendRaw && payload.counters && 'canon_raw' in payload.counters) {
    delete payload.counters.canon_raw;
  }
  if (shopId) {
    payload.shopId = shopId;
  }
  return payload;
}

/**
 * Computes change-detection key per spec: state, total, errors, warnings (+ supply % so low-ink alerts don't wait 5m).
 */
function buildChangeKey(snap) {
  const supplyPcts = Array.isArray(snap.supplies) ? snap.supplies.map((s) => s.percent) : [];
  return JSON.stringify([snap.state, snap.counters?.total ?? null, snap.errors || [], snap.warnings || [], supplyPcts]);
}

class PrinterPoller {
  constructor(options = {}) {
    this.hosts = options.hosts || DEFAULT_HOSTS;
    this.community = options.community || DEFAULT_COMMUNITY;
    this.ingestUrl = options.ingestUrl || DEFAULT_INGEST_URL;
    this.ingestSecret = options.ingestSecret || DEFAULT_INGEST_SECRET;
    this.shopId = options.shopId || DEFAULT_SHOP_ID;
    this.sendRaw = options.sendRaw !== undefined ? options.sendRaw : SEND_RAW_COUNTERS;
    this.idleMs = options.idleMs || POLL_IDLE_MS;
    this.fastMs = options.fastMs || POLL_FAST_MS;
    this.heartbeatMs = options.heartbeatMs || HEARTBEAT_MS;

    this.lastSent = new Map();          // host -> { key, sentAt }
    this.failureCounts = new Map();     // host -> consecutive unreachable reads
    this.latestSnapshots = new Map();   // host -> last snapshot
    this.identityCache = loadIdentityCache();
    this.offlineQueue = [];
    this.activeJobCount = 0;
    this.running = false;
    this._timer = null;
    this._wakeResolver = null;
  }

  setJobActive(active) {
    if (active) this.activeJobCount++;
    else this.activeJobCount = Math.max(0, this.activeJobCount - 1);

    if (this._wakeResolver) {
      const resolve = this._wakeResolver;
      this._wakeResolver = null;
      clearTimeout(this._timer);
      resolve();
    }
  }

  async snapshotPrintCounter(host) {
    if (!host) return null;
    try {
      const snap = await readPrinter(host, { community: this.community });
      if (snap && snap.reachable && snap.counters && typeof snap.counters.print === 'number') {
        if (snap.serial) {
          this.identityCache[host] = { serial: snap.serial, model: snap.model };
          saveIdentityCache(this.identityCache);
        }
        return snap.counters.print;
      }
    } catch (err) {
      log('WARN', `snapshotPrintCounter failed for ${host}: ${err.message}`);
    }
    return this.latestSnapshots.get(host)?.counters?.print ?? null;
  }

  async postWithBackoff(payload, maxAttempts = 3) {
    if (!this.ingestUrl) {
      log('INFO', `[DRY-RUN] Snapshot ready (CLOUD_INGEST_URL unset)`, {
        serial: payload.serial,
        host: payload.host,
        state: payload.state,
        total: payload.counters?.total,
      });
      return true;
    }

    let delayMs = 500;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(this.ingestUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-ingest-secret': this.ingestSecret,
          },
          body: JSON.stringify(payload),
        });

        if (res.ok) return true;

        const errText = await res.text().catch(() => '');
        // Do not retry 4xx client/auth errors
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          log('ERROR', `Ingest rejected payload (${res.status}): ${errText}`, { serial: payload.serial });
          return false;
        }
        throw new Error(`HTTP ${res.status}: ${errText}`);
      } catch (err) {
        if (attempt === maxAttempts) {
          log('WARN', `Failed to POST snapshot after ${maxAttempts} attempts: ${err.message}`, {
            serial: payload.serial,
            host: payload.host,
          });
          return false;
        }
        await new Promise((r) => setTimeout(r, delayMs));
        delayMs *= 2;
      }
    }
    return false;
  }

  enqueueOffline(payload) {
    if (this.offlineQueue.length >= OFFLINE_QUEUE_MAX) {
      this.offlineQueue.shift(); // drop oldest to keep memory bounded
    }
    this.offlineQueue.push(payload);
  }

  async flushOfflineQueue() {
    while (this.offlineQueue.length > 0) {
      const nextPayload = this.offlineQueue[0];
      const ok = await this.postWithBackoff(nextPayload, 2);
      if (!ok) break;
      this.offlineQueue.shift();
      log('INFO', `Flushed queued offline reading`, {
        serial: nextPayload.serial,
        remaining: this.offlineQueue.length,
      });
    }
  }

  async pollHost(host) {
    const snap = await readPrinter(host, { community: this.community });

    if (!snap.reachable) {
      const fails = (this.failureCounts.get(host) || 0) + 1;
      this.failureCounts.set(host, fails);

      if (fails < UNREACHABLE_THRESHOLD) {
        log('WARN', `Transient SNMP timeout for ${host} (${fails}/${UNREACHABLE_THRESHOLD}); debouncing unreachable`);
        return snap;
      }

      const cached = this.identityCache[host];
      if (!cached || !cached.serial) {
        log('WARN', `Printer at ${host} is unreachable and has no cached serial yet; skipping cloud report`);
        return snap;
      }

      snap.serial = cached.serial;
      if (!snap.model && cached.model) snap.model = cached.model;
    } else {
      this.failureCounts.set(host, 0);
      if (snap.serial) {
        const prevCache = this.identityCache[host];
        if (!prevCache || prevCache.serial !== snap.serial || prevCache.model !== snap.model) {
          this.identityCache[host] = { serial: snap.serial, model: snap.model };
          saveIdentityCache(this.identityCache);
        }
      }
    }

    this.latestSnapshots.set(host, snap);

    if (!snap.serial) {
      log('WARN', `Missing serial on snapshot from ${host}; skipping ingest`);
      return snap;
    }

    const now = Date.now();
    const key = buildChangeKey(snap);
    const prev = this.lastSent.get(host);

    if (!prev || prev.key !== key || now - prev.sentAt >= this.heartbeatMs) {
      await this.flushOfflineQueue();
      const payload = preparePayload(snap, { shopId: this.shopId, sendRaw: this.sendRaw });
      const ok = await this.postWithBackoff(payload);
      if (ok) {
        this.lastSent.set(host, { key, sentAt: now });
        log('INFO', `Synced printer snapshot`, {
          serial: snap.serial,
          host: snap.host,
          state: snap.state,
          total: snap.counters?.total,
          errors: snap.errors,
        });
      } else {
        this.enqueueOffline(payload);
        // Update key so identical readings don't flood offline queue, while heartbeat retries
        this.lastSent.set(host, { key, sentAt: now });
      }
    }

    return snap;
  }

  async pollOnce() {
    let anyPrinting = false;
    for (const host of this.hosts) {
      try {
        const snap = await this.pollHost(host);
        if (snap && snap.state === 'printing') {
          anyPrinting = true;
        }
      } catch (err) {
        log('ERROR', `Unexpected poll error for ${host}: ${err.message}`);
      }
    }
    return anyPrinting;
  }

  async start() {
    if (this.running) return;
    if (this.hosts.length === 0) {
      log('WARN', 'PRINTER_HOSTS is empty; SNMP printer poller has no hosts configured.');
      return;
    }

    this.running = true;
    log('INFO', `Starting SNMP printer poller`, {
      hosts: this.hosts,
      shopId: this.shopId || null,
      idleMs: this.idleMs,
      fastMs: this.fastMs,
      heartbeatMs: this.heartbeatMs,
      cloudConfigured: Boolean(this.ingestUrl),
    });

    while (this.running) {
      const anyPrinting = await this.pollOnce();
      if (!this.running) break;

      const intervalMs = anyPrinting || this.activeJobCount > 0 ? this.fastMs : this.idleMs;
      await new Promise((resolve) => {
        this._wakeResolver = resolve;
        this._timer = setTimeout(() => {
          this._wakeResolver = null;
          resolve();
        }, intervalMs);
      });
    }
  }

  stop() {
    this.running = false;
    clearTimeout(this._timer);
    if (this._wakeResolver) {
      const resolve = this._wakeResolver;
      this._wakeResolver = null;
      resolve();
    }
  }
}

const defaultPoller = new PrinterPoller();

export async function snapshotPrintCounter(host) {
  return defaultPoller.snapshotPrintCounter(host);
}

export function setJobActive(active) {
  defaultPoller.setJobActive(active);
}

export function startPoller(options = {}) {
  const poller = Object.keys(options).length ? new PrinterPoller(options) : defaultPoller;
  poller.start();
  return poller;
}

export function stopPoller() {
  defaultPoller.stop();
}

export { PrinterPoller };

// Standalone execution: node pollPrinters.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.on('SIGINT', () => {
    log('INFO', 'Received SIGINT, stopping printer poller...');
    defaultPoller.stop();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    log('INFO', 'Received SIGTERM, stopping printer poller...');
    defaultPoller.stop();
    process.exit(0);
  });
  defaultPoller.start();
}
