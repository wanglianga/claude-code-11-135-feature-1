import { Studio } from '../vm/studio';

/**
 * 断点列表：按“源指令身份（模块 + 模块内指令序号）”组织，
 * 重链接后自动迁移到新全局行；无法对应的标“待重挂”，绝不套用旧数值地址。
 */
export function BreakpointPanel({ studio }: { studio: Studio }) {
  const s = studio.snap;
  const program = s.program;
  const pending = s.pendingBreakpoints;

  const instructionAtLine = (line: number) => program?.instructions.find((i) => i.line === line) ?? null;

  if (s.breakpointIdentities.length === 0) {
    return (
      <div className="tab-empty">
        暂无断点。在左侧编辑器行号槽点击任意<b>含指令的行</b>即可设置断点；
        连续运行会在执行目标指令前暂停。断点按<b>模块 + 模块内指令序号</b>登记，
        模块变长、换序或重链接后自动迁移到新地址，不会把旧 PC 数值套到新程序。
      </div>
    );
  }

  return (
    <div className="bp-panel">
      <div className="bp-toolbar">
        <span className="bp-count">
          共 {s.breakpointIdentities.length} 个断点{s.breakpointLines.length !== s.breakpointIdentities.length ? `（${s.breakpointLines.length} 个生效 / ${pending.length} 个待重挂）` : ''}
        </span>
      </div>
      <ul className="bp-list">
        {s.breakpointLines.map((line) => {
          const ins = instructionAtLine(line);
          return (
            <li key={`active-${line}`} className="bp-item">
              <span className="bp-dot bp-dot-solid" />
              <span className="bp-line">第 {line} 行</span>
              {ins ? (
                <code className="bp-ins">
                  {ins.moduleName ? `[${ins.moduleName}] ` : ''}本地#{(ins.localIndex ?? 0) + 1} · PC={ins.index} · {ins.text}
                </code>
              ) : (
                <span className="bp-warn">该行没有指令</span>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm bp-remove"
                onClick={() => studio.toggleBreakpoint(line)}
                aria-label={`移除第 ${line} 行断点`}
              >
                移除
              </button>
            </li>
          );
        })}
      </ul>

      {pending.length > 0 ? (
        <div className="bp-pending">
          <div className="bp-pending-head">待重挂断点（新映像中找不到同源指令，未套用旧地址）</div>
          <ul className="bp-list">
            {pending.map((p) => (
              <li key={`pending-${p.identity.moduleName}-${p.identity.localIndex}`} className="bp-item bp-item-pending">
                <span className="bp-dot bp-dot-pending" />
                <span className="bp-line">
                  [{p.identity.moduleName}] 本地#{p.identity.localIndex + 1}
                </span>
                <span className="bp-warn">{p.reason}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm bp-remove"
                  onClick={() => studio.removePendingBreakpoint(p.identity.moduleName, p.identity.localIndex)}
                  aria-label="移除待重挂断点"
                >
                  移除
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
