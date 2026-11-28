/**
 * 2D 仿射变换数学（3x3 矩阵，行主序存储）
 *
 * 矩阵布局：
 * | a b c |
 * | d e f |
 * | g h i |
 *
 * 本工作台只使用 2D 仿射变换（g=0, h=0, i=1），
 * 局部矩阵统一按 T(平移) * R(旋转) * S(缩放) 合成，
 * 即“先缩放、再旋转、后平移”。
 */

export type Mat3 = [
  number, number, number,
  number, number, number,
  number, number, number,
];

export interface Vec2 {
  x: number;
  y: number;
}

/** 角度/距离比较容差（相对量纲） */
export const EPS = 1e-9;

export function identity(): Mat3 {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

/** 矩阵乘法 A * B（先应用 B，再应用 A） */
export function multiply(A: Mat3, B: Mat3): Mat3 {
  const out = new Array(9).fill(0) as Mat3;
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) {
        sum += A[row * 3 + k] * B[k * 3 + col];
      }
      out[row * 3 + col] = sum;
    }
  }
  return out;
}

export function translation(tx: number, ty: number): Mat3 {
  return [1, 0, tx, 0, 1, ty, 0, 0, 1];
}

/** 旋转矩阵，rad 为屏幕坐标下的角度（y 轴向下，正值视觉上顺时针） */
export function rotation(rad: number): Mat3 {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

export function scaling(sx: number, sy: number): Mat3 {
  return [sx, 0, 0, 0, sy, 0, 0, 0, 1];
}

export function transformPoint(M: Mat3, p: Vec2): Vec2 {
  return {
    x: M[0] * p.x + M[1] * p.y + M[2],
    y: M[3] * p.x + M[4] * p.y + M[5],
  };
}

/** 仅作用于向量（不含平移），用于指针位移换算 */
export function transformVector(M: Mat3, v: Vec2): Vec2 {
  return {
    x: M[0] * v.x + M[1] * v.y,
    y: M[3] * v.x + M[4] * v.y,
  };
}

export class SingularMatrixError extends Error {
  constructor(message = '矩阵不可逆（线性部分行列式为 0，通常由零缩放导致）') {
    super(message);
    this.name = 'SingularMatrixError';
  }
}

export class ShearUnsupportedError extends Error {
  constructor(message = '目标变换含剪切分量，本工具仅支持 平移*旋转*缩放（TRS）分解') {
    super(message);
    this.name = 'ShearUnsupportedError';
  }
}

/** 仿射矩阵求逆；线性部分奇异时抛 SingularMatrixError */
export function invert(M: Mat3): Mat3 {
  const a = M[0];
  const b = M[1];
  const c = M[2];
  const d = M[3];
  const e = M[4];
  const f = M[5];
  const det = a * e - b * d;
  if (Math.abs(det) <= EPS) {
    throw new SingularMatrixError();
  }
  const invDet = 1 / det;
  const ia = e * invDet;
  const ib = -b * invDet;
  const id = -d * invDet;
  const ie = a * invDet;
  // 逆矩阵平移部分 = -invLinear * t
  const ic = -(ia * c + ib * f);
  const iF = -(id * c + ie * f);
  return [ia, ib, ic, id, ie, iF, 0, 0, 1];
}

export interface LocalTRS {
  tx: number;
  ty: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
}

/** 局部矩阵 = T * R * S（先缩放、再旋转、后平移） */
export function localMatrix(t: LocalTRS): Mat3 {
  return multiply(
    translation(t.tx, t.ty),
    multiply(rotation(t.rotation), scaling(t.scaleX, t.scaleY)),
  );
}

/**
 * 把任意仿射矩阵分解为 T*R*S。
 * - 列向量 u=(a,d)、v=(b,e) 必须正交，否则判定为剪切并拒绝；
 * - 单轴零缩放时由另一轴恢复旋转角；
 * - 双轴均为零缩放时姿态不可确定，抛 SingularMatrixError；
 * - 允许负缩放（镜像），旋转角仍可唯一恢复。
 */
export function decomposeTRS(M: Mat3): LocalTRS {
  const u: Vec2 = { x: M[0], y: M[3] };
  const v: Vec2 = { x: M[1], y: M[4] };
  const lenU = Math.hypot(u.x, u.y);
  const lenV = Math.hypot(v.x, v.y);

  if (lenU <= EPS && lenV <= EPS) {
    throw new SingularMatrixError('双轴缩放均为 0，无法恢复旋转与平移之外的姿态');
  }

  // 正交性检查（相对容差）
  const dot = u.x * v.x + u.y * v.y;
  const scale = Math.max(lenU * lenV, EPS);
  if (Math.abs(dot) > 1e-7 * scale) {
    throw new ShearUnsupportedError();
  }

  let angle: number;
  let sx: number;
  if (lenU > EPS) {
    angle = Math.atan2(u.y, u.x);
    sx = lenU;
  } else {
    // u 为零向量：v = R * (0, sy) = (-sin*sy, cos*sy)
    angle = Math.atan2(-v.x, v.y);
    sx = 0;
  }

  // sy 带符号：v 在 R*e2 方向上的投影
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const sy = v.x * -sin + v.y * cos;

  const result: LocalTRS = {
    tx: M[2],
    ty: M[5],
    rotation: angle,
    scaleX: sx,
    scaleY: sy,
  };

  // 重构校验，防止数值上“接近正交”但实际带剪切的矩阵蒙混过关
  const reconstructed = localMatrix(result);
  for (let i = 0; i < 6; i++) {
    const ref = Math.max(Math.abs(M[i]), 1);
    if (Math.abs(reconstructed[i] - M[i]) > 1e-6 * ref) {
      throw new ShearUnsupportedError();
    }
  }
  return result;
}

export function approxEqual(a: number, b: number, tol = 1e-6): boolean {
  return Math.abs(a - b) <= tol;
}
