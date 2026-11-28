/**
 * 帧时段规划：采样含起点不含终点，末尾不足一帧不补。
 *
 * 规则（与导出/回放/校验共用同一实现，避免三处各算一遍）：
 * - 第 i 帧的时刻 time = start + i / fps；
 * - 只要 time < end 就采一帧，因此时间区间是 [start, end)；
 * - 每帧默认持续 1 / fps 秒；最后一帧只持续 end - time（可能不足一整帧），
 *   不把时段往外补齐；
 * - 帧数 = ceil((end - start) * fps - 1e-9)，用极小容差吸收浮点误差，
 *   例如 0.1s @ 24fps 得到 3 帧，而不是被 2.4000000000000004 骗成 3.0000000001 的 4 帧。
 */

export interface FrameTiming {
  index: number;
  /** 帧采样时刻（秒），含起点 */
  time: number;
  /** 该帧持续播放的秒数；最后一帧可能不足 1/fps */
  duration: number;
}

export interface FrameRange {
  /** 起点（含） */
  start: number;
  /** 终点（不含） */
  end: number;
}

export class FrameScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FrameScheduleError';
  }
}

export function assertValidRange(fps: number, start: number, end: number): void {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new FrameScheduleError('帧率必须是大于 0 的有限数值');
  }
  if (!Number.isFinite(start) || start < 0) {
    throw new FrameScheduleError('时段起点必须是 ≥ 0 的有限数值');
  }
  if (!Number.isFinite(end) || end <= start) {
    throw new FrameScheduleError('时段终点必须大于起点');
  }
}

/** 计算 [start, end) 内的全部帧时刻与持续时长 */
export function computeFrameTimings(fps: number, start: number, end: number): FrameTiming[] {
  assertValidRange(fps, start, end);
  const span = end - start;
  const count = Math.max(0, Math.ceil(span * fps - 1e-9));
  const frames: FrameTiming[] = [];
  for (let i = 0; i < count; i++) {
    const time = start + i / fps;
    // 数值兜底：time 已到达/越过终点时不再采集
    if (!(time < end)) break;
    const duration = Math.min(1 / fps, end - time);
    if (!(duration > 0)) break;
    frames.push({ index: i, time, duration });
  }
  return frames;
}

/** 全部帧的持续时长之和，正常应等于 end - start（浮点容差内） */
export function totalDuration(frames: readonly FrameTiming[]): number {
  let sum = 0;
  for (const f of frames) sum += f.duration;
  return sum;
}

/**
 * 按时长累加定位某个播放时刻所在的帧。
 * 回放器据此摆放帧（含空帧的续时），不按帧号平均切分。
 */
export function frameIndexAt(frames: readonly FrameTiming[], time: number): number | null {
  if (frames.length === 0) return null;
  if (time < frames[0].time) return frames[0].index;
  let cursor = frames[0].time;
  let lastIndex = frames[0].index;
  for (const f of frames) {
    cursor += f.duration;
    lastIndex = f.index;
    if (time < cursor) return f.index;
  }
  return lastIndex;
}
