/**
 * 导出帧渲染器：把采样后的场景画到离屏画布，取回未预乘的 RGBA。
 *
 * 浏览器实现使用 DOM canvas；测试/离线校验使用注入的渲染后端（@napi-rs/canvas）。
 * 两条路径都经过同一套 drawSceneObjects，导出的像素因此可复现。
 */
import type { ObjectView, SceneDocument } from './types';
import { drawSceneObjects } from './renderer';

export type FrameRenderer = (
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  width: number,
  height: number,
  transparent: boolean,
) => Uint8Array;

/**
 * 全透明像素的 RGB 归零：getImageData 在 alpha=0 处可能残留无意义 RGB，
 * 归零后导出与参考完全一致，且不会在 PNG 里留下“看不见但存在”的杂色。
 * 只影响 alpha=0 像素，不会改变任何可见像素，也不会“造点”。
 */
export function canonicalizePixels(rgba: Uint8Array): Uint8Array {
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) {
      rgba[i] = 0;
      rgba[i + 1] = 0;
      rgba[i + 2] = 0;
    }
  }
  return rgba;
}

interface Canvas2DLike {
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray };
}

export interface RawCanvasFactory {
  (width: number, height: number): {
    ctx: Canvas2DLike;
    readPixels(): Uint8ClampedArray;
  };
}

/** 用任意 canvas 工厂构造渲染器（浏览器与 Node 各注入一份） */
export function createRendererFromCanvas(factory: RawCanvasFactory): FrameRenderer {
  return (doc, views, width, height, transparent) => {
    const { ctx, readPixels } = factory(width, height);
    drawSceneObjects(ctx as unknown as CanvasRenderingContext2D, doc, views, width, height, {
      includeBackground: !transparent,
      clearColor: transparent ? null : '#ffffff',
    });
    const data = readPixels();
    if (data.length !== width * height * 4) {
      throw new Error(`渲染像素长度异常：${data.length}，期望 ${width * height * 4}`);
    }
    const rgba = new Uint8Array(width * height * 4);
    rgba.set(data);
    return canonicalizePixels(rgba);
  };
}

/** 浏览器默认渲染器：每次导出复用一个离屏画布以免反复分配 */
export function createBrowserFrameRenderer(): FrameRenderer {
  if (typeof document === 'undefined') {
    throw new Error('当前环境没有 DOM，无法使用浏览器帧渲染器');
  }
  let canvas: HTMLCanvasElement | null = null;
  let ctx: CanvasRenderingContext2D | null = null;
  return createRendererFromCanvas((width, height) => {
    if (!canvas) {
      canvas = document.createElement('canvas');
      const created = canvas.getContext('2d', { willReadFrequently: true });
      if (!created) throw new Error('无法获取 2D 画布上下文');
      ctx = created;
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const localCtx = ctx!;
    // 每帧重置变换，避免上一帧绘制对象时留下的 setTransform 影响本帧清屏
    localCtx.setTransform(1, 0, 0, 1, 0, 0);
    return {
      ctx: localCtx,
      readPixels: () => localCtx.getImageData(0, 0, width, height).data,
    };
  });
}
