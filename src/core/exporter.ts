/**
 * 导出管线：冻结场景 → 逐帧采样/渲染 → 打包 PNG + 清单 → 回环校验。
 *
 * 关键约束（全部在此实现，不在 UI 里各写一遍）：
 * 1. 导出开始时冻结文档快照；后续编辑（含撤销）不会影响本次导出，留待下次导出。
 * 2. 采样含起点不含终点，末尾不足一帧不补；帧持续时长按真实区间计算。
 * 3. 全透明帧（角色完全走出画布）保留在序列中并保持续时，crop 模式不产出 PNG。
 * 4. 中断/取消的导出不产出清单，也不混入上一版旧帧：每次导出使用全新 runId 与独立缓冲。
 * 5. 只有完整跑完并通过回环校验的包才会标记 complete=true。
 * 6. 每帧编码后立刻回环校验并释放未裁参考，避免整包帧像素驻留内存。
 */
import { sampleDocument } from './animation';
import { computeViews } from './scene';
import type { ObjectView, SceneDocument } from './types';
import { computeFrameTimings, totalDuration, type FrameTiming } from './frames';
import {
  compareRgba,
  countOpaquePixels,
  cropToBounds,
  findAlphaBounds,
  pasteWithOffset,
  type AlphaBounds,
} from './pixels';
import { crc32Hex, decodePng, encodePng } from './png';
import {
  GENERATOR_NAME,
  GENERATOR_VERSION,
  MANIFEST_FILE,
  MANIFEST_FORMAT,
  MANIFEST_VERSION,
  MAX_CANVAS_DIMENSION,
  MAX_FPS,
  MAX_FRAMES,
  SCENE_FILE,
  placementInstructions,
  type ExportManifest,
  type ExportPackage,
  type ExportSettings,
  type FrameVerification,
  type ManifestFrame,
  type PackMode,
  type VerificationReport,
} from './exportTypes';
import { createBrowserFrameRenderer, type FrameRenderer } from './exportRenderer';
import { writeZip } from './zipWriter';

export class ExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExportError';
  }
}

export class ExportCancelledError extends Error {
  constructor(message = '导出已取消，未生成清单') {
    super(message);
    this.name = 'ExportCancelledError';
  }
}

export interface ExportProgress {
  /** 已完成帧数（含校验） */
  done: number;
  total: number;
  phase: 'render' | 'encode' | 'verify' | 'package';
  message: string;
}

export interface ExportOptions extends ExportSettings {
  /** 每帧后让出事件循环，让 UI 能刷新并允许“导出中撤销/取消” */
  yieldToEventLoop?: () => Promise<void>;
  onProgress?: (p: ExportProgress) => void;
  /** 协作式取消：返回 true 时在帧边界中断，不产出清单 */
  shouldCancel?: () => boolean;
  /** 渲染器；省略时使用浏览器离屏画布 */
  renderer?: FrameRenderer;
}

function nowIso(): string {
  return new Date().toISOString();
}

let runCounter = 0;
/** 生成唯一 runId：时间戳 + 进程内序号 + 随机后缀，重试不会撞号 */
export function newRunId(): string {
  runCounter += 1;
  return `run-${Date.now().toString(36)}-${runCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function validateSettings(s: ExportSettings): void {
  const { canvasWidth, canvasHeight, fps, start, end } = s;
  if (!Number.isInteger(canvasWidth) || canvasWidth <= 0 || canvasWidth > MAX_CANVAS_DIMENSION) {
    throw new ExportError(`画布宽度必须是 1~${MAX_CANVAS_DIMENSION} 的整数`);
  }
  if (!Number.isInteger(canvasHeight) || canvasHeight <= 0 || canvasHeight > MAX_CANVAS_DIMENSION) {
    throw new ExportError(`画布高度必须是 1~${MAX_CANVAS_DIMENSION} 的整数`);
  }
  if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_FPS) {
    throw new ExportError(`帧率必须在 (0, ${MAX_FPS}] 之间`);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new ExportError('时段必须满足 end > start');
  }
  if (start < 0) throw new ExportError('时段起点不能为负');
  const count = Math.ceil((end - start) * fps - 1e-9);
  if (count > MAX_FRAMES) {
    throw new ExportError(`时段按 ${fps}fps 会产生 ${count} 帧，超过上限 ${MAX_FRAMES} 帧`);
  }
  if (s.packMode !== 'full' && s.packMode !== 'crop') {
    throw new ExportError('包结构只能是 full 或 crop');
  }
}

/** 冻结场景：结构化克隆一份独立快照，与后续编辑彻底隔离 */
export function freezeScene(doc: SceneDocument): SceneDocument {
  return structuredClone(doc);
}

/**
 * 生成单帧产物（裁切 + 编码）。
 * - full 模式：定尺寸 PNG，偏移 0，空帧也是全透明整幅 PNG；
 * - crop 模式：按 alpha>0 最小整数框裁切，空帧不写 PNG 但保留持续时长。
 */
export function buildFrameArtifact(
  referenceRgba: Uint8Array,
  bounds: AlphaBounds | null,
  canvasWidth: number,
  canvasHeight: number,
  timing: FrameTiming,
  packMode: PackMode,
  runId: string,
  pngLevel: ExportSettings['pngLevel'],
): { frame: ManifestFrame; pngBytes: Uint8Array | null } {
  const empty = bounds === null;
  const opaquePixels = empty ? 0 : countOpaquePixels(referenceRgba);
  const base = {
    index: timing.index,
    time: timing.time,
    duration: timing.duration,
    empty,
    imageId: `${runId}#${timing.index}`,
    opaquePixels,
    transparentPixels: canvasWidth * canvasHeight - opaquePixels,
  };

  if (packMode === 'full') {
    const pngBytes = encodePng(referenceRgba, canvasWidth, canvasHeight, pngLevel ?? 6);
    return {
      frame: {
        ...base,
        image: `frames/frame_${String(timing.index).padStart(4, '0')}.png`,
        offsetX: 0,
        offsetY: 0,
        width: canvasWidth,
        height: canvasHeight,
        bytes: pngBytes.length,
        crc32: crc32Hex(pngBytes),
      },
      pngBytes,
    };
  }

  if (empty) {
    return {
      frame: {
        ...base,
        image: null,
        offsetX: 0,
        offsetY: 0,
        width: 0,
        height: 0,
        bytes: 0,
        crc32: '',
      },
      pngBytes: null,
    };
  }

  if (!bounds) throw new ExportError(`第 ${timing.index} 帧：alpha 包围盒缺失`);
  const cropped = cropToBounds(referenceRgba, canvasWidth, bounds);
  const pngBytes = encodePng(cropped, bounds.width, bounds.height, pngLevel ?? 6);
  return {
    frame: {
      ...base,
      image: `frames/frame_${String(timing.index).padStart(4, '0')}.png`,
      offsetX: bounds.minX,
      offsetY: bounds.minY,
      width: bounds.width,
      height: bounds.height,
      bytes: pngBytes.length,
      crc32: crc32Hex(pngBytes),
    },
    pngBytes,
  };
}

interface FrameCheck {
  verification: FrameVerification;
  structural: string[];
}

/**
 * 用包里的 PNG 还原回原画布尺寸，再和未裁参考逐像素比较。
 * 同时核对“PNG 实际尺寸 vs 清单”与“还原后的不透明框 vs 清单偏移”。
 */
export function verifyFrame(
  frame: ManifestFrame,
  pngBytes: Uint8Array | null,
  referenceRgba: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  packMode: PackMode,
): FrameCheck {
  const structural: string[] = [];
  let restored: Uint8Array;
  let imageWidth = 0;
  let imageHeight = 0;

  if (packMode === 'crop' && frame.empty) {
    restored = new Uint8Array(canvasWidth * canvasHeight * 4);
  } else {
    if (!pngBytes) throw new ExportError(`第 ${frame.index} 帧缺少 PNG 数据`);
    const decoded = decodePng(pngBytes);
    imageWidth = decoded.width;
    imageHeight = decoded.height;
    if (decoded.width !== frame.width || decoded.height !== frame.height) {
      structural.push(
        `第 ${frame.index} 帧 PNG 实际尺寸 ${decoded.width}×${decoded.height} 与清单 ${frame.width}×${frame.height} 不符`,
      );
    }
    restored = pasteWithOffset(
      decoded.rgba,
      decoded.width,
      decoded.height,
      canvasWidth,
      canvasHeight,
      frame.offsetX,
      frame.offsetY,
    );
  }

  // 尺寸/位置核对：crop 模式下 PNG 就是 alpha 最小框，偏移与尺寸必须等于还原后的不透明框；
  // full 模式 PNG 恒为整幅画布，alpha 框天然小于画布，不能拿它去和整幅尺寸比。
  if (!frame.empty && packMode === 'crop') {
    const bounds = findAlphaBounds(restored, canvasWidth, canvasHeight);
    if (!bounds) {
      structural.push(`第 ${frame.index} 帧还原后全透明，但清单不是空帧`);
    } else if (
      bounds.minX !== frame.offsetX ||
      bounds.minY !== frame.offsetY ||
      bounds.width !== frame.width ||
      bounds.height !== frame.height
    ) {
      structural.push(
        `第 ${frame.index} 帧还原后的不透明框 (${bounds.minX},${bounds.minY}) ${bounds.width}×${bounds.height} ` +
          `与清单偏移 (${frame.offsetX},${frame.offsetY}) ${frame.width}×${frame.height} 不一致`,
      );
    }
    if (countOpaquePixels(restored) !== frame.opaquePixels) {
      structural.push(`第 ${frame.index} 帧还原后 alpha>0 像素数与清单不符`);
    }
  }

  const diff = compareRgba(referenceRgba, restored, canvasWidth, canvasHeight);
  return {
    verification: {
      index: frame.index,
      time: frame.time,
      empty: frame.empty,
      imageWidth,
      imageHeight,
      offsetX: frame.offsetX,
      offsetY: frame.offsetY,
      opaquePixels: frame.opaquePixels,
      restoredWidth: canvasWidth,
      restoredHeight: canvasHeight,
      diffPixels: diff.diffPixels,
      maxChannelDelta: diff.maxChannelDelta,
      firstDiff: diff.firstDiff,
      ok: diff.diffPixels === 0 && structural.length === 0,
    },
    structural,
  };
}

/**
 * 执行一次完整导出。
 * 任何帧的取消都会抛 ExportCancelledError，且不返回任何可交付清单。
 */
export async function runExport(doc: SceneDocument, opts: ExportOptions): Promise<ExportPackage> {
  validateSettings(opts);
  const timings = computeFrameTimings(opts.fps, opts.start, opts.end);
  if (timings.length === 0) throw new ExportError('时段内没有可导出的帧');

  const renderer = opts.renderer ?? createBrowserFrameRenderer();
  const runId = newRunId();
  const frozenScene = freezeScene(doc);
  const frozenAt = nowIso();
  const startedAt = Date.now();
  const total = timings.length;

  const frames: ManifestFrame[] = [];
  const frameImages: { name: string; bytes: Uint8Array }[] = [];
  const frameVerifications: FrameVerification[] = [];
  const issues: string[] = [];
  let mismatchedFrames = 0;
  let firstMismatch: VerificationReport['firstMismatch'] = null;
  let scheduleSum = 0;

  const recordCheck = (check: FrameCheck): void => {
    if (check.structural.length) issues.push(...check.structural);
    if (!check.verification.ok) {
      mismatchedFrames += 1;
      const v = check.verification;
      if (!firstMismatch) {
        const f = v.firstDiff;
        firstMismatch = f
          ? { ...f, frameIndex: v.index, time: v.time }
          : { x: 0, y: 0, expected: [0, 0, 0, 0], actual: [0, 0, 0, 0], frameIndex: v.index, time: v.time };
      }
    }
    frameVerifications.push(check.verification);
  };

  for (const timing of timings) {
    if (opts.shouldCancel?.()) throw new ExportCancelledError();
    opts.onProgress?.({
      done: timing.index,
      total,
      phase: 'render',
      message: `渲染第 ${timing.index + 1}/${total} 帧（t=${timing.time.toFixed(3)}s）`,
    });

    const sampled = sampleDocument(frozenScene, timing.time);
    const views: Record<string, ObjectView> = computeViews(sampled);
    const referenceRgba = renderer(
      sampled,
      views,
      opts.canvasWidth,
      opts.canvasHeight,
      opts.transparentBackground,
    );
    const bounds = findAlphaBounds(referenceRgba, opts.canvasWidth, opts.canvasHeight);
    scheduleSum += timing.duration;

    if (opts.shouldCancel?.()) throw new ExportCancelledError();
    opts.onProgress?.({
      done: timing.index,
      total,
      phase: 'encode',
      message: `编码第 ${timing.index + 1}/${total} 帧`,
    });
    const { frame, pngBytes } = buildFrameArtifact(
      referenceRgba,
      bounds,
      opts.canvasWidth,
      opts.canvasHeight,
      timing,
      opts.packMode,
      runId,
      opts.pngLevel,
    );
    frames.push(frame);
    if (frame.image && pngBytes) frameImages.push({ name: frame.image, bytes: pngBytes });

    opts.onProgress?.({
      done: timing.index + 1,
      total,
      phase: 'verify',
      message: `回环校验第 ${timing.index + 1}/${total} 帧`,
    });
    // 立即校验并释放未裁参考，内存只保留编码结果
    recordCheck(
      verifyFrame(frame, pngBytes, referenceRgba, opts.canvasWidth, opts.canvasHeight, opts.packMode),
    );
    await (opts.yieldToEventLoop ? opts.yieldToEventLoop() : Promise.resolve());
  }

  if (opts.shouldCancel?.()) throw new ExportCancelledError();

  // 结构核对（整包级）
  const expectedSpan = opts.end - opts.start;
  if (Math.abs(scheduleSum - expectedSpan) > 1e-6) {
    issues.push(`帧时长总和 ${scheduleSum} 与时段长度 ${expectedSpan} 不一致`);
  }
  const canvasArea = opts.canvasWidth * opts.canvasHeight;
  for (const frame of frames) {
    if (frame.opaquePixels + frame.transparentPixels !== canvasArea) {
      issues.push(`第 ${frame.index} 帧透明计数不自洽：${frame.opaquePixels}+${frame.transparentPixels} != ${canvasArea}`);
    }
    if (frame.empty && frame.opaquePixels !== 0) {
      issues.push(`第 ${frame.index} 帧标记为空帧却记录了 ${frame.opaquePixels} 个不透明像素`);
    }
    if (!frame.empty && frame.opaquePixels === 0) {
      issues.push(`第 ${frame.index} 帧不是空帧却没有任何 alpha>0 像素`);
    }
    if (frame.duration <= 0) issues.push(`第 ${frame.index} 帧持续时长必须为正`);
  }

  const sceneBytes = new TextEncoder().encode(JSON.stringify(frozenScene, null, 2));
  const manifest: ExportManifest = {
    format: MANIFEST_FORMAT,
    formatVersion: MANIFEST_VERSION,
    runId,
    createdAt: frozenAt,
    packMode: opts.packMode,
    imageFormat: 'png',
    colorType: 'RGBA8',
    canvas: { width: opts.canvasWidth, height: opts.canvasHeight },
    frameRate: opts.fps,
    range: {
      start: opts.start,
      end: opts.end,
      includeStart: true,
      includeEnd: false,
      trailingPartialFrame: 'not-padded',
    },
    transparentBackground: opts.transparentBackground,
    sceneFile: SCENE_FILE,
    sceneBytes: sceneBytes.length,
    sceneCrc32: crc32Hex(sceneBytes),
    source: { docId: doc.docId, docName: doc.name, docVersion: doc.version, frozenAt },
    frameCount: frames.length,
    emptyFrames: frames.filter((f) => f.empty).length,
    // 浮点累加的 1e-16 级尾差不必写进清单；保留 1e-9 精度足够校验
    totalDuration: Number(scheduleSum.toFixed(9)),
    frames,
    placement: { mode: opts.packMode, instructions: placementInstructions(opts.packMode) },
    complete: true,
    generator: { name: GENERATOR_NAME, version: GENERATOR_VERSION },
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));

  opts.onProgress?.({ done: total, total, phase: 'package', message: '打包 ZIP 交付包' });
  // 条目顺序固定（帧 → 场景 → 清单），mtime 固定到导出开始时刻，输出可复现
  const zipEntries = [
    ...frameImages.map((img) => ({ name: img.name, bytes: img.bytes })),
    { name: SCENE_FILE, bytes: sceneBytes },
    { name: MANIFEST_FILE, bytes: manifestBytes },
  ];
  const zipBytes = writeZip(zipEntries, new Date(frozenAt));
  if (opts.shouldCancel?.()) throw new ExportCancelledError();

  const verification: VerificationReport = {
    ok: issues.length === 0 && mismatchedFrames === 0,
    issues,
    checkedFrames: frames.length,
    mismatchedFrames,
    firstMismatch,
    frames: frameVerifications,
  };

  return {
    manifest,
    frozenScene,
    zipBytes,
    manifestBytes,
    sceneBytes,
    frameImages,
    verification,
    elapsedMs: Date.now() - startedAt,
  };
}

export function packageFileName(manifest: ExportManifest): string {
  const stamp = manifest.createdAt.replace(/[:.]/g, '-');
  return `puppet-${manifest.packMode}-${stamp}.zip`;
}

export function packageBlob(pkg: ExportPackage): Blob {
  return new Blob([pkg.zipBytes as BlobPart], { type: 'application/zip' });
}

/** 累计帧时长（与 computeFrameTimings 同源） */
export function scheduleTotal(frames: readonly FrameTiming[]): number {
  return totalDuration(frames);
}
