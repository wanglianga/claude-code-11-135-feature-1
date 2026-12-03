/**
 * 链接器：把若干模块目标（ModuleObject）按“用户确定的模块顺序”链接成一个完整映像。
 *
 * 关键设计（对应题目要求）：
 *  1. 代码从 0 起，按模块顺序连续拼接：base[0]=0，base[i+1]=base[i]+len[i]。
 *     模块变长只会改变其后模块的基址，重链接时全部重定位项统一回填。
 *  2. 先构造候选完整映像（指令副本重排全局下标、源码映射、全局导出表），
 *     再统一核验：重复导出、未定义符号（含声明了却没人提供的导入）、
 *     越界跳转、源码映射缺口、入口导出存在；任一失败都返回错误、不产出映像，
 *     由调用方保留上一版机器映像（“链接失败保原机器映像”）。
 *  3. JNZ 的标签操作数在编出的模块目标里只是重定位项（符号），
 *     链接时才解析为“可重定位的指令索引”——最终全局下标，写入 targetPcByIns；
 *     汇编阶段从未猜测过最终地址。
 *  4. 循环导入只要符号都能在全局导出表中解析即合法：先建完整符号表再做重定位，
 *     模块顺序不影响符号可解析性，只影响最终地址。
 */
import {
  LabelDef,
  LoadedProgram,
  ModuleLayout,
  ModuleObject,
  SourceError,
  SourceInstruction,
  SourceMapping,
} from './types';

export interface LinkSuccess {
  ok: true;
  /** 重排全局下标后的完整指令数组（指令对象的副本，模块目标本身不被修改） */
  instructions: SourceInstruction[];
  /** 全局标签表：导出符号用裸名，模块内本地标签用 模块名::标签名 命名空间键 */
  labels: Record<string, LabelDef>;
  entryPc: number;
  entrySymbol: string | null;
  /** 全局指令下标 -> JNZ 最终目标下标 */
  targetPcByIns: Record<number, number>;
  sourceMap: Record<number, SourceMapping>;
  /** 每个模块的链接基址与长度（UI 模块面板用） */
  layout: ModuleLayout[];
}

export type LinkResult = LinkSuccess | { ok: false; errors: SourceError[] };

interface GlobalExport {
  pc: number;
  moduleName: string;
  globalLine: number;
}

/**
 * 全量重链接所有模块。模块顺序即 modules 数组顺序（由源码 .MODULE 出现顺序确定，
 * 也可由调用方重排后传入，支持“模块换序”验证）。
 */
export function linkModules(
  modules: ModuleObject[],
  entrySymbol: string | null,
  source: string,
): LinkResult {
  const errors: SourceError[] = [];

  // ---- 1. 按顺序计算基址：代码从 0 起连续拼接 ----
  const layout: ModuleLayout[] = [];
  let cursor = 0;
  for (const mod of modules) {
    const base = cursor;
    const length = mod.instructions.length;
    layout.push({ moduleName: mod.name, base, length, endExclusive: base + length });
    cursor += length;
  }
  const totalLength = cursor;

  // ---- 2. 构造候选完整映像 + 全局导出表（同时核验重复导出） ----
  const instructions: SourceInstruction[] = [];
  const sourceMap: Record<number, SourceMapping> = {};
  const labels: Record<string, LabelDef> = {};
  const globalExports = new Map<string, GlobalExport>();
  const baseByName = new Map<string, number>();
  const singleModule = modules.length === 1;

  for (let mi = 0; mi < modules.length; mi++) {
    const mod = modules[mi];
    const base = layout[mi].base;
    baseByName.set(mod.name, base);

    // 本地标签写入命名空间键；单模块（main）同时写裸名以保持单文件标签表行为
    for (const [name, def] of Object.entries(mod.localLabels)) {
      const globalPc = base + def.pc;
      const namespaced = `${mod.name}::${name}`;
      labels[namespaced] = { name: namespaced, line: def.line, pc: globalPc };
      if (singleModule) labels[name] = { name, line: def.line, pc: globalPc };
    }

    // 全局导出表：跨模块重名在此核验
    for (const [name, localPc] of Object.entries(mod.exports)) {
      const pc = base + localPc;
      const declLine = mod.exportLines[name] ?? mod.globalStartLine;
      if (globalExports.has(name)) {
        const first = globalExports.get(name)!;
        errors.push({
          line: declLine,
          column: 1,
          message: `导出符号 "${name}" 重复：模块 ${mod.name} 与模块 ${first.moduleName} 都导出了它（后者声明于全局第 ${first.globalLine} 行）；全局导出符号必须唯一。`,
          code: 'DUPLICATE_EXPORT',
          moduleName: mod.name,
          moduleLine: declLine - mod.globalStartLine + 1,
        });
      } else {
        globalExports.set(name, { pc, moduleName: mod.name, globalLine: declLine });
        labels[name] = { name, line: declLine, pc };
      }
    }

    // 指令副本重排为全局下标，并建立源码映射
    for (const local of mod.instructions) {
      const globalIndex = base + local.index;
      const moduleLine = local.moduleLine ?? local.line;
      const copy: SourceInstruction = {
        ...local,
        index: globalIndex,
        line: local.line,
        moduleName: mod.name,
        localIndex: local.index,
        moduleLine,
      };
      instructions.push(copy);
      sourceMap[globalIndex] = {
        moduleName: mod.name,
        moduleLine,
        localIndex: local.index,
        globalLine: local.line,
      };
    }
  }

  // ---- 3. 入口解析：必须指向一个导出标签；未显式指定时入口为 0 ----
  let entryPc = 0;
  let resolvedEntrySymbol: string | null = null;
  if (entrySymbol !== null) {
    const ex = globalExports.get(entrySymbol);
    if (!ex) {
      errors.push({
        line: findEntryLine(source),
        column: 1,
        message: `.ENTRY ${entrySymbol} 指定的入口符号没有任何模块导出：程序入口必须是一个已 .EXPORT 的标签。`,
        code: 'UNDEFINED_ENTRY',
      });
    } else {
      entryPc = ex.pc;
      resolvedEntrySymbol = entrySymbol;
    }
  }

  // ---- 4. 核验所有显式导入都能被某个模块导出（循环导入在此天然可解析） ----
  for (const mod of modules) {
    for (const imp of mod.imports) {
      if (!globalExports.has(imp.symbol)) {
        errors.push({
          line: imp.globalLine,
          column: 1,
          message: `模块 ${mod.name} 在第 ${imp.moduleLine} 行导入的符号 "${imp.symbol}" 没有任何模块导出：未定义的外部引用，链接拒绝。`,
          code: 'UNDEFINED_IMPORT',
          moduleName: mod.name,
          moduleLine: imp.moduleLine,
        });
      }
    }
  }

  // ---- 5. 重定位：把每条 JNZ 的符号引用解析为最终全局指令下标 ----
  const targetPcByIns: Record<number, number> = {};
  for (const mod of modules) {
    const base = baseByName.get(mod.name)!;
    for (const reloc of mod.relocations) {
      const sourceIns = mod.instructions[reloc.localIndex];
      const globalPc = base + reloc.localIndex;
      let target: number;
      if (!reloc.external) {
        // 模块内本地标签：基址 + 模块内相对索引
        const localDef = mod.localLabels[reloc.symbol];
        if (!localDef) {
          errors.push({
            line: reloc.globalLine,
            message: `模块 ${mod.name} 内的跳转引用了不存在的本地标签 "${reloc.symbol}"。`,
            code: 'UNDEFINED_LABEL',
            moduleName: mod.name,
            moduleLine: reloc.moduleLine,
          });
          continue;
        }
        target = base + localDef.pc;
      } else {
        const ex = globalExports.get(reloc.symbol);
        if (!ex) {
          // 导入未提供：第 4 步已在导入声明处报错，这里在引用处补一条定位
          errors.push({
            line: reloc.globalLine,
            message: `JNZ 引用的导入符号 "${reloc.symbol}" 无法解析：没有模块导出该符号。`,
            code: 'UNDEFINED_IMPORT',
            moduleName: mod.name,
            moduleLine: reloc.moduleLine,
          });
          continue;
        }
        target = ex.pc;
      }

      // 越界跳转核验：目标必须落在完整映像的合法指令下标内
      if (target < 0 || target >= totalLength) {
        errors.push({
          line: reloc.globalLine,
          message: `模块 ${mod.name} 第 ${reloc.moduleLine} 行的 JNZ 重定位目标下标 ${target} 越出完整映像（长度 ${totalLength}，合法下标 0..${totalLength - 1}）。`,
          code: 'RELOC_OUT_OF_RANGE',
          moduleName: mod.name,
          moduleLine: reloc.moduleLine,
        });
        continue;
      }
      if (sourceIns.op !== 'JNZ') {
        errors.push({
          line: reloc.globalLine,
          message: `内部错误：重定位项挂在非 JNZ 指令（${sourceIns.op}）上。`,
          code: 'SOURCE_MAP_GAP',
          moduleName: mod.name,
          moduleLine: reloc.moduleLine,
        });
        continue;
      }
      targetPcByIns[globalPc] = target;
    }
  }

  // ---- 6. 源码映射完整性核验：每个全局下标都必须能回到模块/源码行 ----
  for (let pc = 0; pc < totalLength; pc++) {
    const mapping = sourceMap[pc];
    const ins = instructions[pc];
    if (!mapping || !ins || ins.index !== pc) {
      errors.push({
        line: ins?.line ?? 1,
        message: `源码映射在全局下标 ${pc} 处存在缺口：调试器无法把该指令映射回模块与源码行，链接拒绝。`,
        code: 'SOURCE_MAP_GAP',
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    instructions,
    labels,
    entryPc,
    entrySymbol: resolvedEntrySymbol,
    targetPcByIns,
    sourceMap,
    layout,
  };
}

/** 找到 .ENTRY 行的全局行号；找不到时回退到第 1 行。 */
function findEntryLine(source: string): number {
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\.ENTRY\b/i.test(lines[i])) return i + 1;
  }
  return 1;
}

/** 由已链接程序反查某条运行指令的源码映射（模块、源码行、本地序号）。 */
export function locateInstruction(
  program: Pick<LoadedProgram, 'sourceMap' | 'instructions'>,
  pc: number,
): SourceMapping | null {
  return program.sourceMap[pc] ?? null;
}

/** 反查某 PC 处的符号名：优先导出裸名，其次模块命名空间本地标签。 */
export function symbolAtPc(program: Pick<LoadedProgram, 'labels'>, pc: number): string | null {
  let fallback: string | null = null;
  for (const [name, def] of Object.entries(program.labels)) {
    if (def.pc !== pc) continue;
    if (!name.includes('::')) return name;
    fallback ??= name;
  }
  return fallback;
}

/** 重链接辅助：按新的模块名顺序重排模块目标，顺序外的模块丢弃由调用方决定。 */
export function reorderModules(modules: ModuleObject[], orderedNames: string[]): ModuleObject[] {
  const byName = new Map(modules.map((m) => [m.name, m]));
  return orderedNames
    .map((name) => byName.get(name))
    .filter((m): m is ModuleObject => m !== undefined);
}
