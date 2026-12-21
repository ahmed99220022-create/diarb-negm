// Pure image header inspection + metadata stripping (uploads-extra
// fix 2026-12-21, P2-2/P2-3). One shared implementation for every
// image entry point — multipart upload, inline data URLs (Rx,
// vendor/ad image, CV photo) and AI-generated images — so the
// dimension caps and the EXIF/polyglot-tail rules cannot drift
// between paths again. No Nest, no DB, no decoding: headers and
// container segments only.
export function sniffImageType(buf: Buffer): string | null {
  if (!buf || buf.length < 3) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  )
    return 'image/png';
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

export const MAX_PHOTO_DIMENSION = 8000;
export const MAX_PHOTO_PIXELS = 40_000_000;
export function sniffImageDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (!buf || buf.length < 12) return null;
  const type = sniffImageType(buf);
  if (type === 'image/png') {
    if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR')
      return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (type === 'image/jpeg') {
    let p = 2;
    while (p + 9 < buf.length) {
      if (buf[p] !== 0xff) {
        p++;
        continue;
      }
      const marker = buf[p + 1];
      if (
        marker === 0xd8 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        p += 2;
        continue;
      }
      if (marker === 0xda) return null; // SOS before any SOF
      const len = buf.readUInt16BE(p + 2);
      if (len < 2) return null;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return {
          height: buf.readUInt16BE(p + 5),
          width: buf.readUInt16BE(p + 7),
        };
      }
      p += 2 + len;
    }
    return null;
  }
  if (type === 'image/webp') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    return null;
  }
  return null;
}
export function imageDimensionsSafe(buf: Buffer): boolean {
  const d = sniffImageDimensions(buf);
  if (!d) return false;
  return (
    d.width >= 1 &&
    d.height >= 1 &&
    d.width <= MAX_PHOTO_DIMENSION &&
    d.height <= MAX_PHOTO_DIMENSION &&
    d.width * d.height <= MAX_PHOTO_PIXELS
  );
}

/** Strip metadata segments/chunks and any polyglot tail after the
 *  image's logical end. Returns the cleaned bytes, or null when the
 *  container is malformed/truncated (fail closed — the caller
 *  rejects rather than storing raw attacker-shaped bytes).
 *  JPEG: drops APPn (EXIF/XMP/ICC/thumbnails) except JFIF APP0 and
 *  Adobe APP14, drops COM, truncates at EOI. PNG: keeps only
 *  structural/colour chunks, drops text/eXIf/time, truncates at
 *  IEND. WebP: drops EXIF/XMP chunks (and clears their VP8X
 *  flags), truncates at the RIFF size. */
export function sanitizeImageBytes(buf: Buffer): Buffer | null {
  const type = sniffImageType(buf);
  if (!type || !imageDimensionsSafe(buf)) return null;
  if (type === 'image/jpeg') return sanitizeJpeg(buf);
  if (type === 'image/png') return sanitizePng(buf);
  return sanitizeWebp(buf);
}

function sanitizeJpeg(buf: Buffer): Buffer | null {
  const out: Buffer[] = [buf.subarray(0, 2)]; // SOI
  let p = 2;
  let sawSof = false;
  let sawSos = false;
  for (;;) {
    // Segment mode: expect FF <marker> (padding FFs allowed).
    if (p + 1 >= buf.length || buf[p] !== 0xff) return null;
    let marker = buf[p + 1];
    while (marker === 0xff) {
      p++;
      if (p + 1 >= buf.length) return null;
      marker = buf[p + 1];
    }
    if (marker === 0xd9) {
      // EOI: logical end — everything after is a polyglot tail.
      if (!sawSof || !sawSos) return null;
      out.push(buf.subarray(p, p + 2));
      return Buffer.concat(out);
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      out.push(buf.subarray(p, p + 2));
      p += 2;
      continue;
    }
    if (p + 4 > buf.length) return null;
    const len = buf.readUInt16BE(p + 2);
    if (len < 2 || p + 2 + len > buf.length) return null;
    const seg = buf.subarray(p, p + 2 + len);
    const isApp = marker >= 0xe0 && marker <= 0xef;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) sawSof = true;
    if (marker === 0xe0) {
      // Adv5 P2-4: JFIF APP0 can embed a thumbnail (a second image
      // that may show what the main frame cropped out). Rebuild the
      // fixed 16-byte JFIF header with zero thumbnail size; JFXX /
      // unknown APP0 is dropped entirely.
      const id = buf.toString('ascii', p + 4, Math.min(p + 9, buf.length));
      if (id === 'JFIF\0' && len >= 16) {
        const head = Buffer.from(buf.subarray(p, p + 2 + 16));
        head.writeUInt16BE(16, 2); // segment length incl. length field
        head[16] = 0; // thumbnail width
        head[17] = 0; // thumbnail height
        out.push(head);
      }
    } else if (marker === 0xee) {
      out.push(seg); // Adobe APP14 (colour transform, no metadata)
    } else if (!isApp && marker !== 0xfe) {
      out.push(seg);
    }
    p += 2 + len;
    if (marker === 0xda) {
      // SOS: entropy-coded data until the next real marker.
      sawSos = true;
      const start = p;
      for (;;) {
        if (p + 1 >= buf.length) return null;
        if (buf[p] !== 0xff) {
          p++;
          continue;
        }
        const m = buf[p + 1];
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          p += 2; // stuffed FF / restart marker: still entropy
          continue;
        }
        break;
      }
      out.push(buf.subarray(start, p));
    }
  }
}

const PNG_KEEP = new Set([
  'IHDR',
  'PLTE',
  'tRNS',
  'IDAT',
  'IEND',
  'gAMA',
  'cHRM',
  'sRGB',
  'sBIT',
  'bKGD',
  'pHYs',
  'sPLT',
  'hIST',
]);
function sanitizePng(buf: Buffer): Buffer | null {
  const out: Buffer[] = [buf.subarray(0, 8)];
  let p = 8;
  let sawIdat = false;
  let first = true;
  for (;;) {
    if (p + 8 > buf.length) return null;
    const len = buf.readUInt32BE(p);
    const kind = buf.toString('ascii', p + 4, p + 8);
    if (!/^[A-Za-z]{4}$/.test(kind)) return null;
    if (first && kind !== 'IHDR') return null;
    first = false;
    const end = p + 8 + len + 4; // header + data + CRC
    if (len > buf.length || end > buf.length) return null;
    if (kind === 'IDAT') sawIdat = true;
    if (PNG_KEEP.has(kind)) out.push(buf.subarray(p, end));
    p = end;
    if (kind === 'IEND') {
      if (!sawIdat) return null;
      return Buffer.concat(out); // tail after IEND dropped
    }
  }
}

function sanitizeWebp(buf: Buffer): Buffer | null {
  const riffSize = buf.readUInt32LE(4);
  const total = riffSize + 8;
  if (riffSize < 4 || total > buf.length) return null;
  const out: Buffer[] = [];
  let p = 12;
  let sawImage = false;
  while (p + 8 <= total) {
    const kind = buf.toString('ascii', p, p + 4);
    const len = buf.readUInt32LE(p + 4);
    const end = p + 8 + len + (len % 2);
    if (end > total) return null;
    // Adv5 P2-4: animated WebP rejected outright (frame totals are
    // not bounded by the VP8X canvas); only structural/image chunks
    // survive — ICCP/EXIF/XMP and any unknown chunk are dropped.
    if (kind === 'ANIM' || kind === 'ANMF') return null;
    if (kind === 'VP8 ' || kind === 'VP8L') sawImage = true;
    if (['VP8X', 'VP8 ', 'VP8L', 'ALPH'].includes(kind)) {
      const chunk = Buffer.from(buf.subarray(p, end));
      if (kind === 'VP8X' && len >= 1) {
        // Clear ICC (0x20) + EXIF (0x08) + XMP (0x04) + anim (0x02).
        chunk[8] &= ~(0x20 | 0x08 | 0x04 | 0x02);
      }
      out.push(chunk);
    }
    p = end;
  }
  if (!sawImage || p !== total) return null;
  const body = Buffer.concat(out);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(4 + body.length, 4);
  head.write('WEBP', 8, 'ascii');
  return Buffer.concat([head, body]);
}

/** Inline image data URL (Rx / vendor / ad / CV photo): declared
 *  type must match magic bytes, dimensions must be within caps,
 *  and the bytes must already be metadata/tail-free (the frontend
 *  canvas re-encode guarantees this; a direct-API camera JPEG with
 *  EXIF GPS is refused rather than stored — multipart upload is
 *  the path that strips server-side). Decoding is bounded: only
 *  enough base64 to inspect/sanitize is materialised by callers
 *  that cap the string length first. */
export function parseSafeImageDataUrl(
  value: unknown,
): { mime: string; bytes: Buffer } | null {
  if (typeof value !== 'string') return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
    value.trim(),
  );
  if (!m) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(m[2], 'base64');
  } catch {
    return null;
  }
  if (!bytes.length || sniffImageType(bytes) !== m[1]) return null;
  const clean = sanitizeImageBytes(bytes);
  if (!clean || !clean.equals(bytes)) return null;
  return { mime: m[1], bytes };
}
export function isSafeImageDataUrl(value: unknown): boolean {
  return parseSafeImageDataUrl(value) !== null;
}
