/**
 * Node 侧测试渲染器：用 @napi-rs/canvas（Skia）提供与浏览器一致的 2D 上下文。
 * 只在测试与离线校验中使用，生产构建不打包该依赖。
 */
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { createRendererFromCanvas, type FrameRenderer } from '../core/exportRenderer';

export function createNodeRenderer(): FrameRenderer & { dispose(): void } {
  const canvases: Canvas[] = [];
  const renderer = createRendererFromCanvas((width: number, height: number) => {
    const canvas = createCanvas(width, height);
    canvases.push(canvas);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return {
      ctx: ctx as unknown as {
        setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
        getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray };
      },
      readPixels: () => ctx.getImageData(0, 0, width, height).data,
    };
  });
  return Object.assign(renderer, {
    dispose: () => {
      canvases.length = 0;
    },
  });
}
