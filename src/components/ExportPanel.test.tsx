import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ExportPanel } from './ExportPanel';
import { WorkbenchStore } from '../core/store';
import { createWalkOffDocument } from '../core/character';
import { createNodeRenderer } from '../test/nodeRenderer';

afterEach(() => cleanup());

function setup() {
  const store = new WorkbenchStore(createWalkOffDocument());
  const renderer = createNodeRenderer();
  const utils = render(<ExportPanel store={store} renderer={renderer} />);
  return { store, renderer, ...utils };
}

describe('ExportPanel：导出 → 回环校验 → 回放', () => {
  it('导出裁剪包后显示校验通过与逐帧尺寸/偏移/透明面积，并可回放', async () => {
    const { renderer } = setup();

    // 设为 2s @ 4fps，确保走完整个走出画布过程（含空帧）
    const panel = document.querySelector('.export-panel') as HTMLElement;
    const numbers = panel.querySelectorAll('.inline-inputs input[type="number"]');
    // 顺序：canvasW, canvasH, fps, start, end
    fireEvent.change(numbers[2], { target: { value: '4' } });
    fireEvent.change(numbers[4], { target: { value: '2' } });

    fireEvent.click(screen.getByText('▶ 导出 ZIP 交付包'));

    await waitFor(() => expect(screen.getByText(/回环校验/)).toBeTruthy(), { timeout: 15000 });
    await waitFor(() => {
      const el = document.querySelector('.verify-summary');
      expect(el).toBeTruthy();
    }, { timeout: 15000 });


    const summary = document.querySelector('.verify-summary') as HTMLElement;
    expect(summary.textContent).toContain('通过');
    expect(summary.className).toContain('ok');
    expect(summary.textContent).toContain('检查 8 帧');
    expect(summary.textContent).toContain('差异帧 0');

    // 帧表存在，空帧被标出，尺寸/偏移/透明面积都能看到
    const table = document.querySelector('.frame-table') as HTMLTableElement;
    expect(table.querySelectorAll('tbody tr').length).toBe(8);
    expect(table.textContent).toContain('空帧');
    const emptyRows = Array.from(table.querySelectorAll('tbody tr.empty'));
    expect(emptyRows.length).toBeGreaterThan(0);
    for (const row of emptyRows) {
      const cells = Array.from(row.querySelectorAll('td')).map((td) => td.textContent);
      expect(cells[3]).toBe('空帧');
      expect(cells[4]).toBe('—');
      expect(cells[5]).toBe('0');
    }

    // 回放画布与控件出现，可播放
    expect(document.querySelector('.player-canvas')).toBeTruthy();
    fireEvent.click(screen.getByText('▶ 播放'));
    await waitFor(() => expect(screen.getByText('⏸ 暂停')).toBeTruthy());
    fireEvent.click(screen.getByText('⏸ 暂停'));
    renderer.dispose();
  }, 30000);

  it('取消导出：提示未生成清单，不出现校验与下载', async () => {
    const { renderer } = setup();
    const panel = document.querySelector('.export-panel') as HTMLElement;
    const numbers = panel.querySelectorAll('.inline-inputs input[type="number"]');
    // 帧率调高，让导出跨多帧，便于在导出中途取消
    fireEvent.change(numbers[2], { target: { value: '30' } });
    fireEvent.change(numbers[4], { target: { value: '2' } });

    fireEvent.click(screen.getByText('▶ 导出 ZIP 交付包'));
    // 等进度条出现再取消
    await waitFor(() => expect(document.querySelector('.export-progress')).toBeTruthy());
    const cancelBtn = screen.getByText('✕ 取消导出') as HTMLButtonElement;
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn); // 重复取消也是安全的

    await waitFor(() => expect(screen.getByText(/导出已取消/)).toBeTruthy(), { timeout: 20000 });
    expect(document.querySelector('.verify-summary')).toBeNull();
    expect(screen.queryByText(/⬇ 下载/)).toBeNull();
    // 重复取消不会出现“第二个包”
    expect(document.querySelectorAll('.export-result').length).toBe(0);
    renderer.dispose();
  }, 30000);

  it('导入损坏的包体：明确报错，不展示回放', async () => {
    const { renderer } = setup();
    const input = document.querySelector('.hidden-file') as HTMLInputElement;
    const bad = new File([new Uint8Array([1, 2, 3, 4])], 'broken.zip', { type: 'application/zip' });
    fireEvent.change(input, { target: { files: [bad] } });
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toContain('ZIP 解包失败');
    expect(document.querySelector('.player-canvas')).toBeNull();
    renderer.dispose();
  }, 20000);

  it('载入走出画布演示会替换文档并同步终点', async () => {
    const { store } = setup();
    fireEvent.click(screen.getByText('载入走出画布演示'));
    expect(store.getDoc().docId).toBe('walk-off-document');
    const panel = document.querySelector('.export-panel') as HTMLElement;
    const numbers = panel.querySelectorAll('.inline-inputs input[type="number"]');
    expect((numbers[4] as HTMLInputElement).value).toBe('3');
    const within2 = within(document.querySelector('.export-panel') as HTMLElement);
    expect(within2.getByText(/演示场景/)).toBeTruthy();
  });
});
