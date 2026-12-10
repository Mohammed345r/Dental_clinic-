/**
 * Reading what a device sends (FR-BRG-02): DICOM, JPEG, PNG, TIFF; STL, PLY, OBJ scans.
 * The original is stored untouched; for pictures a browser preview (PNG for radiographs, JPEG for
 * photos, long side at most 3000 px) and a 320 px thumbnail are made next to it.
 */
import { createHash } from 'node:crypto';
import dicomParser from 'dicom-parser';
import sharp, { type Metadata, type Sharp } from 'sharp';
import { badRequest } from '../lib/errors.js';

export type Format = 'dicom' | 'jpeg' | 'png' | 'tiff' | 'stl' | 'ply' | 'obj';
export const PICTURE: Format[] = ['dicom', 'jpeg', 'png', 'tiff'];

/** By content first (a renamed file is still what it is); scans by name since STL/OBJ have no magic. */
export function detectFormat(buf: Buffer, name: string): Format {
  if (buf.length > 132 && buf.toString('latin1', 128, 132) === 'DICM') return 'dicom';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0 && buf[3] === 0x2a)) return 'tiff';
  const ext = name.toLowerCase().split('.').pop();
  if (ext === 'ply' && buf.toString('latin1', 0, 3) === 'ply') return 'ply';
  if (ext === 'stl') return 'stl';
  if (ext === 'obj') return 'obj';
  // DICOM written without the 128-byte preamble (some sensors): a group 0x0008 tag at offset 0.
  if (ext === 'dcm' && buf.readUInt16LE(0) === 0x0008) return 'dicom';
  throw badRequest('unsupported_file', 'Send DICOM, JPEG, PNG, TIFF, STL, PLY or OBJ');
}

export interface DicomInfo {
  modality?: string; study_date?: string; manufacturer?: string; model?: string; patient_name?: string; patient_id?: string;
  body_part?: string; frames: number; transfer_syntax?: string;
}

export interface Prepared {
  format: Format; sha256: string; width: number | null; height: number | null; pixelSpacingMm: number | null;
  dicom: DicomInfo | null; preview: { body: Buffer; type: string } | null; thumb: Buffer | null;
  /** Kind suggested by the file itself (DICOM modality, image shape). */
  suggestedKind: string | null;
}

const UNCOMPRESSED = new Set(['1.2.840.10008.1.2', '1.2.840.10008.1.2.1']);
const JPEG_BASELINE = new Set(['1.2.840.10008.1.2.4.50']);

/** DICOM → 8-bit grayscale (or RGB) pixels, windowed the way the device meant them to be seen. */
async function dicomPixels(buf: Buffer) {
  let ds: dicomParser.DataSet;
  try {
    ds = dicomParser.parseDicom(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  } catch {
    throw badRequest('bad_dicom', 'The DICOM file could not be read');
  }
  const str = (t: string) => ds.string(t)?.trim() || undefined;
  const ts = str('x00020010');
  const frames = ds.intString('x00280008') ?? 1;
  const info: DicomInfo = {
    modality: str('x00080060'), study_date: str('x00080020'), manufacturer: str('x00080070'), model: str('x00081090'),
    patient_name: str('x00100010')?.replace(/\^/g, ' ').trim(), patient_id: str('x00100020'), body_part: str('x00180015'), frames, transfer_syntax: ts,
  };
  const spacing = (str('x00280030') ?? str('x00181164'))?.split('\\').map(Number);
  const pixelSpacingMm = spacing && spacing[0] > 0 ? spacing[0] : null;
  const rows = ds.uint16('x00280010'), cols = ds.uint16('x00280011');
  const el = ds.elements.x7fe00010;
  if (!rows || !cols || !el) return { info, pixelSpacingMm, image: null, width: cols ?? null, height: rows ?? null };

  if (ts && JPEG_BASELINE.has(ts)) {
    const frame = dicomParser.readEncapsulatedImageFrame(ds, el, Math.floor(frames / 2), dicomParser.createJPEGBasicOffsetTable(ds, el));
    return { info, pixelSpacingMm, image: sharp(Buffer.from(frame)), width: cols, height: rows };
  }
  if (ts && !UNCOMPRESSED.has(ts)) return { info, pixelSpacingMm, image: null, width: cols, height: rows }; // JPEG 2000, lossless…: original kept, no preview yet

  const bits = ds.uint16('x00280100') ?? 16;
  const signed = ds.uint16('x00280103') === 1;
  const samples = ds.uint16('x00280002') ?? 1;
  const photometric = str('x00280004') ?? 'MONOCHROME2';
  const n = rows * cols;
  const frameBytes = n * samples * (bits / 8);
  const start = el.dataOffset + frameBytes * Math.floor(frames / 2); // a volume: preview its middle slice
  if (start + frameBytes > buf.length) throw badRequest('bad_dicom', 'The DICOM pixel data is cut short');

  if (samples === 3 && bits === 8) {
    const planar = ds.uint16('x00280006') === 1;
    const src = buf.subarray(start, start + frameBytes);
    const rgb = planar ? Buffer.alloc(n * 3) : src;
    if (planar) for (let i = 0; i < n; i++) { rgb[i * 3] = src[i]; rgb[i * 3 + 1] = src[n + i]; rgb[i * 3 + 2] = src[2 * n + i]; }
    return { info, pixelSpacingMm, image: sharp(rgb, { raw: { width: cols, height: rows, channels: 3 } }), width: cols, height: rows };
  }

  const slope = ds.floatString('x00281053') ?? 1, intercept = ds.floatString('x00281052') ?? 0;
  const raw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = start + i * (bits / 8);
    const v = bits === 8 ? buf[o] : signed ? buf.readInt16LE(o) : buf.readUInt16LE(o);
    raw[i] = v * slope + intercept;
  }
  let center = ds.floatString('x00281050'), width = ds.floatString('x00281051');
  if (!center || !width || width <= 1) {
    // No window in the file: stretch between the 0.5th and 99.5th percentiles.
    const sorted = Float32Array.from(raw).sort();
    const lo = sorted[Math.floor(n * 0.005)], hi = sorted[Math.floor(n * 0.995)];
    center = (lo + hi) / 2; width = Math.max(hi - lo, 1);
  }
  const lo = center - width / 2;
  const out = Buffer.alloc(n);
  const invert = photometric === 'MONOCHROME1';
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, Math.min(255, Math.round(((raw[i] - lo) / width) * 255)));
    out[i] = invert ? 255 - v : v;
  }
  return { info, pixelSpacingMm, image: sharp(out, { raw: { width: cols, height: rows, channels: 1 } }), width: cols, height: rows };
}

function kindFrom(info: DicomInfo | null, w: number | null, h: number | null, gray: boolean): string | null {
  const m = info?.modality;
  if (m === 'PX') return 'panoramic';
  if (m === 'CT') return 'cbct';
  if (m === 'IO') return w && h && w > h ? 'bitewing' : 'periapical';
  if (m === 'XC' || m === 'VL') return 'intraoral_photo';
  if (!w || !h) return null;
  if (gray && w / h > 1.8) return 'panoramic';
  return null;
}

export async function prepare(buf: Buffer, name: string): Promise<Prepared> {
  const format = detectFormat(buf, name);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const base: Prepared = { format, sha256, width: null, height: null, pixelSpacingMm: null, dicom: null, preview: null, thumb: null, suggestedKind: null };
  if (!PICTURE.includes(format)) return { ...base, suggestedKind: 'scan' };

  let img: Sharp | null;
  if (format === 'dicom') {
    const d = await dicomPixels(buf);
    Object.assign(base, { dicom: d.info, pixelSpacingMm: d.pixelSpacingMm, width: d.width, height: d.height });
    img = d.image;
  } else {
    img = sharp(buf, { failOn: 'error' }).rotate(); // phone photos carry their orientation in EXIF
  }
  if (!img) return { ...base, suggestedKind: kindFrom(base.dicom, base.width, base.height, true) };

  let meta: Metadata;
  try { meta = await img.clone().metadata(); } catch { throw badRequest('bad_image', 'The image could not be read'); }
  const stats = await img.clone().stats();
  const gray = stats.isOpaque && (meta.channels === 1 || stats.channels.slice(0, 3).every((c: { mean: number }, _: number, a: { mean: number }[]) => Math.abs(c.mean - a[0].mean) < 2));
  const w = base.width ?? meta.autoOrient?.width ?? meta.width ?? null;
  const h = base.height ?? meta.autoOrient?.height ?? meta.height ?? null;
  const big = img.clone().resize({ width: 3000, height: 3000, fit: 'inside', withoutEnlargement: true });
  const preview = gray
    ? { body: await big.toColourspace('b-w').png({ compressionLevel: 8 }).toBuffer(), type: 'image/png' }
    : { body: await big.jpeg({ quality: 88, mozjpeg: true }).toBuffer(), type: 'image/jpeg' };
  const thumb = await img.clone().resize({ width: 320, height: 320, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
  return { ...base, width: w, height: h, preview, thumb, suggestedKind: kindFrom(base.dicom, w, h, gray) ?? (gray ? null : 'intraoral_photo') };
}
