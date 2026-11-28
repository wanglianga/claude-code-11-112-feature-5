import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkbenchStore } from '../core/store';
import { useWorkbenchStore } from '../hooks/useStore';
import { createWalkOffDocument } from '../core/character';
import { createBrowserFrameRenderer, type FrameRenderer } from '../core/exportRenderer';
import {
  ExportCancelledError,
  ExportError,
  packageBlob,
  packageFileName,
  runExport,
  validateSettings,
  type ExportProgress,
} from '../core/exporter';
import {
  readPackage,
  verifyImportedPackage,
  PackageImportError,
  type ImportedPackage,
} from '../core/packageImport';
import { buildPlaybackPlan, createPlayer, frameAtPlaybackTime, type PlaybackPlan } from '../core/player';
import type { ExportPackage, ExportSettings, PackMode, VerificationReport } from '../core/exportTypes';

interface Props {
  store: WorkbenchStore;
  /** 测试注入的真实渲染后端；浏览器默认离屏画布 */
  renderer?: FrameRenderer;
}

type Phase = 'idle' | 'exporting' | 'importing' | 'verifying';

interface PlaybackState {
  plan: PlaybackPlan;
  absoluteOrigin: number;
  currentTime: number;
  frameIndex: number | null;
  playing: boolean;
  label: string;
}

function safeBrowserRenderer(): FrameRenderer | null {
  try {
    return createBrowserFrameRenderer();
  } catch {
    return null;
  }
}

function fmt(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return String(n);
  return Number(n.toFixed(digits)).toString();
}

function numberField(value: number, onChange: (v: number) => void, props: { min?: number; max?: number; step?: number; integer?: boolean } = {}) {
  return (
    <input
      type="number"
      min={props.min}
      max={props.max}
      step={props.step ?? 1}
      value={value}
      onChange={(e) => {
        const v = parseFloat(e.target.value);
        if (Number.isFinite(v)) onChange(props.integer ? Math.round(v) : v);
      }}
    />
  );
}

export function ExportPanel({ store, renderer: injectedRenderer }: Props) {
  const state = useWorkbenchStore(store);
  const doc = state.doc;

  const [packMode, setPackMode] = useState<PackMode>('crop');
  const [canvasWidth, setCanvasWidth] = useState(960);
  const [canvasHeight, setCanvasHeight] = useState(560);
  const [fps, setFps] = useState(12);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(doc.duration);
  const [transparentBackground, setTransparentBackground] = useState(true);
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exported, setExported] = useState<ExportPackage | null>(null);
  const [verification, setVerification] = useState<VerificationReport | null>(null);
  const [playback, setPlayback] = useState<PlaybackState | null>(null);
  const endTouched = useRef(false);
  const cancelRef = useRef(false);
  const cancelClicks = useRef(0);
  const playerRef = useRef<ReturnType<typeof createPlayer> | null>(null);
  const playerCanvasRef = useRef<HTMLCanvasElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // 文档时长变化时同步默认终点（用户手动改过则不再覆盖）
  useEffect(() => {
    if (!endTouched.current) setEnd(doc.duration);
  }, [doc.duration]);

  const resolvedRenderer = useMemo<FrameRenderer | null>(
    () => injectedRenderer ?? safeBrowserRenderer(),
    [injectedRenderer],
  );

  const stopPlayer = useCallback(() => {
    playerRef.current?.destroy();
    playerRef.current = null;
  }, []);

  useEffect(() => () => stopPlayer(), [stopPlayer]);

  /**
   * 装上一份回放计划：先登记状态让画布渲染出来，再由 effect 绑定播放控制器。
   * 不能在这里直接取 canvas——React 尚未提交新状态时 ref 还是空的。
   */
  const mountPlayer = useCallback(
    (pkg: ImportedPackage, label: string) => {
      stopPlayer();
      const plan = buildPlaybackPlan(pkg);
      const origin = plan.timings[0]?.time ?? 0;
      setPlayback({
        plan,
        absoluteOrigin: origin,
        currentTime: 0,
        frameIndex: frameAtPlaybackTime(plan, 0),
        playing: false,
        label,
      });
    },
    [stopPlayer],
  );

  // 播放计划变化后，等画布挂载完成再创建控制器并绑定到 ref
  useEffect(() => {
    if (!playback) return;
    const canvas = playerCanvasRef.current;
    if (!canvas) return;
    const plan = playback.plan;
    const origin = playback.absoluteOrigin;
    const label = playback.label;
    const player = createPlayer(plan, canvas, {
      onTick: (info) => {
        setPlayback({
          plan,
          absoluteOrigin: origin,
          currentTime: info.playbackTime,
          frameIndex: info.frameIndex,
          playing: info.playing,
          label,
        });
      },
    });
    playerRef.current = player;
    return () => {
      player.destroy();
      if (playerRef.current === player) playerRef.current = null;
    };
  }, [playback?.plan, playback?.label, playback?.absoluteOrigin]);

  const doExport = useCallback(async () => {
    if (phase !== 'idle') return;
    const settings: ExportSettings = {
      packMode,
      canvasWidth,
      canvasHeight,
      fps,
      start,
      end,
      transparentBackground,
    };
    try {
      validateSettings(settings);
    } catch (err) {
      setError(err instanceof ExportError ? err.message : String(err));
      return;
    }
    setPhase('exporting');
    setError(null);
    setMessage(null);
    setProgress(null);
    cancelRef.current = false;
    cancelClicks.current = 0;
    try {
      const pkg = await runExport(store.getDoc(), {
        ...settings,
        renderer: resolvedRenderer ?? undefined,
        yieldToEventLoop: () => new Promise((resolve) => setTimeout(resolve, 0)),
        onProgress: setProgress,
        shouldCancel: () => cancelRef.current,
      });
      setExported(pkg);
      // 回放与校验都基于“交付出去的 ZIP 本身”，而不是内存里的中间结果：
      // 解包 → 按清单还原完整 RGBA → 用冻结场景重渲未裁参考 → 逐像素比对
      const imported = readPackage(pkg.zipBytes);
      const verify = verifyImportedPackage(imported, resolvedRenderer ?? undefined);
      // 导出内部的逐帧回环校验同样展示，任何一侧不过都算不通过
      const merged: VerificationReport = pkg.verification.ok
        ? verify
        : {
            ...verify,
            ok: false,
            issues: [...verify.issues, ...pkg.verification.issues],
            mismatchedFrames: Math.max(verify.mismatchedFrames, pkg.verification.mismatchedFrames),
            firstMismatch: verify.firstMismatch ?? pkg.verification.firstMismatch,
          };
      setVerification(merged);
      mountPlayer(imported, '本包回放');
      setMessage(
        `导出完成：${pkg.manifest.frameCount} 帧，${pkg.manifest.emptyFrames} 空帧，zip ${pkg.zipBytes.length} 字节；` +
          `${merged.ok ? '解包逐像素比对零差异' : '校验发现差异，见下方'}`,
      );
    } catch (err) {
      if (err instanceof ExportCancelledError) {
        setExported(null);
        setVerification(null);
        setMessage('导出已取消：没有生成任何清单，也没有混入上一版旧帧。');
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setPhase('idle');
      setProgress(null);
    }
  }, [phase, packMode, canvasWidth, canvasHeight, fps, start, end, transparentBackground, store, resolvedRenderer, mountPlayer]);

  const requestCancel = (): void => {
    cancelClicks.current += 1;
    if (cancelClicks.current > 1) {
      setMessage('取消已在进行中，重复点击不会产生新包。');
      return;
    }
    cancelRef.current = true;
    setMessage('已请求取消，将在当前帧结束时中断……');
  };

  const download = (): void => {
    if (!exported) return;
    const blob = packageBlob(exported);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = packageFileName(exported.manifest);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  const handleImportFile = async (file: File): Promise<void> => {
    setPhase('importing');
    setError(null);
    setMessage(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const imported = readPackage(bytes);
      setPhase('verifying');
      const verify = verifyImportedPackage(imported, resolvedRenderer ?? undefined);
      setVerification(verify);
      setExported(null);
      mountPlayer(imported, `导入：${file.name}`);
      setMessage(
        `已导入 ${file.name}：${imported.manifest.frameCount} 帧，${imported.manifest.emptyFrames} 空帧，` +
          `画布 ${imported.manifest.canvas.width}×${imported.manifest.canvas.height}，${imported.manifest.frameRate}fps`,
      );
    } catch (err) {
      setVerification(null);
      setPlayback(null);
      if (err instanceof PackageImportError) setError(err.message);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPhase('idle');
    }
  };

  const reVerifyCurrent = (): void => {
    if (!exported) return;
    try {
      const imported = readPackage(exported.zipBytes);
      const verify = verifyImportedPackage(imported, resolvedRenderer ?? undefined);
      setVerification(verify);
      mountPlayer(imported, '本包回放');
      setMessage(
        verify.ok
          ? '重新导入本包并逐像素比对：零差异。'
          : `重新导入本包：发现 ${verify.mismatchedFrames} 帧差异，首个差异见下方。`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const loadWalkOffDemo = (): void => {
    const demo = createWalkOffDocument();
    endTouched.current = false;
    store.replaceWithLoaded(demo, Date.now());
    setStart(0);
    setEnd(demo.duration);
    setMessage('已载入“走出画布”演示场景（角色由左走右并完全离开画布）。');
  };

  const useDocCanvas = (): void => {
    setCanvasWidth(960);
    setCanvasHeight(560);
  };

  const busy = phase !== 'idle';
  const frameTotal = progress?.total ?? Math.max(0, Math.ceil((end - start) * fps - 1e-9));

  return (
    <div className="panel export-panel">
      <h3>导出交付包 / 导入回放</h3>
      <p className="muted export-intro">
        导出 PNG 序列 + 可回放清单（ZIP）。采样 [起点, 终点)，末尾不足一帧不补；画布外内容裁去；
        空帧保留且保持续时。导出即冻结当前场景，后续编辑留待下次导出。
      </p>

      <div className="export-grid">
        <label className="export-field">
          <span>包结构</span>
          <select value={packMode} onChange={(e) => setPackMode(e.target.value as PackMode)} disabled={busy}>
            <option value="crop">裁透明边 + 偏移（少空白，消费者按 offset 还原）</option>
            <option value="full">定尺寸完整帧（直接摆放，透明区偏大）</option>
          </select>
        </label>
        <div className="export-field">
          <span>画布（宽 × 高）</span>
          <div className="inline-inputs">
            {numberField(canvasWidth, setCanvasWidth, { min: 1, max: 4096, integer: true })}
            <span>×</span>
            {numberField(canvasHeight, setCanvasHeight, { min: 1, max: 4096, integer: true })}
            <button className="small" onClick={useDocCanvas} disabled={busy}>
              用 960×560
            </button>
          </div>
        </div>
        <div className="export-field">
          <span>帧率 / 时段</span>
          <div className="inline-inputs">
            {numberField(fps, setFps, { min: 0.1, max: 120, step: 0.1 })}
            <span>fps</span>
            {numberField(start, (v) => { endTouched.current = true; setStart(v); }, { min: 0, step: 0.01 })}
            <span>→</span>
            {numberField(end, (v) => { endTouched.current = true; setEnd(v); }, { min: 0, step: 0.01 })}
            <span>s</span>
            <button
              className="small"
              onClick={() => {
                endTouched.current = false;
                setEnd(store.getDoc().duration);
              }}
              disabled={busy}
            >
              用文档时长 {fmt(store.getDoc().duration)}s
            </button>
          </div>
        </div>
        <label className="export-field checkbox">
          <input
            type="checkbox"
            checked={transparentBackground}
            onChange={(e) => setTransparentBackground(e.target.checked)}
            disabled={busy}
          />
          <span>透明背景（清成透明并排除背景对象；取消勾选则白底含背景）</span>
        </label>
      </div>

      <p className="muted export-preview">
        本次将导出约 <b>{frameTotal}</b> 帧（{fmt(fps)}fps，{fmt(start)}–{fmt(end)}s，含起点不含终点）。
      </p>

      <div className="export-actions">
        <button className="primary" onClick={doExport} disabled={busy}>
          ▶ 导出 ZIP 交付包
        </button>
        <button className="danger" onClick={requestCancel} disabled={phase !== 'exporting'}>
          ✕ 取消导出
        </button>
        <button onClick={() => fileRef.current?.click()} disabled={busy}>
          📥 导入包
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden-file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void handleImportFile(f);
          }}
        />
        <button onClick={loadWalkOffDemo} disabled={busy} title="载入可复现的走出画布演示场景">
          载入走出画布演示
        </button>
      </div>

      {phase === 'exporting' && progress && (
        <div className="export-progress" role="status">
          <div className="progress-bar">
            <div
              className="progress-fill"
              style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }}
            />
          </div>
          <span className="muted">
            {progress.phase} {progress.done}/{progress.total} · {progress.message}
          </span>
        </div>
      )}
      {phase === 'importing' && <p className="muted">正在解包并校验清单……</p>}
      {phase === 'verifying' && <p className="muted">正在重渲未裁参考并逐像素比对……</p>}

      {message && <p className="export-message">{message}</p>}
      {error && (
        <p className="export-error" role="alert">
          {error}
        </p>
      )}

      {exported && (
        <div className="export-result">
          <p className="muted">
            冻结场景 <code>{exported.manifest.source.docName}</code> v{exported.manifest.source.docVersion}
            {' · '}runId <code>{exported.manifest.runId.slice(0, 16)}…</code>
            {' · '}耗时 {exported.elapsedMs}ms
          </p>
          <div className="export-actions">
            <button className="primary" onClick={download}>
              ⬇ 下载 {packageFileName(exported.manifest)}
            </button>
            <button onClick={reVerifyCurrent}>↻ 重新导入本包并逐像素比对</button>
          </div>
          <p className="muted">
            ZIP 实际大小 {exported.zipBytes.length} 字节（{exported.manifest.frameCount} 帧，
            {exported.manifest.emptyFrames} 空帧）。压缩体积随画面内容变化，不承诺固定压缩比。
          </p>
        </div>
      )}

      {verification && <VerificationSummary verification={verification} />}

      {playback && (
        <div className="player-block">
          <h4>
            回放器
            <small className="muted">
              {' '}
              {playback.label} · {playback.plan.canvasWidth}×{playback.plan.canvasHeight} · {playback.plan.frameRate}fps ·
              总时长 {fmt(playback.plan.totalDuration, 3)}s
            </small>
          </h4>
          <canvas
            ref={playerCanvasRef}
            className="player-canvas"
            aria-label="交付包回放画布"
            style={{ aspectRatio: `${playback.plan.canvasWidth} / ${playback.plan.canvasHeight}` }}
          />
          <div className="player-controls">
            <button
              onClick={() => {
                if (!playback.playing) {
                  if (playback.currentTime >= playback.plan.totalDuration) playerRef.current?.seek(0);
                  playerRef.current?.play();
                } else {
                  playerRef.current?.pause();
                }
              }}
            >
              {playback.playing ? '⏸ 暂停' : '▶ 播放'}
            </button>
            <button onClick={() => playerRef.current?.stop()}>■ 停止</button>
            <input
              type="range"
              min={0}
              max={playback.plan.totalDuration}
              step={0.001}
              value={Math.min(playback.currentTime, playback.plan.totalDuration)}
              onChange={(e) => playerRef.current?.seek(parseFloat(e.target.value))}
              aria-label="回放时间轴"
            />
            <span className="time-readout">
              {fmt(playback.currentTime, 3)} / {fmt(playback.plan.totalDuration, 3)} s
            </span>
          </div>
          <PlayerFrameReadout playback={playback} />
          <FrameTable plan={playback.plan} currentIndex={playback.frameIndex} />
        </div>
      )}
    </div>
  );
}

function PlayerFrameReadout({ playback }: { playback: PlaybackState }) {
  const frame =
    playback.frameIndex === null
      ? null
      : playback.plan.frames.find((f) => f.frame.index === playback.frameIndex) ?? null;
  if (!frame) return <p className="muted">当前时刻没有可显示的帧。</p>;
  const f = frame.frame;
  const rel = playback.absoluteOrigin + playback.currentTime;
  return (
    <p className="player-readout">
      当前第 <b>{f.index}</b> 帧 · 文档时刻 t={fmt(f.time, 3)}s（回放 {fmt(rel, 3)}s）· 持续 {fmt(f.duration, 4)}s ·
      {f.empty ? (
        <span className="warn">空帧（全透明，仍按持续时长计时）</span>
      ) : (
        <>
          图 {f.width}×{f.height} @ ({f.offsetX},{f.offsetY}) · alpha&gt;0 像素 {f.opaquePixels}
        </>
      )}
    </p>
  );
}

function VerificationSummary({ verification }: { verification: VerificationReport }) {
  return (
    <div className={`verify-summary ${verification.ok ? 'ok' : 'bad'}`} role="status">
      <h4>回环校验：重新导入包并还原完整 RGBA，与未裁参考逐像素比较</h4>
      <p>
        {verification.ok ? '✓ 通过' : '✗ 存在差异'}：检查 {verification.checkedFrames} 帧，
        差异帧 {verification.mismatchedFrames}，
        {verification.issues.length ? `结构问题 ${verification.issues.length} 项` : '无结构问题'}。
      </p>
      {verification.firstMismatch && (
        <p className="export-error">
          首个差异：第 {verification.firstMismatch.frameIndex} 帧（t={fmt(verification.firstMismatch.time, 3)}s）
          坐标 ({verification.firstMismatch.x},{verification.firstMismatch.y})，期望 RGBA [
          {verification.firstMismatch.expected.join(', ')}]，实际 [
          {verification.firstMismatch.actual.join(', ')}]
        </p>
      )}
      {verification.issues.length > 0 && (
        <ul className="export-error-list">
          {verification.issues.map((issue, i) => (
            <li key={i}>{issue}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FrameTable({ plan, currentIndex }: { plan: PlaybackPlan; currentIndex: number | null }) {
  return (
    <div className="frame-table-wrap">
      <table className="frame-table">
        <thead>
          <tr>
            <th>#</th>
            <th>t(s)</th>
            <th>持续</th>
            <th>图尺寸</th>
            <th>偏移</th>
            <th>alpha&gt;0</th>
            <th>透明</th>
            <th>字节</th>
          </tr>
        </thead>
        <tbody>
          {plan.frames.map((fr) => {
            const f = fr.frame;
            return (
              <tr key={f.index} className={`${f.index === currentIndex ? 'current' : ''}${f.empty ? ' empty' : ''}`}>
                <td>{f.index}</td>
                <td>{fmt(f.time, 3)}</td>
                <td>{fmt(f.duration, 4)}</td>
                <td>{f.empty ? '空帧' : `${f.width}×${f.height}`}</td>
                <td>{f.empty ? '—' : `(${f.offsetX},${f.offsetY})`}</td>
                <td>{f.opaquePixels}</td>
                <td>{f.transparentPixels}</td>
                <td>{f.bytes}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
