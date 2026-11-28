/**
 * 交付包（PNG 序列 + 可回放清单）的类型与常量。
 *
 * 这里的类型是“交付契约”，导出端、导入端、回放器与校验器共用同一份定义，
 * 避免消费者按自己的理解去还原裁切帧。
 */
import type { SceneDocument } from './types';

/** 包结构：full = 定尺寸完整帧；crop = 裁透明边 + 偏移 */
export type PackMode = 'full' | 'crop';

export type PngLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export const MANIFEST_FILE = 'manifest.json';
export const SCENE_FILE = 'scene.json';
export const MANIFEST_FORMAT = 'puppet-frame-package';
export const MANIFEST_VERSION = 1;
export const GENERATOR_NAME = '角色动画工作台（浏览器版）';
export const GENERATOR_VERSION = '1.0.0';

export const MAX_CANVAS_DIMENSION = 4096;
export const MAX_FRAMES = 2400;
export const MAX_FPS = 120;

export interface ExportSettings {
  packMode: PackMode;
  canvasWidth: number;
  canvasHeight: number;
  fps: number;
  /** 时段起点（含） */
  start: number;
  /** 时段终点（不含） */
  end: number;
  /** true：清成透明并排除 isBackground 对象；false：白底并包含背景 */
  transparentBackground: boolean;
  pngLevel?: PngLevel;
}

/** 单帧在清单中的完整描述 */
export interface ManifestFrame {
  index: number;
  /** 帧采样时刻（秒，含起点；绝对文档时间） */
  time: number;
  /** 该帧持续播放的秒数；最后一帧可能不足 1/frameRate */
  duration: number;
  /** 该帧在画布上完全透明（不绘制任何像素），但仍占 duration 的时长 */
  empty: boolean;
  /** 图像标识：runId#index，跨包唯一，防止混入别版旧帧 */
  imageId: string;
  /** 包内 PNG 路径；crop 模式的空帧为 null，full 模式的空帧仍是一张全透明定尺寸 PNG */
  image: string | null;
  /** 原画布坐标系中的整数偏移：消费者应把 PNG 左上角贴到这里 */
  offsetX: number;
  offsetY: number;
  /** PNG 实际像素尺寸；空帧（crop）为 0×0，full 模式恒为画布尺寸 */
  width: number;
  height: number;
  /** 画布范围内 alpha>0 的像素数（真实计数） */
  opaquePixels: number;
  /** 画布范围内 alpha=0 的像素数 = 画布面积 - opaquePixels */
  transparentPixels: number;
  /** PNG 文件字节数 */
  bytes: number;
  /** PNG 文件 CRC32（8 位小写十六进制），用于完整性校验 */
  crc32: string;
}

export interface ManifestRange {
  start: number;
  end: number;
  includeStart: true;
  includeEnd: false;
  /** 末尾不足一帧时不补齐 */
  trailingPartialFrame: 'not-padded';
}

export interface ExportManifest {
  format: typeof MANIFEST_FORMAT;
  formatVersion: typeof MANIFEST_VERSION;
  /** 每次导出唯一；重试不会复用上一版的帧 */
  runId: string;
  createdAt: string;
  packMode: PackMode;
  imageFormat: 'png';
  colorType: 'RGBA8';
  /** 原画布尺寸（消费者按它摆放与还原） */
  canvas: { width: number; height: number };
  frameRate: number;
  range: ManifestRange;
  transparentBackground: boolean;
  /** 冻结场景素材在包内的路径与校验值 */
  sceneFile: string;
  sceneBytes: number;
  sceneCrc32: string;
  source: { docId: string; docName: string; docVersion: number; frozenAt: string };
  frameCount: number;
  emptyFrames: number;
  /** 全部帧 duration 之和，应等于 range.end - range.start */
  totalDuration: number;
  frames: ManifestFrame[];
  /** 给消费者的摆放/还原说明，随 packMode 变化 */
  placement: {
    mode: PackMode;
    /** 贴图位置与空帧处理 */
    instructions: string[];
  };
  /** 只有完整导出才会写入 true；中断的导出不会产出清单 */
  complete: true;
  generator: { name: string; version: string };
}

export interface ExportPackage {
  manifest: ExportManifest;
  /** 冻结后的场景素材（导出开始时的快照） */
  frozenScene: SceneDocument;
  zipBytes: Uint8Array;
  manifestBytes: Uint8Array;
  sceneBytes: Uint8Array;
  frameImages: { name: string; bytes: Uint8Array }[];
  /** 对包的回环校验结果：解包还原后与未裁参考逐像素比对 */
  verification: VerificationReport;
  /** 导出耗时（毫秒，仅供参考，不作为压缩率承诺） */
  elapsedMs: number;
}

export interface FramePixelMismatch {
  x: number;
  y: number;
  expected: [number, number, number, number];
  actual: [number, number, number, number];
}

export interface FrameVerification {
  index: number;
  time: number;
  empty: boolean;
  imageWidth: number;
  imageHeight: number;
  offsetX: number;
  offsetY: number;
  opaquePixels: number;
  /** 还原出的完整画布尺寸（应等于 canvas） */
  restoredWidth: number;
  restoredHeight: number;
  diffPixels: number;
  maxChannelDelta: number;
  firstDiff: FramePixelMismatch | null;
  ok: boolean;
}

export interface VerificationReport {
  ok: boolean;
  /** 结构问题（尺寸、透明计数、CRC、时段、清单完整性等） */
  issues: string[];
  checkedFrames: number;
  mismatchedFrames: number;
  firstMismatch:
    | (FramePixelMismatch & { frameIndex: number; time: number })
    | null;
  frames: FrameVerification[];
}

export function placementInstructions(mode: PackMode): string[] {
  if (mode === 'full') {
    return [
      '每帧 PNG 都是画布原尺寸，左上角直接贴在原画布 (0,0)，无需还原偏移。',
      '空帧仍是一张全透明定尺寸 PNG，直接摆放不会产生任何可见像素，但必须按 duration 继续计时。',
    ];
  }
  return [
    '把 PNG 左上角贴在原画布 (offsetX, offsetY)，图像尺寸以 width/height 为准。',
    '空帧（image 为 null、尺寸 0×0）表示整帧全透明：清空画布，但仍按 duration 继续计时。',
    'offset 与 width/height 均为整数像素，按清单数值直接贴图即可逐像素还原，不做插值。',
  ];
}
