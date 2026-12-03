/**
 * Studio：与 React 无关的调试台控制器（可在 Node 测试中直接驱动）。
 *
 * 关键并发/语义保证：
 *  1. 编辑稿与已装载程序分离：loadSource 成功才替换 program/machine；
 *     装载失败只更新错误列表，当前执行不受影响。
 *  2. 代次令牌 generation + runToken：每次装载/重置都令旧异步运行循环失效，
 *     旧循环在每个指令边界检查令牌后退出，绝不可能推进新装载的程序
 *     （“旧运行回调不得推进新装载程序”）。
 *  3. 断点在“执行目标指令之前”暂停；从断点暂停点“继续”时，设置一次性
 *     bypassPc 绕过本次刚停的断点，该指令执行后立即清除，下一轮再次到达
 *     同一 PC（循环回边）时正常命中——不会永远停原处，也不会漏掉循环再到达。
 *  4. 连续运行带指令数预算；耗尽只进入 budget 暂停，不等于 HALT 或死循环证明。
 *  5. 两条执行路径共用 engine.applyDecoded 原子核心，逐条指令提交状态。
 */
import { compileBlocks, CompiledProgram } from './blocks';
import { runBenchmark, BenchResult } from './benchmark';
import { assembleToModules, buildLoadedProgram } from './assembler';
import { reorderModules } from './linker';
import {
  createInitialMachine,
  stepCompiled,
  stepDecode,
} from './engine';
import { DEFAULT_PRESET } from './presets';
import {
  createSessionRecord,
  deleteSession,
  getAllSessions,
  getSession,
  putSession,
  sanitizeMachine,
  SavedSessionMeta,
  SavedSessionRecord,
} from './storage';
import {
  BreakpointIdentity,
  DebugState,
  EngineMode,
  LoadedProgram,
  MachineState,
  ModuleObject,
  PendingBreakpoint,
  SourceError,
  TraceEvent,
} from './types';
import { clampInt, sleep, yieldToUi } from './util';

const EVENT_CAP = 400;
export const DEFAULT_BUDGET = 20000;
export const DEFAULT_SPEED_MS = 20;

/** 断点身份键：模块名 + 模块内指令序号，与数值 PC 解耦。 */
function bpKey(id: BreakpointIdentity): string {
  return `${id.moduleName}::${id.localIndex}`;
}

export interface Notice {
  kind: 'info' | 'success' | 'error';
  text: string;
  nonce: number;
}

export interface StudioSnapshot {
  version: number;
  program: LoadedProgram | null;
  programName: string;
  loadErrors: SourceError[];
  machine: MachineState;
  debug: DebugState;
  /** 当前映像中生效断点对应的全局源码行（供编辑器行号槽显示） */
  breakpointLines: number[];
  /** 全部已配置断点的源指令身份（含尚未在当前映像命中的待重挂项） */
  breakpointIdentities: BreakpointIdentity[];
  /** 重链接后无法对应到新映像的断点：标待重挂，绝不套用旧数值地址 */
  pendingBreakpoints: PendingBreakpoint[];
  /** 当前链接的模块顺序（模块名） */
  moduleOrder: string[];
  mode: EngineMode;
  speedMs: number;
  budget: number;
  events: TraceEvent[];
  selectedAddr: number | null;
  bench: BenchResult | null;
  benchRunning: boolean;
  saves: SavedSessionMeta[];
  savesLoaded: boolean;
  notice: Notice | null;
}

function initialSnapshot(): StudioSnapshot {
  return {
    version: 0,
    program: null,
    programName: DEFAULT_PRESET.name,
    loadErrors: [],
    machine: createInitialMachine(),
    debug: { status: 'ready', reason: null },
    breakpointLines: [],
    breakpointIdentities: [],
    pendingBreakpoints: [],
    moduleOrder: [],
    mode: 'decode',
    speedMs: DEFAULT_SPEED_MS,
    budget: DEFAULT_BUDGET,
    events: [],
    selectedAddr: null,
    bench: null,
    benchRunning: false,
    saves: [],
    savesLoaded: false,
    notice: null,
  };
}

export type Unsubscribe = () => void;

export class Studio {
  snap: StudioSnapshot = initialSnapshot();

  private listeners = new Set<() => void>();
  /** 断点身份集合（键 = 模块名::本地指令序号）；与数值地址解耦 */
  private bpIds = new Map<string, BreakpointIdentity>();
  /** 当前映像下，断点身份解析出的全局源码行集合（运行循环断点门用） */
  private bpLineSet = new Set<number>();
  private compiled: CompiledProgram | null = null;
  /** 最近一次成功汇编的模块目标（换序重链接复用，不重新解析源码） */
  private moduleObjects: ModuleObject[] | null = null;
  /** 最近一次成功汇编的入口符号与模块顺序 */
  private entrySymbol: string | null = null;

  /** 装载代次：每次成功/失败的装载尝试与重置都会 +1，旧循环据此退出。 */
  private generation = 0;
  /** 运行令牌：每次启动运行 +1；装载/重置也 +1 以取消在途循环。 */
  private runToken = 0;
  private cancelRequested = false;
  /** 从断点继续时一次性绕过的 PC。 */
  private bypassPc: number | null = null;
  private noticeNonce = 0;

  constructor() {
    // 启动即装载题目回绕用例，打开页面即可单步/运行
    this.loadSource(DEFAULT_PRESET.source, DEFAULT_PRESET.name);
  }

  subscribe(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.snap = { ...this.snap, version: this.snap.version + 1 };
    this.listeners.forEach((l) => l());
  }

  private notify(kind: Notice['kind'], text: string): void {
    this.noticeNonce += 1;
    this.snap = { ...this.snap, notice: { kind, text, nonce: this.noticeNonce } };
    this.emit();
  }

  clearNotice(): void {
    if (this.snap.notice) {
      this.snap = { ...this.snap, notice: null };
      this.emit();
    }
  }

  // ---- 断点身份迁移 ------------------------------------------------------

  /**
   * 把已配置的断点身份投影到新映像：
   *  - 能在 sourceMap 找到同（模块, 本地指令序号）的，迁移为该指令的新全局行号/PC；
   *  - 找不到的标“待重挂”，绝不把旧数值地址套到新程序。
   * 返回生效行集合与待重挂列表。
   */
  private projectBreakpoints(program: LoadedProgram): {
    lines: Set<number>;
    pending: PendingBreakpoint[];
  } {
    const lines = new Set<number>();
    const pending: PendingBreakpoint[] = [];
    for (const id of this.bpIds.values()) {
      let hitGlobalLine: number | null = null;
      for (const ins of program.instructions) {
        if (ins.moduleName === id.moduleName && ins.localIndex === id.localIndex) {
          hitGlobalLine = ins.line;
          break;
        }
      }
      if (hitGlobalLine !== null) {
        lines.add(hitGlobalLine);
      } else {
        pending.push({
          identity: id,
          reason: `模块 ${id.moduleName} 的第 ${id.localIndex + 1} 条指令在新映像中不存在（模块被删改/缩短），旧地址不再套用，待源码恢复后自动重挂。`,
        });
      }
    }
    return { lines, pending };
  }

  /** 由全局源码行找到对应指令的断点身份；该行无指令时返回 null。 */
  private identityAtLine(program: LoadedProgram, line: number): BreakpointIdentity | null {
    const ins = program.instructions.find((x) => x.line === line);
    if (!ins || ins.moduleName === undefined || ins.localIndex === undefined) return null;
    return { moduleName: ins.moduleName, localIndex: ins.localIndex, globalLine: ins.line };
  }

  /** 装载成功后的统一收尾：作废旧运行、编译块、按入口重置机器态、迁移断点。 */
  private commitProgram(program: LoadedProgram, moduleObjects: ModuleObject[]): void {
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;

    this.moduleObjects = moduleObjects;
    this.entrySymbol = program.entrySymbol;
    this.compiled = compileBlocks(program);

    const { lines, pending } = this.projectBreakpoints(program);
    this.bpLineSet = lines;

    this.snap = {
      ...this.snap,
      program,
      programName: program.name,
      loadErrors: [],
      // 重置 PC 到入口导出标签的最终地址，而非总是 0
      machine: createInitialMachine(program.entryPc),
      debug: { status: 'ready', reason: null },
      events: [],
      breakpointLines: [...lines].sort((a, b) => a - b),
      breakpointIdentities: [...this.bpIds.values()],
      pendingBreakpoints: pending,
      moduleOrder: program.layout.map((l) => l.moduleName),
      bench: null,
      benchRunning: false,
    };
    this.emit();
  }

  // ---- 装载 / 重置 -------------------------------------------------------

  /**
   * 装载编辑稿（模块汇编 + 全量重链接）。成功才替换只读程序并把机器态重置到入口地址，
   * 同时递增代次/令牌终止任何在途运行、按源指令身份迁移断点；
   * 失败仅记录行号错误，当前已装载的机器映像、机器态、断点乃至正在运行的循环都原样保留
   * （“链接失败保原机器映像 / 编辑未装载不改变当前执行”）。
   */
  loadSource(source: string, name?: string): { ok: boolean; errors?: SourceError[]; program?: LoadedProgram } {
    // 先做模块汇编：失败时不触碰任何执行态与运行令牌
    const compiled = assembleToModules(source);
    if (!compiled.ok) {
      this.snap = { ...this.snap, loadErrors: compiled.errors };
      this.emit();
      return { ok: false, errors: compiled.errors };
    }

    // 再做全量链接：构造候选完整映像并核验重复导出/未定义符号/越界/映射/入口
    const result = buildLoadedProgram(
      compiled.modules,
      compiled.entrySymbol,
      source,
      name ?? this.snap.programName,
    );
    if (!result.ok) {
      this.snap = { ...this.snap, loadErrors: result.errors };
      this.emit();
      return { ok: false, errors: result.errors };
    }

    this.commitProgram(result.program, compiled.modules);
    return { ok: true, program: result.program };
  }

  /**
   * 模块换序：复用最近一次成功汇编的模块目标，按新顺序全量重链接。
   * 链接失败（如新顺序触发问题）时保留当前映像；成功后重置到入口并迁移断点。
   */
  reorderModuleOrder(orderedNames: string[]): { ok: boolean; errors?: SourceError[] } {
    if (!this.moduleObjects || !this.snap.program) return { ok: false };
    const reordered = reorderModules(this.moduleObjects, orderedNames);
    const program = this.snap.program;
    const result = buildLoadedProgram(reordered, this.entrySymbol, program.source, program.name);
    if (!result.ok) {
      this.notify('error', `模块换序链接失败，已保留当前映像：${result.errors[0]?.message ?? ''}`);
      return { ok: false, errors: result.errors };
    }
    this.commitProgram(result.program, reordered);
    this.notify('success', `已按新顺序重链接 ${reordered.length} 个模块，PC 重置到入口 ${result.program.entryPc}。`);
    return { ok: true };
  }

  /** 重置回“装载初态”：保留程序、断点与设置，机器态全零、PC 回到入口最终地址。 */
  reset(): void {
    if (!this.snap.program) return;
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;
    this.snap = {
      ...this.snap,
      machine: createInitialMachine(this.snap.program.entryPc),
      debug: { status: 'ready', reason: null },
      events: [],
    };
    this.emit();
  }

  // ---- 断点 / 设置 -------------------------------------------------------

  /**
   * 切换某全局源码行上的断点（按源指令身份登记）。
   * 行号槽对无指令行的点击会被 identityAtLine 忽略，不产生空断点。
   */
  toggleBreakpoint(line: number): void {
    const program = this.snap.program;
    if (!program) return;
    const id = this.identityAtLine(program, line);
    if (!id) return;
    const key = bpKey(id);
    if (this.bpIds.has(key)) {
      this.bpIds.delete(key);
    } else {
      this.bpIds.set(key, id);
    }
    const { lines, pending } = this.projectBreakpoints(program);
    this.bpLineSet = lines;
    this.snap = {
      ...this.snap,
      breakpointLines: [...lines].sort((a, b) => a - b),
      breakpointIdentities: [...this.bpIds.values()],
      pendingBreakpoints: pending,
    };
    this.emit();
  }

  /** 移除一个待重挂断点（按身份键）。 */
  removePendingBreakpoint(moduleName: string, localIndex: number): void {
    this.bpIds.delete(bpKey({ moduleName, localIndex, globalLine: 0 }));
    const program = this.snap.program;
    if (program) {
      const { lines, pending } = this.projectBreakpoints(program);
      this.bpLineSet = lines;
      this.snap = {
        ...this.snap,
        breakpointLines: [...lines].sort((a, b) => a - b),
        breakpointIdentities: [...this.bpIds.values()],
        pendingBreakpoints: pending,
      };
    } else {
      this.snap = { ...this.snap, breakpointIdentities: [...this.bpIds.values()] };
    }
    this.emit();
  }

  setMode(mode: EngineMode): void {
    if (this.snap.mode === mode) return;
    this.snap = { ...this.snap, mode };
    this.emit();
  }

  setSpeedMs(ms: number): void {
    this.snap = { ...this.snap, speedMs: clampInt(ms, 0, 200) };
    this.emit();
  }

  setBudget(n: number): void {
    this.snap = { ...this.snap, budget: clampInt(n, 1, 1_000_000) };
    this.emit();
  }

  selectAddr(addr: number | null): void {
    this.snap = { ...this.snap, selectedAddr: addr };
    this.emit();
  }

  // ---- 单步（永远走逐条参考解码，解释最完整） ------------------------------

  stepOnce(): void {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 手动单步不消费断点绕过令牌；下一次 Continue 重新按断点检测
    this.bypassPc = null;
    const result = stepDecode(program, this.snap.machine);
    const events = appendEvent(this.snap.events, result.event);

    if (result.kind === 'fetch') {
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events,
        debug: { status: 'error', reason: { kind: 'fetch', pc: result.machine.pc, length: program.instructions.length } },
      };
    } else if (result.machine.halted) {
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events,
        debug: { status: 'halted', reason: { kind: 'halt', line: result.event.line, pc: result.event.pc } },
      };
    } else {
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events,
        debug: { status: 'paused', reason: { kind: 'step', line: result.event.line, pc: result.event.pc } },
      };
    }
    this.emit();
  }

  // ---- 连续运行（Run / Continue 同一个入口） ------------------------------

  /** 请求暂停：循环在下一条指令边界停下，当前指令已原子提交。 */
  requestPause(): void {
    if (this.snap.debug.status === 'running') {
      this.cancelRequested = true;
    }
  }

  async run(): Promise<void> {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 若当前停在断点上，Continue 必须绕过“本次刚停的那个 PC”一次
    if (this.snap.debug.reason?.kind === 'breakpoint') {
      this.bypassPc = this.snap.machine.pc;
    } else {
      this.bypassPc = null;
    }

    const gen = this.generation;
    const myToken = ++this.runToken;
    this.cancelRequested = false;
    const budget = clampInt(this.snap.budget, 1, 1_000_000);

    this.snap = { ...this.snap, debug: { status: 'running', reason: null } };
    this.emit();

    let remaining = budget;

    for (;;) {
      // 令牌/代次检查：装载新程序、重置或新一轮运行都会使本循环退出
      if (gen !== this.generation || myToken !== this.runToken) return;

      if (this.cancelRequested) {
        this.snap = { ...this.snap, debug: { status: 'paused', reason: { kind: 'user' } } };
        this.emit();
        return;
      }

      const machine = this.snap.machine;
      const pc = machine.pc;
      const length = program.instructions.length;

      // 取指越界：进入取指错误暂停，不改变机器态（stepDecode 的 fetch 分支不提交状态）
      if (pc < 0 || pc >= length) {
        const result = stepDecode(program, machine);
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events: appendEvent(this.snap.events, result.event),
          debug: { status: 'error', reason: { kind: 'fetch', pc, length } },
        };
        this.emit();
        return;
      }

      // 断点门：在目标指令执行前暂停（行集合已按源指令身份投影到当前映像）
      const line = program.instructions[pc].line;
      if (this.bpLineSet.has(line) && this.bypassPc !== pc) {
        this.bypassPc = null;
        this.snap = {
          ...this.snap,
          debug: { status: 'paused', reason: { kind: 'breakpoint', line, pc } },
        };
        this.emit();
        return;
      }
      // 一次性绕过已消费
      this.bypassPc = null;

      // 执行一条指令：按当前引擎选择解码路径或块编译路径，核心原子转移相同
      const result =
        this.snap.mode === 'blocks' && this.compiled
          ? stepCompiled(this.compiled, this.snap.machine)
          : stepDecode(program, this.snap.machine);

      if (result.kind === 'fetch') {
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events: appendEvent(this.snap.events, result.event),
          debug: { status: 'error', reason: { kind: 'fetch', pc: result.machine.pc, length } },
        };
        this.emit();
        return;
      }

      remaining -= 1;
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events: appendEvent(this.snap.events, result.event),
      };
      this.emit();

      if (result.machine.halted) {
        this.snap = {
          ...this.snap,
          debug: { status: 'halted', reason: { kind: 'halt', line: result.event.line, pc: result.event.pc } },
        };
        this.emit();
        return;
      }

      if (remaining <= 0) {
        // 预算耗尽只是暂停：不代表 HALT，也不证明死循环
        this.snap = {
          ...this.snap,
          debug: { status: 'paused', reason: { kind: 'budget', budget, pc: result.machine.pc } },
        };
        this.emit();
        return;
      }

      // 速度控制；极速模式下每 64 条让出一次事件循环，保证取消/UI 可响应
      const delay = this.snap.speedMs;
      if (delay > 0) {
        await sleep(delay);
      } else if ((result.machine.steps & 63) === 0) {
        await yieldToUi();
      }
    }
  }

  // ---- 性能基准 ----------------------------------------------------------

  async runBenchmark(): Promise<BenchResult | null> {
    const program = this.snap.program;
    if (!program || this.snap.benchRunning) return null;
    const gen = this.generation;
    this.snap = { ...this.snap, benchRunning: true };
    this.emit();
    await yieldToUi(); // 让“基准运行中”状态先绘制
    try {
      const result = runBenchmark(program, 24);
      if (gen !== this.generation) return result; // 期间已装载/重置，结果不覆盖新工作台
      this.snap = { ...this.snap, bench: result, benchRunning: false };
      this.emit();
      return result;
    } catch (e) {
      if (gen === this.generation) {
        this.snap = { ...this.snap, benchRunning: false };
        this.notify('error', `基准运行失败：${(e as Error).message}`);
      }
      return null;
    }
  }

  // ---- IndexedDB 存档 / 恢复 ---------------------------------------------

  async refreshSaves(): Promise<void> {
    try {
      const all = await getAllSessions();
      this.snap = { ...this.snap, saves: all.map(toMeta), savesLoaded: true };
      this.emit();
    } catch (e) {
      this.snap = { ...this.snap, savesLoaded: true };
      this.notify('error', `读取 IndexedDB 存档失败：${(e as Error).message}`);
    }
  }

  async saveCurrent(name: string): Promise<SavedSessionRecord | null> {
    const program = this.snap.program;
    if (!program) {
      this.notify('error', '当前没有已装载程序，无法保存。');
      return null;
    }
    const record = createSessionRecord({
      name: name.trim() || this.snap.programName,
      programId: program.id,
      sourceHash: program.sourceHash,
      source: program.source,
      programName: this.snap.programName,
      breakpoints: [...this.bpLineSet].sort((a, b) => a - b),
      breakpointIdentities: [...this.bpIds.values()],
      moduleOrder: this.snap.moduleOrder,
      entrySymbol: program.entrySymbol,
      mode: this.snap.mode,
      speedMs: this.snap.speedMs,
      budget: this.snap.budget,
      steps: this.snap.machine.steps,
      machine: this.snap.machine,
      debug: this.snap.debug,
    });
    try {
      await putSession(record);
      await this.refreshSaves();
      this.notify('success', `已保存存档“${record.name}”（程序身份 ${program.id}，已执行 ${record.machine.steps} 条）。`);
      return record;
    } catch (e) {
      this.notify('error', `保存失败：${(e as Error).message}`);
      return null;
    }
  }

  /**
   * 恢复存档：先取回记录，再用存档源码重新汇编（程序身份校验），
   * 然后回填完整机器态与调试态；装载代次 +1 会终止任何旧运行回调。
   */
  async restoreSession(id: string): Promise<SavedSessionRecord | null> {
    let record: SavedSessionRecord | undefined;
    try {
      record = await getSession(id);
    } catch (e) {
      this.notify('error', `读取存档失败：${(e as Error).message}`);
      return null;
    }
    if (!record) {
      this.notify('error', '存档不存在或已被删除。');
      return null;
    }

    // 先汇编为模块目标；若存档记录了模块顺序，按该顺序重链接（程序身份只依赖源码，与顺序无关）
    const compiledMods = assembleToModules(record.source);
    if (!compiledMods.ok) {
      this.notify('error', `存档中的程序无法重新装载：第 ${compiledMods.errors[0]?.line ?? '?'} 行 ${compiledMods.errors[0]?.message ?? ''}`);
      return null;
    }
    const orderedMods =
      record.moduleOrder && record.moduleOrder.length > 0
        ? reorderModules(compiledMods.modules, record.moduleOrder)
        : compiledMods.modules;
    const assembled = buildLoadedProgram(
      orderedMods,
      record.entrySymbol ?? compiledMods.entrySymbol,
      record.source,
      record.programName,
    );
    if (!assembled.ok) {
      this.notify('error', `存档重链接失败：${assembled.errors[0]?.message ?? ''}`);
      return null;
    }
    if (assembled.program.id !== record.programId || assembled.program.sourceHash !== record.sourceHash) {
      this.notify('error', '程序身份校验失败：存档源码指纹与记录不一致，已拒绝恢复。');
      return null;
    }

    // 恢复断点身份：优先用存档中的源指令身份；旧存档只有行号时按当前映像反查身份
    this.bpIds = new Map();
    if (record.breakpointIdentities && record.breakpointIdentities.length > 0) {
      for (const id of record.breakpointIdentities) {
        this.bpIds.set(bpKey(id), id);
      }
    } else {
      for (const line of record.breakpoints ?? []) {
        const id = this.identityAtLine(assembled.program, line);
        if (id) this.bpIds.set(bpKey(id), id);
      }
    }

    // commitProgram 使旧循环失效、编译块、按入口重置，并把断点身份投影到该映像
    this.commitProgram(assembled.program, orderedMods);

    const restoredMachine = sanitizeMachine(record.machine, assembled.program.instructions.length);
    const machine: MachineState = restoredMachine ?? createInitialMachine(assembled.program.entryPc);
    // 存档时若恰好在运行态（快照瞬间），恢复后转为“已恢复暂停”，由用户决定继续
    const debug: DebugState =
      record.debug && record.debug.status === 'running'
        ? { status: 'paused', reason: { kind: 'restored' } }
        : record.debug && record.debug.status
          ? record.debug
          : { status: 'ready', reason: null };

    this.snap = {
      ...this.snap,
      machine,
      debug,
      mode: record.mode === 'blocks' ? 'blocks' : 'decode',
      speedMs: clampInt(record.speedMs ?? DEFAULT_SPEED_MS, 0, 200),
      budget: clampInt(record.budget ?? DEFAULT_BUDGET, 1, 1_000_000),
      events: [],
      notice: null,
    };
    this.emit();
    this.notify('success', `已恢复存档“${record.name}”：PC=${machine.pc}，已执行 ${machine.steps} 条，可继续单步或运行。`);
    return record;
  }

  async removeSession(id: string): Promise<void> {
    try {
      await deleteSession(id);
      await this.refreshSaves();
      this.notify('info', '存档已删除。');
    } catch (e) {
      this.notify('error', `删除存档失败：${(e as Error).message}`);
    }
  }
}

function appendEvent(events: TraceEvent[], event: TraceEvent): TraceEvent[] {
  if (events.length < EVENT_CAP) return [...events, event];
  return [...events.slice(-(EVENT_CAP - 1)), event];
}

function toMeta(r: SavedSessionRecord): SavedSessionMeta {
  return {
    id: r.id,
    name: r.name,
    savedAt: r.savedAt,
    programId: r.programId,
    sourceHash: r.sourceHash,
    programName: r.programName,
    breakpoints: r.breakpoints,
    mode: r.mode,
    speedMs: r.speedMs,
    budget: r.budget,
    steps: r.steps,
    debug: r.debug,
  };
}
