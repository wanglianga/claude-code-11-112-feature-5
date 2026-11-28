import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { WorkbenchStore } from '../core/store';
import { useWorkbenchStore } from '../hooks/useStore';
import type { AnimatableProp } from '../core/types';

interface Props {
  store: WorkbenchStore;
}

const PROP_LABELS: Record<AnimatableProp, string> = {
  tx: '平移 X',
  ty: '平移 Y',
  rotation: '旋转 (rad)',
  scaleX: '缩放 X',
  scaleY: '缩放 Y',
};

const PROPS: AnimatableProp[] = ['tx', 'ty', 'rotation', 'scaleX', 'scaleY'];

function fmt(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  return Number(n.toFixed(3)).toString();
}

/**
 * 带本地文本缓冲的数字输入：
 * 聚焦期间允许输入 "-"、"1." 等中间态，实时解析值走合并式历史，
 * 失焦/回车时做最终提交并与外部值重新对齐。
 */
function NumberInput(props: {
  value: number;
  step: number;
  onLive: (v: number) => void;
  onCommit: (v: number) => void;
}): ReactElement {
  const [text, setText] = useState(String(props.value));
  const focused = useRef(false);

  useEffect(() => {
    if (!focused.current) setText(String(props.value));
  }, [props.value]);

  return (
    <input
      type="number"
      step={props.step}
      value={text}
      onFocus={() => {
        focused.current = true;
      }}
      onChange={(e) => {
        setText(e.target.value);
        const v = parseFloat(e.target.value);
        if (Number.isFinite(v)) props.onLive(v);
      }}
      onBlur={(e) => {
        focused.current = false;
        const v = parseFloat(e.target.value);
        if (Number.isFinite(v)) props.onCommit(v);
        setText(String(props.value));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

export function DetailsPanel({ store }: Props) {
  const state = useWorkbenchStore(store);
  const { doc, displayDoc, views, selectedId, playTime } = state;

  if (!selectedId || !doc.objects[selectedId]) {
    return (
      <div className="panel details">
        <h3>详情</h3>
        <p className="muted">未选中对象。在画布上点击部件，或在对象树中选择。</p>
      </div>
    );
  }

  const editObj = doc.objects[selectedId];
  const displayObj = displayDoc.objects[selectedId];
  const view = views[selectedId];
  const M = view.world;

  return (
    <div className="panel details">
      <h3>详情：{editObj.name}</h3>
      <p className="id-line">
        稳定编号 <code>{editObj.id}</code> · 父级{' '}
        <code>{editObj.parentId ?? '场景根'}</code> · 绘制顺序 order={editObj.order}
      </p>

      <section className="coord-convention">
        <h4>画布坐标约定</h4>
        <p>
          屏幕坐标系：原点在画布左上角，<b>x 向右、y 向下</b>；旋转角单位为弧度，
          <b>正值视觉上顺时针</b>。文档坐标与屏幕方向一致，画布缩放/窗口方向变化时文档坐标不变。
          局部矩阵按 <b>T(平移)·R(旋转)·S(缩放)</b> 合成——先缩放、再旋转、后平移；
          世界矩阵由根到当前逐级相乘。
        </p>
      </section>

      <section>
        <h4>局部属性（编辑源值，可设关键帧）</h4>
        <div className="prop-grid">
          {PROPS.map((prop) => (
            <label key={prop} className="prop-row">
              <span>{PROP_LABELS[prop]}</span>
              <NumberInput
                value={Number(editObj.local[prop].toFixed(4))}
                step={prop === 'rotation' ? 0.05 : 0.1}
                onLive={(v) => store.setLocalProp(selectedId, prop, v, false)}
                onCommit={(v) => store.setLocalProp(selectedId, prop, v, true)}
              />
            </label>
          ))}
        </div>
        {state.scrubbing && (
          <p className="warn-line">
            当前为播放/拖动时间轴的采样视图（t={playTime.toFixed(2)}s），修改局部值会回到编辑态。
          </p>
        )}
      </section>

      <section>
        <h4>实际访问对象视图（当前画布真实值）</h4>
        <table className="view-table">
          <tbody>
            <tr>
              <th>世界位置</th>
              <td>({fmt(view.worldPosition.x)}, {fmt(view.worldPosition.y)})</td>
            </tr>
            <tr>
              <th>世界旋转</th>
              <td>{fmt(view.worldRotation)} rad（连续值，不做最短转向）</td>
            </tr>
            <tr>
              <th>世界缩放</th>
              <td>sx={fmt(view.worldScaleX)}，sy={fmt(view.worldScaleY)}</td>
            </tr>
            <tr>
              <th>显示态局部</th>
              <td>
                tx={fmt(displayObj.local.tx)} ty={fmt(displayObj.local.ty)} rot={fmt(displayObj.local.rotation)}
                {' '}sx={fmt(displayObj.local.scaleX)} sy={fmt(displayObj.local.scaleY)}
              </td>
            </tr>
          </tbody>
        </table>
        <h4>世界矩阵（祖先→当前相乘结果）</h4>
        <table className="matrix-table">
          <tbody>
            {[0, 3, 6].map((base) => (
              <tr key={base}>
                {[0, 1, 2].map((off) => (
                  <td key={off}>{fmt(M[base + off])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h4>关键帧（共 {editObj.keyframes.length} 个）</h4>
        <div className="kf-actions">
          <button onClick={() => store.addKeyframeAtCurrentTime(selectedId)}>
            在 t={playTime.toFixed(2)}s 记录/覆盖关键帧
          </button>
          <button
            onClick={() => store.addKeyframe(selectedId, 0)}
            title="用当前局部值在 0 秒写入"
          >
            在 0s 记录
          </button>
        </div>
        {editObj.keyframes.length === 0 ? (
          <p className="muted">
            无关键帧：播放时该对象所有属性取默认值（平移/旋转=0，缩放=1）。
          </p>
        ) : (
          <ul className="kf-list">
            {editObj.keyframes.map((kf) => (
              <li key={kf.time}>
                <span className="kf-time">t={kf.time.toFixed(2)}s</span>
                <span className="kf-props">
                  {PROPS.filter((p) => kf.values[p] !== undefined).map((p) => (
                    <code key={p}>
                      {p}={fmt(kf.values[p] as number)}
                    </code>
                  ))}
                </span>
                <button
                  className="danger small"
                  onClick={() => store.removeKeyframeAt(selectedId, kf.time)}
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
