/**
 * 帧像素操作：裁切边界、裁切、粘贴、全透明判定、逐像素比较。
 *
 * 所有函数只处理“紧凑 8 位 RGBA 缓冲”——每行 width*4 字节、无额外 padding，
 * 与 PNG 解码器的输出一致。透明背景是约定：导出时只清背景不铺白底。
 */

/** 半透明描边这类 alpha>0 的像素必须保留，判定严格用 > 0 */
export interface AlphaBounds {
  minX: number;
  minY: number;
  maxX: number; // 含
  maxY: number; // 含
  width: number;
  height: number;
  /** alpha > 0 的像素数（不是面积，是真实计数，便于核透明面积） */
  opaquePixels: number;
}

export class PixelRectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PixelRectError';
  }
}

/**
 * 扫描 alpha>0 的最小整数包围盒（含端点）。
 * 即使只有 1 个 alpha=1 的像素也会被计入，绝不放宽为 alpha>=N。
 * 全透明时返回 null —— 调用方应记录为空帧并保持续时。
 */
export function findAlphaBounds(rgba: Uint8Array, width: number, height: number): AlphaBounds | null {
  if (rgba.length !== width * height * 4) {
    throw new PixelRectError(`RGBA 字节数 ${rgba.length} 与尺寸 ${width}x${height} 不匹配`);
  }
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let opaque = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (rgba[row + x * 4 + 3] > 0) {
        opaque++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    opaquePixels: opaque,
  };
}

/** 裁出最小包围盒，返回新的紧凑 RGBA。bounds 必须来自同一图像。 */
export function cropToBounds(rgba: Uint8Array, srcWidth: number, bounds: AlphaBounds): Uint8Array {
  const { minX, minY, width, height } = bounds;
  const out = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const srcStart = ((minY + row) * srcWidth + minX) * 4;
    out.set(rgba.subarray(srcStart, srcStart + width * 4), row * width * 4);
  }
  return out;
}

/**
 * 把裁切帧贴回原画布坐标系：先补透明边，再到偏移处覆盖。
 * 偏移可以为负、可以越界——超出画布的部分被忽略，绝不写错行。
 */
export function pasteWithOffset(
  patch: Uint8Array,
  patchWidth: number,
  patchHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  offsetX: number,
  offsetY: number,
): Uint8Array {
  if (patch.length !== patchWidth * patchHeight * 4) {
    throw new PixelRectError('裁切帧数据长度与尺寸不匹配');
  }
  if (canvasWidth <= 0 || canvasHeight <= 0) throw new PixelRectError('画布尺寸必须为正');
  if (!Number.isInteger(offsetX) || !Number.isInteger(offsetY)) {
    throw new PixelRectError('偏移必须是整数像素');
  }
  const out = new Uint8Array(canvasWidth * canvasHeight * 4);
  const startX = Math.max(0, offsetX);
  const endX = Math.min(canvasWidth, offsetX + patchWidth);
  const startY = Math.max(0, offsetY);
  const endY = Math.min(canvasHeight, offsetY + patchHeight);
  for (let y = startY; y < endY; y++) {
    const srcRow = y - offsetY;
    const copyStart = (srcRow * patchWidth + (startX - offsetX)) * 4;
    const copyLen = (endX - startX) * 4;
    out.set(patch.subarray(copyStart, copyStart + copyLen), (y * canvasWidth + startX) * 4);
  }
  return out;
}

export interface PixelDiff {
  /** 完全相同的像素视为一致；任一通道差 > tolerance 记为差异 */
  diffPixels: number;
  maxChannelDelta: number;
  /** 第一处（按行优先）差异坐标；无差异为 null */
  firstDiff: { x: number; y: number; expected: [number, number, number, number]; actual: [number, number, number, number] } | null;
  totalPixels: number;
}

/**
 * 逐像素比较两张 RGBA（尺寸必须一致）。
 * 只做比较不做“容错拟合”：tolerance 默认 0，出现任何通道不同即定位，
 * 便于精确判断“还原后的帧 == 未裁参考帧”。
 */
export function compareRgba(
  expected: Uint8Array,
  actual: Uint8Array,
  width: number,
  height: number,
  tolerance = 0,
): PixelDiff {
  const total = width * height;
  if (expected.length !== total * 4 || actual.length !== total * 4) {
    throw new PixelRectError('像素比较的两张图尺寸不一致或字节数不匹配');
  }
  let diffPixels = 0;
  let maxChannelDelta = 0;
  let firstDiff: PixelDiff['firstDiff'] = null;
  for (let p = 0; p < total; p++) {
    const i = p * 4;
    let pixelDiffers = false;
    for (let c = 0; c < 4; c++) {
      const delta = Math.abs(expected[i + c] - actual[i + c]);
      if (delta > maxChannelDelta) maxChannelDelta = delta;
      if (delta > tolerance) pixelDiffers = true;
    }
    if (pixelDiffers) {
      diffPixels++;
      if (!firstDiff) {
        firstDiff = {
          x: p % width,
          y: Math.floor(p / width),
          expected: [expected[i], expected[i + 1], expected[i + 2], expected[i + 3]],
          actual: [actual[i], actual[i + 1], actual[i + 2], actual[i + 3]],
        };
      }
    }
  }
  return { diffPixels, maxChannelDelta, firstDiff, totalPixels: total };
}

/** alpha>0 像素数，用来核“实际透明面积”而非靠压缩率拍脑袋 */
export function countOpaquePixels(rgba: Uint8Array): number {
  let n = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] > 0) n++;
  }
  return n;
}
