/**
 * 包回放器：按清单的 time/duration 摆放帧，兼容 full 与 crop 两种结构。
 *
 * 摆帧不按“均匀帧号”切，而按每帧真实 duration 累加：
 * - 空帧（crop 模式无图像）也占满自己的 duration；
 * - 最后一帧可能不足 1/fps，播放器不会把它拉长到整帧；
 * - crop 帧按 offset 贴回原画布，full 帧偏移恒为 0。
 *
 * 因此“回放画面位置”与“编辑时刻的未裁场景”逐像素一致，
 * 一致性由 verifyImportedPackage 的逐像素比对给出证据。
 */
import type { ImportedFrame, ImportedPackage } from './packageImport';
import { frameIndexAt, type FrameTiming } from './frames';

export interface PlaybackPlan {
  canvasWidth: number;
  canvasHeight: number;
  frames: ImportedFrame[];
  timings: FrameTiming[];
  /** 回放总时长（= 全部 duration 之和 = 清单时段长度） */
  totalDuration: number;
  frameRate: number;
}

export function buildPlaybackPlan(pkg: ImportedPackage): PlaybackPlan {
  const frames = pkg.frames;
  const timings: FrameTiming[] = frames.map((f) => ({
    index: f.frame.index,
    time: f.frame.time,
    duration: f.frame.duration,
  }));
  const totalDuration = timings.reduce((sum, t) => sum + t.duration, 0);
  return {
    canvasWidth: pkg.manifest.canvas.width,
    canvasHeight: pkg.manifest.canvas.height,
    frames,
    timings,
    totalDuration,
    frameRate: pkg.manifest.frameRate,
  };
}

/** 播放时刻（相对清单时段起点）落在哪一帧 */
export function frameAtPlaybackTime(plan: PlaybackPlan, playbackTime: number): number | null {
  if (plan.frames.length === 0) return null;
  const clamped = Math.min(Math.max(playbackTime, 0), Math.max(plan.totalDuration - 1e-9, 0));
  const relativeTimings: FrameTiming[] = plan.timings.map((t) => ({
    ...t,
    time: t.time - plan.timings[0].time,
  }));
  const local = frameIndexAt(relativeTimings, clamped);
  if (local === null) return null;
  return plan.frames[local]?.frame.index ?? local;
}

/**
 * 把某帧画到目标画布：按清单摆放，逐像素还原。
 * - full：整幅贴到 (0,0)；
 * - crop：裁切图贴到 (offsetX, offsetY)，先清成透明再按原位置覆盖；
 * - 空帧：只清空（全透明），但仍由调用方按 duration 继续计时。
 * 只做“贴图”，不做缩放或插值，避免消费者侧出现半个像素的漂移。
 */
export function drawFrameToCanvas(
  plan: PlaybackPlan,
  frameIndex: number,
  ctx: CanvasRenderingContext2D,
): void {
  const target = plan.frames.find((f) => f.frame.index === frameIndex) ?? plan.frames[0];
  const width = plan.canvasWidth;
  const height = plan.canvasHeight;
  if (typeof ctx.clearRect !== 'function') return;
  ctx.clearRect(0, 0, width, height);
  if (!target) return;
  if (!target.imageRgba || !target.frame.image) return; // 空帧：保持清空后的透明
  // 某些无 Canvas 的环境（如 jsdom 桩）没有 createImageData/putImageData 实现，
  // 此时只清屏不绘帧，回放控制与时间轴仍可工作
  if (typeof ctx.createImageData !== 'function' || typeof ctx.putImageData !== 'function') return;
  const imageData = ctx.createImageData(target.frame.width, target.frame.height);
  if (!imageData || !imageData.data) return;
  imageData.data.set(target.imageRgba);
  ctx.putImageData(imageData, target.frame.offsetX, target.frame.offsetY);
}

export interface PlayerHandle {
  play(): void;
  pause(): void;
  stop(): void;
  seek(playbackTime: number): void;
  destroy(): void;
  isPlaying(): boolean;
  currentTime(): number;
}

/**
 * 基于 requestAnimationFrame 的回放控制器。
 * 代数守卫与编辑工作台一致：任何停止/重新开始都会让旧循环失效。
 */
export function createPlayer(
  plan: PlaybackPlan,
  canvas: HTMLCanvasElement,
  hooks: {
    onTick?: (info: { playbackTime: number; frameIndex: number | null; playing: boolean }) => void;
    raf?: (cb: FrameRequestCallback) => number;
    caf?: (id: number) => void;
    now?: () => number;
  } = {},
): PlayerHandle {
  const raf = hooks.raf ?? ((cb: FrameRequestCallback) => requestAnimationFrame(cb));
  const caf = hooks.caf ?? ((id: number) => cancelAnimationFrame(id));
  const now = hooks.now ?? (() => performance.now());
  const ctx = canvas.getContext('2d');
  canvas.width = plan.canvasWidth;
  canvas.height = plan.canvasHeight;

  let playing = false;
  let generation = 0;
  let rafId: number | null = null;
  let base = 0;
  let startedAt = 0;
  let current = 0;

  const emit = (): void => {
    const idx = frameAtPlaybackTime(plan, current);
    if (ctx && idx !== null) drawFrameToCanvas(plan, idx, ctx);
    hooks.onTick?.({ playbackTime: current, frameIndex: idx, playing });
  };

  const tick = (timestamp: number, gen: number): void => {
    if (gen !== generation || !playing) return;
    const next = base + (timestamp - startedAt) / 1000;
    if (next >= plan.totalDuration) {
      current = plan.totalDuration;
      playing = false;
      rafId = null;
      emit();
      return;
    }
    current = next;
    emit();
    rafId = raf((ts) => tick(ts, gen));
  };

  const play = (): void => {
    if (playing || plan.frames.length === 0) return;
    if (current >= plan.totalDuration) current = 0;
    playing = true;
    generation += 1;
    const gen = generation;
    base = current;
    startedAt = now();
    rafId = raf((ts) => tick(ts, gen));
    emit();
  };

  const pause = (): void => {
    playing = false;
    generation += 1;
    if (rafId !== null) {
      caf(rafId);
      rafId = null;
    }
    emit();
  };

  const stop = (): void => {
    pause();
    current = 0;
    emit();
  };

  const seek = (playbackTime: number): void => {
    playing = false;
    generation += 1;
    if (rafId !== null) {
      caf(rafId);
      rafId = null;
    }
    current = Math.min(Math.max(playbackTime, 0), plan.totalDuration);
    emit();
  };

  const destroy = (): void => {
    playing = false;
    generation += 1;
    if (rafId !== null) {
      caf(rafId);
      rafId = null;
    }
  };

  // 初始渲染第一帧（空帧则透明）
  emit();

  return {
    play,
    pause,
    stop,
    seek,
    destroy,
    isPlaying: () => playing,
    currentTime: () => current,
  };
}

/** 清单里的绝对时刻 → 相对回放时刻 */
export function absoluteToPlayback(plan: PlaybackPlan, absoluteTime: number): number {
  const origin = plan.timings[0]?.time ?? 0;
  return absoluteTime - origin;
}
