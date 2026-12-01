import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { signInAnonymously } from 'firebase/auth';
import { auth } from './firebase.js';
import {
  loadKioskConfigFromStorage,
  mergeKioskPrinterConfig,
  startStorageConfigWatcher,
} from './remoteConfig.js';

const require = createRequire(import.meta.url);
const { readPrinter } = require('./printerStatus.cjs');

const LOG_DIR = process.env.PRINTER_LOG_DIR || path.join(process.cwd(), 'logs');
const LOG_FILE = path.join(LOG_DIR, 'printer-poller.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_MAX_FILES = 3;
const UNREACHABLE_THRESHOLD = 2;
const CACHE_FILE = path.join(process.cwd(), '.printer-cache.json');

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

function loadIdentityCache(seedSerialMap = {}) {
  const merged = {};
  for (const [host, serial] of Object.entries(seedSerialMap || {})) {
    if (host && serial) merged[host] = { serial };
  }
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
 * Strips canon_raw unless sendRaw is true and attaches shopId if set.
 */
export function preparePayload(snapshot, { shopId = '', sendRaw = false } = {}) {
  const payload = structuredClone(snapshot);
  if (!sendRaw && payload.counters && 'canon_raw' in payload.counters) {
    delete payload.counters.canon_raw;
  }
  if (shopId) {
    payload.shopId = shopId;
  }
  return payload;
}

function buildChangeKey(snap) {
  const supplyPcts = Array.isArray(snap.supplies) ? snap.supplies.map((s) => s.percent) : [];
  return JSON.stringify([snap.state, snap.counters?.total ?? null, snap.errors || [], snap.warnings || [], supplyPcts]);
}

class PrinterPoller {
  constructor(options = {}) {
    const base = mergeKioskPrinterConfig({ shopId: options.shopId || '' });
    this.hosts = options.hosts || base.hosts;
    this.community = options.community || base.community;
    this.ingestUrl = options.ingestUrl || base.cloudIngestUrl;
    this.ingestSecret = options.ingestSecret || base.ingestSecret;
    this.shopId = options.shopId || base.shopId;
    this.sendRaw = options.sendRaw !== undefined ? options.sendRaw : base.sendRawCounters;
    this.idleMs = options.idleMs || base.pollIdleMs;
    this.fastMs = options.fastMs || base.pollFastMs;
    this.heartbeatMs = options.heartbeatMs || base.heartbeatMs;
    this.offlineQueueMax = options.offlineQueueMax || base.offlineQueueMax;
    this.bwPrinterHost = options.bwPrinterHost || base.bwPrinterHost;
    this.colorPrinterHost = options.colorPrinterHost || base.colorPrinterHost;

    this.lastSent = new Map();
    this.failureCounts = new Map();
    this.latestSnapshots = new Map();
    this.identityCache = loadIdentityCache(options.serialMap || base.serialMap);
    this.offlineQueue = [];
    this.activeJobCount = 0;
    this.running = false;
    this._timer = null;
    this._wakeResolver = null;
    this._configWatcher = null;
  }

  /**
   * Hot-reloads poller settings when Firebase Storage config changes.
   */
  applyConfig(cfg = {}) {
    if (Array.isArray(cfg.hosts)) this.hosts = cfg.hosts;
    if (cfg.community) this.community = cfg.community;
    if (cfg.cloudIngestUrl !== undefined) this.ingestUrl = cfg.cloudIngestUrl;
    if (cfg.ingestSecret) this.ingestSecret = cfg.ingestSecret;
    if (cfg.shopId) this.shopId = cfg.shopId;
    if (cfg.sendRawCounters !== undefined) this.sendRaw = Boolean(cfg.sendRawCounters);
    if (cfg.pollIdleMs) this.idleMs = Number(cfg.pollIdleMs);
    if (cfg.pollFastMs) this.fastMs = Number(cfg.pollFastMs);
    if (cfg.heartbeatMs) this.heartbeatMs = Number(cfg.heartbeatMs);
    if (cfg.offlineQueueMax) this.offlineQueueMax = Number(cfg.offlineQueueMax);
    if (cfg.bwPrinterHost !== undefined) this.bwPrinterHost = cfg.bwPrinterHost;
    if (cfg.colorPrinterHost !== undefined) this.colorPrinterHost = cfg.colorPrinterHost;

    if (cfg.serialMap && typeof cfg.serialMap === 'object') {
      for (const [host, serial] of Object.entries(cfg.serialMap)) {
        if (host && serial) {
          this.identityCache[host] = { ...(this.identityCache[host] || {}), serial };
        }
      }
      saveIdentityCache(this.identityCache);
    }

    log('INFO', 'Applied Firebase Storage kiosk printer config', {
      shopId: this.shopId || null,
      hosts: this.hosts,
      idleMs: this.idleMs,
      fastMs: this.fastMs,
      cloudConfigured: Boolean(this.ingestUrl),
    });

    this._wakeLoop();
  }

  _wakeLoop() {
    if (this._wakeResolver) {
      const resolve = this._wakeResolver;
      this._wakeResolver = null;
      clearTimeout(this._timer);
      resolve();
    }
  }

  setJobActive(active) {
    if (active) this.activeJobCount++;
    else this.activeJobCount = Math.max(0, this.activeJobCount - 1);
    this._wakeLoop();
  }

  async readPrinterSnapshot(host) {
    if (!host) return null;
    try {
      const snap = await readPrinter(host, { community: this.community });
      if (snap && snap.reachable && snap.serial) {
        this.identityCache[host] = { serial: snap.serial, model: snap.model };
        saveIdentityCache(this.identityCache);
      }
      if (snap) {
        this.latestSnapshots.set(host, snap);
      }
      return snap;
    } catch (err) {
      log('WARN', `readPrinterSnapshot failed for ${host}: ${err.message}`);
      return this.latestSnapshots.get(host) ?? null;
    }
  }

  async snapshotPrintCounter(host) {
    const snap = await this.readPrinterSnapshot(host);
    if (snap && snap.counters) {
      if (typeof snap.counters.print === 'number') return snap.counters.print;
      if (typeof snap.counters.total === 'number') return snap.counters.total;
    }
    return this.latestSnapshots.get(host)?.counters?.print ??
      this.latestSnapshots.get(host)?.counters?.total ?? null;
  }

  async postWithBackoff(payload, maxAttempts = 3) {
    if (!this.ingestUrl) {
      log('INFO', `[DRY-RUN] Snapshot ready (cloudIngestUrl unset)`, {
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
    if (this.offlineQueue.length >= this.offlineQueueMax) {
      this.offlineQueue.shift();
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
        this.lastSent.set(host, { key, sentAt: now });
      }
    }

    return snap;
  }

  async pollOnce() {
    if (!this.hosts || this.hosts.length === 0) return false;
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

  async start({ watchStorage = true } = {}) {
    if (this.running) return;
    this.running = true;

    if (watchStorage) {
      if (!auth.currentUser) {
        try {
          await signInAnonymously(auth);
        } catch (err) {
          log('WARN', `Firebase Auth sign-in warning before config load: ${err.message}`);
        }
      }

      const { source, config } = await loadKioskConfigFromStorage(this.shopId);
      log('INFO', `Loaded printer config from ${source}`, { shopId: this.shopId || null });
      this.applyConfig(config);

      this._configWatcher = startStorageConfigWatcher(this.shopId, {
        intervalMs: config.configRefreshMs,
        onUpdate: (newCfg) => this.applyConfig(newCfg),
      });
    }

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
    this._configWatcher?.stop();
    this._wakeLoop();
  }
}

const defaultPoller = new PrinterPoller();

export async function snapshotPrintCounter(host) {
  return defaultPoller.snapshotPrintCounter(host);
}

export async function readPrinterSnapshot(host) {
  return defaultPoller.readPrinterSnapshot(host);
}

export function triggerPollNow() {
  defaultPoller._wakeLoop();
}

export function setJobActive(active) {
  defaultPoller.setJobActive(active);
}

export function getPollerHostOverrides() {
  return {
    bwPrinterHost: defaultPoller.bwPrinterHost,
    colorPrinterHost: defaultPoller.colorPrinterHost,
  };
}

export function startPoller(options = {}) {
  if (options.shopId) defaultPoller.shopId = options.shopId;
  if (options.hosts) defaultPoller.hosts = options.hosts;
  defaultPoller.start();
  return defaultPoller;
}

export function stopPoller() {
  defaultPoller.stop();
}

export { PrinterPoller };

// Standalone execution: node pollPrinters.js [SHOP_ID]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliShopId = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : '';
  if (cliShopId && !defaultPoller.shopId) {
    defaultPoller.shopId = cliShopId;
  }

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
