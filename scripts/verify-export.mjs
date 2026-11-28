/**
 * 离线校验脚本：在 Node 里完整跑一遍“导出 → 打包 → 重新导入 → 逐像素比对”，
 * 打印每一帧的实际尺寸、偏移、alpha>0 像素、持续时长，以及差异定位。
 *
 * 用法：
 *   npm run verify:export            # 默认走出画布演示、crop 包
 *   node scripts/verify-export.mjs --pack full --fps 24 --start 0 --end 2.7
 *
 * 它复用与浏览器相同的 core 代码（PNG 自编码、裁切、清单、回放计划），
 * 只是把渲染后端换成 @napi-rs/canvas（Skia），因此结论可直接对照。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 源码是 TypeScript，脚本运行时先用 vite 的 SSR 转译再导入。
// 这里直接借助项目已安装的 vite 提供的一次性 async 入口：
import { createServer } from 'vite';

function parseArgs(argv) {
  const opts = { pack: 'crop', fps: 12, start: 0, end: 2.7, width: 960, height: 560, scene: 'walkoff' };
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    const val = argv[i + 1];
    if (!(key in opts)) throw new Error(`未知参数 --${key}`);
    opts[key] = key === 'pack' || key === 'scene' ? val : Number(val);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv);
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
  try {
    const { createWalkOffDocument, createInitialDocument } = await server.ssrLoadModule('/src/core/character.ts');
    const { runExport } = await server.ssrLoadModule('/src/core/exporter.ts');
    const { readPackage, verifyImportedPackage } = await server.ssrLoadModule('/src/core/packageImport.ts');
    const { createRendererFromCanvas } = await server.ssrLoadModule('/src/core/exportRenderer.ts');
    // @napi-rs/canvas 是原生 CommonJS 模块，Vite SSR 转译会误当成 ESM，
    // 这里用原生 require 直接加载
    const { createRequire: cr } = await import('node:module');
    const require = cr(process.cwd() + '/package.json');
    const { createCanvas } = require('@napi-rs/canvas');

    const renderer = createRendererFromCanvas((width, height) => {
      const canvas = createCanvas(width, height);
      const ctx = canvas.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      return { ctx, readPixels: () => ctx.getImageData(0, 0, width, height).data };
    });

    const doc = opts.scene === 'walkoff' ? createWalkOffDocument() : createInitialDocument();
    const pkg = await runExport(doc, {
      packMode: opts.pack,
      canvasWidth: opts.width,
      canvasHeight: opts.height,
      fps: opts.fps,
      start: opts.start,
      end: opts.end,
      transparentBackground: true,
      renderer,
    });

    console.log(`\n== 导出 ==`);
    console.log(`包结构 ${pkg.manifest.packMode} · ${pkg.manifest.frameRate}fps · 时段 [${opts.start}, ${opts.end}) · 画布 ${opts.width}×${opts.height}`);
    console.log(`帧数 ${pkg.manifest.frameCount} · 空帧 ${pkg.manifest.emptyFrames} · ZIP ${pkg.zipBytes.length} 字节 · 耗时 ${pkg.elapsedMs}ms`);
    console.log(`导出内回环校验：${pkg.verification.ok ? '通过' : '失败'}（差异帧 ${pkg.verification.mismatchedFrames}）`);
    for (const issue of pkg.verification.issues) console.log(`  结构问题：${issue}`);

    const imported = readPackage(pkg.zipBytes);
    const reVerify = verifyImportedPackage(imported, renderer);
    console.log(`\n== 重新导入并逐像素比对 ==`);
    console.log(`${reVerify.ok ? '零差异通过' : '存在差异'}：${reVerify.checkedFrames} 帧，差异帧 ${reVerify.mismatchedFrames}`);
    for (const issue of reVerify.issues) console.log(`  问题：${issue}`);
    if (reVerify.firstMismatch) console.log(`  首个差异：${JSON.stringify(reVerify.firstMismatch)}`);

    console.log(`\n== 逐帧（实际尺寸 / 偏移 / alpha>0 / 透明 / 持续）==`);
    const durationByIndex = new Map(imported.manifest.frames.map((f) => [f.index, f.duration]));
    for (const f of reVerify.frames) {
      const dur = durationByIndex.get(f.index) ?? 0;
      console.log(
        `#${String(f.index).padStart(3)} t=${f.time.toFixed(3)}s dur=${dur.toFixed(4)}s ` +
          `${f.empty ? '空帧(全透明)' : `${f.imageWidth}×${f.imageHeight} @ (${f.offsetX},${f.offsetY})`} ` +
          `alpha>0=${f.opaquePixels} 透明面积=${opts.width * opts.height - f.opaquePixels} 差异像素=${f.diffPixels}`,
      );
    }

    // 把包与清单落盘，便于用外部工具复核
    const dir = mkdtempSync(join(tmpdir(), 'puppet-export-'));
    const zipPath = join(dir, 'package.zip');
    writeFileSync(zipPath, pkg.zipBytes);
    writeFileSync(join(dir, 'manifest.json'), pkg.manifestBytes);
    console.log(`\n交付包已写入：${zipPath}`);

    const failed = !pkg.verification.ok || !reVerify.ok;
    process.exitCode = failed ? 1 : 0;
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
