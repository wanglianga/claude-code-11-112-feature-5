import type {
  AnimatableProp,
  Keyframe,
  PropValues,
  SceneDocument,
  SceneObject,
} from './types';
import { DEFAULT_LOCAL } from './scene';

function clampTime(time: number, duration: number): number {
  if (time < 0) return 0;
  if (time > duration) return duration;
  return time;
}

/**
 * 计算单个属性在 time 处的值。
 *
 * 规则：
 * - 关键帧只对“被显式记录的属性”生效；任何没有关键帧的属性一律使用默认值
 *   （tx/ty/rotation=0，scaleX/scaleY=1），不沿用上一关键帧的其他属性。
 * - 两个关键帧之间按时间线性插值；角度直接对连续输入数值做线性插值，
 *   不做最短转向（atan2 归一），因此 0 → 2π 会正向转满一圈。
 * - 只有单侧关键帧时保持该值；两侧都没有时用默认值。
 */
export function sampleProp(
  keyframes: Keyframe[],
  prop: AnimatableProp,
  time: number,
): number {
  const frames = keyframes
    .filter((kf) => kf.values[prop] !== undefined)
    .sort((a, b) => a.time - b.time);

  if (frames.length === 0) {
    return DEFAULT_LOCAL[prop];
  }

  if (time <= frames[0].time) {
    return frames[0].values[prop] as number;
  }
  const last = frames[frames.length - 1];
  if (time >= last.time) {
    return last.values[prop] as number;
  }

  let before: Keyframe | null = null;
  let after: Keyframe | null = null;
  for (const kf of frames) {
    if (kf.time <= time) before = kf;
    if (kf.time >= time && after === null) after = kf;
  }
  if (before && after) {
    if (after.time === before.time) {
      return before.values[prop] as number;
    }
    const t = (time - before.time) / (after.time - before.time);
    const a = before.values[prop] as number;
    const b = after.values[prop] as number;
    return a + (b - a) * t;
  }
  return (before ?? after)!.values[prop] as number;
}

/** 采样对象在 time 处的完整局部属性 */
export function sampleObject(obj: SceneObject, time: number): PropValues {
  return {
    tx: sampleProp(obj.keyframes, 'tx', time),
    ty: sampleProp(obj.keyframes, 'ty', time),
    rotation: sampleProp(obj.keyframes, 'rotation', time),
    scaleX: sampleProp(obj.keyframes, 'scaleX', time),
    scaleY: sampleProp(obj.keyframes, 'scaleY', time),
  };
}

/**
 * 采样整个文档：返回一份新文档，局部值替换为 time 处的求值结果，
 * 关键帧、层级、绘制顺序保持不变。
 */
export function sampleDocument(doc: SceneDocument, rawTime: number): SceneDocument {
  const time = clampTime(rawTime, doc.duration);
  const objects: Record<string, SceneObject> = {};
  for (const [id, obj] of Object.entries(doc.objects)) {
    objects[id] = { ...obj, local: sampleObject(obj, time) };
  }
  return { ...doc, objects };
}

/**
 * 在指定时刻写入关键帧；同一对象同一时刻只保留一个关键帧，
 * 同刻再次写入按属性覆盖（新值替换旧值，未提供的属性保留原值）。
 */
export function upsertKeyframe(
  obj: SceneObject,
  time: number,
  values: Partial<PropValues>,
): SceneObject {
  const clamped = clampTime(time, Number.MAX_SAFE_INTEGER);
  const existing = obj.keyframes.find((kf) => kf.time === clamped);
  let keyframes: Keyframe[];
  if (existing) {
    keyframes = obj.keyframes.map((kf) =>
      kf.time === clamped ? { ...kf, values: { ...kf.values, ...values } } : kf,
    );
  } else {
    keyframes = [
      ...obj.keyframes,
      { time: clamped, values: { ...values } },
    ].sort((a, b) => a.time - b.time);
  }
  return { ...obj, keyframes };
}

/** 删除某时刻的关键帧（可只删指定属性；不给属性则整帧删除） */
export function removeKeyframe(
  obj: SceneObject,
  time: number,
  props?: AnimatableProp[],
): SceneObject {
  const keyframes = obj.keyframes
    .map((kf) => {
      if (kf.time !== time) return kf;
      if (!props) return null;
      const values = { ...kf.values };
      for (const p of props) delete values[p];
      return Object.keys(values).length === 0 ? null : { ...kf, values };
    })
    .filter((kf): kf is Keyframe => kf !== null);
  return { ...obj, keyframes };
}

/** 收集对象所有关键帧时间点（时间轴渲染用） */
export function keyframeTimes(obj: SceneObject): number[] {
  return obj.keyframes.map((kf) => kf.time).sort((a, b) => a - b);
}
