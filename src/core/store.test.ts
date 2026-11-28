import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { WorkbenchStore } from './store';
import { createInitialDocument } from './character';
import { saveDocument, loadDocument, listDocuments } from './storage';

describe('WorkbenchStore 编辑与历史', () => {
  it('一次拖拽只产生一条撤销记录，连续移动可一次撤销回起点', () => {
    const store = new WorkbenchStore();
    store.select('hand-l');
    const start = store.getDoc().objects['hand-l'].local.tx;

    store.beginDrag('拖动手掌');
    for (let i = 0; i < 10; i++) {
      store.updateDrag((draft) => {
        draft.objects['hand-l'].local.tx += 3;
      });
    }
    expect(store.getDoc().objects['hand-l'].local.tx).toBeCloseTo(start + 30, 9);
    expect(store.getState().canUndo).toBe(true);

    store.endDrag();
    store.undo();
    expect(store.getDoc().objects['hand-l'].local.tx).toBeCloseTo(start, 9);
    // 再重做回到拖动后
    store.redo();
    expect(store.getDoc().objects['hand-l'].local.tx).toBeCloseTo(start + 30, 9);
  });

  it('cancelDrag 丢弃整条拖拽且不留历史', () => {
    const store = new WorkbenchStore();
    const before = store.getState().canUndo;
    store.beginDrag('拖动躯干');
    store.updateDrag((draft) => {
      draft.objects['torso'].local.tx += 50;
    });
    store.cancelDrag();
    expect(store.getState().canUndo).toBe(before);
    expect(store.getDoc().objects['torso'].local.tx).toBe(
      createInitialDocument().objects['torso'].local.tx,
    );
  });

  it('连续换父再撤销：层级与局部值逐层还原', () => {
    const store = new WorkbenchStore();
    const originalParent = store.getDoc().objects['hand-l'].parentId;
    const originalLocal = { ...store.getDoc().objects['hand-l'].local };

    const r1 = store.reparent('hand-l', 'torso');
    expect(r1.ok).toBe(true);
    expect(store.getDoc().objects['hand-l'].parentId).toBe('torso');

    const r2 = store.reparent('hand-l', null);
    expect(r2.ok).toBe(true);
    expect(store.getDoc().objects['hand-l'].parentId).toBeNull();

    // 撤销第二次：回到 torso
    store.undo();
    expect(store.getDoc().objects['hand-l'].parentId).toBe('torso');
    // 撤销第一次：回到原始父级与原始局部值
    store.undo();
    expect(store.getDoc().objects['hand-l'].parentId).toBe(originalParent);
    expect(store.getDoc().objects['hand-l'].local).toEqual(originalLocal);

    // 重做链路仍可前进
    store.redo();
    expect(store.getDoc().objects['hand-l'].parentId).toBe('torso');
  });

  it('换父被拒绝时文档、历史与错误状态一致', () => {
    const store = new WorkbenchStore();
    const before = JSON.stringify(store.getDoc().objects);
    const canUndoBefore = store.getState().canUndo;

    const res = store.reparent('torso', 'hand-l'); // 成环
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('层级环');
    expect(JSON.stringify(store.getDoc().objects)).toBe(before);
    // 拒绝不产生历史条目
    expect(store.getState().canUndo).toBe(canUndoBefore);
    expect(store.getState().lastError).toContain('拒绝');
  });

  it('删除对象后选区落到有效对象，撤销可恢复选区与对象', () => {
    const store = new WorkbenchStore();
    store.select('hand-l');
    store.deleteObject('hand-l');
    expect(store.getDoc().objects['hand-l']).toBeUndefined();
    const selAfterDelete = store.getState().selectedId;
    expect(selAfterDelete).not.toBeNull();
    expect(store.getDoc().objects[selAfterDelete!]).toBeDefined();

    store.undo();
    expect(store.getDoc().objects['hand-l']).toBeDefined();
  });

  it('删除父对象连带删除后代，撤销整体恢复', () => {
    const store = new WorkbenchStore();
    store.deleteObject('upper-arm-l');
    expect(store.getDoc().objects['upper-arm-l']).toBeUndefined();
    expect(store.getDoc().objects['forearm-l']).toBeUndefined();
    expect(store.getDoc().objects['hand-l']).toBeUndefined();
    // 右侧手臂完好
    expect(store.getDoc().objects['hand-r']).toBeDefined();

    store.undo();
    expect(store.getDoc().objects['upper-arm-l']).toBeDefined();
    expect(store.getDoc().objects['forearm-l']).toBeDefined();
    expect(store.getDoc().objects['hand-l']).toBeDefined();
  });

  it('删光所有对象后选区为 null 且不报错', () => {
    const store = new WorkbenchStore();
    const ids = Object.keys(store.getDoc().objects);
    for (const id of [...ids]) {
      store.select(id);
      store.deleteObject(id);
    }
    expect(store.getState().selectedId).toBeNull();
    expect(Object.keys(store.getDoc().objects)).toHaveLength(0);
    // 撤销仍可恢复
    store.undo();
    expect(Object.keys(store.getDoc().objects).length).toBeGreaterThan(0);
  });

  it('零缩放对象仍可删除、撤销，画布视图不崩溃', () => {
    const store = new WorkbenchStore();
    store.setLocalProp('hand-l', 'scaleX', 0, true);
    store.setLocalProp('hand-l', 'scaleY', 0, true);
    expect(store.getViews()['hand-l']).toBeDefined();
    store.select('hand-l');
    store.deleteObject('hand-l');
    expect(store.getDoc().objects['hand-l']).toBeUndefined();
    store.undo();
    expect(store.getDoc().objects['hand-l'].local.scaleX).toBe(0);
    expect(store.getViews()['hand-l']).toBeDefined();
  });

  it('同刻关键帧覆盖：同对象同时间只有一帧且值为最新', () => {
    const store = new WorkbenchStore();
    store.select('hand-l');
    store.seek(1);
    store.addKeyframeAtCurrentTime('hand-l');
    const first = store.getDoc().objects['hand-l'].keyframes;
    expect(first).toHaveLength(1);

    store.setLocalProp('hand-l', 'tx', 77, true);
    store.addKeyframeAtCurrentTime('hand-l');
    const second = store.getDoc().objects['hand-l'].keyframes;
    expect(second).toHaveLength(1);
    expect(second[0].values.tx).toBe(77);
  });

  it('合并输入窗口内撤销后再次输入，历史与 redo 栈保持一致', () => {
    vi.useFakeTimers();
    const store = new WorkbenchStore();
    const tx0 = store.getDoc().objects['pelvis'].local.tx;

    // 同一属性的连续修改合并为一条历史
    store.setLocalProp('pelvis', 'tx', 10, false);
    store.setLocalProp('pelvis', 'tx', 20, false);
    store.setLocalProp('pelvis', 'tx', 30, false);
    expect(store.getState().canRedo).toBe(false);

    // 立即撤销（合并计时器尚未结束）
    store.undo();
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0, 6);
    expect(store.getState().canRedo).toBe(true);

    // 撤销后再次输入：应产生新历史条目，redo 栈被清空而不是被污染
    store.setLocalProp('pelvis', 'tx', 50, false);
    expect(store.getState().canRedo).toBe(false);
    expect(store.getDoc().objects['pelvis'].local.tx).toBe(50);
    store.undo();
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0, 6);
    vi.useRealTimers();
  });

  it('历史上限内连续撤销重做保持双向一致', () => {
    const store = new WorkbenchStore();
    const tx0 = store.getDoc().objects['pelvis'].local.tx;
    for (let i = 1; i <= 25; i++) {
      store.setLocalProp('pelvis', 'tx', tx0 + i, true);
    }
    // 一路撤销到底
    let guard = 0;
    while (store.getState().canUndo && guard < 100) {
      store.undo();
      guard++;
    }
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0, 6);
    // 一路重做回来
    guard = 0;
    while (store.getState().canRedo && guard < 100) {
      store.redo();
      guard++;
    }
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0 + 25, 6);
  });
});

describe('播放代数守卫：旧异步求值不能盖新拖动', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('播放中开始新拖动，过期 rAF 循环不会回写采样结果', () => {
    const store = new WorkbenchStore();
    // 给手掌加一段动画
    store.addKeyframe('hand-l', 0);
    store.setLocalProp('hand-l', 'tx', 60, true);
    store.addKeyframe('hand-l', 2);

    store.play();
    expect(store.getState().playing).toBe(true);

    // 推进若干帧产生异步采样
    vi.advanceTimersByTime(300);

    // 用户介入：拖动会打断播放并使旧代数失效
    const txAtInterrupt = store.getDoc().objects['hand-l'].local.tx;
    store.beginDrag('新的拖动');
    store.updateDrag((draft) => {
      draft.objects['hand-l'].local.tx = 123.456;
    });
    store.endDrag();
    expect(store.getState().playing).toBe(false);

    // 旧 rAF 即使再被触发，也因代数不匹配而退出；推进时间验证无回写
    const before = JSON.stringify(store.getDoc().objects['hand-l'].local);
    vi.advanceTimersByTime(2000);
    const after = JSON.stringify(store.getDoc().objects['hand-l'].local);
    expect(after).toBe(before);
    expect(store.getDoc().objects['hand-l'].local.tx).toBe(123.456);
    expect(txAtInterrupt).not.toBe(123.456);
  });

  it('seek 后编辑自动回到编辑态（显示文档=源文档）', () => {
    const store = new WorkbenchStore();
    store.addKeyframe('hand-l', 0);
    store.setLocalProp('hand-l', 'ty', 40, true);
    store.addKeyframe('hand-l', 2);

    store.seek(1);
    expect(store.getState().scrubbing).toBe(true);
    expect(store.getState().displayDoc).not.toBe(store.getDoc());

    store.setLocalProp('hand-l', 'rotation', 0.3, true);
    expect(store.getState().scrubbing).toBe(false);
    expect(store.getState().displayDoc).toBe(store.getDoc());
    // 播放头位置保留，仅退出采样视图
    expect(store.getState().playTime).toBeCloseTo(1, 6);
  });
});

describe('IndexedDB 保存与恢复', () => {
  it('保存后可按 docId 完整恢复（层级/顺序/局部/关键帧）', async () => {
    const store = new WorkbenchStore();
    store.setLocalProp('hand-l', 'tx', 33, true);
    store.addKeyframe('hand-l', 1.5);
    const doc = store.getDoc();

    await saveDocument(doc, 123456789);
    const list = await listDocuments();
    expect(list).toHaveLength(1);
    expect(list[0].savedAt).toBe(123456789);

    const restored = await loadDocument(doc.docId);
    expect(restored).not.toBeNull();
    expect(restored!.objects['hand-l'].local.tx).toBe(33);
    expect(restored!.objects['hand-l'].keyframes[0].time).toBe(1.5);
    expect(restored!.objects['bg-ground'].parentId).toBeNull();
    expect(restored!.rootOrder).toEqual(doc.rootOrder);

    // 通过 store 载入后视图立即可用、历史被清空
    await store.replaceWithLoaded(restored!, 123456789);
    expect(store.getState().canUndo).toBe(false);
    expect(store.getViews()['hand-l'].worldPosition).toBeDefined();
    expect(store.getState().dirty).toBe(false);
  });
});
