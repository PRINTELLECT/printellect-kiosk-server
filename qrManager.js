import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import zlib from 'zlib';

const KIOSK_WEB_BASE_URL = 'https://printellectkiosk.web.app/kiosk';

// On Linux / Raspberry Pi / Microcontroller host, always store in /tmp (falls back to os.tmpdir() on Windows)
export const TMP_DIR = process.env.KIOSK_QR_DIR || (fs.existsSync('/tmp') ? '/tmp' : os.tmpdir());

// Default IPS LCD target resolution (240x240 is standard for ST7789 / ILI9341 / GC9A01 IPS panels; override via KIOSK_QR_SIZE)
export const DEFAULT_IPS_SIZE = parseInt(process.env.KIOSK_QR_SIZE || '240', 10) || 240;

export const QR_PATHS = {
  png: path.join(TMP_DIR, 'kiosk_qr.png'),                 // 240x240 pixel-exact PNG
  bmp: path.join(TMP_DIR, 'kiosk_qr.bmp'),                 // 240x240 24-bit RGB888 uncompressed BMP
  bmp565: path.join(TMP_DIR, 'kiosk_qr_rgb565.bmp'),       // 240x240 16-bit RGB565 uncompressed BMP (BI_BITFIELDS)
  rgb565le: path.join(TMP_DIR, 'kiosk_qr_rgb565_le.raw'),  // 240x240 raw 16-bit RGB565 Little-Endian (for /dev/fb* or LE DMA)
  rgb565be: path.join(TMP_DIR, 'kiosk_qr_rgb565_be.raw'),  // 240x240 raw 16-bit RGB565 Big-Endian (for raw SPI IPS LCD ST7789/ILI9341)
  bin1bpp: path.join(TMP_DIR, 'kiosk_qr_1bpp.bin'),        // 240x240 1-bit-per-pixel packed monochrome bitmap (7,200 bytes)
  binModules: path.join(TMP_DIR, 'kiosk_qr_modules.bin'),  // Raw unscaled MxM 1bpp module matrix (~185 bytes)
  binLegacy: path.join(TMP_DIR, 'kiosk_qr.bin'),           // Alias of 240x240 1bpp bitmap for backward compatibility
  txt: path.join(TMP_DIR, 'kiosk_qr.txt'),                 // Raw QR URL text string
  meta: path.join(TMP_DIR, 'kiosk_qr_meta.json'),          // Sync & geometry metadata JSON
};

let lastProcessedUrl = null;
let lastProcessedSize = null;

/**
 * Atomically writes data to a file in /tmp by writing to a temporary sibling file
 * and renaming it over the target path. Guarantees the IPS LCD reader never reads
 * a partially written bitmap and no old QR files accumulate in /tmp.
 */
function writeFileAtomically(targetPath, data) {
  const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tempPath, data);
  fs.renameSync(tempPath, targetPath);
}

/**
 * Computes a pixel-exact, integer-scaled 2D boolean grid (targetSize x targetSize)
 * with centered white quiet-zone padding so every QR module maps to an exact NxN
 * block of physical IPS LCD pixels without any anti-aliasing blur.
 */
function buildCanonicalPixelGrid(qr, targetSize = DEFAULT_IPS_SIZE, minQuietModules = 2) {
  const moduleCount = qr.modules.size;
  const totalRequiredModules = moduleCount + minQuietModules * 2;

  // Integer pixels per QR module (at least 1px)
  const moduleScalePx = Math.max(1, Math.floor(targetSize / totalRequiredModules));
  const qrDrawnSizePx = moduleCount * moduleScalePx;

  // Center the QR code inside the targetSize x targetSize canvas
  const offsetX = Math.floor((targetSize - qrDrawnSizePx) / 2);
  const offsetY = Math.floor((targetSize - qrDrawnSizePx) / 2);

  // Uint8Array of size targetSize * targetSize: 1 = black (dark), 0 = white (light)
  const grid = new Uint8Array(targetSize * targetSize);

  for (let y = 0; y < targetSize; y++) {
    const relY = y - offsetY;
    if (relY < 0 || relY >= qrDrawnSizePx) continue;
    const modRow = Math.floor(relY / moduleScalePx);

    for (let x = 0; x < targetSize; x++) {
      const relX = x - offsetX;
      if (relX < 0 || relX >= qrDrawnSizePx) continue;
      const modCol = Math.floor(relX / moduleScalePx);

      if (qr.modules.get(modRow, modCol)) {
        grid[y * targetSize + x] = 1;
      }
    }
  }

  return {
    grid,
    width: targetSize,
    height: targetSize,
    moduleCount,
    moduleScalePx,
    qrDrawnSizePx,
    quietZoneLeftPx: offsetX,
    quietZoneTopPx: offsetY,
  };
}

/**
 * Builds raw 16-bit RGB565 framebuffers (both Little-Endian and Big-Endian)
 * for direct IPS LCD display blitting (2 bytes per pixel).
 */
function buildRgb565RawBuffers(pixelGrid, darkColor565 = 0x0000, lightColor565 = 0xffff) {
  const { grid, width, height } = pixelGrid;
  const totalPixels = width * height;
  const leBuffer = Buffer.alloc(totalPixels * 2);
  const beBuffer = Buffer.alloc(totalPixels * 2);

  for (let i = 0; i < totalPixels; i++) {
    const color = grid[i] ? darkColor565 : lightColor565;
    const byteOffset = i * 2;
    leBuffer.writeUInt16LE(color, byteOffset);
    beBuffer.writeUInt16BE(color, byteOffset);
  }

  return { leBuffer, beBuffer };
}

/**
 * Builds an uncompressed 16-bit RGB565 Windows BMP file (with BI_BITFIELDS masks).
 * Native format for embedded IPS LCD drivers and GUI libraries (LVGL, TFT_eSPI, SDL).
 */
function buildRgb565BmpBuffer(pixelGrid, darkColor565 = 0x0000, lightColor565 = 0xffff) {
  const { grid, width, height } = pixelGrid;
  // Each scanline must be padded to a 4-byte boundary
  const rowStride = Math.ceil((width * 2) / 4) * 4;
  const pixelDataSize = rowStride * height;
  const fileHeaderSize = 14;
  const dibHeaderSize = 40;
  const bitfieldsSize = 12; // 3 x 4-byte color masks (R, G, B)
  const pixelOffset = fileHeaderSize + dibHeaderSize + bitfieldsSize;
  const totalFileSize = pixelOffset + pixelDataSize;

  const bmp = Buffer.alloc(totalFileSize, 0);

  // 1. BITMAPFILEHEADER (14 bytes)
  bmp.write('BM', 0, 2, 'ascii');
  bmp.writeUInt32LE(totalFileSize, 2);
  bmp.writeUInt32LE(0, 6);
  bmp.writeUInt32LE(pixelOffset, 10);

  // 2. BITMAPINFOHEADER (40 bytes)
  bmp.writeUInt32LE(dibHeaderSize, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22); // Bottom-up scanlines
  bmp.writeUInt16LE(1, 26);     // Planes
  bmp.writeUInt16LE(16, 28);    // 16 bits per pixel
  bmp.writeUInt32LE(3, 30);     // BI_BITFIELDS (3)
  bmp.writeUInt32LE(pixelDataSize, 34);
  bmp.writeInt32LE(2835, 38);
  bmp.writeInt32LE(2835, 42);
  bmp.writeUInt32LE(0, 46);
  bmp.writeUInt32LE(0, 50);

  // 3. RGB565 Bitfield Masks (12 bytes)
  bmp.writeUInt32LE(0xf800, 54); // Red mask (5 bits)
  bmp.writeUInt32LE(0x07e0, 58); // Green mask (6 bits)
  bmp.writeUInt32LE(0x001f, 62); // Blue mask (5 bits)

  // 4. Pixel Data (Bottom-Up)
  for (let y = 0; y < height; y++) {
    const bmpRow = height - 1 - y;
    const rowStart = pixelOffset + bmpRow * rowStride;
    const srcRowOffset = y * width;

    for (let x = 0; x < width; x++) {
      const color = grid[srcRowOffset + x] ? darkColor565 : lightColor565;
      bmp.writeUInt16LE(color, rowStart + x * 2);
    }
  }

  return bmp;
}

/**
 * Builds an uncompressed 24-bit RGB888 Windows BMP file from the canonical pixel grid.
 */
function buildRgb888BmpBuffer(pixelGrid) {
  const { grid, width, height } = pixelGrid;
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelDataSize = rowStride * height;
  const fileHeaderSize = 14;
  const dibHeaderSize = 40;
  const pixelOffset = fileHeaderSize + dibHeaderSize;
  const totalFileSize = pixelOffset + pixelDataSize;

  const bmp = Buffer.alloc(totalFileSize, 0);

  bmp.write('BM', 0, 2, 'ascii');
  bmp.writeUInt32LE(totalFileSize, 2);
  bmp.writeUInt32LE(0, 6);
  bmp.writeUInt32LE(pixelOffset, 10);

  bmp.writeUInt32LE(dibHeaderSize, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28); // 24-bit BGR
  bmp.writeUInt32LE(0, 30);  // BI_RGB
  bmp.writeUInt32LE(pixelDataSize, 34);
  bmp.writeInt32LE(2835, 38);
  bmp.writeInt32LE(2835, 42);
  bmp.writeUInt32LE(0, 46);
  bmp.writeUInt32LE(0, 50);

  for (let y = 0; y < height; y++) {
    const bmpRow = height - 1 - y;
    const rowStart = pixelOffset + bmpRow * rowStride;
    const srcRowOffset = y * width;

    for (let x = 0; x < width; x++) {
      const byteVal = grid[srcRowOffset + x] ? 0x00 : 0xff;
      const pxIndex = rowStart + x * 3;
      bmp[pxIndex] = byteVal;     // B
      bmp[pxIndex + 1] = byteVal; // G
      bmp[pxIndex + 2] = byteVal; // R
    }
  }

  return bmp;
}

/**
 * Builds a full-canvas (e.g. 240x240) 1-bit-per-pixel (1bpp) packed monochrome buffer
 * (8 pixels per byte, MSB first: 1 = black, 0 = white).
 */
function buildCanvas1bppBuffer(pixelGrid) {
  const { grid, width, height } = pixelGrid;
  const bytesPerRow = Math.ceil(width / 8);
  const buffer = Buffer.alloc(bytesPerRow * height, 0);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    const dstRowOffset = y * bytesPerRow;
    for (let x = 0; x < width; x++) {
      if (grid[rowOffset + x]) {
        const byteIndex = dstRowOffset + (x >> 3);
        const bitOffset = 7 - (x & 7);
        buffer[byteIndex] |= (1 << bitOffset);
      }
    }
  }

  return { buffer, bytesPerRow };
}

/**
 * Builds an unscaled MxM module 1bpp packed buffer (1 bit per QR module, MSB first).
 */
function buildModules1bppBuffer(qr) {
  const moduleCount = qr.modules.size;
  const bytesPerRow = Math.ceil(moduleCount / 8);
  const buffer = Buffer.alloc(bytesPerRow * moduleCount, 0);

  for (let row = 0; row < moduleCount; row++) {
    for (let col = 0; col < moduleCount; col++) {
      if (qr.modules.get(row, col)) {
        const byteIndex = row * bytesPerRow + (col >> 3);
        const bitOffset = 7 - (col & 7);
        buffer[byteIndex] |= (1 << bitOffset);
      }
    }
  }

  return { buffer, moduleCount, bytesPerRow };
}

// Precomputed CRC32 table for pure-Node PNG encoding
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([lenBuf, typeAndData, crcBuf]);
}

/**
 * Encodes the canonical pixel grid into an exact targetSize x targetSize PNG image
 * so that kiosk_qr.png has the exact same pixel coordinates as kiosk_qr.bmp and RGB565.
 */
function buildExactPngBuffer(pixelGrid) {
  const { grid, width, height } = pixelGrid;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  // IHDR: width(4), height(4), bitDepth(8), colorType(0 = grayscale), compression(0), filter(0), interlace(0)
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit grayscale (0x00 = black, 0xFF = white)
  ihdr[9] = 0; // Grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Raw scanlines: each row starts with filter byte 0x00 followed by `width` grayscale bytes
  const rawScanlines = Buffer.alloc(height * (width + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width + 1);
    rawScanlines[rowStart] = 0; // Filter type 0 (None)
    const srcOffset = y * width;
    for (let x = 0; x < width; x++) {
      rawScanlines[rowStart + 1 + x] = grid[srcOffset + x] ? 0x00 : 0xff;
    }
  }

  const compressedData = zlib.deflateSync(rawScanlines, { level: 6 });

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressedData),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generates and atomically replaces all IPS LCD QR code bitmap files in /tmp
 * whenever the kiosk session token changes on the printellectshop webapp.
 *
 * @param {string} sessionId - Kiosk session ID (shopId)
 * @param {string} token - Active rotating token from Firestore `kiosk-sessions/{sessionId}`
 * @param {object} [options] - Optional overrides ({ url, size, force })
 * @returns {Promise<{replaced: boolean, url: string, token: string, paths: object, meta?: object}>}
 */
export async function updateKioskQrInTmp(sessionId, token, options = {}) {
  if (!sessionId || !token) {
    throw new Error('Both sessionId and token are required to generate kiosk QR.');
  }

  const targetSize = options.size || DEFAULT_IPS_SIZE;
  const qrUrl = options.url || `${KIOSK_WEB_BASE_URL}/${sessionId}/${token}`;

  // Skip regeneration if the QR URL & size haven't changed and all primary files already exist in /tmp
  if (
    !options.force &&
    qrUrl === lastProcessedUrl &&
    targetSize === lastProcessedSize &&
    fs.existsSync(QR_PATHS.bmp) &&
    fs.existsSync(QR_PATHS.rgb565le) &&
    fs.existsSync(QR_PATHS.png)
  ) {
    return { replaced: false, url: qrUrl, token, paths: QR_PATHS };
  }

  // 1. Create QR module matrix (Error Correction Level 'M')
  const qr = QRCode.create(qrUrl, {
    errorCorrectionLevel: 'M',
  });

  // 2. Build canonical pixel-exact grid (default 240x240 for IPS LCD)
  const pixelGrid = buildCanonicalPixelGrid(qr, targetSize, 2);

  // 3. Build all IPS LCD bitmap formats from the exact same pixel grid
  const { leBuffer: rgb565LeBuf, beBuffer: rgb565BeBuf } = buildRgb565RawBuffers(pixelGrid);
  const bmp565Buf = buildRgb565BmpBuffer(pixelGrid);
  const bmp888Buf = buildRgb888BmpBuffer(pixelGrid);
  const { buffer: canvas1bppBuf, bytesPerRow: canvasBytesPerRow } = buildCanvas1bppBuffer(pixelGrid);
  const { buffer: modules1bppBuf, moduleCount, bytesPerRow: moduleBytesPerRow } = buildModules1bppBuffer(qr);
  const pngBuf = buildExactPngBuffer(pixelGrid);

  const payloadSha256 = crypto.createHash('sha256').update(qrUrl).digest('hex');
  const updatedAt = new Date().toISOString();

  // 4. Atomically overwrite previous QR files in /tmp
  writeFileAtomically(QR_PATHS.png, pngBuf);
  writeFileAtomically(QR_PATHS.bmp, bmp888Buf);
  writeFileAtomically(QR_PATHS.bmp565, bmp565Buf);
  writeFileAtomically(QR_PATHS.rgb565le, rgb565LeBuf);
  writeFileAtomically(QR_PATHS.rgb565be, rgb565BeBuf);
  writeFileAtomically(QR_PATHS.bin1bpp, canvas1bppBuf);
  writeFileAtomically(QR_PATHS.binModules, modules1bppBuf);
  writeFileAtomically(QR_PATHS.binLegacy, canvas1bppBuf);
  writeFileAtomically(QR_PATHS.txt, `${qrUrl}\n`);

  const meta = {
    sessionId,
    token,
    url: qrUrl,
    sha256: payloadSha256,
    displayType: 'IPS_LCD',
    widthPx: pixelGrid.width,
    heightPx: pixelGrid.height,
    moduleCount,
    moduleScalePx: pixelGrid.moduleScalePx,
    qrDrawnSizePx: pixelGrid.qrDrawnSizePx,
    quietZoneLeftPx: pixelGrid.quietZoneLeftPx,
    quietZoneTopPx: pixelGrid.quietZoneTopPx,
    canvasBytesPerRow1bpp: canvasBytesPerRow,
    moduleBytesPerRow1bpp: moduleBytesPerRow,
    rgb565FrameSizeBytes: rgb565LeBuf.length,
    updatedAt,
    files: QR_PATHS,
  };
  writeFileAtomically(QR_PATHS.meta, JSON.stringify(meta, null, 2));

  lastProcessedUrl = qrUrl;
  lastProcessedSize = targetSize;

  console.log(`\n🔄 [QR SYNC - IPS LCD] Atomically replaced QR bitmaps in ${TMP_DIR}:`);
  console.log(`   Token      : ${token}`);
  console.log(`   URL        : ${qrUrl}`);
  console.log(`   Geometry   : ${pixelGrid.width}x${pixelGrid.height}px (${moduleCount}x${moduleCount} modules @ ${pixelGrid.moduleScalePx}px/module, quiet zone ${pixelGrid.quietZoneLeftPx}px)`);
  console.log(`   RGB565 LE  : ${QR_PATHS.rgb565le} (${rgb565LeBuf.length} bytes)`);
  console.log(`   RGB565 BE  : ${QR_PATHS.rgb565be} (${rgb565BeBuf.length} bytes)`);
  console.log(`   BMP 16-bit : ${QR_PATHS.bmp565} (${bmp565Buf.length} bytes)`);
  console.log(`   BMP 24-bit : ${QR_PATHS.bmp} (${bmp888Buf.length} bytes)`);
  console.log(`   1BPP 240px : ${QR_PATHS.bin1bpp} (${canvas1bppBuf.length} bytes)`);
  console.log(`   1BPP Grid  : ${QR_PATHS.binModules} (${modules1bppBuf.length} bytes)`);
  console.log(`   PNG        : ${QR_PATHS.png} (${pngBuf.length} bytes)`);

  return { replaced: true, url: qrUrl, token, paths: QR_PATHS, meta };
}
