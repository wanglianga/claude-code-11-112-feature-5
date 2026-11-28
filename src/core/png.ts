/**
 * 纯 TypeScript PNG 编解码（8 位，非隔行），浏览器与 Node 同一实现。
 *
 * - 编码固定输出 8 位 RGBA（color type 6），逐行在 None/Sub/Up/Average/Paeth
 *   五种滤波里挑“绝对值和最小”的方案，再用 fflate 的 zlib 压缩；
 * - 解码支持 8 位灰度 / 灰度+透明 / RGB / RGB+透明 / 索引色（含 tRNS），
 *   校验每个 chunk 的 CRC；不支持 16 位与 Adam7 隔行，遇到会明确报错。
 *
 * 之所以自带编解码而不依赖 canvas.toBlob：同一条管线在浏览器、Node 测试与
 * 离线校验中逐字节一致，导出包可逐像素复现，便于“重新导入后与未裁参考比对”。
 */
import { strFromU8, unzlibSync, zlibSync } from 'fflate';

export class PngError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngError';
  }
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function makeCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = makeCrcTable();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 整段字节的 CRC32，输出 8 位小写十六进制（清单完整性字段用） */
export function crc32Hex(bytes: Uint8Array): string {
  return crc32(bytes).toString(16).padStart(8, '0');
}

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 对一行做指定滤波，写入 out[outOffset...] */
function filterRow(
  type: number,
  row: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
  outOffset: number,
): void {
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let value = row[i];
    switch (type) {
      case 0:
        break;
      case 1:
        value = (value - left) & 0xff;
        break;
      case 2:
        value = (value - up) & 0xff;
        break;
      case 3:
        value = (value - Math.floor((left + up) / 2)) & 0xff;
        break;
      case 4:
        value = (value - paethPredictor(left, up, upLeft)) & 0xff;
        break;
      default:
        throw new PngError(`未知的 PNG 滤波类型 ${type}`);
    }
    out[outOffset + i] = value;
  }
}

/** 滤波后字节的“有符号绝对值”和，用来挑选滤波类型 */
function filterScore(row: Uint8Array, prev: Uint8Array | null, bpp: number, type: number, buf: Uint8Array): number {
  filterRow(type, row, prev, bpp, buf, 0);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i] < 128 ? buf[i] : 256 - buf[i];
    sum += v;
  }
  return sum;
}

function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, data.length);
  const typeBytes = asciiBytes(type);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(typeBytes, 0);
  crcInput.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * 编码 8 位 RGBA 图像为 PNG。
 * @param rgba 长度必须为 width*height*4
 */
export function encodePng(rgba: Uint8Array, width: number, height: number, level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new PngError('PNG 尺寸必须是正整数');
  }
  if (rgba.length !== width * height * 4) {
    throw new PngError(`RGBA 字节数 ${rgba.length} 与尺寸 ${width}x${height} 不匹配`);
  }

  const bpp = 4;
  const rowBytes = width * bpp;
  const filtered = new Uint8Array(height * (rowBytes + 1));
  const candidate = new Uint8Array(rowBytes);
  const best = new Uint8Array(rowBytes);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowBytes;
    const row = rgba.subarray(rowOffset, rowOffset + rowBytes);
    const prev = y > 0 ? rgba.subarray(rowOffset - rowBytes, rowOffset) : null;
    let bestType = 0;
    let bestScore = Infinity;
    for (let type = 0; type <= 4; type++) {
      const score = filterScore(row, prev, bpp, type, candidate);
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        best.set(candidate);
      }
    }
    filtered[y * (rowBytes + 1)] = bestType;
    filtered.set(best, y * (rowBytes + 1) + 1);
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = zlibSync(filtered, { level });
  return concatBytes([
    PNG_SIGNATURE,
    buildChunk('IHDR', ihdr),
    buildChunk('IDAT', idat),
    buildChunk('IEND', new Uint8Array(0)),
  ]);
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface PngDimensions {
  width: number;
  height: number;
}

/** 只读 IHDR 尺寸，用于导入时先校验清单与图像是否一致（不必整图解码） */
export function readPngDimensions(bytes: Uint8Array): PngDimensions {
  if (bytes.length < 24) throw new PngError('PNG 数据过短，缺少 IHDR');
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new PngError('不是合法的 PNG（签名不匹配）');
  }
  const length = readUint32(bytes, 8);
  const type = strFromU8(bytes.subarray(12, 16));
  if (type !== 'IHDR' || length !== 13) throw new PngError('PNG 首个 chunk 必须是 IHDR');
  const width = readUint32(bytes, 16);
  const height = readUint32(bytes, 20);
  if (width <= 0 || height <= 0) throw new PngError('PNG 尺寸非法');
  return { width, height };
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

interface Ihdr {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
}

export function decodePng(bytes: Uint8Array): DecodedPng {
  if (bytes.length < 8) throw new PngError('PNG 数据过短');
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new PngError('不是合法的 PNG（签名不匹配）');
  }

  let offset = 8;
  let ihdr: Ihdr | null = null;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let sawIend = false;

  while (offset + 8 <= bytes.length) {
    const length = readUint32(bytes, offset);
    const type = strFromU8(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new PngError(`PNG chunk ${type} 越界`);
    const data = bytes.subarray(dataStart, dataEnd);
    const storedCrc = readUint32(bytes, dataEnd);
    const crcInput = bytes.subarray(offset + 4, dataEnd);
    if (crc32(crcInput) !== storedCrc) throw new PngError(`PNG chunk ${type} 的 CRC 校验失败`);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      if (length !== 13) throw new PngError('IHDR 长度应为 13');
      ihdr = {
        width: readUint32(data, 0),
        height: readUint32(data, 4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
      if (ihdr.width <= 0 || ihdr.height <= 0) throw new PngError('PNG 尺寸非法');
      if (ihdr.bitDepth !== 8) throw new PngError(`仅支持 8 位 PNG，收到 ${ihdr.bitDepth} 位`);
      if (ihdr.compression !== 0) throw new PngError('不支持的 PNG 压缩方式');
      if (ihdr.filter !== 0) throw new PngError('不支持的 PNG 滤波方式');
      if (ihdr.interlace !== 0) throw new PngError('不支持 Adam7 隔行 PNG');
      if (![0, 2, 3, 4, 6].includes(ihdr.colorType)) {
        throw new PngError(`不支持的 PNG 颜色类型 ${ihdr.colorType}`);
      }
    } else if (type === 'PLTE') {
      palette = Uint8Array.from(data);
    } else if (type === 'tRNS') {
      transparency = Uint8Array.from(data);
    } else if (type === 'IDAT') {
      idatParts.push(Uint8Array.from(data));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    // 其余 chunk（pHYs/tEXt/...）忽略
  }

  if (!ihdr) throw new PngError('PNG 缺少 IHDR');
  if (!sawIend) throw new PngError('PNG 缺少 IEND');
  if (idatParts.length === 0) throw new PngError('PNG 缺少 IDAT');
  if (ihdr.colorType === 3 && !palette) throw new PngError('索引色 PNG 缺少 PLTE');

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ihdr.colorType];
  if (!channels) throw new PngError(`不支持的 PNG 颜色类型 ${ihdr.colorType}`);
  const rowBytes = ihdr.width * channels;
  const expected = ihdr.height * (rowBytes + 1);
  const inflated = unzlibSync(concatBytes(idatParts));
  if (inflated.length !== expected) {
    throw new PngError(`PNG 像素数据长度异常：期望 ${expected}，实际 ${inflated.length}`);
  }

  // 反滤波
  const pixels = new Uint8Array(ihdr.height * rowBytes);
  const prevRow = new Uint8Array(rowBytes);
  let hasPrev = false;
  for (let y = 0; y < ihdr.height; y++) {
    const filterType = inflated[y * (rowBytes + 1)];
    const srcOffset = y * (rowBytes + 1) + 1;
    const dstOffset = y * rowBytes;
    const curRow = pixels.subarray(dstOffset, dstOffset + rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const raw = inflated[srcOffset + i];
      const left = i >= channels ? curRow[i - channels] : 0;
      const up = hasPrev ? prevRow[i] : 0;
      const upLeft = hasPrev && i >= channels ? prevRow[i - channels] : 0;
      let value: number;
      switch (filterType) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + left;
          break;
        case 2:
          value = raw + up;
          break;
        case 3:
          value = raw + Math.floor((left + up) / 2);
          break;
        case 4:
          value = raw + paethPredictor(left, up, upLeft);
          break;
        default:
          throw new PngError(`PNG 第 ${y} 行滤波类型非法：${filterType}`);
      }
      curRow[i] = value & 0xff;
    }
    prevRow.set(curRow);
    hasPrev = true;
  }

  // 转 RGBA
  const rgba = new Uint8Array(ihdr.width * ihdr.height * 4);
  const trnsGray = ihdr.colorType === 0 && transparency && transparency.length >= 2
    ? (transparency[0] << 8) | transparency[1]
    : null;
  const trnsRgb = ihdr.colorType === 2 && transparency && transparency.length >= 6
    ? [
        (transparency[0] << 8) | transparency[1],
        (transparency[2] << 8) | transparency[3],
        (transparency[4] << 8) | transparency[5],
      ]
    : null;

  for (let p = 0; p < ihdr.width * ihdr.height; p++) {
    const src = p * channels;
    const dst = p * 4;
    switch (ihdr.colorType) {
      case 6:
        rgba[dst] = pixels[src];
        rgba[dst + 1] = pixels[src + 1];
        rgba[dst + 2] = pixels[src + 2];
        rgba[dst + 3] = pixels[src + 3];
        break;
      case 2:
        rgba[dst] = pixels[src];
        rgba[dst + 1] = pixels[src + 1];
        rgba[dst + 2] = pixels[src + 2];
        rgba[dst + 3] =
          trnsRgb && pixels[src] === trnsRgb[0] && pixels[src + 1] === trnsRgb[1] && pixels[src + 2] === trnsRgb[2]
            ? 0
            : 255;
        break;
      case 4:
        rgba[dst] = pixels[src];
        rgba[dst + 1] = pixels[src];
        rgba[dst + 2] = pixels[src];
        rgba[dst + 3] = pixels[src + 1];
        break;
      case 0: {
        const gray = pixels[src];
        rgba[dst] = gray;
        rgba[dst + 1] = gray;
        rgba[dst + 2] = gray;
        rgba[dst + 3] = trnsGray !== null && gray === trnsGray ? 0 : 255;
        break;
      }
      case 3: {
        const index = pixels[src];
        const palOffset = index * 3;
        if (!palette || palOffset + 2 >= palette.length) {
          throw new PngError(`索引色 PNG 调色板缺失或越界：索引 ${index}`);
        }
        rgba[dst] = palette[palOffset];
        rgba[dst + 1] = palette[palOffset + 1];
        rgba[dst + 2] = palette[palOffset + 2];
        rgba[dst + 3] = transparency && index < transparency.length ? transparency[index] : 255;
        break;
      }
      default:
        throw new PngError(`不支持的 PNG 颜色类型 ${ihdr.colorType}`);
    }
  }

  return { width: ihdr.width, height: ihdr.height, rgba };
}
