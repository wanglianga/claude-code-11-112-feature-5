import type { WorkbenchStore } from '../core/store';
import { useWorkbenchStore } from '../hooks/useStore';
import {
  deleteDocument,
  listDocuments,
  loadDocument,
  saveDocument,
  type SavedRecord,
} from '../core/storage';

interface Props {
  store: WorkbenchStore;
}

export function Toolbar({ store }: Props) {
  const state = useWorkbenchStore(store);

  const handleSave = async (): Promise<void> => {
    try {
      const now = Date.now();
      await saveDocument(state.doc, now);
      store.markSaved(now);
    } catch (err) {
      alert(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleLoad = async (): Promise<void> => {
    const docs = await listDocuments();
    if (docs.length === 0) {
      alert('IndexedDB 中还没有已保存的文档。');
      return;
    }
    const answer = window.prompt(
      `可恢复的文档（输入序号加载）：\n${docs
        .map((d: SavedRecord, i: number) => `${i + 1}. ${d.name} @ ${new Date(d.savedAt).toLocaleString()}`)
        .join('\n')}`,
      '1',
    );
    if (answer === null) return;
    const idx = parseInt(answer, 10) - 1;
    const picked = docs[idx];
    if (!picked) return;
    const doc = await loadDocument(picked.docId);
    if (doc) await store.replaceWithLoaded(doc, picked.savedAt);
  };

  const handleDeleteSaved = async (): Promise<void> => {
    const docs = await listDocuments();
    if (docs.length === 0) {
      alert('没有可删除的存档。');
      return;
    }
    const answer = window.prompt(
      `输入要删除的存档序号：\n${docs
        .map((d: SavedRecord, i: number) => `${i + 1}. ${d.name}`)
        .join('\n')}`,
      '1',
    );
    if (answer === null) return;
    const idx = parseInt(answer, 10) - 1;
    const picked = docs[idx];
    if (picked) await deleteDocument(picked.docId);
  };

  return (
    <header className="toolbar">
      <h1>角色动画工作台</h1>
      <div className="toolbar-groups">
        <div className="tool-group">
          <button onClick={() => store.addShape('ellipse')}>＋椭圆</button>
          <button onClick={() => store.addShape('rect')}>＋矩形</button>
          <button onClick={() => store.addShape('polygon')}>＋三角</button>
        </div>
        <div className="tool-group">
          <button onClick={() => store.undo()} disabled={!state.canUndo} title={state.undoLabel ?? undefined}>
            ↶ 撤销
          </button>
          <button onClick={() => store.redo()} disabled={!state.canRedo} title={state.redoLabel ?? undefined}>
            ↷ 重做
          </button>
        </div>
        <div className="tool-group">
          <button onClick={handleSave}>💾 保存</button>
          <button onClick={handleLoad}>📂 恢复</button>
          <button onClick={handleDeleteSaved}>🗑 删档</button>
          <button
            className="danger"
            onClick={() => {
              if (window.confirm('重置为内置人偶角色？当前未保存的修改会丢失。')) {
                store.resetToInitial();
              }
            }}
          >
            重置
          </button>
        </div>
      </div>
      <div className="save-status">
        {state.dirty ? '● 有未保存修改' : '○ 已保存'}
        {state.lastSavedAt && (
          <span className="saved-time">
            （{new Date(state.lastSavedAt).toLocaleTimeString()}）
          </span>
        )}
      </div>
    </header>
  );
}
