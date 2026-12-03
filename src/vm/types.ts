/**
 * 虚构 16 位教学汇编虚拟机的核心类型。
 * 该虚拟机只存在于浏览器/测试进程中，绝不执行本机机器码。
 */

export const REG_COUNT = 4;
export const MEM_SIZE = 256;
export const WORD_MASK = 0xffff;
export const WORD_MAX = 65535;

/** 寄存器下标：R0..R3 */
export type RegIndex = 0 | 1 | 2 | 3;

/** 题目规定的全部指令助记符 */
export type OpCode = 'MOV' | 'ADD' | 'LOAD' | 'STORE' | 'JNZ' | 'HALT';

/** 汇编后、尚未解码为内部操作的一条源码指令 */
export interface SourceInstruction {
  /** 指令数组下标（PC 指向它）；模块内汇编时为模块内相对下标，链接后重排为全局下标 */
  index: number;
  /** 1-based 源码行号（错误定位、断点、PC 高亮都用它）；多模块时为拼接稿全局行号 */
  line: number;
  /** 该行去掉标签/注释后的指令原文 */
  raw: string;
  op: OpCode;
  /** 已通过类型/范围校验的操作数 */
  operands: {
    regs: RegIndex[];
    /** MOV 立即数（0..65535） */
    imm?: number;
    /** LOAD/STORE 字面地址（0..255） */
    addr?: number;
    /** JNZ 目标标签（已规范化为大写）；汇编阶段只是符号名，绝不是最终地址 */
    label?: string;
  };
  /** 规范化展示文本，例如 "MOV R0, 65535" */
  text: string;
  /** ---- 模块/源码映射元数据（单文件路径也统一填充，便于断点身份迁移） ---- */
  /** 所属模块名 */
  moduleName?: string;
  /** 模块内指令序号（0-based，不含标签/空行）；重链接后保持稳定的“源指令身份” */
  localIndex?: number;
  /** 模块内源码行号（1-based） */
  moduleLine?: number;
  /** JNZ 引用的重定位键（模块名#符号），链接器据此回填目标 */
  relocKey?: string;
}

export interface LabelDef {
  /** 规范化标签名（大写） */
  name: string;
  /** 标签声明所在源码行（1-based） */
  line: number;
  /** 标签指向的下一条指令下标 */
  pc: number;
}

/** 装载成功后的只读程序：独立指令数组 + 标签表 + 程序身份 */
export interface LoadedProgram {
  /** 程序身份 id：内容哈希派生，用于存档身份校验 */
  id: string;
  /** 装载源码的 FNV-1a 哈希 */
  sourceHash: string;
  /** 精确的装载源码（多模块时为带 .MODULE 指令的拼接稿；编辑稿与它分离） */
  source: string;
  name: string;
  instructions: SourceInstruction[];
  labels: Record<string, LabelDef>;
  /** 源码总行数（含空行/注释） */
  lineCount: number;
  /** ---- 模块链接映像（单文件路径为单 main 模块，字段同样完整） ---- */
  /** 参与链接的模块目标（按用户确定的链接顺序） */
  modules: ModuleObject[];
  /** 程序入口：一个导出标签的最终全局指令下标；未显式指定时为 0 */
  entryPc: number;
  /** 入口导出符号名（单文件无显式入口时为 null，入口即 PC=0） */
  entrySymbol: string | null;
  /** 指令全局下标 -> JNZ 重定位后的最终目标下标（仅 JNZ 指令有键） */
  targetPcByIns: Record<number, number>;
  /** 全局指令下标 -> 源码映射（模块名、模块内行号、本地指令序号） */
  sourceMap: Record<number, SourceMapping>;
  /** 每个模块的链接基址/长度（按链接顺序） */
  layout: ModuleLayout[];
}

/** 一个模块在完整映像中的布局 */
export interface ModuleLayout {
  moduleName: string;
  base: number;
  length: number;
  endExclusive: number;
}

/** 一条指令的源码映射身份：重链接后仍可据此回到模块与源码行 */
export interface SourceMapping {
  moduleName: string;
  /** 模块内 1-based 源码行号 */
  moduleLine: number;
  /** 模块内指令序号（0-based） */
  localIndex: number;
  /** 拼接稿全局 1-based 行号 */
  globalLine: number;
}

/**
 * 模块目标文件（assembler 的模块级产物）。
 * 关键约束：汇编阶段绝不猜测最终地址——
 * 指令对象保留模块内相对下标、导出只记相对索引、跨模块引用只记符号，
 * 最终地址全部留给链接器在重定位阶段回填。
 */
export interface ModuleObject {
  /** 模块名（.MODULE 声明，规范化大写） */
  name: string;
  /** 模块在拼接稿中的起始全局行号（1-based，含 .MODULE 行） */
  globalStartLine: number;
  /** 模块源码总行数（含 .MODULE/.EXPORT/.IMPORT 等指令行与空行） */
  lineCount: number;
  /** 模块内指令对象（localIndex = 数组下标）；index 字段此刻为模块内相对下标 */
  instructions: SourceInstruction[];
  /** 本地标签表：标签名 -> 模块内相对指令下标（独立命名空间） */
  localLabels: Record<string, LabelDef>;
  /** 导出符号名 -> 模块内相对指令下标（显式 .EXPORT 声明） */
  exports: Record<string, number>;
  /** 导出声明所在拼接稿全局行号（链接期重复导出报错定位用） */
  exportLines: Record<string, number>;
  /** 显式 .IMPORT 声明的外部符号（含声明行，链接期未定义报错定位用） */
  imports: ModuleImport[];
  /** 未定符号引用：每条跨模块 JNZ 一项，保留符号而不写死地址 */
  relocations: Relocation[];
  /** 模块内指令序号 -> 模块内源码行号（源码映射） */
  lineByLocalIndex: Record<number, number>;
}

/** 一条显式导入声明 */
export interface ModuleImport {
  symbol: string;
  /** 模块内 1-based 行号 */
  moduleLine: number;
  /** 拼接稿全局 1-based 行号 */
  globalLine: number;
}

/** 一条未定符号引用（重定位项） */
export interface Relocation {
  /** 引用所在指令的模块内相对下标 */
  localIndex: number;
  /** 引用所在模块内源码行号（1-based） */
  moduleLine: number;
  /** 引用所在拼接稿全局行号（1-based） */
  globalLine: number;
  /** 被引用符号（规范化大写）；本地引用为本地标签，外部引用为导入符号 */
  symbol: string;
  /** true = 跨模块导入符号；false = 模块内本地标签（也经统一重定位解析） */
  external: boolean;
}

/**
 * 断点的源指令身份：与数值地址解耦。
 * 重链接后按 (模块名, 本地指令序号) 迁移；找不到对应指令时标待重挂，
 * 绝不把旧 PC 数值套到新程序上。
 */
export interface BreakpointIdentity {
  moduleName: string;
  /** 模块内指令序号（0-based） */
  localIndex: number;
  /** 设置时的拼接稿全局行号（仅展示用） */
  globalLine: number;
}

/** 待重挂断点：新映像里找不到同源指令身份时的挂起记录 */
export interface PendingBreakpoint {
  identity: BreakpointIdentity;
  /** 无法对应原因 */
  reason: string;
}

export type AssembleResult =
  | { ok: true; program: LoadedProgram }
  | { ok: false; errors: SourceError[] };

/** 模块级汇编结果：成功给出模块目标，失败给出定位到模块内行号的错误 */
export type ModuleAssembleResult =
  | { ok: true; module: ModuleObject }
  | { ok: false; errors: SourceError[] };

export type ErrorCode =
  | 'UNKNOWN_OPCODE'
  | 'BAD_OPERAND_COUNT'
  | 'BAD_REGISTER'
  | 'BAD_IMMEDIATE'
  | 'BAD_ADDRESS'
  | 'BAD_OPERAND_TYPE'
  | 'DUPLICATE_LABEL'
  | 'UNDEFINED_LABEL'
  | 'LABEL_OUT_OF_RANGE'
  | 'SYNTAX'
  // ---- 模块汇编 / 链接阶段错误码 ----
  | 'BAD_DIRECTIVE'
  | 'DUPLICATE_MODULE'
  | 'IMPORT_LOCAL_CONFLICT'
  | 'UNDEFINED_EXPORT'
  | 'DUPLICATE_EXPORT'
  | 'UNDEFINED_IMPORT'
  | 'UNDEFINED_ENTRY'
  | 'RELOC_OUT_OF_RANGE'
  | 'EMPTY_MODULE'
  | 'SOURCE_MAP_GAP';

/** 装载前定位到源码行的错误 */
export interface SourceError {
  /** 1-based 行号（多模块拼接稿的全局行号） */
  line: number;
  /** 可选列号（1-based，尽量指向出错词元） */
  column?: number;
  message: string;
  code: ErrorCode;
  /** 多模块时出错所在模块名（单文件路径为 'main'） */
  moduleName?: string;
  /** 模块内 1-based 行号 */
  moduleLine?: number;
}

/**
 * 完整机器态（纯数据，可结构化克隆 / JSON 序列化到 IndexedDB）。
 * 装载后 regs/mem 全零、pc=入口地址、steps=0、未 halted、无取指错误。
 */
export interface MachineState {
  /** R0..R3，无符号 16 位 */
  regs: number[];
  /** 0..255 地址的 16 位数据内存 */
  mem: number[];
  /** 指向指令下标的 PC；合法执行区间为 [0, instructions.length-1] */
  pc: number;
  /** 已原子执行的指令条数（不含取指失败的那次尝试） */
  steps: number;
  /** 是否已执行 HALT（HALT 后 PC 保持在 HALT 指令） */
  halted: boolean;
  /** 最近一次取指越界信息；非 null 时机器态字段本身未被该次取指改变 */
  fetchError: { pc: number; length: number } | null;
}

export type DebugStatusKind = 'ready' | 'running' | 'paused' | 'halted' | 'error';

export type PauseReasonKind =
  | 'ready'
  | 'step'
  | 'breakpoint'
  | 'budget'
  | 'fetch'
  | 'halt'
  | 'user'
  | 'restored';

export interface PauseReason {
  kind: PauseReasonKind;
  /** 相关源码行 */
  line?: number;
  /** 相关指令下标 */
  pc?: number;
  /** 本次连续运行的指令预算 */
  budget?: number;
  /** 取指越界时指令数组长度 */
  length?: number;
}

export interface DebugState {
  status: DebugStatusKind;
  reason: PauseReason | null;
}

export type EngineMode = 'decode' | 'blocks';

/** 一条指令执行造成的状态差异（用于寄存器/内存差异展示） */
export interface ChangeSet {
  regs: Array<{ index: RegIndex; from: number; to: number }>;
  mem: Array<{ addr: number; from: number; to: number }>;
  pcFrom: number;
  pcTo: number;
}

/** 执行日志 / 逐条解码解释事件 */
export interface TraceEvent {
  /** 执行后的累计指令序号（= machine.steps） */
  seq: number;
  kind: 'instruction' | 'fetch';
  line: number;
  pc: number;
  op: OpCode | null;
  text: string;
  /** 面向初学者的逐条解码解释 */
  explanation: string;
  changes: ChangeSet;
  /** 指令所属模块（取指错误时为 null） */
  moduleName?: string | null;
  /** 模块内指令序号（取指错误时为 null） */
  localIndex?: number | null;
}

/** 解码后的内部执行操作（解码路径每步现造；块编译路径只造一次并复用） */
export type DecodedOp =
  | {
      kind: 'MOV';
      line: number;
      pc: number;
      rd: RegIndex;
      imm: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'ADD';
      line: number;
      pc: number;
      rd: RegIndex;
      rs: RegIndex;
      text: string;
      explain: string;
    }
  | {
      kind: 'LOAD';
      line: number;
      pc: number;
      rd: RegIndex;
      addr: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'STORE';
      line: number;
      pc: number;
      addr: number;
      rs: RegIndex;
      text: string;
      explain: string;
    }
  | {
      kind: 'JNZ';
      line: number;
      pc: number;
      rs: RegIndex;
      label: string;
      targetPc: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'HALT';
      line: number;
      pc: number;
      text: string;
      explain: string;
    };

export interface StepResult {
  /** fetch = 取指越界，未执行任何指令、未改变机器态 */
  kind: 'fetch' | 'instruction';
  machine: MachineState;
  event: TraceEvent;
}
