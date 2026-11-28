import { useMemo, type ReactNode } from 'react';
import type { WorkbenchStore } from '../core/store';
import { isDescendant } from '../core/scene';
import { useWorkbenchStore } from '../hooks/useStore';
import type { SceneObject } from '../core/types';

interface Props {
  store: WorkbenchStore;
}

export function ObjectTree({ store }: Props) {
  const state = useWorkbenchStore(store);
  const { doc, selectedId } = state;

  const roots = useMemo(
    () =>
      Object.values(doc.objects)
        .filter((o) => o.parentId === null || !doc.objects[o.parentId])
        .sort((a, b) => a.order - b.order),
    [doc],
  );

  const renderNode = (obj: SceneObject, depth: number): ReactNode => {
    const children = Object.values(doc.objects)
      .filter((o) => o.parentId === obj.id)
      .sort((a, b) => a.order - b.order);
    const selected = obj.id === selectedId;
    return (
      <div key={obj.id}>
        <div
          className={`tree-node${selected ? ' selected' : ''}${obj.isBackground ? ' bg-node' : ''}`}
          style={{ paddingLeft: 8 + depth * 16 }}
          data-testid={`tree-node-${obj.id}`}
          data-object-id={obj.id}
          onClick={() => store.select(obj.id)}
        >
          <span className="tree-name" title={obj.id}>
            {obj.isBackground ? '🖼 ' : '◆ '}
            {obj.name}
            <code className="tree-id">{obj.id}</code>
          </span>
          <span className="tree-actions" onClick={(e) => e.stopPropagation()}>
            <button
              title="上移图层（同级绘制顺序）"
              onClick={() => store.reorder(obj.id, 'up')}
            >
              ↑
            </button>
            <button
              title="下移图层（同级绘制顺序）"
              onClick={() => store.reorder(obj.id, 'down')}
            >
              ↓
            </button>
            <button title="复制对象" onClick={() => store.duplicateObject(obj.id)}>
              ⧉
            </button>
            <button
              title="删除对象（含后代）"
              className="danger"
              onClick={() => store.deleteObject(obj.id)}
            >
              ✕
            </button>
          </span>
        </div>
        {children.map((c) => renderNode(c, depth + 1))}
      </div>
    );
  };

  return (
    <div className="panel object-tree">
      <h3>对象树（稳定编号 / 父对象 / 绘制顺序）</h3>
      <div className="tree-scroll">
        {roots.map((r) => renderNode(r, 0))}
      </div>
      {selectedId && doc.objects[selectedId] && (
        <div className="reparent-bar">
          <label htmlFor="reparent-select">父级：</label>
          <select
            id="reparent-select"
            value={doc.objects[selectedId].parentId ?? ''}
            onChange={(e) => {
              const next = e.target.value === '' ? null : e.target.value;
              const res = store.reparent(selectedId, next);
              if (!res.ok) {
                // 拒绝时 select 由 state 重渲染自动回到原值；错误经横幅展示
                e.target.value = doc.objects[selectedId].parentId ?? '';
              }
            }}
          >
            <option value="">（场景根）</option>
            {Object.values(doc.objects)
              .filter(
                (o) =>
                  o.id !== selectedId &&
                  !isDescendant(doc.objects, selectedId, o.id),
              )
              .sort((a, b) => a.order - b.order)
              .map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}（{o.id}）
                </option>
              ))}
          </select>
          <p className="reparent-hint">
            换父默认留住当前世界姿态，以新父逆矩阵求局部 TRS；成环、零缩放不可逆或需剪切分解时会拒绝并保留原层级。
          </p>
        </div>
      )}
    </div>
  );
}
