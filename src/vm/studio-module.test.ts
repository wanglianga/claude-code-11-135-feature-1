import { describe, expect, it } from 'vitest';
import { Studio } from './studio';
import { LoadedProgram } from './types';

const ABC = [
  '.MODULE A',
  '.EXPORT start',
  '.ENTRY start',
  'start:',
  'MOV R0, 5',
  'MOV R2, 65535',
  '',
  '.MODULE B',
  '.EXPORT loop',
  'MOV R1, 0',
  'loop:',
  'ADD R0, R2',
  'JNZ R0, loop',
  '',
  '.MODULE C',
  '.IMPORT loop',
  'STORE 16, R0',
  'JNZ R0, loop',
  'HALT',
  '',
].join('\n');

/** A 前面加一条，A 变 3 条。 */
const ABC_LONGER = [
  '.MODULE A',
  '.EXPORT start',
  '.ENTRY start',
  'start:',
  'MOV R3, 1',
  'MOV R0, 5',
  'MOV R2, 65535',
  '',
  '.MODULE B',
  '.EXPORT loop',
  'MOV R1, 0',
  'loop:',
  'ADD R0, R2',
  'JNZ R0, loop',
  '',
  '.MODULE C',
  '.IMPORT loop',
  'STORE 16, R0',
  'JNZ R0, loop',
  'HALT',
  '',
].join('\n');

/** C 缩短为 2 条（删掉 HALT），使旧的 C 本地第 3 条断点失去对应。 */
const ABC_C_SHORT = [
  '.MODULE A',
  '.EXPORT start',
  '.ENTRY start',
  'start:',
  'MOV R0, 5',
  'MOV R2, 65535',
  '',
  '.MODULE B',
  '.EXPORT loop',
  'MOV R1, 0',
  'loop:',
  'ADD R0, R2',
  'JNZ R0, loop',
  '',
  '.MODULE C',
  '.IMPORT loop',
  'STORE 16, R0',
  'JNZ R0, loop',
  '',
].join('\n');

const DUP_EXPORT = [
  '.MODULE A',
  '.EXPORT dup',
  'dup:',
  'HALT',
  '.MODULE B',
  '.EXPORT dup',
  'dup:',
  'HALT',
  '',
].join('\n');

function lineOf(program: LoadedProgram, moduleName: string, localIndex: number): number {
  const ins = program.instructions.find((x) => x.moduleName === moduleName && x.localIndex === localIndex);
  if (!ins) throw new Error(`找不到 ${moduleName} 本地第 ${localIndex} 条`);
  return ins.line;
}

describe('Studio 模块链接：入口重置与改长重链接', () => {
  it('装载后 PC 重置到入口导出地址（本例入口为 0），loop 初始全局索引 3', () => {
    const st = new Studio();
    const r = st.loadSource(ABC, 'abc');
    expect(r.ok).toBe(true);
    expect(st.snap.program!.entryPc).toBe(0);
    expect(st.snap.program!.labels.LOOP.pc).toBe(3);
    expect(st.snap.machine.pc).toBe(0);
    // C 的外部 JNZ（模块 C 本地1 = 全局6）重定位到 3
    expect(st.snap.program!.targetPcByIns[6]).toBe(3);
  });

  it('A 加一条后重链接：loop 平移到 4、C 引用更新，且不只是重编 A', () => {
    const st = new Studio();
    st.loadSource(ABC, 'abc');
    const before = st.snap.program!;
    expect(before.targetPcByIns[6]).toBe(3);

    st.loadSource(ABC_LONGER, 'abc-longer');
    const after = st.snap.program!;
    expect(after.labels.LOOP.pc).toBe(4);
    // C 的外部 JNZ 现在在全局7，目标更新为 4
    expect(after.targetPcByIns[7]).toBe(4);
    // 机器态已按入口重置
    expect(st.snap.machine.pc).toBe(0);
    expect(st.snap.machine.steps).toBe(0);
  });

  it('模块换序：入口 PC 与全部重定位引用按新顺序重排，机器重置到新入口', () => {
    const st = new Studio();
    st.loadSource(ABC, 'abc');
    const r = st.reorderModuleOrder(['B', 'A', 'C']);
    expect(r.ok).toBe(true);
    const p = st.snap.program!;
    expect(p.layout.map((l) => l.moduleName)).toEqual(['B', 'A', 'C']);
    expect(p.labels.LOOP.pc).toBe(1); // B base0 + 本地1
    expect(p.entryPc).toBe(3); // start 在 A(base3) 本地0
    expect(st.snap.machine.pc).toBe(3); // 重置到入口最终地址而非 0
    expect(p.targetPcByIns[6]).toBe(1); // C 的外部引用跟随到新地址
  });
});

describe('Studio 断点：按源指令身份迁移，无法对应则待重挂', () => {
  it('改长模块后断点迁移到新全局行（不套用旧数值地址）', () => {
    const st = new Studio();
    st.loadSource(ABC, 'abc');
    // 在 B 的 loop（模块 B 本地1）设断点
    const loopLineBefore = lineOf(st.snap.program!, 'B', 1);
    st.toggleBreakpoint(loopLineBefore);
    expect(st.snap.breakpointLines).toEqual([loopLineBefore]);
    const loopPcBefore = st.snap.program!.instructions.find(
      (x) => x.moduleName === 'B' && x.localIndex === 1,
    )!.index;
    expect(loopPcBefore).toBe(3);

    // 改长 A 重链接
    st.loadSource(ABC_LONGER, 'abc-longer');
    // 同一源指令身份仍生效，没有待重挂
    expect(st.snap.pendingBreakpoints).toHaveLength(0);
    const loopPcAfter = st.snap.program!.instructions.find(
      (x) => x.moduleName === 'B' && x.localIndex === 1,
    )!.index;
    expect(loopPcAfter).toBe(4); // 基址平移，断点身份跟随到新 PC
    const loopLineAfter = lineOf(st.snap.program!, 'B', 1);
    expect(st.snap.breakpointLines).toEqual([loopLineAfter]);
    // 身份本身不变
    expect(st.snap.breakpointIdentities).toContainEqual(
      expect.objectContaining({ moduleName: 'B', localIndex: 1 }),
    );
  });

  it('源指令被删除时断点标待重挂，且不把旧 PC 套到新程序', () => {
    const st = new Studio();
    st.loadSource(ABC, 'abc');
    // 在 C 本地第3条（HALT）设断点
    const haltLine = lineOf(st.snap.program!, 'C', 2);
    st.toggleBreakpoint(haltLine);
    expect(st.snap.breakpointLines).toContain(haltLine);

    st.loadSource(ABC_C_SHORT, 'abc-c-short');
    // C 现在只有 2 条，身份 C::2 无对应 → 待重挂
    expect(st.snap.pendingBreakpoints).toHaveLength(1);
    expect(st.snap.pendingBreakpoints[0].identity).toMatchObject({ moduleName: 'C', localIndex: 2 });
    // 当前映像没有任何生效断点行
    expect(st.snap.breakpointLines).toEqual([]);
    // 身份仍被保留，源码恢复后可重挂
    expect(st.snap.breakpointIdentities).toContainEqual(
      expect.objectContaining({ moduleName: 'C', localIndex: 2 }),
    );

    // 恢复完整源码后断点自动重新挂上
    st.loadSource(ABC, 'abc');
    expect(st.snap.pendingBreakpoints).toHaveLength(0);
    expect(st.snap.breakpointLines).toContain(haltLine);
  });

  it('无指令行点击不产生断点', () => {
    const st = new Studio();
    st.loadSource(ABC, 'abc');
    const before = st.snap.breakpointIdentities.length;
    st.toggleBreakpoint(1); // 第1行是注释 "; 多模块..."，无指令
    expect(st.snap.breakpointIdentities).toHaveLength(before);
  });
});

describe('Studio 链接失败保原机器映像', () => {
  it('改坏源码导致链接失败时，程序、机器态、运行态原样保留', () => {
    const st = new Studio();
    st.loadSource(ABC, 'abc');
    st.stepOnce(); // 推进一条，制造非初态
    const progRef = st.snap.program;
    const machRef = st.snap.machine;

    const bad = st.loadSource(DUP_EXPORT, 'bad');
    expect(bad.ok).toBe(false);
    expect(bad.errors!.some((e) => e.code === 'DUPLICATE_EXPORT')).toBe(true);

    // 映像与机器态引用都未被替换
    expect(st.snap.program).toBe(progRef);
    expect(st.snap.machine).toBe(machRef);
    expect(st.snap.machine.steps).toBe(1);
    expect(st.snap.loadErrors.length).toBeGreaterThan(0);
  });

  it('换序后再换回原顺序，布局与重定位引用恢复，且断点身份仍生效', () => {
    const st = new Studio();
    st.loadSource(ABC, 'abc');
    const loopLine = lineOf(st.snap.program!, 'B', 1);
    st.toggleBreakpoint(loopLine);

    st.reorderModuleOrder(['B', 'A', 'C']);
    expect(st.snap.program!.labels.LOOP.pc).toBe(1);
    expect(st.snap.pendingBreakpoints).toHaveLength(0);

    const back = st.reorderModuleOrder(['A', 'B', 'C']);
    expect(back.ok).toBe(true);
    const p = st.snap.program!;
    expect(p.layout.map((l) => l.moduleName)).toEqual(['A', 'B', 'C']);
    expect(p.labels.LOOP.pc).toBe(3);
    expect(p.targetPcByIns[6]).toBe(3);
    // 断点身份在两次重链接后依然有效，重新投影回原全局行
    expect(st.snap.breakpointLines).toEqual([loopLine]);
    expect(st.snap.pendingBreakpoints).toHaveLength(0);
  });
});
