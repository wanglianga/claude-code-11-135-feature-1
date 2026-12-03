// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';

// 告知 React 测试环境支持 act（vitest 的 jsdom 环境不会自动设置）
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 真实 React DOM 交互测试（jsdom）：
 * 通过点击实际按钮/断点槽驱动 App → Studio → 引擎的完整接线，
 * 验证首屏渲染、单步寄存器变化、连续运行到 HALT、断点命中与一次性绕过。
 * Canvas 2D 在 jsdom 中不可用，将 getContext 桩为 null（组件会安全跳过绘制）。
 */

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function installBrowserShims(): void {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
  let rafId = 0;
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  (globalThis as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
    const id = ++rafId;
    const t = setTimeout(() => {
      timers.delete(id);
      cb(performance.now());
    }, 0);
    timers.set(id, t);
    return id;
  };
  (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = (id) => {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    else clearTimeout(id);
    timers.delete(id);
  };
  HTMLCanvasElement.prototype.getContext = function getContextStub() {
    return null;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
  installBrowserShims();
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
});

async function flush(ms = 80): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function normalized(text: string): string {
  return text.replace(/\s+/g, '');
}

function findButton(text: string): HTMLButtonElement {
  const wanted = normalized(text);
  const buttons = Array.from(document.querySelectorAll('button'));
  const found = buttons.find((b) => normalized(b.textContent ?? '').includes(wanted));
  if (!found) {
    throw new Error(`未找到按钮「${text}」；当前按钮：${buttons.map((b) => (b.textContent ?? '').trim()).join(' | ')}`);
  }
  return found as HTMLButtonElement;
}

function clickButton(text: string): void {
  act(() => {
    findButton(text).click();
  });
}

async function renderApp(): Promise<void> {
  await act(async () => {
    root!.render(createElement(App));
  });
  await flush(30);
}

describe('App DOM 交互（默认回绕程序）', () => {
  it('首屏就绪：四个寄存器为 0000，暂停横幅显示就绪', async () => {
    await renderApp();
    expect(document.body.textContent).toContain('已装载 · 就绪');
    const hexes = Array.from(document.querySelectorAll('.reg-hex')).map((el) => el.textContent);
    expect(hexes).toEqual(['0000', '0000', '0000', '0000']);
    expect(document.body.textContent).toContain('回绕检查（65535+1）');
  });

  it('点击单步：R0 变为 FFFF 并进入单步暂停', async () => {
    await renderApp();
    clickButton('单步');
    await flush(40);
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('FFFF');
    expect(document.body.textContent).toContain('单步暂停');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('1');
  });

  it('继续运行到 HALT：回绕后 R0=0000，步数 5，横幅为 HALT', async () => {
    await renderApp();
    clickButton('单步');
    await flush(40);
    clickButton('继续运行'); // 单步暂停后按钮文案为“继续运行”
    await flush(400); // 默认 20ms/步，剩余 4 条约 60ms
    expect(document.body.textContent).toContain('HALT · 程序正常停止');
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('0000');
    expect(document.querySelectorAll('.reg-hex')[1].textContent).toBe('0001');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('5');
    // HALT 后运行/单步按钮禁用
    expect(findButton('连续运行').disabled).toBe(true);
  });

  it('断点槽点击 → 运行在第 5 行 ADD 前命中 → 继续绕过一次后跑到 HALT', async () => {
    await renderApp();
    const bpBtn = document.querySelector<HTMLButtonElement>('button[aria-label="第 5 行断点切换"]');
    expect(bpBtn).not.toBeNull();
    act(() => bpBtn!.click());
    await flush(30);
    expect(bpBtn!.classList.contains('is-bp')).toBe(true);
    // 断点面板徽标出现
    expect(document.body.textContent).toContain('断点');

    clickButton('连续运行'); // 就绪态文案
    await flush(400); // 前两条 MOV 各 20ms，随后在 ADD（第 5 行）前暂停
    expect(document.body.textContent).toContain('断点命中');
    expect(document.body.textContent).toContain('第 5 行');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('2');
    // 断点目标 ADD 尚未执行：R0 仍为 FFFF、R1=0001
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('FFFF');
    expect(document.querySelectorAll('.reg-hex')[1].textContent).toBe('0001');

    clickButton('绕过本次断点'); // 断点暂停后的 Continue 文案
    await flush(500);
    expect(document.body.textContent).toContain('HALT · 程序正常停止');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('5');
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('0000');
  });

  it('装载错误程序：错误行出现且不改变当前程序；点击错误可定位', async () => {
    await renderApp();
    // 选择“错误示例”预设会自动装载并产生行号错误
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="选择内置程序"]');
    expect(select).not.toBeNull();
    await act(async () => {
      select!.value = 'error-demo';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(60);
    expect(document.body.textContent).toContain('第 2 行');
    expect(document.body.textContent).toContain('70000');
    // 当前已装载程序仍是回绕程序（身份徽标），失败装载没有改变执行态
    expect(document.querySelector('.identity-name')?.textContent).toContain('回绕检查');
  });

  it('多模块预设：模块与链接面板展示基址/入口，换序后入口 PC 改变', async () => {
    await renderApp();
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="选择内置程序"]');
    await act(async () => {
      select!.value = 'module-loop';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(60);
    expect(document.querySelector('.identity-name')?.textContent).toContain('多模块链接');

    // 打开“模块与链接”页签
    const moduleTab = Array.from(document.querySelectorAll('button[role="tab"]')).find((b) =>
      (b.textContent ?? '').includes('模块与链接'),
    ) as HTMLButtonElement;
    expect(moduleTab).toBeTruthy();
    await act(async () => {
      moduleTab.click();
    });
    await flush(30);
    const panelText = document.body.textContent ?? '';
    expect(panelText).toContain('程序入口');
    expect(panelText).toContain('A');
    expect(panelText).toContain('B');
    expect(panelText).toContain('C');
    // loop 最终地址 PC=3
    expect(panelText).toContain('PC 3');

    // 把 B 上移到第一位（点第一个模块卡片的上移会被禁用；点 B 卡片的上移按钮）
    const upButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label^="上移模块"]'));
    expect(upButtons.length).toBe(3);
    expect(upButtons[0].disabled).toBe(true); // A 已是首位
    await act(async () => {
      upButtons[1].click(); // 上移 B
    });
    await flush(30);
    // 换序后入口 start 位于 A（新 base=3），横幅就绪文案显示入口 PC=3
    expect(document.body.textContent ?? '').toContain('入口 PC=3');
  });
});
