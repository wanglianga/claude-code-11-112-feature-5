import type { Vec2 } from './math2d';
import type { PropValues, SceneDocument, SceneObject, ShapeDef } from './types';

/**
 * 内置矢量角色工厂。
 *
 * 角色完全由过程化矢量图形组成（椭圆/圆角矩形/胶囊/多边形），
 * 不依赖任何外部素材库或渲染服务。
 *
 * 层级（稳定编号）：
 *   bg-ground（独立根，背景）
 *   pelvis（髋部根）
 *   ├─ torso（躯干）
 *   │  ├─ head（头）
 *   │  ├─ upper-arm-l / upper-arm-r（上臂，枢轴在肩）
 *   │  │  └─ forearm-l / forearm-r（前臂，枢轴在肘）
 *   │  │     └─ hand-l / hand-r（手掌，枢轴在腕）
 *   │  └─ thigh-l / thigh-r（大腿）
 *   │     └─ shin-l / shin-r（小腿）
 *   └─ （髋部本身作为身体根）
 *
 * 关键约束：背景是独立根，移动躯干不会拖动背景；
 * 拖手掌只改变手掌局部 TRS，移动躯干则带着整条手臂后代一起走。
 */

let orderCounter = 0;

const PALETTE = {
  bg: '#f4f1ea',
  ground: '#d9d2c3',
  skin: '#f2c9a0',
  skinStroke: '#c99a6b',
  shirt: '#4f7db3',
  shirtStroke: '#355a86',
  pants: '#3d4a5c',
  pantsStroke: '#2a3340',
  hand: '#eebc8f',
};

function localAt(tx: number, ty: number): PropValues {
  return { tx, ty, rotation: 0, scaleX: 1, scaleY: 1 };
}

function nextOrder(): number {
  orderCounter += 1;
  return orderCounter;
}

interface BuildOpts {
  id: string;
  name: string;
  parentId: string | null;
  local: PropValues;
  shape: ShapeDef;
  isBackground?: boolean;
}

function buildObject(opts: BuildOpts): SceneObject {
  return {
    id: opts.id,
    name: opts.name,
    parentId: opts.parentId,
    order: nextOrder(),
    local: opts.local,
    keyframes: [],
    shape: opts.shape,
    isBackground: opts.isBackground,
  };
}

type PrimitiveShape = Exclude<ShapeDef, { kind: 'group' }>;

function capsule(w: number, h: number, fill: string, stroke: string, pivot: 'center' | 'top' = 'center'): PrimitiveShape {
  return { kind: 'capsule', w, h, pivot, fill, stroke, lineWidth: 2 };
}

function ellipse(rx: number, ry: number, fill: string, stroke?: string): PrimitiveShape {
  return { kind: 'ellipse', rx, ry, fill, stroke, lineWidth: stroke ? 2 : 0 };
}

function rect(w: number, h: number, radius: number, fill: string, stroke?: string): PrimitiveShape {
  return { kind: 'rect', w, h, radius, fill, stroke, lineWidth: stroke ? 2 : 0 };
}

/**
 * 创建初始文档。坐标采用屏幕坐标系：x 向右、y 向下、角度正值视觉顺时针，
 * 原点在画布左上，画布尺寸变化时文档坐标不变（详情面板会明示该约定）。
 */
export function createInitialDocument(): SceneDocument {
  orderCounter = 0;

  const objects: Record<string, SceneObject> = {};
  const put = (o: SceneObject): SceneObject => {
    objects[o.id] = o;
    return o;
  };

  // ---- 背景：独立根，与角色无父子关系 ----
  const ground = put(
    buildObject({
      id: 'bg-ground',
      name: '背景地面',
      parentId: null,
      local: localAt(0, 0),
      isBackground: true,
      shape: rect(960, 560, 0, PALETTE.bg),
    }),
  );
  // 地面上的装饰山形（背景的子节点，同样独立于角色）
  put(
    buildObject({
      id: 'bg-hill',
      name: '背景山丘',
      parentId: ground.id,
      local: localAt(720, 470),
      isBackground: true,
      shape: {
        kind: 'polygon',
        points: [
          { x: -220, y: 90 },
          { x: -70, y: -80 },
          { x: 40, y: 30 },
          { x: 130, y: -40 },
          { x: 230, y: 90 },
        ],
        fill: PALETTE.ground,
      },
    }),
  );

  // ---- 角色根：髋部 ----
  const pelvis = put(
    buildObject({
      id: 'pelvis',
      name: '髋部（角色根）',
      parentId: null,
      local: localAt(430, 360),
      shape: ellipse(46, 30, PALETTE.pants, PALETTE.pantsStroke),
    }),
  );

  const torso = put(
    buildObject({
      id: 'torso',
      name: '躯干',
      parentId: pelvis.id,
      // 躯干枢轴在底部（与髋部衔接处），图形向上生长
      local: localAt(0, -18),
      shape: capsule(110, 150, PALETTE.shirt, PALETTE.shirtStroke, 'top'),
    }),
  );

  put(
    buildObject({
      id: 'head',
      name: '头部',
      parentId: torso.id,
      local: localAt(0, -140),
      shape: {
        kind: 'group',
        fill: PALETTE.skin,
        stroke: PALETTE.skinStroke,
        lineWidth: 2,
        children: [
          { shape: ellipse(34, 38, PALETTE.skin, PALETTE.skinStroke) },
          { shape: ellipse(5, 5, '#3a2a1a'), offset: { x: -12, y: -6 } },
          { shape: ellipse(5, 5, '#3a2a1a'), offset: { x: 12, y: -6 } },
        ],
      },
    }),
  );

  // ---- 手臂：上臂(肩枢轴) -> 前臂(肘枢轴) -> 手掌(腕枢轴) ----
  buildArm(put, torso.id, 'l', -62, -118, 1);
  buildArm(put, torso.id, 'r', 62, -118, -1);

  // ---- 腿：大腿(髋枢轴) -> 小腿(膝枢轴) ----
  buildLeg(put, pelvis.id, 'l', -24, 18);
  buildLeg(put, pelvis.id, 'r', 24, 18);

  const rootOrder = Object.values(objects)
    .filter((o) => o.parentId === null)
    .sort((a, b) => a.order - b.order)
    .map((o) => o.id);

  return {
    docId: 'default-document',
    name: '内置人偶角色',
    objects,
    rootOrder,
    duration: 5,
    version: 1,
  };
}

function buildArm(
  put: (o: SceneObject) => SceneObject,
  torsoId: string,
  side: 'l' | 'r',
  shoulderX: number,
  shoulderY: number,
  dir: number,
): void {
  const label = side === 'l' ? '左' : '右';
  const upper = put(
    buildObject({
      id: `upper-arm-${side}`,
      name: `${label}上臂`,
      parentId: torsoId,
      // 枢轴在肩；胶囊沿 +y 生长（屏幕向下），手臂自然下垂
      local: localAt(shoulderX, shoulderY),
      shape: capsule(26, 92, PALETTE.shirt, PALETTE.shirtStroke, 'top'),
    }),
  );
  const forearm = put(
    buildObject({
      id: `forearm-${side}`,
      name: `${label}前臂`,
      parentId: upper.id,
      // 肘位于上臂末端
      local: localAt(0, 92),
      shape: capsule(22, 84, PALETTE.skin, PALETTE.skinStroke, 'top'),
    }),
  );
  put(
    buildObject({
      id: `hand-${side}`,
      name: `${label}手掌`,
      parentId: forearm.id,
      // 腕位于前臂末端；dir 仅用于手指朝向的微调，不影响层级
      local: localAt(0, 84),
      shape: {
        kind: 'polygon',
        points: handPoints(dir),
        fill: PALETTE.hand,
        stroke: PALETTE.skinStroke,
        lineWidth: 2,
      },
    }),
  );
}

function handPoints(dir: number): Vec2[] {
  // 腕部为原点，手掌向 +y 延伸
  const base: Vec2[] = [
    { x: -11, y: 0 },
    { x: 11, y: 0 },
    { x: 12, y: 20 },
    { x: 7 * dir, y: 30 },
    { x: 0, y: 26 },
    { x: -7 * dir, y: 30 },
    { x: -12, y: 20 },
  ];
  return base;
}

function buildLeg(
  put: (o: SceneObject) => SceneObject,
  pelvisId: string,
  side: 'l' | 'r',
  hipX: number,
  hipY: number,
): void {
  const label = side === 'l' ? '左' : '右';
  const thigh = put(
    buildObject({
      id: `thigh-${side}`,
      name: `${label}大腿`,
      parentId: pelvisId,
      local: localAt(hipX, hipY),
      shape: capsule(30, 104, PALETTE.pants, PALETTE.pantsStroke, 'top'),
    }),
  );
  put(
    buildObject({
      id: `shin-${side}`,
      name: `${label}小腿`,
      parentId: thigh.id,
      local: localAt(0, 104),
      shape: capsule(26, 100, PALETTE.pants, PALETTE.pantsStroke, 'top'),
    }),
  );
}

// ---------------------------------------------------------------------------
// 导出验证载体：角色由左走右再完全离开画布的演示场景
// ---------------------------------------------------------------------------

/**
 * 一个可复现“走出画布”的演示场景，供导出/导入验证使用：
 * - 小人（带半透明描边胶囊，用于核半透明边也保留 alpha>0）从画布左侧走入，
 *   向右行走，最后整幅走出右侧画布完全消失；
 * - 从 t=1.6s 起角色完全在画布外，产生若干“空帧”；空帧仍有持续时长，
 *   回放时要能看到一段“空屏”而不是被时间轴直接跳过。
 *
 * 关键帧故意用非整帧倍数的时段（如 0 → 2.7s 后导出），
 * 配合“末尾不足一帧不补”的规则核对帧数与时长。
 */
export function createWalkOffDocument(): SceneDocument {
  const objects: Record<string, SceneObject> = {};
  let order = 0;
  const put = (o: SceneObject): SceneObject => {
    objects[o.id] = o;
    order += 1;
    return o;
  };

  put({
    id: 'walk-bg',
    name: '演示背景',
    parentId: null,
    order: order,
    local: { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 },
    keyframes: [],
    shape: { kind: 'rect', w: 960, h: 560, fill: '#f4f1ea' },
    isBackground: true,
  });

  // 角色根：从画布左侧外开始，向右走并最终完全离开画布
  put({
    id: 'walk-root',
    name: '行走小人',
    parentId: null,
    order: order,
    local: { tx: -80, ty: 300, rotation: 0, scaleX: 1, scaleY: 1 },
    keyframes: [
      { time: 0, values: { tx: -80, ty: 300 } },
      { time: 1.2, values: { tx: 480, ty: 300 } },
      { time: 2.0, values: { tx: 1040, ty: 300 } },
      { time: 2.7, values: { tx: 1040, ty: 300 } },
    ],
    shape: {
      kind: 'group',
      fill: '#4f7db3',
      stroke: 'rgba(53, 90, 134, 0.6)',
      lineWidth: 3,
      children: [
        { shape: { kind: 'capsule', w: 56, h: 150, pivot: 'center', fill: '#4f7db3', stroke: 'rgba(53, 90, 134, 0.6)', lineWidth: 3 }, offset: { x: 0, y: -30 } },
        { shape: { kind: 'ellipse', rx: 30, ry: 34, fill: '#f2c9a0', stroke: 'rgba(201, 154, 107, 0.6)', lineWidth: 3 }, offset: { x: 0, y: -130 } },
        { shape: { kind: 'capsule', w: 22, h: 100, pivot: 'center', fill: '#3d4a5c', stroke: 'rgba(42, 51, 64, 0.6)', lineWidth: 3 }, offset: { x: -18, y: 70 } },
        { shape: { kind: 'capsule', w: 22, h: 100, pivot: 'center', fill: '#3d4a5c', stroke: 'rgba(42, 51, 64, 0.6)', lineWidth: 3 }, offset: { x: 18, y: 70 } },
      ],
    },
  });

  return {
    docId: 'walk-off-document',
    name: '走出画布演示',
    objects,
    rootOrder: Object.values(objects)
      .filter((o) => o.parentId === null)
      .sort((a, b) => a.order - b.order)
      .map((o) => o.id),
    duration: 3,
    version: 1,
  };
}
