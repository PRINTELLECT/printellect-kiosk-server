import fs from 'fs';
import path from 'path';
import { storage } from './firebase.js';
import { ref, getBytes, getMetadata } from 'firebase/storage';

const DEFAULT_CONFIG_PATH = 'kiosk-configs/default/printer-config.json';

export function shopConfigStoragePath(shopId) {
  return `kiosk-configs/${shopId}/printer-config.json`;
}

function getLocalCachePath(shopId) {
  const safeId = String(shopId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(process.cwd(), `.kiosk-config-cache-${safeId}.json`);
}

function readLocalCache(shopId) {
  try {
    const cachePath = getLocalCachePath(shopId);
    if (fs.existsSync(cachePath)) {
      return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    }
  } catch (_) {}
  return {};
}

function writeLocalCache(shopId, cfg) {
  try {
    fs.writeFileSync(getLocalCachePath(shopId), JSON.stringify(cfg, null, 2), 'utf8');
  } catch (_) {}
}

async function fetchStorageJson(storagePath) {
  const fileRef = ref(storage, storagePath);
  const bytes = await getBytes(fileRef, 256 * 1024); // 256 KB cap
  const jsonText = Buffer.from(bytes).toString('utf8');
  return JSON.parse(jsonText);
}

async function getStorageHash(storagePath) {
  try {
    const meta = await getMetadata(ref(storage, storagePath));
    return meta.md5Hash || meta.updated || null;
  } catch (err) {
    if (err && err.code === 'storage/object-not-found') return null;
    throw err;
  }
}

/**
 * Pure config normalizer/merger used by both Storage loader and unit tests.
 * Precedence: env overrides (for secrets/local flags) > shop storage JSON > default storage JSON > built-in defaults.
 */
export function mergeKioskPrinterConfig({ shopId = '', defaultCfg = {}, shopCfg = {}, env = process.env } = {}) {
  const combined = {
    ...defaultCfg,
    ...shopCfg,
  };

  const envHosts = (env.PRINTER_HOSTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const storageHosts = Array.isArray(combined.hosts)
    ? combined.hosts.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const envSerialMap = {};
  for (const entry of (env.PRINTER_SERIAL_MAP || '').split(',')) {
    const [host, serial] = entry.split('=').map((s) => s && s.trim());
    if (host && serial) envSerialMap[host] = serial;
  }

  const storageSerialMap =
    combined.serialMap && typeof combined.serialMap === 'object' ? combined.serialMap : {};

  return {
    shopId: env.SHOP_ID || shopId || combined.shopId || '',
    hosts: envHosts.length > 0 ? envHosts : storageHosts,
    serialMap: { ...storageSerialMap, ...envSerialMap },
    community: env.SNMP_COMMUNITY || combined.community || 'public',
    cloudIngestUrl: env.CLOUD_INGEST_URL || combined.cloudIngestUrl || '',
    // Secret stays in OS env / .env only — never store secrets in Firebase Storage
    ingestSecret: env.PRINTER_INGEST_SECRET || '',
    sendRawCounters:
      env.SEND_RAW_COUNTERS !== undefined
        ? String(env.SEND_RAW_COUNTERS).toLowerCase() === 'true'
        : Boolean(combined.sendRawCounters),
    pollIdleMs: Number(env.POLL_IDLE_MS || combined.pollIdleMs || 15000),
    pollFastMs: Number(env.POLL_FAST_MS || combined.pollFastMs || 2500),
    heartbeatMs: Number(env.HEARTBEAT_MS || combined.heartbeatMs || 300000),
    offlineQueueMax: Number(env.OFFLINE_QUEUE_MAX || combined.offlineQueueMax || 100),
    configRefreshMs: Number(env.CONFIG_REFRESH_MS || combined.configRefreshMs || 300000),
    bwPrinterHost: env.BW_PRINTER_HOST || combined.bwPrinterHost || null,
    colorPrinterHost: env.COLOR_PRINTER_HOST || combined.colorPrinterHost || null,
  };
}

/**
 * Fetches kiosk printer configuration from Firebase Storage (`kiosk-configs/default/printer-config.json`
 * + `kiosk-configs/<shopId>/printer-config.json`), falling back to local disk cache if offline.
 */
export async function loadKioskConfigFromStorage(shopId) {
  let defaultCfg = {};
  let shopCfg = {};
  let fetchedAny = false;

  try {
    defaultCfg = await fetchStorageJson(DEFAULT_CONFIG_PATH);
    fetchedAny = true;
  } catch (err) {
    if (err?.code !== 'storage/object-not-found') {
      console.warn(`[CONFIG] Could not read ${DEFAULT_CONFIG_PATH} from Firebase Storage: ${err.message}`);
    }
  }

  if (shopId) {
    const shopPath = shopConfigStoragePath(shopId);
    try {
      shopCfg = await fetchStorageJson(shopPath);
      fetchedAny = true;
    } catch (err) {
      if (err?.code !== 'storage/object-not-found') {
        console.warn(`[CONFIG] Could not read ${shopPath} from Firebase Storage: ${err.message}`);
      }
    }
  }

  if (fetchedAny) {
    const rawMerged = { ...defaultCfg, ...shopCfg };
    writeLocalCache(shopId, rawMerged);
    return {
      source: 'firebase-storage',
      config: mergeKioskPrinterConfig({ shopId, defaultCfg, shopCfg }),
    };
  }

  const cached = readLocalCache(shopId);
  if (Object.keys(cached).length > 0) {
    console.warn('[CONFIG] Using locally cached Firebase Storage printer config (offline fallback).');
    return {
      source: 'local-cache',
      config: mergeKioskPrinterConfig({ shopId, shopCfg: cached }),
    };
  }

  return {
    source: 'env-defaults',
    config: mergeKioskPrinterConfig({ shopId }),
  };
}

/**
 * Tracks md5Hash of Firebase Storage config files and triggers onUpdate when changed.
 */
export function startStorageConfigWatcher(shopId, { intervalMs = 300000, onUpdate } = {}) {
  let lastSignature = null;
  let timer = null;
  let stopped = false;

  async function check() {
    if (stopped) return;
    try {
      const defHash = await getStorageHash(DEFAULT_CONFIG_PATH);
      const shopHash = shopId ? await getStorageHash(shopConfigStoragePath(shopId)) : null;
      const sig = `${defHash || ''}|${shopHash || ''}`;
      if (lastSignature === null) {
        lastSignature = sig;
        return;
      }
      if (sig !== lastSignature) {
        lastSignature = sig;
        const { source, config } = await loadKioskConfigFromStorage(shopId);
        if (source === 'firebase-storage' && typeof onUpdate === 'function') {
          onUpdate(config);
        }
      }
    } catch (err) {
      console.warn(`[CONFIG] Watch check failed: ${err.message}`);
    }
  }

  // Prime signature immediately, then poll metadata periodically
  check();
  timer = setInterval(check, intervalMs);

  return {
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}
