import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import App from './App';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('App 挂载与端到端冒烟', () => {
  it('首屏渲染工具栏、对象树、画布容器、时间轴与内置角色部件', () => {
    vi.useFakeTimers();
    render(<App />);

    expect(screen.getByText('角色动画工作台')).toBeTruthy();
    expect(screen.getByText('对象树（稳定编号 / 父对象 / 绘制顺序）')).toBeTruthy();
    expect(screen.getByText(/画布逻辑尺寸 960×560/)).toBeTruthy();
    // 内置角色关键部件都在对象树里
    expect(screen.getByTestId('tree-node-torso')).toBeTruthy();
    expect(screen.getByTestId('tree-node-hand-l')).toBeTruthy();
    expect(screen.getByTestId('tree-node-bg-ground')).toBeTruthy();
    // 画布坐标约定在详情中明示
    expect(screen.getByText('画布坐标约定')).toBeTruthy();
    expect(screen.getAllByText(/x 向右、y 向下/).length).toBeGreaterThan(0);
  });

  it('在对象树选中手掌后，详情显示局部值、世界矩阵与关键帧区', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    const details = screen.getByText(/详情：左手掌/).closest('.panel')!;
    expect(within(details as HTMLElement).getByText('世界矩阵（祖先→当前相乘结果）')).toBeTruthy();
    expect(within(details as HTMLElement).getByText(/实际访问对象视图/)).toBeTruthy();
    // 父级编号明示
    expect(within(details as HTMLElement).getByText(/forearm-l/)).toBeTruthy();
  });

  it('撤销/重做按钮随历史可用性切换，编辑后可撤销', () => {
    vi.useFakeTimers();
    render(<App />);

    const undoBtn = screen.getByText('↶ 撤销') as HTMLButtonElement;
    const redoBtn = screen.getByText('↷ 重做') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    // 通过添加矢量部件制造一条历史
    fireEvent.click(screen.getByText('＋椭圆'));
    expect(undoBtn.disabled).toBe(false);

    fireEvent.click(undoBtn);
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(false);
    fireEvent.click(redoBtn);
    expect(redoBtn.disabled).toBe(true);
  });

  it('新父零缩放不可逆时换父被拒绝：错误横幅出现且原层级保留', () => {
    vi.useFakeTimers();
    render(<App />);

    // 1) 选中躯干，把缩放 X/Y 都改为 0，使其世界矩阵奇异
    fireEvent.click(screen.getByTestId('tree-node-torso'));
    const torsoDetails = screen.getByText(/详情：躯干/).closest('.panel')!;
    const propInputs = torsoDetails!.querySelectorAll('.prop-row input');
    fireEvent.change(propInputs[3], { target: { value: '0' } });
    fireEvent.change(propInputs[4], { target: { value: '0' } });

    // 2) 选中左大腿（父级为 pelvis），尝试换父到不可逆的 torso
    fireEvent.click(screen.getByTestId('tree-node-thigh-l'));
    const select = document.getElementById('reparent-select') as HTMLSelectElement;
    expect(select.value).toBe('pelvis');
    fireEvent.change(select, { target: { value: 'torso' } });

    // 3) 拒绝原因明示，原层级保留
    expect(screen.getByRole('alert').textContent).toContain('不可逆');
    expect(select.value).toBe('pelvis');
  });
});
