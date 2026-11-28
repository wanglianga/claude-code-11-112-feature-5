import {
  decomposeTRS,
  invert,
  localMatrix,
  multiply,
  type LocalTRS,
  type Mat3,
  type Vec2,
} from './math2d';
import type {
  AnimatableProp,
  ObjectView,
  PropValues,
  SceneDocument,
  SceneObject,
} from './types';

export const DEFAULT_LOCAL: PropValues = {
  tx: 0,
  ty: 0,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
};

export function defaultLocal(): PropValues {
  return { ...DEFAULT_LOCAL };
}

export class CycleError extends Error {
  constructor(message = '目标父级是当前对象的后代，换父会形成层级环') {
    super(message);
    this.name = 'CycleError';
  }
}

/** id 是否为 ancestorId 的后代（沿 parentId 链向上查找） */
export function isDescendant(
  objects: Record<string, SceneObject>,
  ancestorId: string,
  id: string | null,
): boolean {
  let cur = id;
  while (cur !== null) {
    if (cur === ancestorId) return true;
    const obj = objects[cur];
    if (!obj) return false;
    cur = obj.parentId;
  }
  return false;
}

/** 校验全场景层级无环、父引用存在；返回排序后的根 id 列表 */
export function findRoots(doc: SceneDocument): string[] {
  const roots: string[] = [];
  for (const id of Object.keys(doc.objects)) {
    const obj = doc.objects[id];
    if (obj.parentId === null) {
      roots.push(id);
    } else if (!doc.objects[obj.parentId]) {
      // 悬空父引用按根处理，保证画布不会丢对象
      roots.push(id);
    }
  }
  roots.sort((a, b) => doc.objects[a].order - doc.objects[b].order);
  return roots;
}

/**
 * 从根重算全场景世界矩阵（祖先到当前依次相乘）。
 * 场景规模为角色部件级别（几十个对象），每次重算成本可忽略，
 * 且天然与当前层级保持一致——改父、撤销、关键帧修订后无需维护缓存失效。
 */
export function computeViews(doc: SceneDocument): Record<string, ObjectView> {
  const views: Record<string, ObjectView> = {};
  const roots = findRoots(doc);

  const visit = (obj: SceneObject, parentWorld: Mat3 | null, depth: number): void => {
    if (depth > Object.keys(doc.objects).length + 2) {
      throw new CycleError('层级遍历超过对象总数，疑似存在层级环');
    }
    const local = localMatrix(obj.local);
    const world = parentWorld === null ? local : multiply(parentWorld, local);
    views[obj.id] = {
      id: obj.id,
      name: obj.name,
      parentId: obj.parentId,
      order: obj.order,
      local: { ...obj.local },
      world,
      worldPosition: { x: world[2], y: world[5] },
      worldRotation: worldRotationOf(world),
      worldScaleX: Math.hypot(world[0], world[3]),
      worldScaleY: signedScaleY(world),
      isBackground: obj.isBackground ?? false,
    };

    const children = Object.values(doc.objects)
      .filter((o) => o.parentId === obj.id)
      .sort((a, b) => a.order - b.order);
    for (const child of children) {
      visit(child, world, depth + 1);
    }
  };

  for (const rootId of roots) {
    visit(doc.objects[rootId], null, 0);
  }
  return views;
}

function worldRotationOf(M: Mat3): number {
  const lenX = Math.hypot(M[0], M[3]);
  if (lenX > 1e-12) {
    return Math.atan2(M[3], M[0]);
  }
  // 零缩放 x 轴退化时用 y 轴恢复
  return Math.atan2(-M[1], M[4]);
}

function signedScaleY(M: Mat3): number {
  const angle = worldRotationOf(M);
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  return M[1] * -sin + M[4] * cos;
}

export interface ReparentResult {
  parentId: string | null;
  local: PropValues;
}

/**
 * 换父并留住当时的世界姿态：
 *   新局部矩阵 = inverse(新父世界矩阵) * 当前世界矩阵
 * 再做 TRS 分解。出现以下情况拒绝并保留原层级（调用方负责不修改文档）：
 * 1. 自引用或层级成环（CycleError）
 * 2. 新父世界矩阵不可逆（SingularMatrixError，通常新父链上有零缩放）
 * 3. 求出的局部矩阵含剪切，TRS 无法表达（ShearUnsupportedError）
 */
export function reparentPreserveWorld(
  doc: SceneDocument,
  objectId: string,
  newParentId: string | null,
  views?: Record<string, ObjectView>,
): ReparentResult {
  if (newParentId === objectId) {
    throw new CycleError('不能把对象的父级设为它自己');
  }
  if (newParentId !== null && !doc.objects[newParentId]) {
    throw new Error('目标父级不存在');
  }
  if (isDescendant(doc.objects, objectId, newParentId)) {
    throw new CycleError();
  }

  const allViews = views ?? computeViews(doc);
  const currentView = allViews[objectId];
  if (!currentView) {
    throw new Error('被移动的对象不存在');
  }
  const world = currentView.world;

  const parentWorld =
    newParentId === null ? null : allViews[newParentId]?.world ?? null;
  const newLocalMat =
    parentWorld === null ? world : multiply(invert(parentWorld), world);

  const trs = decomposeTRS(newLocalMat);
  return {
    parentId: newParentId,
    local: trsToValues(trs),
  };
}

export function trsToValues(t: LocalTRS): PropValues {
  return {
    tx: t.tx,
    ty: t.ty,
    rotation: t.rotation,
    scaleX: t.scaleX,
    scaleY: t.scaleY,
  };
}

/** 把世界坐标点变换到对象局部坐标（零缩放时抛 SingularMatrixError） */
export function worldToLocal(
  view: ObjectView,
  worldPoint: Vec2,
): Vec2 {
  const inv = invert(view.world);
  return {
    x: inv[0] * worldPoint.x + inv[1] * worldPoint.y + inv[2],
    y: inv[3] * worldPoint.x + inv[4] * worldPoint.y + inv[5],
  };
}

/** 取对象某个属性的默认值（无关键帧属性播放时使用） */
export function defaultPropValue(prop: AnimatableProp): number {
  return DEFAULT_LOCAL[prop];
}
