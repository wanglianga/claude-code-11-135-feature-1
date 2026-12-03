/**
 * 汇编器：把源码文本解析为模块目标（ModuleObject），再交给链接器拼成只读 LoadedProgram。
 *
 * 模块机制（本题新增）：
 *  - 源码可用 `.MODULE 名字` 划分多个模块；没有任何 .MODULE 时整体视为单模块 main。
 *  - 每个模块有独立本地标签命名空间；`.IMPORT 符号` 显式声明外部符号，
 *    `.EXPORT 符号` 显式导出本地标签，`.ENTRY 符号` 指定程序入口（必须是某个导出）。
 *  - 模块级汇编“绝不猜测最终地址”：指令只保留模块内相对下标，
 *    导出只记相对索引，跨模块 JNZ 只记符号引用（重定位项），
 *    最终全局地址由链接器按用户确定的模块顺序统一回填。
 *
 * 所有问题都在“装载前”定位到具体源码行并收集返回（不抛异常、不产出程序）：
 * 未知指令、操作数个数/类型错误、寄存器非法、立即数越界、地址非法、
 * 标签重复、标签未定义、标签跳到模块指令数组外、
 * 本地标签与导入同名、导出未定义、模块重名、非法指令行。
 * 链接期错误（重复导出、未定义导入、入口未定义、重定位越界、源码映射缺口）
 * 见 linker.ts，同样全部收集后一次性拒绝。
 */
import {
  MEM_SIZE,
  OpCode,
  RegIndex,
  SourceError,
  SourceInstruction,
  AssembleResult,
  LoadedProgram,
  ModuleObject,
  ModuleAssembleResult,
  Relocation,
  WORD_MAX,
} from './types';
import { fnv1aHex } from './util';
import { linkModules } from './linker';

const OPCODES: ReadonlySet<string> = new Set<OpCode>([
  'MOV',
  'ADD',
  'LOAD',
  'STORE',
  'JNZ',
  'HALT',
]);

const LABEL_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/;
const REG_RE = /^R([0-3])$/i;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DIRECTIVE_RE = /^\.([A-Za-z_][A-Za-z0-9_]*)\b\s*(.*)$/;

/** 单文件（无 .MODULE）路径使用的模块名。 */
export const MAIN_MODULE = 'MAIN';

/** 解析数字词元：支持十进制、0x 十六进制、0b 二进制；无法解析返回 null。 */
export function parseNumberToken(token: string): number | null {
  const t = token.trim();
  if (/^[0-9]+$/.test(t)) return Number(t);
  if (/^0x[0-9a-f]+$/i.test(t)) return Number.parseInt(t, 16);
  if (/^0b[01]+$/i.test(t)) return Number.parseInt(t.slice(2), 2);
  return null;
}

/** 解析 R0..R3；非法（含 R4、R9、R00、数字）返回 null。 */
export function parseRegToken(token: string): RegIndex | null {
  const m = REG_RE.exec(token.trim());
  if (!m) return null;
  return Number(m[1]) as RegIndex;
}

function stripComment(line: string): string {
  // 语法中没有字符串，; 、# 与 // 都可作为注释起始
  const idx = line.search(/;|#|\/\//);
  return idx >= 0 ? line.slice(0, idx) : line;
}

/** 把指令体切成操作数词元：既支持 "R0, 1"，也宽容 "R0 1"。 */
function tokenizeArgs(argText: string): string[] {
  const args: string[] = [];
  for (const commaPart of argText.split(',')) {
    for (const piece of commaPart.trim().split(/\s+/)) {
      if (piece.length > 0) args.push(piece);
    }
  }
  return args;
}

/** .EXPORT/.IMPORT 后允许逗号或空白分隔的多个标识符。 */
function tokenizeNames(rest: string): string[] {
  return rest
    .split(/[,\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

interface RawSection {
  /** .MODULE 声明的模块名（单文件路径为 MAIN） */
  name: string;
  /** .MODULE 所在拼接稿全局行号（1-based；单文件为 1） */
  startLine: number;
  /** 该模块覆盖的源码行（含 .MODULE 行；单文件为全文） */
  lines: string[];
}

interface SectionPlan {
  sections: RawSection[];
  /** .ENTRY 声明的符号与位置（全局行号）；null 表示未显式指定入口 */
  entry: { symbol: string; line: number } | null;
  errors: SourceError[];
}

/**
 * 第一遍预处理：按 .MODULE 切分模块段，收集 .ENTRY 与结构性错误
 * （模块重名、模块外指令行、非法指令行语法）。
 * .EXPORT/.IMPORT 随段保留，在模块级汇编中处理。
 */
function planSections(source: string): SectionPlan {
  const lines = source.split(/\r?\n/);
  const errors: SourceError[] = [];
  const sections: RawSection[] = [];
  let entry: { symbol: string; line: number } | null = null;
  const moduleNames = new Set<string>();

  const hasAnyModule = lines.some((l) => /^\s*\.[Mm][Oo][Dd][Uu][Ll][Ee]\b/.test(stripComment(l)));

  if (!hasAnyModule) {
    // 单文件路径：整段即 main 模块，不允许出现任何模块指令行
    for (let i = 0; i < lines.length; i++) {
      const code = stripComment(lines[i]).trim();
      const dm = DIRECTIVE_RE.exec(code);
      if (dm) {
        errors.push({
          line: i + 1,
          column: code.indexOf('.') + 1,
          message: `未使用 .MODULE 划分模块时，不允许出现模块指令行 ".${dm[1]}"；多模块源码请先以 .MODULE 开头。`,
          code: 'BAD_DIRECTIVE',
          moduleName: MAIN_MODULE,
          moduleLine: i + 1,
        });
      }
    }
    return { sections: [{ name: MAIN_MODULE, startLine: 1, lines }], entry: null, errors };
  }

  let current: { name: string; startLine: number } | null = null;
  let currentBuf: string[] = [];

  const closeCurrent = (): void => {
    if (current) {
      sections.push({ name: current.name, startLine: current.startLine, lines: currentBuf });
    }
    current = null;
    currentBuf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const code = stripComment(lines[i]).trim();
    if (code.length === 0) {
      if (current) currentBuf.push(lines[i]);
      continue;
    }

    const dm = DIRECTIVE_RE.exec(code);
    if (dm) {
      const directive = dm[1].toUpperCase();
      const rest = dm[2].trim();
      if (directive === 'MODULE') {
        closeCurrent();
        const names = tokenizeNames(rest);
        if (names.length !== 1 || !IDENT_RE.test(names[0])) {
          errors.push({
            line: lineNo,
            column: 1,
            message: `.MODULE 需要恰好一个合法标识符作为模块名（得到 "${rest}"）。`,
            code: 'BAD_DIRECTIVE',
          });
          current = { name: `__BAD_${lineNo}`, startLine: lineNo };
          currentBuf = [lines[i]];
          continue;
        }
        const modName = names[0].toUpperCase();
        if (moduleNames.has(modName)) {
          errors.push({
            line: lineNo,
            column: 1,
            message: `模块名 "${names[0]}" 重复定义：每个 .MODULE 必须使用唯一模块名。`,
            code: 'DUPLICATE_MODULE',
          });
        }
        moduleNames.add(modName);
        current = { name: modName, startLine: lineNo };
        currentBuf = [lines[i]];
        continue;
      }

      if (!current) {
        errors.push({
          line: lineNo,
          column: 1,
          message: `模块指令行 ".${directive}" 必须位于某个 .MODULE 模块内部；多模块源码的第一段必须以 .MODULE 开头。`,
          code: 'BAD_DIRECTIVE',
        });
        continue;
      }
      currentBuf.push(lines[i]);

      if (directive === 'ENTRY') {
        const names = tokenizeNames(rest);
        if (names.length !== 1 || !IDENT_RE.test(names[0])) {
          errors.push({
            line: lineNo,
            column: 1,
            message: `.ENTRY 需要恰好一个导出符号名（得到 "${rest}"）。`,
            code: 'BAD_DIRECTIVE',
            moduleName: current.name,
            moduleLine: lineNo - current.startLine + 1,
          });
        } else if (entry) {
          errors.push({
            line: lineNo,
            column: 1,
            message: `程序入口已在第 ${entry.line} 行指定为 "${entry.symbol}"，不能再次 .ENTRY ${names[0]}。`,
            code: 'BAD_DIRECTIVE',
            moduleName: current.name,
            moduleLine: lineNo - current.startLine + 1,
          });
        } else {
          entry = { symbol: names[0].toUpperCase(), line: lineNo };
        }
      } else if (directive !== 'EXPORT' && directive !== 'IMPORT') {
        errors.push({
          line: lineNo,
          column: 1,
          message: `未知模块指令行 ".${dm[1]}"；仅支持 .MODULE、.EXPORT、.IMPORT、.ENTRY。`,
          code: 'BAD_DIRECTIVE',
          moduleName: current.name,
          moduleLine: lineNo - current.startLine + 1,
        });
      }
      continue;
    }

    if (!current) {
      errors.push({
        line: lineNo,
        column: 1,
        message: `多模块源码中第 ${lineNo} 行不属于任何模块：请把它放进某个 .MODULE 段，或删除 .MODULE 改回单文件程序。`,
        code: 'BAD_DIRECTIVE',
      });
      continue;
    }
    currentBuf.push(lines[i]);
  }
  closeCurrent();

  return { sections, entry, errors };
}

/**
 * 模块级汇编：把一个模块段解析为 ModuleObject。
 * 不做跨模块解析——外部符号只校验“已显式导入”，地址全部留为重定位项。
 */
export function assembleSection(section: RawSection): ModuleAssembleResult {
  const moduleName = section.name;
  const errors: SourceError[] = [];
  const instructions: SourceInstruction[] = [];
  // 本地标签：模块独立命名空间；值为 { 声明行(模块内), 模块内相对下标 }
  const localLabels = new Map<string, { line: number; pc: number; raw: string; globalLine: number }>();
  const importSet = new Map<string, { line: number; globalLine: number }>();
  const exportRaw = new Map<string, { line: number; globalLine: number; raw: string }>();
  const relocations: Relocation[] = [];
  const lineByLocalIndex: Record<number, number> = {};
  // JNZ 符号可能前向引用（标签声明在后面），先记下引用，整模块解析后再统一解析
  const pendingJnz: Array<{
    localIndex: number;
    moduleLine: number;
    globalLine: number;
    symbol: string;
    rawTok: string;
  }> = [];

  const addError = (
    moduleLine: number,
    message: string,
    code: SourceError['code'],
    column?: number,
  ): void => {
    errors.push({
      line: section.startLine + moduleLine - 1,
      column,
      message,
      code,
      moduleName,
      moduleLine,
    });
  };

  for (let i = 0; i < section.lines.length; i++) {
    const moduleLine = i + 1;
    const globalLine = section.startLine + i;
    const code = stripComment(section.lines[i]).trim();
    if (code.length === 0) continue;

    // ---- 模块指令行 ----
    const dm = DIRECTIVE_RE.exec(code);
    if (dm) {
      const directive = dm[1].toUpperCase();
      const rest = dm[2].trim();
      if (directive === 'MODULE') continue; // 段首声明，已在预处理处理
      if (directive === 'ENTRY') continue; // 入口在预处理收集
      if (directive === 'EXPORT' || directive === 'IMPORT') {
        const names = tokenizeNames(rest);
        if (names.length === 0 || names.some((n) => !IDENT_RE.test(n))) {
          addError(moduleLine, `.${directive} 后需要一个或多个合法标识符（得到 "${rest}"）。`, 'BAD_DIRECTIVE', 1);
          continue;
        }
        for (const rawName of names) {
          const key = rawName.toUpperCase();
          if (directive === 'IMPORT') {
            if (!importSet.has(key)) importSet.set(key, { line: moduleLine, globalLine });
          } else if (!exportRaw.has(key)) {
            exportRaw.set(key, { line: moduleLine, globalLine, raw: rawName });
          } else {
            const first = exportRaw.get(key)!;
            addError(
              moduleLine,
              `导出符号 "${rawName}" 在同一模块内重复声明：首次 .EXPORT 在模块内第 ${first.line} 行。`,
              'DUPLICATE_EXPORT',
              1,
            );
          }
        }
        continue;
      }
      addError(moduleLine, `未知模块指令行 ".${dm[1]}"；仅支持 .MODULE、.EXPORT、.IMPORT、.ENTRY。`, 'BAD_DIRECTIVE', 1);
      continue;
    }

    // ---- 可选标签前缀 ----
    let body = code;
    const labelMatch = LABEL_RE.exec(code);
    if (labelMatch) {
      const rawName = labelMatch[1];
      const nameKey = rawName.toUpperCase();
      body = labelMatch[2].trim();

      if (localLabels.has(nameKey)) {
        const first = localLabels.get(nameKey)!;
        addError(
          moduleLine,
          `模块 ${moduleName} 内标签 "${rawName}" 重复定义：首次声明在模块内第 ${first.line} 行；本地标签名必须唯一。`,
          'DUPLICATE_LABEL',
          code.indexOf(rawName) + 1,
        );
      } else {
        // 标签指向模块内下一条指令的相对下标（此刻 instructions.length 即该下标）
        localLabels.set(nameKey, {
          line: moduleLine,
          pc: instructions.length,
          raw: rawName,
          globalLine,
        });
      }
    }

    if (body.length === 0) continue; // 纯标签行

    const headMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(.*)$/.exec(body);
    if (!headMatch) {
      addError(moduleLine, `无法解析的指令行："${body}"。`, 'SYNTAX');
      continue;
    }

    const opRaw = headMatch[1];
    const op = opRaw.toUpperCase() as OpCode;
    const args = tokenizeArgs(headMatch[2] ?? '');
    const opColumn = body.indexOf(opRaw) + 1;

    if (!OPCODES.has(op)) {
      addError(
        moduleLine,
        `未知指令 "${opRaw}"；本虚拟机只支持 MOV、ADD、LOAD、STORE、JNZ、HALT。`,
        'UNKNOWN_OPCODE',
        opColumn,
      );
      continue;
    }

    const localIndexAtPush = instructions.length;
    const pushInstruction = (ins: Omit<SourceInstruction, 'index'>): void => {
      const localIndex = instructions.length;
      instructions.push({ ...ins, index: localIndex });
      lineByLocalIndex[localIndex] = moduleLine;
    };

    switch (op) {
      case 'MOV': {
        if (args.length !== 2) {
          addError(moduleLine, `MOV 需要 2 个操作数：MOV R, 立即数（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rd = parseRegToken(args[0]);
        if (rd === null) {
          addError(moduleLine, `MOV 的目标必须是寄存器 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        const imm = parseNumberToken(args[1]);
        if (imm === null) {
          addError(
            moduleLine,
            `MOV 立即数 "${args[1]}" 无法识别；必须是 0–65535 的整数（可写十进制、0x 十六进制、0b 二进制）。`,
            'BAD_IMMEDIATE',
          );
        } else if (imm < 0 || imm > WORD_MAX || !Number.isInteger(imm)) {
          addError(moduleLine, `MOV 立即数 ${imm} 越界：允许范围 0–65535（16 位无符号）。`, 'BAD_IMMEDIATE');
        }
        if (rd !== null && imm !== null && imm >= 0 && imm <= WORD_MAX && Number.isInteger(imm)) {
          pushInstruction({
            line: globalLine,
            moduleLine,
            raw: body,
            op,
            operands: { regs: [rd], imm },
            text: `MOV R${rd}, ${imm}`,
            moduleName,
            localIndex: localIndexAtPush,
          });
        }
        break;
      }

      case 'ADD': {
        if (args.length !== 2) {
          addError(moduleLine, `ADD 需要 2 个操作数：ADD R, 寄存器（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rd = parseRegToken(args[0]);
        const rs = parseRegToken(args[1]);
        if (rd === null) {
          addError(moduleLine, `ADD 的目标必须是寄存器 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        if (rs === null) {
          const asNum = parseNumberToken(args[1]);
          if (asNum !== null) {
            addError(
              moduleLine,
              `ADD 的第二个操作数必须是寄存器（如 R1），不能是立即数 ${args[1]}；加法按模 65536 回绕。`,
              'BAD_OPERAND_TYPE',
            );
          } else {
            addError(moduleLine, `ADD 的源操作数必须是寄存器 R0–R3，"${args[1]}" 不是合法寄存器。`, 'BAD_REGISTER');
          }
        }
        if (rd !== null && rs !== null) {
          pushInstruction({
            line: globalLine,
            moduleLine,
            raw: body,
            op,
            operands: { regs: [rd, rs] },
            text: `ADD R${rd}, R${rs}`,
            moduleName,
            localIndex: localIndexAtPush,
          });
        }
        break;
      }

      case 'LOAD': {
        if (args.length !== 2) {
          addError(moduleLine, `LOAD 需要 2 个操作数：LOAD R, 地址（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rd = parseRegToken(args[0]);
        if (rd === null) {
          addError(moduleLine, `LOAD 的目标必须是寄存器 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        const addr = parseAddress(args[1], moduleLine, addError);
        if (rd !== null && addr !== null) {
          pushInstruction({
            line: globalLine,
            moduleLine,
            raw: body,
            op,
            operands: { regs: [rd], addr },
            text: `LOAD R${rd}, ${addr}`,
            moduleName,
            localIndex: localIndexAtPush,
          });
        }
        break;
      }

      case 'STORE': {
        if (args.length !== 2) {
          addError(moduleLine, `STORE 需要 2 个操作数：STORE 地址, R（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const addr = parseAddress(args[0], moduleLine, addError);
        const rs = parseRegToken(args[1]);
        if (rs === null) {
          addError(moduleLine, `STORE 的数据来源必须是寄存器 R0–R3，"${args[1]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        if (addr !== null && rs !== null) {
          pushInstruction({
            line: globalLine,
            moduleLine,
            raw: body,
            op,
            operands: { regs: [rs], addr },
            text: `STORE ${addr}, R${rs}`,
            moduleName,
            localIndex: localIndexAtPush,
          });
        }
        break;
      }

      case 'JNZ': {
        if (args.length !== 2) {
          addError(moduleLine, `JNZ 需要 2 个操作数：JNZ R, 标签（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rs = parseRegToken(args[0]);
        if (rs === null) {
          addError(moduleLine, `JNZ 的判断寄存器必须是 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        const labelTok = args[1];
        if (!IDENT_RE.test(labelTok)) {
          const asNum = parseNumberToken(labelTok);
          addError(
            moduleLine,
            `JNZ 的第二个操作数必须是标签名（如 loop），"${labelTok}"${asNum !== null ? ' 是数字而非标签' : ' 不是合法标识符'}。`,
            'BAD_OPERAND_TYPE',
          );
        } else if (rs !== null) {
          const symbol = labelTok.toUpperCase();
          // 先无条件入表（前向引用合法），符号解析延后到整模块解析后
          pendingJnz.push({
            localIndex: localIndexAtPush,
            moduleLine,
            globalLine,
            symbol,
            rawTok: labelTok,
          });
          pushInstruction({
            line: globalLine,
            moduleLine,
            raw: body,
            op,
            operands: { regs: [rs], label: symbol },
            text: `JNZ R${rs}, ${labelTok}`,
            moduleName,
            localIndex: localIndexAtPush,
          });
        }
        break;
      }

      case 'HALT': {
        if (args.length !== 0) {
          addError(moduleLine, `HALT 不接受操作数（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        pushInstruction({
          line: globalLine,
          moduleLine,
          raw: body,
          op,
          operands: { regs: [] },
          text: 'HALT',
          moduleName,
          localIndex: localIndexAtPush,
        });
        break;
      }
    }
  }

  // ---- 模块级语义校验：本地/导入同名、导出未定义、本地标签越界 ----
  for (const [name, imp] of importSet) {
    const local = localLabels.get(name);
    if (local) {
      addError(
        imp.line,
        `导入符号 "${name}" 与模块 ${moduleName} 内第 ${local.line} 行声明的本地标签同名：本地标签与导入符号不得同名，请改名或删除其一。`,
        'IMPORT_LOCAL_CONFLICT',
        1,
      );
    }
  }

  for (const [name, ex] of exportRaw) {
    if (!localLabels.has(name)) {
      addError(
        ex.line,
        `.EXPORT ${ex.raw} 引用的符号在模块 ${moduleName} 内没有对应本地标签：只能导出本模块用 "标签:" 声明过的名字。`,
        'UNDEFINED_EXPORT',
        1,
      );
    }
  }

  // ---- 后置解析：JNZ 符号（支持前向引用）+ 本地标签越界 ----
  for (const ref of pendingJnz) {
    const ins = instructions[ref.localIndex];
    const localDef = localLabels.get(ref.symbol);
    if (localDef) {
      if (localDef.pc >= instructions.length) {
        addError(
          ref.moduleLine,
          `跳转目标标签 "${ref.rawTok}"（声明于模块内第 ${localDef.line} 行）指向模块指令数组外下标 ${localDef.pc}，模块长度为 ${instructions.length}；标签必须指向一条真实指令。`,
          'LABEL_OUT_OF_RANGE',
        );
        continue;
      }
      // 本地引用：记录模块内重定位项，最终地址仍由链接器回填
      relocations.push({
        localIndex: ref.localIndex,
        moduleLine: ref.moduleLine,
        globalLine: ref.globalLine,
        symbol: ref.symbol,
        external: false,
      });
      if (ins) ins.relocKey = `${moduleName}::${ref.symbol}`;
    } else if (importSet.has(ref.symbol)) {
      // 跨模块引用：只记符号，绝不写最终地址
      relocations.push({
        localIndex: ref.localIndex,
        moduleLine: ref.moduleLine,
        globalLine: ref.globalLine,
        symbol: ref.symbol,
        external: true,
      });
      if (ins) ins.relocKey = ref.symbol;
    } else {
      addError(
        ref.moduleLine,
        `JNZ 引用了未定义符号 "${ref.rawTok}"：它既不是模块 ${moduleName} 的本地标签，也未用 .IMPORT 显式导入；跨模块引用必须先 .IMPORT ${ref.rawTok}。`,
        'UNDEFINED_LABEL',
      );
    }
  }

  if (errors.length > 0) {
    errors.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
    return { ok: false, errors };
  }

  if (instructions.length === 0) {
    return {
      ok: false,
      errors: [
        {
          line: section.startLine,
          column: 1,
          message: `模块 ${moduleName} 没有任何可执行指令：每个模块至少要包含一条指令。`,
          code: 'EMPTY_MODULE',
          moduleName,
          moduleLine: 1,
        },
      ],
    };
  }

  const module: ModuleObject = {
    name: moduleName,
    globalStartLine: section.startLine,
    lineCount: section.lines.length,
    instructions,
    localLabels: Object.fromEntries(
      [...localLabels.entries()].map(([name, def]) => [
        name,
        { name, line: def.globalLine, pc: def.pc },
      ]),
    ),
    exports: Object.fromEntries(
      [...exportRaw.entries()]
        .filter(([name]) => localLabels.has(name))
        .map(([name]) => [name, localLabels.get(name)!.pc]),
    ),
    exportLines: Object.fromEntries(
      [...exportRaw.entries()]
        .filter(([name]) => localLabels.has(name))
        .map(([name, ex]) => [name, ex.globalLine]),
    ),
    imports: [...importSet.entries()].map(([symbol, loc]) => ({
      symbol,
      moduleLine: loc.line,
      globalLine: loc.globalLine,
    })),
    relocations,
    lineByLocalIndex,
  };
  return { ok: true, module };
}

/**
 * 由已汇编的模块目标（按给定顺序）+ 入口符号构建只读 LoadedProgram。
 * 链接失败时返回行号错误，不产出程序。供顶层汇编与“模块换序重链接”共用。
 */
export function buildLoadedProgram(
  modules: ModuleObject[],
  entrySymbol: string | null,
  source: string,
  name: string,
): AssembleResult {
  const linked = linkModules(modules, entrySymbol, source);
  if (!linked.ok) {
    linked.errors.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
    return { ok: false, errors: linked.errors };
  }

  const sourceHash = fnv1aHex(source);
  const program: LoadedProgram = {
    id: `prog-${sourceHash}`,
    sourceHash,
    source,
    name,
    instructions: linked.instructions,
    labels: linked.labels,
    lineCount: source.split(/\r?\n/).length,
    modules,
    entryPc: linked.entryPc,
    entrySymbol: linked.entrySymbol,
    targetPcByIns: linked.targetPcByIns,
    sourceMap: linked.sourceMap,
    layout: linked.layout,
  };
  return { ok: true, program };
}

/**
 * 只做“源码 → 模块目标”的编译，不链接。
 * 供模块换序：模块目标可按新顺序交给 buildLoadedProgram 重新链接，无需重新解析源码。
 */
export function assembleToModules(source: string):
  | { ok: true; modules: ModuleObject[]; entrySymbol: string | null }
  | { ok: false; errors: SourceError[] } {
  const plan = planSections(source);
  const errors: SourceError[] = [...plan.errors];
  const modules: ModuleObject[] = [];
  for (const section of plan.sections) {
    const result = assembleSection(section);
    if (!result.ok) errors.push(...result.errors);
    else modules.push(result.module);
  }
  if (errors.length > 0) {
    errors.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
    return { ok: false, errors };
  }
  return { ok: true, modules, entrySymbol: plan.entry?.symbol ?? null };
}

/**
 * 顶层汇编：预处理分段 → 逐模块汇编 → 按段顺序（用户确定的模块顺序）链接。
 * 任一阶段失败都只返回行号错误，不产出程序。
 */
export function assemble(source: string, name = '未命名程序'): AssembleResult {
  const compiled = assembleToModules(source);
  if (!compiled.ok) return { ok: false, errors: compiled.errors };
  return buildLoadedProgram(compiled.modules, compiled.entrySymbol, source, name);
}

/** 校验字面地址词元：必须是 0..255 的整数；返回 null 表示已记录错误。 */
function parseAddress(
  token: string,
  lineNo: number,
  addError: (line: number, message: string, code: SourceError['code'], column?: number) => void,
): number | null {
  const t = token.trim();
  if (/^R[0-3]$/i.test(t)) {
    addError(lineNo, `地址必须是 0–255 的字面量，不能使用寄存器 "${t}"。`, 'BAD_OPERAND_TYPE');
    return null;
  }
  const value = parseNumberToken(t);
  if (value === null || !Number.isInteger(value)) {
    addError(lineNo, `地址 "${t}" 无法识别；必须是 0–255 的整数（支持十进制/0x 十六进制）。`, 'BAD_ADDRESS');
    return null;
  }
  if (value < 0 || value > MEM_SIZE - 1) {
    addError(lineNo, `地址 ${value} 非法：数据内存只有 0–255 共 ${MEM_SIZE} 个 16 位字。`, 'BAD_ADDRESS');
    return null;
  }
  return value;
}
