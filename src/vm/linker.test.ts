import { describe, expect, it } from 'vitest';
import { assemble, assembleToModules, buildLoadedProgram } from './assembler';
import { locateInstruction, reorderModules, symbolAtPc } from './linker';
import { createInitialMachine, locateAtPc, runReference, stepCompiled, stepDecode } from './engine';
import { compileBlocks } from './blocks';
import { MODULE_LOOP_PRESET } from './presets';
import { LoadedProgram, MachineState } from './types';

/** 题目 A/B/C 场景的标准源码：A 2 条、B 3 条且第二条为 loop、C 导入 loop。 */
const ABC_SOURCE = [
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

/** 在 A 前面（start 标签后）多插一条指令，使 A 变 3 条、后续基址整体 +1。 */
const ABC_LONGER_A = [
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

function mustLoad(source: string): LoadedProgram {
  const r = assemble(source);
  if (!r.ok) throw new Error('装配失败: ' + r.errors.map((e) => `L${e.line} ${e.code} ${e.message}`).join('; '));
  return r.program;
}

describe('模块目标：独立本地标签 + 不写死最终地址', () => {
  it('模块目标保留相对指令、导出相对索引与未定符号引用', () => {
    const r = assembleToModules(ABC_SOURCE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [a, b, c] = r.modules;

    expect(a.name).toBe('A');
    expect(a.instructions).toHaveLength(2);
    expect(b.instructions).toHaveLength(3);
    expect(c.instructions).toHaveLength(3);

    // 模块内指令下标是相对下标：B 的 loop 是其第二条（localIndex 1），汇编期不是全局 3
    expect(b.instructions[1].index).toBe(1);
    expect(b.instructions[1].localIndex).toBe(1);
    expect(b.exports.LOOP).toBe(1); // 导出只记相对索引

    // 重定位项只保留符号，没有任何最终地址字段
    const cReloc = c.relocations.find((x) => x.symbol === 'LOOP');
    expect(cReloc).toBeTruthy();
    expect(cReloc!.external).toBe(true);
    expect(Object.keys(cReloc!)).not.toContain('target');
    expect(Object.keys(cReloc!)).not.toContain('pc');

    // B 内部对本地 loop 的引用是本地重定位项
    const bReloc = b.relocations.find((x) => x.symbol === 'LOOP');
    expect(bReloc?.external).toBe(false);
  });

  it('不同模块允许同名本地标签，各自独立解析', () => {
    const src = [
      '.MODULE A',
      'loop:',
      'MOV R0, 1',
      'JNZ R0, loop',
      'HALT',
      '.MODULE B',
      'loop:',
      'MOV R1, 1',
      'JNZ R1, loop',
      'HALT',
      '',
    ].join('\n');
    const p = mustLoad(src);
    // A 的 LOOP 在全局 0，B 的 LOOP 在全局 3（A 长 3，B base=3）
    expect(p.labels['A::LOOP'].pc).toBe(0);
    expect(p.labels['B::LOOP'].pc).toBe(3);
    // A 的 JNZ（全局1）跳 0，B 的 JNZ（全局4）跳 3
    expect(p.targetPcByIns[1]).toBe(0);
    expect(p.targetPcByIns[4]).toBe(3);
  });
});

describe('链接：从 0 连续拼接 + JNZ 重定位为最终指令下标', () => {
  it('初始布局 loop 最终全局索引为 3，C 的外部引用解析到 3', () => {
    const p = mustLoad(ABC_SOURCE);
    expect(p.layout.map((l) => [l.moduleName, l.base, l.length])).toEqual([
      ['A', 0, 2],
      ['B', 2, 3],
      ['C', 5, 3],
    ]);
    // B 的 LOOP = base 2 + 本地 1 = 3
    expect(p.labels.LOOP.pc).toBe(3);
    // B 内部 JNZ（全局4）与 C 外部 JNZ（全局6）都重定位到 3
    expect(p.targetPcByIns[4]).toBe(3);
    expect(p.targetPcByIns[6]).toBe(3);
    // 入口导出 START 的最终地址是 0
    expect(p.entrySymbol).toBe('START');
    expect(p.entryPc).toBe(0);
    // 源码映射覆盖每个全局下标
    for (let pc = 0; pc < p.instructions.length; pc++) {
      expect(p.sourceMap[pc]).toBeTruthy();
      expect(p.sourceMap[pc].moduleName).toBeTruthy();
    }
  });

  it('A 前面加 1 条后 loop 平移到 4，C 的引用同步更新（不能只重编 A）', () => {
    const p = mustLoad(ABC_LONGER_A);
    expect(p.layout.map((l) => [l.moduleName, l.base, l.length])).toEqual([
      ['A', 0, 3],
      ['B', 3, 3],
      ['C', 6, 3],
    ]);
    expect(p.labels.LOOP.pc).toBe(4); // base 3 + 本地 1
    // B 的 JNZ 全局 = 3+2 = 5，C 的外部 JNZ 全局 = 6+1 = 7，目标都必须是新地址 4
    expect(p.targetPcByIns[5]).toBe(4);
    expect(p.targetPcByIns[7]).toBe(4);
  });

  it('模块换序后基址、入口与所有重定位引用按新顺序重排', () => {
    const r = assembleToModules(ABC_SOURCE);
    if (!r.ok) throw new Error('模块汇编失败');
    // 新顺序 B, A, C
    const reordered = reorderModules(r.modules, ['B', 'A', 'C']);
    const result = buildLoadedProgram(reordered, r.entrySymbol, ABC_SOURCE, 'reordered');
    if (!result.ok) throw new Error('重链接失败: ' + result.errors.map((e) => e.message).join('; '));
    const p = result.program;

    expect(p.layout.map((l) => [l.moduleName, l.base])).toEqual([
      ['B', 0],
      ['A', 3],
      ['C', 5],
    ]);
    // LOOP 现在位于 B（base0）本地1 => 全局1
    expect(p.labels.LOOP.pc).toBe(1);
    // 入口 START 在 A（base3）本地0 => 入口 PC=3，重置后从这里启动
    expect(p.entryPc).toBe(3);
    // C（base5）的外部 JNZ 全局6 仍指向 B 的 LOOP 新地址 1
    expect(p.targetPcByIns[6]).toBe(1);
    // B 内部 JNZ（全局2）指向自己的 LOOP=1
    expect(p.targetPcByIns[2]).toBe(1);
  });
});

describe('链接：循环导入可解析，重复/未定义被拒绝', () => {
  it('循环导入但符号都能解析时合法，重定位交叉指向', () => {
    const src = [
      '.MODULE X',
      '.EXPORT x',
      '.IMPORT y',
      'x:',
      'MOV R0, 1',
      'JNZ R0, y',
      '.MODULE Y',
      '.EXPORT y',
      '.IMPORT x',
      'y:',
      'MOV R1, 2',
      'JNZ R1, x',
      'HALT',
      '',
    ].join('\n');
    const p = mustLoad(src);
    expect(p.labels.X.pc).toBe(0); // X base0，x 本地0
    expect(p.labels.Y.pc).toBe(2); // Y base2（X 长2），y 本地0
    // X 的 JNZ(全局1) -> Y=2；Y 的 JNZ(base2+本地1=全局3) -> X=0
    expect(p.targetPcByIns[1]).toBe(2);
    expect(p.targetPcByIns[3]).toBe(0);
  });

  it('两个模块导出同名符号被拒绝（DUPLICATE_EXPORT）', () => {
    const src = [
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
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.code === 'DUPLICATE_EXPORT')).toBe(true);
  });

  it('引用未导入的外部符号在汇编期被拒绝', () => {
    const src = ['.MODULE A', 'JNZ R0, ghost', 'HALT', ''].join('\n');
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].code).toBe('UNDEFINED_LABEL');
    expect(r.errors[0].moduleName).toBe('A');
  });

  it('本地标签与导入符号同名被拒绝（IMPORT_LOCAL_CONFLICT）', () => {
    const src = ['.MODULE A', '.IMPORT same', 'same:', 'HALT', ''].join('\n');
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.code === 'IMPORT_LOCAL_CONFLICT')).toBe(true);
  });

  it('导出未定义标签被拒绝（UNDEFINED_EXPORT）', () => {
    const src = ['.MODULE A', '.EXPORT nope', 'HALT', ''].join('\n');
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.code === 'UNDEFINED_EXPORT')).toBe(true);
  });

  it('.ENTRY 指向无人导出的符号被拒绝（UNDEFINED_ENTRY）', () => {
    const src = ['.MODULE A', '.ENTRY missing', 'HALT', ''].join('\n');
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.code === 'UNDEFINED_ENTRY')).toBe(true);
  });

  it('空模块被拒绝（EMPTY_MODULE）', () => {
    const src = ['.MODULE A', '; 只有注释', '', '.MODULE B', 'HALT', ''].join('\n');
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.code === 'EMPTY_MODULE')).toBe(true);
  });

  it('模块重名被拒绝（DUPLICATE_MODULE）', () => {
    const src = ['.MODULE A', 'HALT', '.MODULE A', 'HALT', ''].join('\n');
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.code === 'DUPLICATE_MODULE')).toBe(true);
  });

  it('导入了没有任何模块提供的符号被拒绝（UNDEFINED_IMPORT）', () => {
    const src = [
      '.MODULE A',
      '.IMPORT missing',
      'MOV R0, 1',
      'JNZ R0, missing',
      'HALT',
      '',
    ].join('\n');
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.code === 'UNDEFINED_IMPORT')).toBe(true);
  });
});

describe('链接后执行：与参考语义一致并可从 PC 回溯模块', () => {
  it('内置多模块预设执行到 HALT，结果与单文件语义一致', () => {
    const p = mustLoad(MODULE_LOOP_PRESET.source);
    // 逐字段参考执行
    const run = runReference(p);
    expect(run.stopReason).toBe('halt');
    expect(run.machine.regs[0]).toBe(0); // 5 递减到 0
    expect(run.machine.mem[16]).toBe(0); // C 把 0 写入地址16
    expect(run.machine.halted).toBe(true);
    expect(run.machine.pc).toBe(7); // 最后一条 HALT 的全局下标
    // 事件携带模块溯源
    const last = run.events.filter((e) => e.kind === 'instruction').pop()!;
    expect(last.moduleName).toBe('C');
    expect(last.localIndex).toBe(2);
  });

  it('入口不在 0：初始 PC 指向导出标签最终地址，跳过入口前指令', () => {
    const src = [
      '.MODULE A',
      '.EXPORT start',
      '.ENTRY start',
      'MOV R1, 9',
      'start:',
      'MOV R0, 7',
      'HALT',
      '',
    ].join('\n');
    const p = mustLoad(src);
    expect(p.entryPc).toBe(1); // start 是 A 的第二条指令
    const run = runReference(p);
    expect(run.machine.pc).toBe(2); // 停在 HALT
    expect(run.machine.regs[0]).toBe(7);
    expect(run.machine.regs[1]).toBe(0); // 入口前的 MOV R1,9 未执行
  });

  it('多模块程序两条执行路径（逐条解码 vs 块编译）逐步机器态完全一致', () => {
    const p = mustLoad(MODULE_LOOP_PRESET.source);
    const compiled = compileBlocks(p);
    let a: MachineState = createInitialMachine(p.entryPc);
    let b: MachineState = createInitialMachine(p.entryPc);
    for (let i = 0; i < 100000; i++) {
      const ra = stepDecode(p, a);
      const rb = stepCompiled(compiled, b);
      expect(rb.kind).toBe(ra.kind);
      expect(rb.machine).toEqual(ra.machine);
      expect(rb.event.moduleName).toBe(ra.event.moduleName);
      a = ra.machine;
      b = rb.machine;
      if (a.halted || ra.kind === 'fetch') break;
    }
    expect(a.halted).toBe(true);
    expect(b).toEqual(a);
  });

  it('调试器溯源：任一 PC 可回到模块、模块内行号、本地序号与符号', () => {
    const p = mustLoad(ABC_SOURCE);
    // 全局 PC=3 即 B 的 loop（base2 + 本地1）
    const loc = locateAtPc(p, 3);
    expect(loc).not.toBeNull();
    expect(loc!.moduleName).toBe('B');
    expect(loc!.localIndex).toBe(1);
    expect(loc!.symbol).toBe('LOOP');

    // linker 辅助函数等价
    expect(locateInstruction(p, 3)?.moduleName).toBe('B');
    expect(symbolAtPc(p, 3)).toBe('LOOP');

    // 越界 PC 返回 null，而不是误套到某条指令
    expect(locateAtPc(p, 999)).toBeNull();
    expect(locateInstruction(p, 999)).toBeNull();

    // 改长 A 重链接后，同一源指令身份的新 PC=4 仍可溯源到 B/本地1
    const longer = mustLoad(ABC_LONGER_A);
    const loc2 = locateAtPc(longer, 4);
    expect(loc2?.moduleName).toBe('B');
    expect(loc2?.localIndex).toBe(1);
  });
});
