import { describe, expect, it } from 'vitest';
import {
  decomposeTRS,
  identity,
  invert,
  localMatrix,
  multiply,
  rotation,
  scaling,
  ShearUnsupportedError,
  SingularMatrixError,
  transformPoint,
  translation,
} from './math2d';

describe('矩阵基础', () => {
  it('矩阵乘法满足单位元与结合顺序', () => {
    const A = translation(10, 20);
    expect(multiply(A, identity())).toEqual(A);
    expect(multiply(identity(), A)).toEqual(A);

    const p = { x: 1, y: 1 };
    const M = multiply(translation(10, 20), rotation(Math.PI / 2));
    // 先旋转（屏幕坐标下 (1,1) -> (-1,1)），再平移
    expect(transformPoint(M, p)).toEqual({ x: 9, y: 21 });
  });

  it('局部矩阵严格按 T*R*S 合成：先缩放、再旋转、后平移', () => {
    const M = localMatrix({ tx: 5, ty: 7, rotation: 0, scaleX: 2, scaleY: 3 });
    // 原点不受缩放影响，落在平移位置
    expect(transformPoint(M, { x: 0, y: 0 })).toEqual({ x: 5, y: 7 });
    // (1,1) 先缩放 (2,3)，无旋转，再平移
    expect(transformPoint(M, { x: 1, y: 1 })).toEqual({ x: 7, y: 10 });

    const R = localMatrix({ tx: 0, ty: 0, rotation: Math.PI / 2, scaleX: 2, scaleY: 2 });
    const got = transformPoint(R, { x: 1, y: 0 });
    expect(got.x).toBeCloseTo(0, 10);
    expect(got.y).toBeCloseTo(2, 10);
  });

  it('仿射矩阵求逆与还原', () => {
    const M = localMatrix({ tx: 12, ty: -8, rotation: 0.7, scaleX: 2.5, scaleY: -1.5 });
    const inv = invert(M);
    const back = multiply(inv, M);
    for (let i = 0; i < 9; i++) {
      expect(back[i]).toBeCloseTo(identity()[i], 10);
    }
  });

  it('零缩放线性部分不可逆时抛 SingularMatrixError', () => {
    const M = multiply(translation(3, 4), scaling(0, 0));
    expect(() => invert(M)).toThrow(SingularMatrixError);
    const M2 = multiply(translation(3, 4), scaling(0, 2));
    expect(() => invert(M2)).toThrow(SingularMatrixError);
  });
});

describe('TRS 分解', () => {
  it('任意 TRS 矩阵分解后可重构（含大角度、负缩放）', () => {
    const cases = [
      { tx: 30, ty: -40, rotation: 0.6, scaleX: 2, scaleY: 3 },
      { tx: -10, ty: 12, rotation: Math.PI * 2.7, scaleX: 1.5, scaleY: 1.5 },
      { tx: 0, ty: 0, rotation: -1.2, scaleX: -2, scaleY: 2 },
      { tx: 5, ty: 5, rotation: 2.3, scaleX: -1, scaleY: -1 },
    ];
    for (const c of cases) {
      const M = localMatrix(c);
      const t = decomposeTRS(M);
      const rebuilt = localMatrix(t);
      for (let i = 0; i < 6; i++) {
        expect(rebuilt[i]).toBeCloseTo(M[i], 6);
      }
      expect(t.tx).toBeCloseTo(c.tx, 6);
      expect(t.ty).toBeCloseTo(c.ty, 6);
    }
  });

  it('单轴零缩放可由另一轴恢复旋转角', () => {
    const M = localMatrix({ tx: 9, ty: 8, rotation: 0.9, scaleX: 0, scaleY: 2 });
    const t = decomposeTRS(M);
    expect(t.scaleX).toBeCloseTo(0, 6);
    expect(t.scaleY).toBeCloseTo(2, 6);
    expect(t.rotation).toBeCloseTo(0.9, 6);
    expect(t.tx).toBeCloseTo(9, 6);
  });

  it('双轴零缩放拒绝分解', () => {
    const M = multiply(translation(1, 2), scaling(0, 0));
    expect(() => decomposeTRS(M)).toThrow(SingularMatrixError);
  });

  it('含剪切的矩阵拒绝 TRS 分解', () => {
    // 列向量不正交 => 剪切
    const shear: number[] = [1, 0.5, 10, 0, 1, 20, 0, 0, 1];
    expect(() => decomposeTRS(shear as never)).toThrow(ShearUnsupportedError);
  });
});
