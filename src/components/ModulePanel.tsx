import { Studio } from '../vm/studio';

/**
 * 模块与链接面板：
 *  - 展示每个模块的链接基址/长度、导出（含最终全局地址）、显式导入；
 *  - 按用户确定的顺序上移/下移模块，触发全量重链接（失败保原映像）；
 *  - 展示程序入口导出标签与其最终地址。
 */
export function ModulePanel({ studio }: { studio: Studio }) {
  const s = studio.snap;
  const program = s.program;

  if (!program) {
    return <div className="tab-empty">尚未装载程序。</div>;
  }

  const order = s.moduleOrder;
  const modByName = new Map(program.modules.map((m) => [m.name, m]));
  const layoutByName = new Map(program.layout.map((l) => [l.moduleName, l]));

  const move = (index: number, delta: number) => {
    const next = order.slice();
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    studio.reorderModuleOrder(next);
  };

  return (
    <div className="module-panel">
      <div className="module-entry">
        <span className="module-entry-badge">程序入口</span>
        {program.entrySymbol ? (
          <span>
            导出标签 <code>{program.entrySymbol}</code> 的最终地址 <b>PC={program.entryPc}</b>
            （重置后 PC 回到这里，而不是总为 0）
          </span>
        ) : (
          <span>未显式 .ENTRY，入口为映像起点 <b>PC=0</b>。</span>
        )}
      </div>

      <p className="module-hint">
        代码从 0 起按下列模块顺序连续拼接；JNZ 的标签在链接期才重定位为最终指令下标。
        调整顺序会全量重链接所有模块并迁移断点身份；链接失败时保留当前映像。
      </p>

      <ul className="module-list">
        {order.map((name, i) => {
          const mod = modByName.get(name);
          const lay = layoutByName.get(name);
          if (!mod || !lay) return null;
          return (
            <li key={name} className="module-card">
              <div className="module-card-head">
                <span className="module-order-no">#{i + 1}</span>
                <code className="module-name">{name}</code>
                <span className="module-range">
                  基址 {lay.base} · {lay.length} 条 · 下标 [{lay.base}..{lay.endExclusive - 1}]
                </span>
                <span className="module-move">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                    aria-label={`上移模块 ${name}`}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={i === order.length - 1}
                    onClick={() => move(i, 1)}
                    aria-label={`下移模块 ${name}`}
                  >
                    ↓
                  </button>
                </span>
              </div>
              <div className="module-symbols">
                <div className="module-sym-row">
                  <span className="module-sym-label">导出</span>
                  {Object.keys(mod.exports).length === 0 ? (
                    <span className="module-sym-empty">无</span>
                  ) : (
                    Object.entries(mod.exports).map(([sym, localPc]) => (
                      <code key={sym} className="sym-chip sym-export" title={`模块内相对下标 ${localPc} → 全局 ${lay.base + localPc}`}>
                        {sym} → PC {lay.base + localPc}
                      </code>
                    ))
                  )}
                </div>
                <div className="module-sym-row">
                  <span className="module-sym-label">导入</span>
                  {mod.imports.length === 0 ? (
                    <span className="module-sym-empty">无</span>
                  ) : (
                    mod.imports.map((imp) => (
                      <code key={imp.symbol} className="sym-chip sym-import">
                        {imp.symbol}
                      </code>
                    ))
                  )}
                </div>
                <div className="module-sym-row">
                  <span className="module-sym-label">本地标签</span>
                  {Object.keys(mod.localLabels).length === 0 ? (
                    <span className="module-sym-empty">无</span>
                  ) : (
                    Object.entries(mod.localLabels).map(([sym, def]) => (
                      <code key={sym} className="sym-chip sym-local" title={`模块内相对下标 ${def.pc}`}>
                        {sym} @{def.pc}
                      </code>
                    ))
                  )}
                </div>
                <div className="module-sym-row">
                  <span className="module-sym-label">重定位</span>
                  {mod.relocations.length === 0 ? (
                    <span className="module-sym-empty">无未定引用</span>
                  ) : (
                    mod.relocations.map((r, idx) => (
                      <code key={idx} className={`sym-chip ${r.external ? 'sym-import' : 'sym-local'}`}>
                        第{r.localIndex}条 → {r.symbol}
                        {r.external ? '（外部）' : '（本地）'}
                      </code>
                    ))
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
