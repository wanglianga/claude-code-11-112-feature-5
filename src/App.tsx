import { useEffect, useMemo, useRef } from 'react';
import { WorkbenchStore } from './core/store';
import { flushBeforeUnload, saveDocument } from './core/storage';
import { Toolbar } from './components/Toolbar';
import { CanvasStage } from './components/CanvasStage';
import { ObjectTree } from './components/ObjectTree';
import { DetailsPanel } from './components/DetailsPanel';
import { Timeline } from './components/Timeline';
import { ExportPanel } from './components/ExportPanel';
import { useWorkbenchStore } from './hooks/useStore';

export default function App() {
  const store = useMemo(() => new WorkbenchStore(), []);
  const state = useWorkbenchStore(store);
  const storeRef = useRef(store);
  storeRef.current = store;

  // 键盘快捷键：Ctrl/⌘+Z 撤销，Ctrl/⌘+Shift+Z 或 Ctrl+Y 重做，Delete 删除
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        store.redo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && store.getState().selectedId) {
        e.preventDefault();
        store.deleteObject(store.getState().selectedId!);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store]);

  // 关页/切后台保护：已发起的 IndexedDB 事务会在卸载后继续完成
  useEffect(() => {
    const flush = (): void => {
      const s = storeRef.current;
      flushBeforeUnload(s.getDoc(), Date.now());
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // 自动保存：文档变更后防抖 4 秒静默落盘，避免长时间工作丢失。
  // 依赖 doc.version 而非全局 revision，hover 等不修改文档的刷新不会重置计时。
  const docVersion = state.doc.version;
  useEffect(() => {
    if (!state.dirty) return;
    const timer = setTimeout(() => {
      const now = Date.now();
      saveDocument(store.getDoc(), now)
        .then(() => store.markSaved(now))
        .catch(() => {
          /* 静默失败，等下次显式保存时报错 */
        });
    }, 4000);
    return () => clearTimeout(timer);
  }, [state.dirty, docVersion, store]);

  return (
    <div className="app">
      <Toolbar store={store} />
      {state.lastError && (
        <div className="error-banner" role="alert">
          <span>{state.lastError}</span>
          <button onClick={() => store.dismissError()}>知道了</button>
        </div>
      )}
      <main className="workspace">
        <div className="left-col">
          <ObjectTree store={store} />
        </div>
        <div className="center-col">
          <CanvasStage store={store} />
          <Timeline store={store} />
        </div>
        <div className="right-col">
          <DetailsPanel store={store} />
          <ExportPanel store={store} />
        </div>
      </main>
    </div>
  );
}
