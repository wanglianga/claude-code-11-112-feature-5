import { describe, expect, it } from 'vitest';
import { createInitialDocument } from './character';
import {
  computeViews,
  isDescendant,
  reparentPreserveWorld,
  CycleError,
} from './scene';
import { SingularMatrixError, ShearUnsupportedError, transformPoint } from './math2d';
import type { SceneDocument } from './types';

function doc(): SceneDocument {
  return createInitialDocument();
}

describe('内置角色结构', () => {
  it('层级完整且背景为独立根', () => {
    const d = doc();
    expect(d.objects['hand-l'].parentId).toBe('forearm-l');
    expect(d.objects['forearm-l'].parentId).toBe('upper-arm-l');
    expect(d.objects['upper-arm-l'].parentId).toBe('torso');
    expect(d.objects['torso'].parentId).toBe('pelvis');
    // 背景与角色无任何父子关系
    expect(d.objects['bg-ground'].parentId).toBeNull();
    expect(d.objects['bg-ground'].isBackground).toBe(true);
    expect(d.objects['bg-hill'].parentId).toBe('bg-ground');
    const bgFamily = new Set(['bg-ground', 'bg-hill']);
    for (const id of Object.keys(d.objects)) {
      if (!bgFamily.has(id)) {
        let cur: string | null = id;
        while (cur !== null) {
          expect(bgFamily.has(cur)).toBe(false);
          cur = d.objects[cur].parentId;
        }
      }
    }
  });

  it('世界矩阵按祖先到当前相乘，子原点位于父局部偏移处', () => {
    const d = doc();
    const views = computeViews(d);
    // forearm 原点 = 上臂世界矩阵作用于 (0,92)
    const upper = views['upper-arm-l'];
    const elbow = transformPoint(upper.world, { x: 0, y: 92 });
    expect(views['forearm-l'].worldPosition.x).toBeCloseTo(elbow.x, 9);
    expect(views['forearm-l'].worldPosition.y).toBeCloseTo(elbow.y, 9);
    // 手腕同理
    const wrist = transformPoint(views['forearm-l'].world, { x: 0, y: 84 });
    expect(views['hand-l'].worldPosition.x).toBeCloseTo(wrist.x, 9);
    expect(views['hand-l'].worldPosition.y).toBeCloseTo(wrist.y, 9);
  });
});

describe('拖手掌 vs 移躯干（题目核心场景）', () => {
  it('拖手掌只改手掌局部值，祖先与背景世界矩阵不变', () => {
    const d = doc();
    const before = computeViews(d);
    const handBefore = before['hand-l'].worldPosition;

    // 直接修改手掌局部平移，模拟画布拖手掌
    d.objects['hand-l'].local.tx += 15;
    d.objects['hand-l'].local.ty += -8;

    const after = computeViews(d);
    // 祖先们的世界矩阵逐元素不变
    for (const id of ['pelvis', 'torso', 'upper-arm-l', 'forearm-l', 'bg-ground', 'bg-hill']) {
      expect(after[id].world).toEqual(before[id].world);
    }
    // 手掌世界位置随局部平移变化（沿父级局部轴）
    const deltaX = after['hand-l'].worldPosition.x - handBefore.x;
    const deltaY = after['hand-l'].worldPosition.y - handBefore.y;
    expect(Math.hypot(deltaX, deltaY)).toBeCloseTo(Math.hypot(15, -8), 9);
    // 另一只手不受影响
    expect(after['hand-r'].world).toEqual(before['hand-r'].world);
  });

  it('移动躯干带着整条手臂后代一起走，背景不动；父平移后子原偏移仍在', () => {
    const d = doc();
    const before = computeViews(d);
    const handOffsetBefore = {
      x: before['hand-l'].worldPosition.x - before['torso'].worldPosition.x,
      y: before['hand-l'].worldPosition.y - before['torso'].worldPosition.y,
    };

    d.objects['torso'].local.tx += 40;
    d.objects['torso'].local.ty += 25;

    const after = computeViews(d);
    // 背景完全不变
    expect(after['bg-ground'].world).toEqual(before['bg-ground'].world);
    expect(after['bg-hill'].world).toEqual(before['bg-hill'].world);

    // 躯干自身移动量
    expect(after['torso'].worldPosition.x - before['torso'].worldPosition.x).toBeCloseTo(40, 9);
    expect(after['torso'].worldPosition.y - before['torso'].worldPosition.y).toBeCloseTo(25, 9);

    // 后代（上臂/前臂/手掌）世界位置跟随同样的位移
    for (const id of ['upper-arm-l', 'forearm-l', 'hand-l', 'head']) {
      expect(after[id].worldPosition.x - before[id].worldPosition.x).toBeCloseTo(40, 9);
      expect(after[id].worldPosition.y - before[id].worldPosition.y).toBeCloseTo(25, 9);
    }

    // 父平移后子相对父的偏移保持不变
    const handOffsetAfter = {
      x: after['hand-l'].worldPosition.x - after['torso'].worldPosition.x,
      y: after['hand-l'].worldPosition.y - after['torso'].worldPosition.y,
    };
    expect(handOffsetAfter.x).toBeCloseTo(handOffsetBefore.x, 9);
    expect(handOffsetAfter.y).toBeCloseTo(handOffsetBefore.y, 9);
  });

  it('旋转躯干时手掌沿圆弧被带动，局部值不变', () => {
    const d = doc();
    const before = computeViews(d);
    const handLocal = { ...d.objects['hand-l'].local };

    d.objects['torso'].local.rotation += 0.5;
    const after = computeViews(d);

    // 手掌局部值原样保留
    expect(after['hand-l'].local).toEqual(handLocal);
    // 但世界位置确实发生了旋转位移
    const moved = Math.hypot(
      after['hand-l'].worldPosition.x - before['hand-l'].worldPosition.x,
      after['hand-l'].worldPosition.y - before['hand-l'].worldPosition.y,
    );
    expect(moved).toBeGreaterThan(1);
    // 背景依旧纹丝不动
    expect(after['bg-ground'].world).toEqual(before['bg-ground'].world);
  });
});

describe('换父：留住世界姿态 + 逆矩阵求局部', () => {
  it('换父后世界矩阵与世界位置保持不变，局部值按新父逆矩阵重算', () => {
    const d = doc();
    const before = computeViews(d);
    const handWorldBefore = before['hand-l'].world.map((n) => n);

    // 把手掌从 forearm-l 换到 torso
    const result = reparentPreserveWorld(d, 'hand-l', 'torso', before);
    d.objects['hand-l'].parentId = result.parentId;
    d.objects['hand-l'].local = result.local;

    const after = computeViews(d);
    for (let i = 0; i < 9; i++) {
      expect(after['hand-l'].world[i]).toBeCloseTo(handWorldBefore[i], 8);
    }
    // 层级确实变了
    expect(d.objects['hand-l'].parentId).toBe('torso');
    // 局部值被重算（不再是原来的 (0,84) 平移）
    expect(
      Math.abs(result.local.tx) + Math.abs(result.local.ty),
    ).toBeGreaterThan(1);
  });

  it('换到根层级同样保持世界姿态', () => {
    const d = doc();
    const before = computeViews(d);
    const worldBefore = before['hand-r'].world;
    const result = reparentPreserveWorld(d, 'hand-r', null, before);
    d.objects['hand-r'].parentId = null;
    d.objects['hand-r'].local = result.local;
    const after = computeViews(d);
    for (let i = 0; i < 9; i++) {
      expect(after['hand-r'].world[i]).toBeCloseTo(worldBefore[i], 8);
    }
  });

  it('拒绝自引用与层级成环，抛 CycleError 且文档未被修改', () => {
    const d = doc();
    const snapshot = JSON.parse(JSON.stringify(d.objects));
    expect(() => reparentPreserveWorld(d, 'torso', 'torso')).toThrow(CycleError);
    // torso 的后代不能成为 torso 的父
    expect(() => reparentPreserveWorld(d, 'torso', 'hand-l')).toThrow(CycleError);
    expect(() => reparentPreserveWorld(d, 'pelvis', 'torso')).toThrow(CycleError);
    // 原层级完整保留
    expect(JSON.stringify(d.objects)).toEqual(JSON.stringify(snapshot));
    expect(isDescendant(d.objects, 'torso', 'hand-l')).toBe(true);
  });

  it('新父链零缩放（不可逆）时拒绝并保留原层级', () => {
    const d = doc();
    // 让 torso 双轴零缩放，其世界矩阵奇异
    d.objects['torso'].local.scaleX = 0;
    d.objects['torso'].local.scaleY = 0;
    const snapshot = JSON.parse(JSON.stringify(d.objects));
    const views = computeViews(d);
    expect(() => reparentPreserveWorld(d, 'hand-r', 'torso', views)).toThrow(
      SingularMatrixError,
    );
    expect(JSON.stringify(d.objects)).toEqual(JSON.stringify(snapshot));
  });

  it('需要剪切分解时拒绝（构造非 TRS 的世界姿态）', () => {
    const d = doc();
    const views = computeViews(d);
    // 手工把 torso 的世界视图替换成带剪切的矩阵，制造“保留世界姿态需要剪切”的情形
    const shearedViews = {
      ...views,
      torso: {
        ...views.torso,
        world: [1, 0.4, 100, 0, 1, 200, 0, 0, 1] as never,
      },
    };
    const snapshot = JSON.parse(JSON.stringify(d.objects));
    expect(() => reparentPreserveWorld(d, 'head', 'torso', shearedViews)).toThrow(
      ShearUnsupportedError,
    );
    expect(JSON.stringify(d.objects)).toEqual(JSON.stringify(snapshot));
  });
});
