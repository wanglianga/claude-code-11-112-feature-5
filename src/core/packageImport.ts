/**
 * 交付包导入与回环校验。
 *
 * 消费端只信清单，不信“大概是这样”。这里把包读回来，按清单的 offset/尺寸
 * 还原成完整画布 RGBA，再用导出时的冻结场景重渲一份“未裁参考”，逐像素比对，
 * 任何差异都带坐标与两边的 RGBA 值定位。
 */
import { unzipSync, strFromU8 } from 'fflate';
import { sampleDocument } from './animation';
import { computeViews } from './scene';
import type { ObjectView, SceneDocument } from './types';
import {
  MANIFEST_FILE,
  MANIFEST_FORMAT,
  MANIFEST_VERSION,
  SCENE_FILE,
  MAX_CANVAS_DIMENSION,
  MAX_FRAMES,
  type ExportManifest,
  type FramePixelMismatch,
  type FrameVerification,
  type ManifestFrame,
  type VerificationReport,
} from './exportTypes';
import { compareRgba, pasteWithOffset, countOpaquePixels, findAlphaBounds } from './pixels';
import { crc32Hex, decodePng, readPngDimensions } from './png';
import type { FrameRenderer } from './exportRenderer';

export class PackageImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageImportError';
  }
}

export interface ImportedFrame {
  frame: ManifestFrame;
  /** 解码出的 PNG 像素（crop 模式是裁切图；full 模式是整幅；空帧为 null） */
  imageRgba: Uint8Array | null;
  /** 还原回完整画布尺寸的 RGBA（用于校验与像素级回放） */
  restoredRgba: Uint8Array;
  /** 图像字节，回放时可直接画或者转 ImageBitmap */
  pngBytes: Uint8Array | null;
}

export interface ImportedPackage {
  manifest: ExportManifest;
  scene: SceneDocument;
  frames: ImportedFrame[];
  zipBytes: Uint8Array;
}

function readJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(strFromU8(bytes));
  } catch (err) {
    throw new PackageImportError(`${what} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 读取并做“清单级”校验：格式版本、完整性标记、尺寸、帧数、时长、
 * 每帧 imageId 是否属于本包 runId（防止混入别版旧帧）、PNG 尺寸与 CRC。
 */
export function readPackage(zipBytes: Uint8Array): ImportedPackage {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zipBytes);
  } catch (err) {
    throw new PackageImportError(`ZIP 解包失败：${err instanceof Error ? err.message : String(err)}`);
  }
  const manifestBytes = entries[MANIFEST_FILE];
  if (!manifestBytes) throw new PackageImportError(`包内缺少 ${MANIFEST_FILE}；不完整的导出不能交付`);
  const sceneBytes = entries[SCENE_FILE];
  if (!sceneBytes) throw new PackageImportError(`包内缺少 ${SCENE_FILE}（冻结场景素材）`);

  const raw = readJson(manifestBytes, MANIFEST_FILE) as ExportManifest;
  if (raw?.format !== MANIFEST_FORMAT || raw?.formatVersion !== MANIFEST_VERSION) {
    throw new PackageImportError(
      `清单格式不受支持：${String(raw?.format)} v${String(raw?.formatVersion)}，期望 ${MANIFEST_FORMAT} v${MANIFEST_VERSION}`,
    );
  }
  if (raw.complete !== true) {
    throw new PackageImportError('清单未标记 complete；中断的导出不能作为交付包');
  }
  const canvas = raw.canvas;
  if (
    !canvas ||
    !Number.isInteger(canvas.width) ||
    !Number.isInteger(canvas.height) ||
    canvas.width <= 0 ||
    canvas.height <= 0 ||
    canvas.width > MAX_CANVAS_DIMENSION ||
    canvas.height > MAX_CANVAS_DIMENSION
  ) {
    throw new PackageImportError('清单画布尺寸非法');
  }
  if (!Array.isArray(raw.frames) || raw.frames.length === 0) {
    throw new PackageImportError('清单没有帧');
  }
  if (raw.frames.length > MAX_FRAMES) throw new PackageImportError(`清单帧数超过上限 ${MAX_FRAMES}`);
  if (!isFiniteNumber(raw.frameRate) || raw.frameRate <= 0) throw new PackageImportError('清单帧率非法');
  if (!isFiniteNumber(raw.range?.start) || !isFiniteNumber(raw.range?.end) || raw.range.end <= raw.range.start) {
    throw new PackageImportError('清单时段非法');
  }
  if (raw.packMode !== 'full' && raw.packMode !== 'crop') throw new PackageImportError('清单包结构非法');

  const scene = readJson(sceneBytes, SCENE_FILE) as SceneDocument;
  if (!scene || typeof scene !== 'object' || !scene.objects || !Array.isArray(scene.rootOrder)) {
    throw new PackageImportError('冻结场景素材结构非法');
  }

  const issues: string[] = [];
  const imageIds = new Set<string>();
  const indexSet = new Set<number>();
  let sumDuration = 0;

  for (const frame of raw.frames) {
    if (!Number.isInteger(frame.index) || frame.index < 0) issues.push(`帧序号非法：${String(frame.index)}`);
    if (indexSet.has(frame.index)) issues.push(`帧序号重复：${frame.index}`);
    indexSet.add(frame.index);
    if (!isFiniteNumber(frame.time)) issues.push(`第 ${frame.index} 帧时刻非法`);
    if (!isFiniteNumber(frame.duration) || frame.duration <= 0) {
      issues.push(`第 ${frame.index} 帧持续时长必须为正`);
    } else {
      sumDuration += frame.duration;
    }
    if (!Number.isInteger(frame.offsetX) || !Number.isInteger(frame.offsetY)) {
      issues.push(`第 ${frame.index} 帧偏移必须是整数像素`);
    }
    if (!frame.imageId || !frame.imageId.includes('#')) {
      issues.push(`第 ${frame.index} 帧缺少 imageId`);
    } else {
      if (!frame.imageId.startsWith(`${raw.runId}#`)) {
        issues.push(`第 ${frame.index} 帧 imageId ${frame.imageId} 不属于本包 ${raw.runId}（疑似混入别版旧帧）`);
      }
      if (imageIds.has(frame.imageId)) issues.push(`第 ${frame.index} 帧 imageId 重复：${frame.imageId}`);
      imageIds.add(frame.imageId);
    }
    const canvasArea = canvas.width * canvas.height;
    if (frame.opaquePixels + frame.transparentPixels !== canvasArea) {
      issues.push(`第 ${frame.index} 帧透明计数不自洽`);
    }

    if (raw.packMode === 'crop' && frame.empty) {
      if (frame.image !== null) issues.push(`第 ${frame.index} 帧为空帧但清单给了图像`);
      if (frame.width !== 0 || frame.height !== 0) issues.push(`第 ${frame.index} 帧空帧尺寸应为 0×0`);
      if (frame.opaquePixels !== 0) issues.push(`第 ${frame.index} 帧空帧不应含不透明像素`);
      if (frame.bytes !== 0) issues.push(`第 ${frame.index} 帧空帧不应有字节数`);
      if (frame.crc32 !== '') issues.push(`第 ${frame.index} 帧空帧不应有 CRC`);
      continue;
    }

    if (!frame.image) {
      issues.push(`第 ${frame.index} 帧缺少图像路径`);
      continue;
    }
    const bytes = entries[frame.image];
    if (!bytes) {
      issues.push(`包内缺少图像 ${frame.image}`);
      continue;
    }
    try {
      const dims = readPngDimensions(bytes);
      if (dims.width !== frame.width || dims.height !== frame.height) {
        issues.push(
          `第 ${frame.index} 帧 PNG 实际尺寸 ${dims.width}×${dims.height} 与清单 ${frame.width}×${frame.height} 不符`,
        );
      }
    } catch (err) {
      issues.push(`第 ${frame.index} 帧 PNG 无法读取：${err instanceof Error ? err.message : String(err)}`);
    }
    if (bytes.length !== frame.bytes) {
      issues.push(`第 ${frame.index} 帧 PNG 字节数与清单不符：${bytes.length} vs ${frame.bytes}`);
    }
    if (crc32Hex(bytes) !== frame.crc32) {
      issues.push(`第 ${frame.index} 帧 PNG CRC32 与清单不符（文件可能被改写或损坏）`);
    }
    if (frame.empty && frame.opaquePixels !== 0) {
      issues.push(`第 ${frame.index} 帧标记为空帧却记录了不透明像素`);
    }
    if (!frame.empty && frame.opaquePixels === 0) {
      issues.push(`第 ${frame.index} 帧不是空帧却没有 alpha>0 像素`);
    }
    if (frame.width <= 0 || frame.height <= 0) {
      issues.push(`第 ${frame.index} 帧图像尺寸必须为正`);
    }
    if (raw.packMode === 'crop') {
      // 偏移必须让裁切框落在原画布范围内；否则消费者贴不上
      if (
        frame.offsetX < 0 ||
        frame.offsetY < 0 ||
        frame.offsetX + frame.width > canvas.width ||
        frame.offsetY + frame.height > canvas.height
      ) {
        issues.push(`第 ${frame.index} 帧裁切框超出原画布范围`);
      }
    } else if (frame.offsetX !== 0 || frame.offsetY !== 0 || frame.width !== canvas.width || frame.height !== canvas.height) {
      issues.push(`第 ${frame.index} 帧在 full 模式下应保持原画布尺寸与零偏移`);
    }
  }

  if (Math.abs(sumDuration - (raw.range.end - raw.range.start)) > 1e-6) {
    issues.push(
      `清单帧时长总和 ${sumDuration} 与时段 ${raw.range.end - raw.range.start} 不一致（末尾不足一帧应保持真实时长，不补齐）`,
    );
  }
  if (raw.frameCount !== raw.frames.length) {
    issues.push(`清单 frameCount=${raw.frameCount} 与实际帧数 ${raw.frames.length} 不一致`);
  }
  if (raw.emptyFrames !== raw.frames.filter((f) => f.empty).length) {
    issues.push('清单 emptyFrames 与实际空帧数不一致');
  }
  if (crc32Hex(sceneBytes) !== raw.sceneCrc32) {
    issues.push('冻结场景素材 CRC32 与清单不符');
  }
  if (raw.totalDuration !== undefined && Math.abs(raw.totalDuration - sumDuration) > 1e-6) {
    issues.push('清单 totalDuration 与实际帧时长总和不一致');
  }

  if (issues.length) {
    throw new PackageImportError(`交付包校验失败：\n- ${issues.join('\n- ')}`);
  }

  // 解码每帧并按 offset 还原回完整画布
  const frames: ImportedFrame[] = [];
  for (const frame of raw.frames) {
    if (raw.packMode === 'crop' && frame.empty) {
      frames.push({
        frame,
        imageRgba: null,
        restoredRgba: new Uint8Array(canvas.width * canvas.height * 4),
        pngBytes: null,
      });
      continue;
    }
    const bytes = entries[frame.image!];
    let decoded;
    try {
      decoded = decodePng(bytes);
    } catch (err) {
      throw new PackageImportError(
        `第 ${frame.index} 帧 PNG 解码失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const restored = pasteWithOffset(
      decoded.rgba,
      decoded.width,
      decoded.height,
      canvas.width,
      canvas.height,
      frame.offsetX,
      frame.offsetY,
    );
    if (countOpaquePixels(restored) !== frame.opaquePixels) {
      throw new PackageImportError(
        `第 ${frame.index} 帧还原后 alpha>0 像素数 ${countOpaquePixels(restored)} 与清单 ${frame.opaquePixels} 不符`,
      );
    }
    frames.push({ frame, imageRgba: decoded.rgba, restoredRgba: restored, pngBytes: bytes });
  }

  return { manifest: raw, scene, frames, zipBytes };
}

/**
 * 逐像素回归校验：对每帧，用包里的冻结场景在清单时刻重渲“未裁参考”，
 * 再与“按清单还原出的完整 RGBA”比较。差异直接给出坐标与两边的值。
 *
 * 不传 renderer 时，只做“清单+PNG 内部一致性”校验（已由 readPackage 完成），
 * 仍返回结构化的帧信息，diff 全为 0 不代表做过参考渲染。
 */
export function verifyImportedPackage(
  pkg: ImportedPackage,
  renderer?: FrameRenderer,
): VerificationReport {
  const { manifest, scene, frames } = pkg;
  const canvas = manifest.canvas;
  const issues: string[] = [];
  const frameVerifications: FrameVerification[] = [];
  let mismatchedFrames = 0;
  let firstMismatch: VerificationReport['firstMismatch'] = null;

  for (const imported of frames) {
    const frame = imported.frame;
    let diffPixels = 0;
    let maxChannelDelta = 0;
    let firstDiff: FramePixelMismatch | null = null;

    if (renderer) {
      const sampled = sampleDocument(scene, frame.time);
      const views: Record<string, ObjectView> = computeViews(sampled);
      const reference = renderer(
        sampled,
        views,
        canvas.width,
        canvas.height,
        manifest.transparentBackground,
      );
      const diff = compareRgba(reference, imported.restoredRgba, canvas.width, canvas.height);
      diffPixels = diff.diffPixels;
      maxChannelDelta = diff.maxChannelDelta;
      firstDiff = diff.firstDiff;
    }

    // 位置核对：crop 模式下还原后的 alpha 包围盒必须与清单偏移/尺寸一致；
    // full 模式整幅 PNG 的 alpha 框天然小于画布，不做这项比对。
    if (!frame.empty && manifest.packMode === 'crop') {
      const bounds = findAlphaBounds(imported.restoredRgba, canvas.width, canvas.height);
      if (!bounds) {
        issues.push(`第 ${frame.index} 帧还原后全透明，但清单不是空帧`);
      } else if (
        bounds.minX !== frame.offsetX ||
        bounds.minY !== frame.offsetY ||
        bounds.width !== frame.width ||
        bounds.height !== frame.height
      ) {
        issues.push(
          `第 ${frame.index} 帧还原后的不透明框 (${bounds.minX},${bounds.minY}) ${bounds.width}×${bounds.height} ` +
            `与清单偏移 (${frame.offsetX},${frame.offsetY}) ${frame.width}×${frame.height} 不一致`,
        );
      }
    }

    const ok = diffPixels === 0;
    if (!ok) {
      mismatchedFrames += 1;
      if (!firstMismatch && firstDiff) {
        firstMismatch = { ...firstDiff, frameIndex: frame.index, time: frame.time };
      }
    }
    frameVerifications.push({
      index: frame.index,
      time: frame.time,
      empty: frame.empty,
      imageWidth: frame.width,
      imageHeight: frame.height,
      offsetX: frame.offsetX,
      offsetY: frame.offsetY,
      opaquePixels: frame.opaquePixels,
      restoredWidth: canvas.width,
      restoredHeight: canvas.height,
      diffPixels,
      maxChannelDelta,
      firstDiff,
      ok,
    });
  }

  return {
    ok: issues.length === 0 && mismatchedFrames === 0 && (!renderer || frameVerifications.every((f) => f.ok)),
    issues,
    checkedFrames: frames.length,
    mismatchedFrames,
    firstMismatch,
    frames: frameVerifications,
  };
}
