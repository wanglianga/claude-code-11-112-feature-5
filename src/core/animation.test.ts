import { describe, expect, it } from 'vitest';
import {
  keyframeTimes,
  removeKeyframe,
  sampleDocument,
  sampleProp,
  upsertKeyframe,
} from './animation';
import { createInitialDocument } from './character';
import type { Keyframe, SceneObject } from './types';

function bareObj(): SceneObject {
  return createInitialDocument().objects['hand-l'];
}

describe('关键帧采样规则', () => {
  it('无关键帧属性一律取默认值', () => {
    const obj = bareObj();
    expect(sampleProp(obj.keyframes, 'tx', 2)).toBe(0);
    expect(sampleProp(obj.keyframes, 'rotation', 2)).toBe(0);
    expect(sampleProp(obj.keyframes, 'scaleX', 2)).toBe(1);
    expect(sampleProp(obj.keyframes, 'scaleY', 2)).toBe(1);
  });

  it('只有单侧关键帧时保持该值，区间内线性插值', () => {
    let obj = bareObj();
    obj = upsertKeyframe(obj, 1, { tx: 10 });
    obj = upsertKeyframe(obj, 3, { tx: 30 });
    expect(sampleProp(obj.keyframes, 'tx', 0)).toBe(10);
    expect(sampleProp(obj.keyframes, 'tx', 1)).toBe(10);
    expect(sampleProp(obj.keyframes, 'tx', 2)).toBe(20);
    expect(sampleProp(obj.keyframes, 'tx', 2.5)).toBe(25);
    expect(sampleProp(obj.keyframes, 'tx', 3)).toBe(30);
    expect(sampleProp(obj.keyframes, 'tx', 9)).toBe(30);
  });

  it('角度使用连续输入值线性插值，不走最短转向', () => {
    let obj = bareObj();
    obj = upsertKeyframe(obj, 0, { rotation: 0 });
    obj = upsertKeyframe(obj, 1, { rotation: Math.PI * 2 });
    // 中点应为 π（正向转半圈），而不是最短角 0
    expect(sampleProp(obj.keyframes, 'rotation', 0.5)).toBeCloseTo(Math.PI, 10);
    // 超过一圈的连续值也保持单调
    obj = upsertKeyframe(obj, 2, { rotation: Math.PI * 4 });
    expect(sampleProp(obj.keyframes, 'rotation', 1.5)).toBeCloseTo(Math.PI * 3, 10);
  });

  it('关键帧只影响被显式记录的属性，未记录属性始终用默认值', () => {
    let obj = bareObj();
    obj = upsertKeyframe(obj, 0, { tx: 100 });
    obj = upsertKeyframe(obj, 1, { tx: 200 });
    const sampled = sampleProp(obj.keyframes, 'scaleX', 0.5);
    expect(sampled).toBe(1);
    expect(sampleProp(obj.keyframes, 'rotation', 0.5)).toBe(0);
  });

  it('同一时刻重复写入按属性覆盖，不产生重复帧', () => {
    let obj = bareObj();
    obj = upsertKeyframe(obj, 2, { tx: 1, ty: 2 });
    obj = upsertKeyframe(obj, 2, { tx: 9 });
    expect(obj.keyframes).toHaveLength(1);
    expect(obj.keyframes[0].values).toEqual({ tx: 9, ty: 2 });
    expect(keyframeTimes(obj)).toEqual([2]);
  });

  it('删除关键帧：整帧删除与按属性删除', () => {
    let obj = bareObj();
    obj = upsertKeyframe(obj, 1, { tx: 5, ty: 6 });
    const partial = removeKeyframe(obj, 1, ['tx']);
    expect(partial.keyframes[0].values).toEqual({ ty: 6 });
    const gone = removeKeyframe(partial, 1);
    expect(gone.keyframes).toHaveLength(0);
  });

  it('sampleDocument 不修改源文档，仅替换显示副本的局部值', () => {
    const d = createInitialDocument();
    const edited = upsertKeyframe(d.objects['hand-l'], 0, { tx: 0 });
    d.objects['hand-l'] = upsertKeyframe(edited, 2, { tx: 50 });
    const sourceTx = d.objects['hand-l'].local.tx;
    const sampled = sampleDocument(d, 1);
    expect(sampled.objects['hand-l'].local.tx).toBeCloseTo(25, 9);
    // 源文档不变
    expect(d.objects['hand-l'].local.tx).toBe(sourceTx);
    expect(sampled.objects['hand-l'].keyframes).toHaveLength(2);
    expect(sampled.duration).toBe(d.duration);
  });

  it('时间超出时长被钳制到时长边界', () => {
    const d = createInitialDocument();
    const sampled = sampleDocument(d, 999);
    expect(sampled.duration).toBe(5);
    const zero = sampleDocument(d, -5);
    expect(zero.objects['pelvis'].local).toBeTruthy();
  });

  it('关键帧数组始终按时间升序', () => {
    let obj = bareObj();
    const frames: Keyframe[] = [];
    obj = upsertKeyframe(obj, 5, { tx: 1 });
    obj = upsertKeyframe(obj, 1, { tx: 2 });
    obj = upsertKeyframe(obj, 3, { tx: 3 });
    frames.push(...obj.keyframes);
    expect(frames.map((f) => f.time)).toEqual([1, 3, 5]);
  });
});
