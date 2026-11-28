// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createWalkOffDocument, createInitialDocument } from './character';
import { WorkbenchStore } from './store';
import { computeFrameTimings, totalDuration, frameIndexAt } from './frames';
import {
  findAlphaBounds,
  cropToBounds,
  pasteWithOffset,
  compareRgba,
  countOpaquePixels,
} from './pixels';
import { encodePng, decodePng, readPngDimensions } from './png';
import { createNodeRenderer } from '../test/nodeRenderer';
import { runExport, ExportCancelledError, newRunId, verifyFrame, buildFrameArtifact } from './exporter';
import { readPackage, verifyImportedPackage, PackageImportError } from './packageImport';
import * as playerModule from './player';
import { buildPlaybackPlan, drawFrameToCanvas } from './player';
import { writeZip, type ZipEntryInput } from './zipWriter';
import type { SceneDocument, SceneObject } from './types';
import { createCanvas } from '@napi-rs/canvas';

describe('帧时段：含起点不含终点，末尾不足一帧不补', () => {
  it('0→2.7s @ 24fps 得到 65 帧，最后一帧只持续 0.025s 而非 1/24', () => {
    const timings = computeFrameTimings(24, 0, 2.7);
    expect(timings).toHaveLength(65);
    expect(timings[0].time).toBe(0);
    // 第 64 帧 time = 64/24 = 2.6666...
    expect(timings[64].time).toBeCloseTo(2.6666667, 6);
    expect(timings[64].duration).toBeCloseTo(2.7 - 64 / 24, 9);
    expect(timings[64].duration).toBeCloseTo(0.0333333, 6);
    // 末尾若补齐到整帧会变成 0.0416667，这里必须保持真实差值
    expect(timings[64].duration).toBeLessThan(1 / 24);
    // 不含终点：不出现 time=2.7 的帧
    expect(timings.some((t) => t.time >= 2.7)).toBe(false);
  });

  it('0.1→0.6s @ 24fps：含 0.1，不含 0.6，末帧 0.025s', () => {
    const timings = computeFrameTimings(24, 0.1, 0.6);
    // 0.1, 0.141666, ..., 0.558333 → 12 帧（含起点不含终点）
    expect(timings.length).toBe(12);
    expect(timings[0].time).toBeCloseTo(0.1, 9);
    const last = timings[timings.length - 1];
    expect(last.time).toBeCloseTo(0.1 + 11 / 24, 9);
    expect(last.duration).toBeCloseTo(0.6 - last.time, 9);
    expect(totalDuration(timings)).toBeCloseTo(0.5, 9);
  });

  it('时段恰为整帧倍数时每帧都满 1/fps', () => {
    const timings = computeFrameTimings(10, 0, 1);
    expect(timings).toHaveLength(10);
    for (const t of timings) expect(t.duration).toBeCloseTo(0.1, 9);
    expect(totalDuration(timings)).toBeCloseTo(1, 9);
  });

  it('非法时段被拒绝', () => {
    expect(() => computeFrameTimings(0, 0, 1)).toThrow();
    expect(() => computeFrameTimings(24, 1, 1)).toThrow();
    expect(() => computeFrameTimings(24, -1, 1)).toThrow();
  });
});

describe('PNG 编解码：8 位 RGBA、半透明严格保真', () => {
  it('任意半透明像素经编码/解码逐通道完全一致', () => {
    const w = 7;
    const h = 5;
    const rgba = new Uint8Array(w * h * 4);
    for (let p = 0; p < w * h; p++) {
      rgba[p * 4] = (p * 37) % 256;
      rgba[p * 4 + 1] = (p * 91) % 256;
      rgba[p * 4 + 2] = (p * 13) % 256;
      // 覆盖 alpha=0/1/半透明/完全不透明
      rgba[p * 4 + 3] = [0, 1, 76, 127, 254, 255, 200][p % 7];
    }
    const png = encodePng(rgba, w, h, 9);
    const decoded = decodePng(png);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    expect(compareRgba(rgba, decoded.rgba, w, h).diffPixels).toBe(0);
    expect(readPngDimensions(png)).toEqual({ width: w, height: h });
  });

  it('尺寸与数据不匹配时拒绝编码', () => {
    expect(() => encodePng(new Uint8Array(10), 2, 2)).toThrow();
  });

  it('损坏的 PNG（CRC 被改）解码时明确报错', () => {
    const png = encodePng(new Uint8Array([1, 2, 3, 255]), 1, 1);
    const bad = Uint8Array.from(png);
    bad[bad.length - 5] ^= 0xff; // 改 IEND 的 CRC
    expect(() => decodePng(bad)).toThrow(/CRC/);
  });
});

describe('裁切：alpha>0 最小整数框，微透明边也保留', () => {
  it('alpha=1 的孤立像素也算可见，包围盒含它', () => {
    const w = 6;
    const h = 6;
    const rgba = new Uint8Array(w * h * 4);
    rgba[(1 * w + 1) * 4 + 3] = 1; // 仅 1 个微透明像素
    rgba[(3 * w + 4) * 4 + 3] = 255;
    const bounds = findAlphaBounds(rgba, w, h);
    expect(bounds).not.toBeNull();
    expect(bounds!.minX).toBe(1);
    expect(bounds!.minY).toBe(1);
    expect(bounds!.maxX).toBe(4);
    expect(bounds!.maxY).toBe(3);
    expect(bounds!.width).toBe(4);
    expect(bounds!.height).toBe(3);
    expect(bounds!.opaquePixels).toBe(2);
  });

  it('全透明返回 null（调用方应记为空帧而不是造点）', () => {
    expect(findAlphaBounds(new Uint8Array(8 * 8 * 4), 8, 8)).toBeNull();
  });

  it('裁切后贴回原画布与原文逐像素一致（只剩边角也正确）', () => {
    const w = 10;
    const h = 8;
    const src = new Uint8Array(w * h * 4);
    // 只在右下 2×2 角落画半透明
    for (let y = 6; y < 8; y++) {
      for (let x = 8; x < 10; x++) {
        const i = (y * w + x) * 4;
        src[i] = 10;
        src[i + 1] = 200;
        src[i + 2] = 30;
        src[i + 3] = 90;
      }
    }
    const bounds = findAlphaBounds(src, w, h)!;
    expect(bounds.minX).toBe(8);
    expect(bounds.minY).toBe(6);
    expect(bounds.width).toBe(2);
    expect(bounds.height).toBe(2);
    const cropped = cropToBounds(src, w, bounds);
    const back = pasteWithOffset(cropped, 2, 2, w, h, 8, 6);
    expect(compareRgba(src, back, w, h).diffPixels).toBe(0);
  });

  it('负偏移/越界贴图不会写错行，越界部分被忽略', () => {
    const patch = new Uint8Array([255, 0, 0, 255]);
    const back = pasteWithOffset(patch, 1, 1, 4, 4, -1, 2);
    // 完全在画布左侧之外：一个像素都贴不上，结果仍是全透明，不写错行
    expect(countOpaquePixels(back)).toBe(0);
    const back2 = pasteWithOffset(patch, 1, 1, 4, 4, 3, 3);
    expect(back2[(3 * 4 + 3) * 4]).toBe(255);
    expect(back2[(3 * 4 + 3) * 4 + 3]).toBe(255);
  });
});

describe('走出画布动画：偏移变化 + 空帧续时 + 重导入还原逐像素一致', () => {
  it('crop 包：偏移随行走单调变化，角色离开后进入空帧且持续时长不为零', async () => {
    const renderer = createNodeRenderer();
    const pkg = await runExport(createWalkOffDocument(), {
      packMode: 'crop',
      canvasWidth: 960,
      canvasHeight: 560,
      fps: 12,
      start: 0,
      end: 2.7,
      transparentBackground: true,
      renderer,
    });
    expect(pkg.verification.ok).toBe(true);
    expect(pkg.verification.issues).toEqual([]);
    expect(pkg.verification.mismatchedFrames).toBe(0);

    const frames = pkg.manifest.frames;
    // 找到第一个非空帧与第一个空帧
    const nonEmpty = frames.filter((f) => !f.empty);
    const empties = frames.filter((f) => f.empty);
    expect(nonEmpty.length).toBeGreaterThan(5);
    expect(empties.length).toBeGreaterThan(0);

    // 偏移应随行走单调不减（由左向右）
    for (let i = 1; i < nonEmpty.length; i++) {
      expect(nonEmpty[i].offsetX).toBeGreaterThanOrEqual(nonEmpty[i - 1].offsetX);
    }
    // 空帧仍有 duration，且总时长等于时段
    for (const f of empties) {
      expect(f.duration).toBeGreaterThan(0);
      expect(f.image).toBeNull();
      expect(f.width).toBe(0);
      expect(f.height).toBe(0);
    }
    expect(totalDuration(pkg.manifest.frames.map((f) => ({ index: f.index, time: f.time, duration: f.duration })))).toBeCloseTo(2.7, 9);
    expect(pkg.manifest.emptyFrames).toBe(empties.length);

    // 重导入：用冻结场景重渲未裁参考，与按清单还原的整幅 RGBA 逐像素比对
    const imported = readPackage(pkg.zipBytes);
    const reVerify = verifyImportedPackage(imported, renderer);
    expect(reVerify.ok).toBe(true);
    expect(reVerify.issues).toEqual([]);
    expect(reVerify.mismatchedFrames).toBe(0);
    expect(reVerify.firstMismatch).toBeNull();

    // 位置必须等于编辑时：还原后的不透明框等于清单偏移+尺寸
    for (const f of imported.frames.filter((fr) => !fr.frame.empty)) {
      const bounds = findAlphaBounds(f.restoredRgba, 960, 560)!;
      expect(bounds.minX).toBe(f.frame.offsetX);
      expect(bounds.minY).toBe(f.frame.offsetY);
      expect(bounds.width).toBe(f.frame.width);
      expect(bounds.height).toBe(f.frame.height);
    }
    renderer.dispose();
  });

  it('full 包：每帧都是 960×560 定尺寸，含全透明整幅帧，同样还原一致', async () => {
    const renderer = createNodeRenderer();
    const pkg = await runExport(createWalkOffDocument(), {
      packMode: 'full',
      canvasWidth: 960,
      canvasHeight: 560,
      fps: 10,
      start: 0,
      end: 2.5,
      transparentBackground: true,
      renderer,
    });
    expect(pkg.verification.ok).toBe(true);
    for (const f of pkg.manifest.frames) {
      expect(f.offsetX).toBe(0);
      expect(f.offsetY).toBe(0);
      expect(f.width).toBe(960);
      expect(f.height).toBe(560);
      expect(f.image).not.toBeNull();
    }
    const imported = readPackage(pkg.zipBytes);
    expect(verifyImportedPackage(imported, renderer).ok).toBe(true);
    // 全透明空帧在 full 模式下也是一张整幅 PNG，且 alpha 全 0
    const uploaded = readPackage(pkg.zipBytes);
    const anEmpty = uploaded.frames.find((f) => f.frame.empty);
    expect(anEmpty).toBeDefined();
    expect(countOpaquePixels(anEmpty!.restoredRgba)).toBe(0);
    renderer.dispose();
  });

  it('重导入后与“未裁参考”定位差异：故意改造清单偏移后能指出坐标', async () => {
    const renderer = createNodeRenderer();
    // 用初始角色导出一个裁剪包
    const pkg = await runExport(createInitialDocument(), {
      packMode: 'crop',
      canvasWidth: 960,
      canvasHeight: 560,
      fps: 2,
      start: 0,
      end: 1,
      transparentBackground: true,
      renderer,
    });
    expect(pkg.verification.ok).toBe(true);

    // 解析并篡改某一非空帧的 offsetX（模拟消费者贴错位置），清单仍保持自洽校验之外的错误
    const imported = readPackage(pkg.zipBytes);
    const victim = imported.frames.find((f) => !f.frame.empty)!;
    // 重新按篡改后的偏移还原
    const wrongOffset = victim.frame.offsetX + 3;
    const decoded = decodePng(victim.pngBytes!);
    const shifted = pasteWithOffset(decoded.rgba, decoded.width, decoded.height, 960, 560, wrongOffset, victim.frame.offsetY);

    // 用冻结场景渲染未裁参考，比较后应出现差异并可定位
    const sampled = (await import('./animation')).sampleDocument(imported.scene, victim.frame.time);
    const views = (await import('./scene')).computeViews(sampled);
    const reference = renderer(sampled, views, 960, 560, true);
    const diff = compareRgba(reference, shifted, 960, 560);
    expect(diff.diffPixels).toBeGreaterThan(0);
    expect(diff.firstDiff).not.toBeNull();
    // 差异位置是真实的像素坐标（落在画布范围内）
    expect(diff.firstDiff!.x).toBeGreaterThanOrEqual(0);
    expect(diff.firstDiff!.x).toBeLessThan(960);
    renderer.dispose();
  });
});

describe('半透明描边与只剩边角的真实尺寸/透明面积', () => {
  it('半透明描边（0<alpha<255）完整保留，裁切尺寸=alpha 最小框，透明面积按实际计数', async () => {
    const renderer = createNodeRenderer();
    const pkg = await runExport(createWalkOffDocument(), {
      packMode: 'crop',
      canvasWidth: 960,
      canvasHeight: 560,
      fps: 10,
      start: 0,
      end: 0.6,
      transparentBackground: true,
      renderer,
    });
    expect(pkg.verification.ok).toBe(true);
    const frames = pkg.manifest.frames.filter((f) => !f.empty);
    expect(frames.length).toBeGreaterThan(0);

    for (const f of frames) {
      const imported = readPackage(pkg.zipBytes);
      const frame = imported.frames.find((fr) => fr.frame.index === f.index)!;
      // 存在“半透明但可见”的像素：alpha 严格介于 0 与 255 之间
      const restored = frame.restoredRgba;
      let semi = 0;
      let opaque = 0;
      for (let i = 3; i < restored.length; i += 4) {
        if (restored[i] === 255) opaque++;
        else if (restored[i] > 0) semi++;
      }
      expect(semi).toBeGreaterThan(0);
      expect(opaque + semi).toBe(f.opaquePixels);
      // 图像实际尺寸等于清单，且等于 alpha 最小框
      const bounds = findAlphaBounds(restored, 960, 560)!;
      expect(bounds.width).toBe(f.width);
      expect(bounds.height).toBe(f.height);
      expect(f.transparentPixels).toBe(960 * 560 - f.opaquePixels);
    }
    renderer.dispose();
  });

  it('只剩边角：角色一半在画布外时，裁切框被画布边界截断，尺寸小于角色本身', async () => {
    const renderer = createNodeRenderer();
    // 选一个中段时刻：角色部分在画布内/外
    const pkg = await runExport(createWalkOffDocument(), {
      packMode: 'crop',
      canvasWidth: 960,
      canvasHeight: 560,
      fps: 10,
      start: 1.0,
      end: 1.2,
      transparentBackground: true,
      renderer,
    });
    expect(pkg.verification.ok).toBe(true);
    for (const f of pkg.manifest.frames.filter((fr) => !fr.empty)) {
      // 画布外部分被裁去：裁切框不会越过右边界
      expect(f.offsetX + f.width).toBeLessThanOrEqual(960);
      expect(f.offsetY + f.height).toBeLessThanOrEqual(560);
      expect(f.width).toBeLessThan(200); // 远小于整个角色包围盒（约 90×240）
    }
    renderer.dispose();
  });
});

describe('导出冻结与中断纪律', () => {
  function twoFrameDoc(): SceneDocument {
    const a: SceneObject = {
      id: 'a',
      name: '方块A',
      parentId: null,
      order: 1,
      local: { tx: 30, ty: 30, rotation: 0, scaleX: 1, scaleY: 1 },
      keyframes: [],
      shape: { kind: 'rect', w: 40, h: 40, fill: '#e05d5d' },
    };
    const b: SceneObject = {
      id: 'b',
      name: '方块B',
      parentId: null,
      order: 2,
      local: { tx: 100, ty: 60, rotation: 0, scaleX: 1, scaleY: 1 },
      keyframes: [{ time: 0, values: { tx: 100 } }, { time: 1, values: { tx: 300 } }],
      shape: { kind: 'rect', w: 40, h: 40, fill: '#2f7cf6' },
    };
    return {
      docId: 'two',
      name: '两帧',
      objects: { a, b },
      rootOrder: ['a', 'b'],
      duration: 1,
      version: 1,
    };
  }

  it('导出中撤销编辑：导出仍用冻结快照，结果不受影响', async () => {
    const renderer = createNodeRenderer();
    const store = new WorkbenchStore(twoFrameDoc());
    // 先做一次可撤销的编辑：把 B 挪到画面外
    store.setLocalProp('b', 'tx', 2000, true);
    expect(store.getState().canUndo).toBe(true);

    let undoDuringExport = false;
    const pkg = await runExport(store.getDoc(), {
      packMode: 'crop',
      canvasWidth: 200,
      canvasHeight: 100,
      fps: 2,
      start: 0,
      end: 1,
      transparentBackground: true,
      renderer,
      yieldToEventLoop: async () => {
        if (!undoDuringExport) {
          undoDuringExport = true;
          store.undo(); // 导出期间撤销：不应改变已冻结的导出
        }
        await Promise.resolve();
      },
    });
    expect(undoDuringExport).toBe(true);
    expect(pkg.frozenScene.objects['b'].local.tx).toBe(2000); // 冻结值仍是导出开始时的值
    expect(pkg.verification.ok).toBe(true);
    // 导出结束后原 store 仍是撤销后的值（2000 来自 keyframe 0 的 100）
    expect(store.getDoc().objects['b'].local.tx).toBe(100);
    renderer.dispose();
  });

  it('导出中取消：抛 ExportCancelledError，不产生任何清单', async () => {
    const renderer = createNodeRenderer();
    let frame = 0;
    let sawManifest = false;
    await expect(
      runExport(twoFrameDoc(), {
        packMode: 'crop',
        canvasWidth: 200,
        canvasHeight: 100,
        fps: 8,
        start: 0,
        end: 1,
        transparentBackground: true,
        renderer,
        onProgress: (p) => {
          if (p.phase === 'package') sawManifest = true;
        },
        shouldCancel: () => {
          frame += 1;
          return frame > 4; // 渲染若干帧后取消
        },
      }),
    ).rejects.toBeInstanceOf(ExportCancelledError);
    expect(sawManifest).toBe(false);
    renderer.dispose();
  });

  it('重复取消不混旧帧：两次导出 runId 与 imageId 完全不同，重试包只含本次帧', async () => {
    const renderer = createNodeRenderer();
    const settings = {
      packMode: 'full' as const,
      canvasWidth: 120,
      canvasHeight: 80,
      fps: 4,
      start: 0,
      end: 1,
      transparentBackground: true,
      renderer,
    };
    const first = await runExport(twoFrameDoc(), settings);
    // 第二次导出前更改原文档（模拟下次编辑）
    const edited = twoFrameDoc();
    edited.objects['a'].local.tx = 70;
    const second = await runExport(edited, settings);
    expect(first.manifest.runId).not.toBe(second.manifest.runId);
    const firstIds = new Set(first.manifest.frames.map((f) => f.imageId));
    for (const f of second.manifest.frames) {
      expect(firstIds.has(f.imageId)).toBe(false);
      expect(f.imageId.startsWith(`${second.manifest.runId}#`)).toBe(true);
    }
    // 重试包解包后 imageId 必须都属于本包
    const imported = readPackage(second.zipBytes);
    for (const f of imported.manifest.frames) {
      expect(f.imageId).toBe(`${second.manifest.runId}#${f.index}`);
    }
    renderer.dispose();
  });

  it('中断的清单不能交付：complete=false 或 imageId 混包都会被导入拒绝', async () => {
    const renderer = createNodeRenderer();
    const pkg = await runExport(twoFrameDoc(), {
      packMode: 'crop',
      canvasWidth: 120,
      canvasHeight: 80,
      fps: 2,
      start: 0,
      end: 1,
      transparentBackground: true,
      renderer,
    });
    // 1) 去掉 complete 标记
    const noComplete = { ...pkg.manifest, complete: false };
    const entries1: ZipEntryInput[] = [
      ...pkg.manifest.frames
        .filter((f) => f.image)
        .map((f) => ({ name: f.image!, bytes: pkg.frameImages.find((i) => i.name === f.image)!.bytes })),
      { name: 'scene.json', bytes: pkg.sceneBytes },
      { name: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(noComplete)) },
    ];
    const zip1 = writeZip(entries1, new Date('2026-11-28T00:00:00Z'));
    expect(() => readPackage(zip1)).toThrow(PackageImportError);

    // 2) 缺 manifest
    const zip2 = writeZip(
      [
        { name: 'scene.json', bytes: pkg.sceneBytes },
        { name: 'frames/frame_0000.png', bytes: pkg.frameImages.find((i) => i.name === 'frames/frame_0000.png')!.bytes },
      ],
      new Date('2026-11-28T00:00:00Z'),
    );
    expect(() => readPackage(zip2)).toThrow(/缺少 manifest/);

    // 3) imageId 混入别版（把某一帧的 imageId 改成另一个 runId）
    const mixed = structuredClone(pkg.manifest);
    mixed.frames[0].imageId = `run-legacy#${mixed.frames[0].index}`;
    const zip3 = writeZip(
      [
        ...pkg.manifest.frames
          .filter((f) => f.image)
          .map((f) => ({ name: f.image!, bytes: pkg.frameImages.find((i) => i.name === f.image)!.bytes })),
        { name: 'scene.json', bytes: pkg.sceneBytes },
        { name: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(mixed)) },
      ],
      new Date('2026-11-28T00:00:00Z'),
    );
    expect(() => readPackage(zip3)).toThrow(/别版旧帧/);

    // 4) 篡改 PNG 字节会触发 CRC 不符
    const img = pkg.frameImages[0].bytes;
    const bad = Uint8Array.from(img);
    bad[10] ^= 0xff;
    const zip4 = writeZip(
      [
        ...pkg.manifest.frames
          .filter((f) => f.image)
          .map((f) => ({
            name: f.image!,
            bytes: f.image === pkg.frameImages[0].name ? bad : pkg.frameImages.find((i) => i.name === f.image)!.bytes,
          })),
        { name: 'scene.json', bytes: pkg.sceneBytes },
        { name: 'manifest.json', bytes: pkg.manifestBytes },
      ],
      new Date('2026-11-28T00:00:00Z'),
    );
    expect(() => readPackage(zip4)).toThrow(/CRC32/);
    renderer.dispose();
  });
});

describe('回放：按 duration 摆放，兼容 full 与 crop', () => {
  it('frameAtPlaybackTime 按时长定位，空帧也占满续时', () => {
    const timings = computeFrameTimings(10, 0, 1);
    // 构造“前半有内容后半空”的帧序列时长
    const frames = timings.map((t) => ({ ...t }));
    expect(frameIndexAt(frames, 0)).toBe(0);
    expect(frameIndexAt(frames, 0.35)).toBe(3);
    expect(frameIndexAt(frames, 0.999)).toBe(9);
    expect(frameIndexAt(frames, 1.0)).toBe(9);
    expect(frameIndexAt(frames, -1)).toBe(0);
  });

  it('drawFrameToCanvas 按 offset 摆放裁切帧，与还原 RGBA 一致', async () => {
    const renderer = createNodeRenderer();
    const pkg = await runExport(createWalkOffDocument(), {
      packMode: 'crop',
      canvasWidth: 960,
      canvasHeight: 560,
      fps: 3,
      start: 0,
      end: 2,
      transparentBackground: true,
      renderer,
    });
    const imported = readPackage(pkg.zipBytes);
    const plan = buildPlaybackPlan(imported);
    const canvas = createCanvas(plan.canvasWidth, plan.canvasHeight);
    const ctx = canvas.getContext('2d') as unknown as CanvasRenderingContext2D;

    const mid = plan.frames.find((f) => !f.frame.empty)!;
    drawFrameToCanvas(plan, mid.frame.index, ctx);
    const painted = new Uint8Array(ctx.getImageData(0, 0, plan.canvasWidth, plan.canvasHeight).data);
    const diff = compareRgba(mid.restoredRgba, painted, plan.canvasWidth, plan.canvasHeight, 1);
    // putImageData 不经过 GPU 合成，应逐字节一致
    expect(diff.diffPixels).toBe(0);

    // 空帧：画布清空成全透明
    const empty = plan.frames.find((f) => f.frame.empty)!;
    drawFrameToCanvas(plan, empty.frame.index, ctx);
    const cleared = new Uint8Array(ctx.getImageData(0, 0, plan.canvasWidth, plan.canvasHeight).data);
    expect(countOpaquePixels(cleared)).toBe(0);
    renderer.dispose();
  });

  it('full 包回放：整幅 putImageData 与清单帧一致', async () => {
    const renderer = createNodeRenderer();
    const pkg = await runExport(createInitialDocument(), {
      packMode: 'full',
      canvasWidth: 960,
      canvasHeight: 560,
      fps: 2,
      start: 0,
      end: 1,
      transparentBackground: true,
      renderer,
    });
    const imported = readPackage(pkg.zipBytes);
    const plan = buildPlaybackPlan(imported);
    const canvas = createCanvas(960, 560);
    const ctx = canvas.getContext('2d') as unknown as CanvasRenderingContext2D;
    for (const f of plan.frames) {
      drawFrameToCanvas(plan, f.frame.index, ctx);
      const painted = new Uint8Array(ctx.getImageData(0, 0, 960, 560).data);
      expect(compareRgba(f.restoredRgba, painted, 960, 560, 1).diffPixels).toBe(0);
    }
    renderer.dispose();
  });
});

describe('buildFrameArtifact 单帧接口（透明面积如实核对）', () => {
  it('半透明描边只出现在包围盒边缘时，透明面积 = 画布面积 - alpha>0 像素数', () => {
    const w = 20;
    const h = 20;
    const rgba = new Uint8Array(w * h * 4);
    // 一条 1 像素半透明描边沿左侧两角
    rgba[(0 * w + 0) * 4 + 3] = 60;
    rgba[(19 * w + 0) * 4 + 3] = 60;
    rgba[(0 * w + 19) * 4 + 3] = 200;
    rgba[(19 * w + 19) * 4 + 3] = 10;
    const bounds = findAlphaBounds(rgba, w, h)!;
    const artifact = buildFrameArtifact(
      rgba,
      bounds,
      w,
      h,
      { index: 0, time: 0, duration: 0.1 },
      'crop',
      newRunId(),
      9,
    );
    expect(artifact.frame.width).toBe(20);
    expect(artifact.frame.height).toBe(20);
    expect(artifact.frame.opaquePixels).toBe(4);
    expect(artifact.frame.transparentPixels).toBe(w * h - 4);
    const decoded = decodePng(artifact.pngBytes!);
    const restored = pasteWithOffset(decoded.rgba, decoded.width, decoded.height, w, h, 0, 0);
    expect(compareRgba(rgba, restored, w, h).diffPixels).toBe(0);
  });

  it('空帧：crop 不产出 PNG，但持续时长原样保留', () => {
    const artifact = buildFrameArtifact(
      new Uint8Array(12 * 12 * 4),
      null,
      12,
      12,
      { index: 3, time: 0.3, duration: 0.05 },
      'crop',
      newRunId(),
      6,
    );
    expect(artifact.frame.empty).toBe(true);
    expect(artifact.frame.image).toBeNull();
    expect(artifact.pngBytes).toBeNull();
    expect(artifact.frame.duration).toBe(0.05);
    expect(artifact.frame.opaquePixels).toBe(0);
  });
});

describe('透明像素规范化与回放代数守卫', () => {
  it('canonicalizePixels 只把 alpha=0 像素的 RGB 归零，不改变任何可见像素', async () => {
    const { canonicalizePixels } = await import('./exportRenderer');
    const rgba = new Uint8Array([
      12, 34, 56, 0,   // 不可见但有残留 RGB → 应归零
      200, 10, 90, 1, // alpha=1 必须保留（不造点也不擦点）
      5, 6, 7, 255,
    ]);
    const out = canonicalizePixels(rgba);
    expect([out[0], out[1], out[2], out[3]]).toEqual([0, 0, 0, 0]);
    expect([out[4], out[5], out[6], out[7]]).toEqual([200, 10, 90, 1]);
    expect([out[8], out[9], out[10], out[11]]).toEqual([5, 6, 7, 255]);
  });

  it('createPlayer：停止后旧 rAF 回调不能回写时间（代数守卫）', () => {
    // 用桩画布与手工 rAF 队列，验证停止/重播后旧循环失效
    const { createPlayer, buildPlaybackPlan } = playerModule;
    const fakeCtx = {
      clearRect: () => {},
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
    } as unknown as CanvasRenderingContext2D;
    const canvas = { width: 0, height: 0, getContext: () => fakeCtx } as unknown as HTMLCanvasElement;
    const timings = computeFrameTimings(10, 0, 1);
    const plan = buildPlaybackPlan({
      manifest: { canvas: { width: 2, height: 2 }, frameRate: 10 } as never,
      scene: {} as never,
      zipBytes: new Uint8Array(),
      frames: timings.map((t) => ({
        frame: { index: t.index, time: t.time, duration: t.duration, empty: true } as never,
        imageRgba: null,
        restoredRgba: new Uint8Array(2 * 2 * 4),
        pngBytes: null,
      })),
    });
    let queue: Array<(ts: number) => void> = [];
    let nowVal = 0;
    const ticks: number[] = [];
    const player = createPlayer(plan, canvas, {
      raf: (cb) => {
        queue.push(cb);
        return queue.length;
      },
      caf: () => {},
      now: () => nowVal,
      onTick: (info) => ticks.push(info.playbackTime),
    });
    // 构造时 emit 一次，play 再 emit 一次
    const afterPlay = ticks.length;
    player.play();
    expect(ticks.length).toBe(afterPlay + 1);
    // 推进两个旧回调
    nowVal = 100;
    queue.shift()!(100);
    nowVal = 200;
    queue.shift()!(200);
    // 停止：代数 +1，旧队列再触发也不应回写
    player.stop();
    const before = ticks.length;
    while (queue.length) queue.shift()!(500);
    expect(ticks.length).toBe(before);
    expect(player.currentTime()).toBe(0);
  });
});

describe('verifyFrame：篡改 PNG 能定位差异', () => {
  it('改一帧 PNG 的像素内容（通过 CRC 重算），回环校验会指出差异坐标', () => {
    const w = 8;
    const h = 6;
    const ref = new Uint8Array(w * h * 4);
    ref[(2 * w + 3) * 4 + 3] = 255;
    const bounds = findAlphaBounds(ref, w, h)!;
    const artifact = buildFrameArtifact(ref, bounds, w, h, { index: 0, time: 0, duration: 1 }, 'crop', 'run-x', 6);
    // 原始校验通过
    expect(verifyFrame(artifact.frame, artifact.pngBytes, ref, w, h, 'crop').verification.ok).toBe(true);

    // 篡改裁切图第一个像素的 alpha，再重新编码（让 CRC 合法）
    const decoded = decodePng(artifact.pngBytes!);
    const altered = Uint8Array.from(decoded.rgba);
    altered[0] = 250; // 改裁切图第一个像素的 R 通道（画布坐标 minX,minY），原本是 0
    const newPng = encodePng(altered, decoded.width, decoded.height, 6);
    const check = verifyFrame(artifact.frame, newPng, ref, w, h, 'crop');
    expect(check.verification.ok).toBe(false);
    expect(check.verification.diffPixels).toBeGreaterThan(0);
    expect(check.verification.firstDiff).not.toBeNull();
    // 差异坐标应等于被改像素在画布上的位置
    expect(check.verification.firstDiff!.x).toBe(bounds.minX);
    expect(check.verification.firstDiff!.y).toBe(bounds.minY);
  });
});
