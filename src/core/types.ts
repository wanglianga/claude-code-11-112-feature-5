import type { Mat3, Vec2 } from './math2d';

/** 可设置关键帧的局部属性 */
export type AnimatableProp = 'tx' | 'ty' | 'rotation' | 'scaleX' | 'scaleY';

export const ANIMATABLE_PROPS: readonly AnimatableProp[] = [
  'tx',
  'ty',
  'rotation',
  'scaleX',
  'scaleY',
];

export type PropValues = Record<AnimatableProp, number>;

/** 单个时间点上的关键帧：仅记录被显式设置的属性；同一对象同一时刻重复记录即覆盖 */
export interface Keyframe {
  time: number;
  values: Partial<PropValues>;
}

/** 稳定编号的场景对象 */
export interface SceneObject {
  id: string;
  name: string;
  /** 父对象稳定编号；null 表示场景根 */
  parentId: string | null;
  /** 绘制顺序：值小的先画（在下层） */
  order: number;
  /** 局部 TRS：先缩放、再旋转、后平移 */
  local: PropValues;
  /** 关键帧按 time 升序保存 */
  keyframes: Keyframe[];
  /** 过程化矢量图形定义（内置，无外部素材） */
  shape: ShapeDef;
  /** 背景标记：背景独立成根，不受角色躯干移动影响 */
  isBackground?: boolean;
}

export interface SceneDocument {
  /** 文档稳定编号（IndexedDB 主键） */
  docId: string;
  name: string;
  objects: Record<string, SceneObject>;
  /** 根级绘制顺序（对象 id，值小的先画） */
  rootOrder: string[];
  /** 播放时长（秒） */
  duration: number;
  version: number;
}

/** 过程化矢量图形：全部坐标定义在对象自身局部坐标系（原点为变换中心） */
export type ShapeDef =
  | { kind: 'ellipse'; rx: number; ry: number; fill: string; stroke?: string; lineWidth?: number }
  | { kind: 'rect'; w: number; h: number; radius?: number; fill: string; stroke?: string; lineWidth?: number }
  | { kind: 'capsule'; w: number; h: number; pivot?: 'center' | 'top'; fill: string; stroke?: string; lineWidth?: number }
  | {
      kind: 'polygon';
      points: Vec2[];
      fill: string;
      stroke?: string;
      lineWidth?: number;
    }
  | {
      kind: 'group';
      fill: string;
      stroke?: string;
      lineWidth?: number;
      children: Array<
        | { shape: Exclude<ShapeDef, { kind: 'group' }>; offset?: Vec2 }
        | { path: Vec2[]; closed: boolean; fill?: string; stroke?: string; lineWidth?: number; offset?: Vec2 }
      >;
    };

/** 运行期计算出的对象视图：局部值 + 世界矩阵 + 世界坐标，供 UI 与测试核对 */
export interface ObjectView {
  id: string;
  name: string;
  parentId: string | null;
  order: number;
  local: PropValues;
  world: Mat3;
  /** 局部原点在世界坐标下的位置 */
  worldPosition: Vec2;
  /** 世界旋转角（连续值，不做最短角归一） */
  worldRotation: number;
  /** 世界缩放（带符号） */
  worldScaleX: number;
  worldScaleY: number;
  isBackground: boolean;
}

export interface HitResult {
  id: string;
  /** 命中点在该对象局部坐标系中的坐标 */
  localPoint: Vec2;
  /** 命中点的世界坐标 */
  worldPoint: Vec2;
}
