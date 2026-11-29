import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';
import os from 'os';

const KIOSK_WEB_BASE_URL = 'https://printellectkiosk.web.app/kiosk';

// On Linux / Raspberry Pi, always store in /tmp (falls back to os.tmpdir() on Windows)
const TMP_DIR = process.env.KIOSK_QR_DIR || (fs.existsSync('/tmp') ? '/tmp' : os.tmpdir());

export const QR_PATHS = {
  png: path.join(TMP_DIR, 'kiosk_qr.png'),
  bmp: path.join(TMP_DIR, 'kiosk_qr.bmp'),
  bin: path.join(TMP_DIR, 'kiosk_qr.bin'),
  txt: path.join(TMP_DIR, 'kiosk_qr.txt'),
  meta: path.join(TMP_DIR, 'kiosk_qr_meta.json'),
};

let lastProcessedUrl = null;

/**
 * Atomically writes data to a file by writing to a temporary sibling file first
 * and renaming it over the target path. This ensures the old QR file is
 * cleanly replaced without leaving stale files or exposing half-written bytes
 * to an HMI / microcontroller reader.
 */
function writeFileAtomically(targetPath, data) {
  const tempPath = `${targetPath}.tmp.${process.pid}`;
  fs.writeFileSync(tempPath, data);
  fs.renameSync(tempPath, targetPath);
}

/**
 * Builds a 1-bit-per-pixel (1bpp) packed binary buffer from the QR module matrix.
 * Each row is padded to a whole number of bytes (MSB first: 1 = black, 0 = white).
 */
function build1bppBuffer(qr) {
  const moduleCount = qr.modules.size;
  const bytesPerRow = Math.ceil(moduleCount / 8);
  const buffer = Buffer.alloc(bytesPerRow * moduleCount, 0);

  for (let row = 0; row < moduleCount; row++) {
    for (let col = 0; col < moduleCount; col++) {
      if (qr.modules.get(row, col)) {
        const byteIndex = row * bytesPerRow + Math.floor(col / 8);
        const bitOffset = 7 - (col % 8);
        buffer[byteIndex] |= (1 << bitOffset);
      }
    }
  }

  return { buffer, moduleCount, bytesPerRow };
}

/**
 * Builds an uncompressed 24-bit Windows BMP buffer from the QR module matrix.
 * Easy for embedded HMI displays and C/Python/microcontroller drivers to read directly.
 */
function buildBmpBuffer(qr, scale = 6, marginModules = 2) {
  const moduleCount = qr.modules.size;
  const totalModules = moduleCount + marginModules * 2;
  const width = totalModules * scale;
  const height = totalModules * scale;

  // Each BMP scanline in 24-bit RGB must be padded to a multiple of 4 bytes
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelDataSize = rowStride * height;
  const fileHeaderSize = 14;
  const dibHeaderSize = 40;
  const totalFileSize = fileHeaderSize + dibHeaderSize + pixelDataSize;

  const bmp = Buffer.alloc(totalFileSize, 0);

  // 1. BITMAPFILEHEADER (14 bytes)
  bmp.write('BM', 0, 2, 'ascii');
  bmp.writeUInt32LE(totalFileSize, 2);
  bmp.writeUInt32LE(0, 6); // Reserved
  bmp.writeUInt32LE(fileHeaderSize + dibHeaderSize, 10); // Pixel data offset

  // 2. BITMAPINFOHEADER (40 bytes)
  bmp.writeUInt32LE(dibHeaderSize, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22); // Positive height = bottom-up rows
  bmp.writeUInt16LE(1, 26); // Color planes
  bmp.writeUInt16LE(24, 28); // 24 bits per pixel (BGR)
  bmp.writeUInt32LE(0, 30); // BI_RGB (no compression)
  bmp.writeUInt32LE(pixelDataSize, 34);
  bmp.writeInt32LE(2835, 38); // ~72 DPI horizontal
  bmp.writeInt32LE(2835, 42); // ~72 DPI vertical
  bmp.writeUInt32LE(0, 46);
  bmp.writeUInt32LE(0, 50);

  // 3. Pixel Data (Bottom-Up scanlines)
  const pixelOffset = fileHeaderSize + dibHeaderSize;
  for (let y = 0; y < height; y++) {
    // BMP stores rows bottom-to-top
    const bmpRow = height - 1 - y;
    const moduleRow = Math.floor(y / scale) - marginModules;
    const rowStart = pixelOffset + bmpRow * rowStride;

    for (let x = 0; x < width; x++) {
      const moduleCol = Math.floor(x / scale) - marginModules;
      const inBounds =
        moduleRow >= 0 &&
        moduleRow < moduleCount &&
        moduleCol >= 0 &&
        moduleCol < moduleCount;

      const isDark = inBounds ? qr.modules.get(moduleRow, moduleCol) : false;
      const colorByte = isDark ? 0x00 : 0xff;

      const pxIndex = rowStart + x * 3;
      bmp[pxIndex] = colorByte;     // Blue
      bmp[pxIndex + 1] = colorByte; // Green
      bmp[pxIndex + 2] = colorByte; // Red
    }
  }

  return { bmp, width, height };
}

/**
 * Generates and atomically replaces the QR code files in /tmp whenever the
 * kiosk session token changes on the printellectshop webapp.
 *
 * @param {string} sessionId - Kiosk session ID (shopId)
 * @param {string} token - Active rotating token from Firestore `kiosk-sessions/{sessionId}`
 * @param {object} [options] - Optional overrides
 * @returns {Promise<{replaced: boolean, url: string, paths: object}>}
 */
export async function updateKioskQrInTmp(sessionId, token, options = {}) {
  if (!sessionId || !token) {
    throw new Error('Both sessionId and token are required to generate kiosk QR.');
  }

  const qrUrl = options.url || `${KIOSK_WEB_BASE_URL}/${sessionId}/${token}`;

  // Skip regeneration if the QR token hasn't changed and the PNG already exists in /tmp
  if (!options.force && qrUrl === lastProcessedUrl && fs.existsSync(QR_PATHS.png)) {
    return { replaced: false, url: qrUrl, paths: QR_PATHS };
  }

  // 1. Create raw QR matrix
  const qr = QRCode.create(qrUrl, {
    errorCorrectionLevel: 'M',
  });

  // 2. Generate PNG buffer (300x300 px)
  const pngBuffer = await QRCode.toBuffer(qrUrl, {
    type: 'png',
    width: 300,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#000000',
      light: '#FFFFFF',
    },
  });

  // 3. Generate uncompressed 24-bit BMP buffer and 1bpp packed raw binary buffer
  const { bmp: bmpBuffer, width: bmpWidth, height: bmpHeight } = buildBmpBuffer(qr, 6, 2);
  const { buffer: binBuffer, moduleCount, bytesPerRow } = build1bppBuffer(qr);

  // 4. Atomically overwrite previous QR files in /tmp
  writeFileAtomically(QR_PATHS.png, pngBuffer);
  writeFileAtomically(QR_PATHS.bmp, bmpBuffer);
  writeFileAtomically(QR_PATHS.bin, binBuffer);
  writeFileAtomically(QR_PATHS.txt, `${qrUrl}\n`);

  const meta = {
    sessionId,
    token,
    url: qrUrl,
    moduleCount,
    bytesPerRow1bpp: bytesPerRow,
    pngWidthPx: 300,
    bmpWidthPx: bmpWidth,
    bmpHeightPx: bmpHeight,
    updatedAt: new Date().toISOString(),
    files: QR_PATHS,
  };
  writeFileAtomically(QR_PATHS.meta, JSON.stringify(meta, null, 2));

  lastProcessedUrl = qrUrl;

  console.log(`\n🔄 [QR SYNC] Replaced QR in ${TMP_DIR}:`);
  console.log(`   URL   : ${qrUrl}`);
  console.log(`   PNG   : ${QR_PATHS.png} (${pngBuffer.length} bytes)`);
  console.log(`   BMP   : ${QR_PATHS.bmp} (${bmpWidth}x${bmpHeight}px, ${bmpBuffer.length} bytes)`);
  console.log(`   1BPP  : ${QR_PATHS.bin} (${moduleCount}x${moduleCount} modules, ${binBuffer.length} bytes)`);
  console.log(`   META  : ${QR_PATHS.meta}`);

  return { replaced: true, url: qrUrl, paths: QR_PATHS, meta };
}
