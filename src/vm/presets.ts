/**
 * 自带的虚构教学程序（全部为合法汇编；错误示例单独给出）。
 * 这些程序只在本虚拟机中运行，不涉及任何本机机器码。
 */

export interface Preset {
  id: string;
  name: string;
  tag: string;
  description: string;
  source: string;
}

/** 题目指定的回绕检查用例（保持五行原样，测试直接引用）。 */
export const WRAP_CHECK_SOURCE = [
  'MOV R0, 65535',
  'MOV R1, 1',
  'ADD R0, R1',
  'STORE 7, R0',
  'HALT',
  '',
].join('\n');

export const WRAP_PRESET: Preset = {
  id: 'wrap-check',
  name: '回绕检查（65535+1）',
  tag: '题目用例',
  description: 'MOV R0,65535 / MOV R1,1 / ADD R0,R1 / STORE 7,R0 / HALT：验证 ADD 模 65536 回绕后 R0=0、内存地址 7=0，HALT 时 PC 停在第 5 条。',
  source: [
    '; 题目指定用例：验证 16 位加法回绕',
    '; 65535 + 1 在模 65536 下等于 0',
    'MOV R0, 65535',
    'MOV R1, 1',
    'ADD R0, R1',
    'STORE 7, R0',
    'HALT',
    '',
  ].join('\n'),
};

export const HOT_LOOP_PRESET: Preset = {
  id: 'hot-loop',
  name: '热循环基准（计数+累加+写内存）',
  tag: '性能对比',
  description:
    'R0 作为递减计数器（用 R3=65535 充当 -1），循环体内累加 R1、写内存 16、回减并 JNZ。默认 3000 轮、动态执行约 12005 条指令，用于比较逐条解码与基本块编译；在循环指令上设断点可观察每轮再次命中。',
  source: [
    '; 热循环：3000 轮计数循环',
    '; R0=计数器  R1=累加和  R2=常数1  R3=65535(即 -1 的 16 位表示)',
    'MOV R0, 3000',
    'MOV R1, 0',
    'MOV R2, 1',
    'MOV R3, 65535',
    'loop:',
    'ADD R1, R2',
    'STORE 16, R1',
    'ADD R0, R3',
    'JNZ R0, loop',
    'HALT',
    '',
  ].join('\n'),
};

export const SUM_LOAD_PRESET: Preset = {
  id: 'sum-load',
  name: '求和循环 + LOAD 读回',
  tag: '全指令覆盖',
  description:
    '把递减中的计数器 R0（10,9,…,1）直接累加进 R1，得到 55，并逐轮写入地址 32；循环结束后用 LOAD 从地址 32 读回（55）覆盖 R3，再 STORE 到地址 33，演示 LOAD/STORE 与全部六条指令。',
  source: [
    '; 计算 10+9+...+1 = 55：把递减计数器本身累加',
    '; R0=计数器兼加数  R1=累加和  R3=65535(即 -1 的 16 位表示)',
    'MOV R0, 10',
    'MOV R1, 0',
    'MOV R3, 65535',
    'loop:',
    'ADD R1, R0',
    'STORE 32, R1',
    'ADD R0, R3',
    'JNZ R0, loop',
    'LOAD R3, 32',
    'STORE 33, R3',
    'HALT',
    '',
  ].join('\n'),
};

export const FALL_OFF_PRESET: Preset = {
  id: 'fall-off',
  name: '缺少 HALT（取指越界演示）',
  tag: '错误暂停',
  description: '程序没有 HALT：三条指令顺序执行完后 PC=3 越出长度为 3 的指令数组，下一次取指进入“取指错误”暂停，且不改变机器态。',
  source: [
    '; 故意不写 HALT：观察取指越界暂停',
    'MOV R0, 1',
    'MOV R1, 2',
    'ADD R0, R1',
    '',
  ].join('\n'),
};

export const ERROR_DEMO_PRESET: Preset = {
  id: 'error-demo',
  name: '错误示例（装载前拒绝）',
  tag: '语法校验',
  description: '集中展示立即数越界、非法寄存器、非法地址、未定义标签、重复标签等问题；点击“装载”后会在对应源码行给出错误，且不会影响当前已装载程序。',
  source: [
    '; 错误示例：装载时会被逐行定位并拒绝',
    'MOV R0, 70000',
    'MOV R9, 1',
    'STORE 256, R0',
    'JNZ R0, nowhere',
    'loop:',
    'MOV R0, 1',
    'JNZ R0, loop',
    'loop:',
    'HALT',
    '',
  ].join('\n'),
};

/**
 * 多模块链接演示（对应本题 A/B/C 场景）：
 * A 两条指令（导出入口 start）、B 三条指令且导出第二条为 loop（其最终全局下标 = A 长度 2 + 本地序号 1 = 3）、
 * C 显式 .IMPORT loop 并在收尾处引用。模块各自独立本地标签，跨模块引用只在链接期重定位。
 */
export const MODULE_LOOP_PRESET: Preset = {
  id: 'module-loop',
  name: '多模块链接（A/B/C · 导出导入 loop）',
  tag: '模块链接',
  description:
    'A（2 条，导出 start 并作为 .ENTRY）→ B（3 条，导出第二条指令 loop，最终全局下标 3）→ C（.IMPORT loop 后引用）。' +
    'R0 从 5 递减到 0：验证模块独立本地标签、显式导出/导入、JNZ 跨模块重定位、入口 PC 重置到导出地址；' +
    '在 A 前插入一条指令后重链接，loop 全局下标平移到 4，C 的引用自动更新而非沿用旧地址。',
  source: [
    '; 多模块链接：A 初始化 / B 计数循环并导出 loop / C 导入 loop 收尾',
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
  ].join('\n'),
};

export const PRESETS: Preset[] = [
  WRAP_PRESET,
  HOT_LOOP_PRESET,
  SUM_LOAD_PRESET,
  MODULE_LOOP_PRESET,
  FALL_OFF_PRESET,
  ERROR_DEMO_PRESET,
];

/** 应用启动时默认装载的程序（用户打开即可单步）。 */
export const DEFAULT_PRESET = WRAP_PRESET;
