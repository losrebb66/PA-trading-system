const summaryEl = document.querySelector("#summary");
const listEl = document.querySelector("#reviewList");
const refreshBtn = document.querySelector("#refreshBtn");

function money(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "--";
  const number = Number(value);
  return number >= 1000 ? number.toLocaleString("en-US", { maximumFractionDigits: 2 }) : number.toFixed(number < 10 ? 4 : 2);
}

function time(value) {
  if (!value) return "--";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

async function loadReviews() {
  const response = await fetch("/api/review/failures/detail");
  if (!response.ok) return;
  render(await response.json());
}

function render(data) {
  renderSummary(data?.summary || {}, data?.currentStrategySettings || null);
  const failures = data?.failures || [];
  if (!failures.length) {
    listEl.innerHTML = `<div class="review-card empty">暂无失败复盘。亏损平仓后，系统会自动总结原因、对照策略模型，并优化现有参数。</div>`;
    return;
  }
  listEl.innerHTML = failures.map(renderFailure).join("");
}

function renderSummary(summary, settings) {
  const items = [
    ["亏损样本", summary.totalFailures || 0],
    ["累计亏损", `${money(summary.totalLoss || 0)} USDT`],
    ["平均亏损", `${money(summary.averageR || 0)}R`],
    ["高频品种", summary.topSymbol ? `${summary.topSymbol.key} / ${summary.topSymbol.count}` : "--"]
  ];
  if (settings) {
    items.push(["当前策略", `${settings.model || "--"} · 敏感度 ${settings.sensitivity}/5 · R ${settings.targetR}`]);
  }
  summaryEl.innerHTML = items.map(([label, value]) => `
    <div class="card">
      <span>${label}</span>
      <strong>${value}</strong>
    </div>
  `).join("");
}

function renderFailure(item) {
  const strategy = item.strategySnapshot || {};
  const candle = item.candleReview || {};
  const market = item.marketSnapshot || {};
  const reference = item.referenceReview || {};
  const alignment = item.modelAlignment || {};
  const optimization = item.strategyOptimization || {};
  const optimizationSummary = item.optimizationSummary || optimization.optimizationSummary || {};
  const primaryError = item.primaryError || optimization.primaryError || {};
  const model = item.strategyModel || strategy.model || alignment.model || "--";
  return `
    <article class="review-card">
      <div class="review-head">
        <div>
          <h2>${item.symbol} ${sideLabel(item.side)} · ${categoryName(item.category)}</h2>
          <p>${time(item.openedAt)} 开仓，${time(item.closedAt)} 平仓 · ${model}</p>
        </div>
        <span class="pill ${Number(item.rMultiple) < 0 ? "red" : "green"}">${money(item.rMultiple)}R</span>
      </div>

      <div class="summary-box error-box">
        <h3>主要错误点</h3>
        <p class="error-title">${primaryError.title || item.reason || "暂无主要错误归类。"}</p>
        <p>${primaryError.detail || item.reviewSummary || item.reason || "暂无详细复盘。"}</p>
        ${(primaryError.factors || []).length ? `
          <ul class="factor-list">
            ${primaryError.factors.map((text) => `<li>${text}</li>`).join("")}
          </ul>
        ` : ""}
        ${primaryError.lesson ? `<p class="lesson"><strong>教训：</strong>${primaryError.lesson}</p>` : ""}
      </div>

      <div class="summary-box">
        <h3>复盘总结</h3>
        <p>${item.reviewSummary || item.reason || "暂无复盘总结。"}</p>
      </div>

      <div class="grid">
        <div class="meta"><span>入场 / 出场</span><strong>${money(item.entry)} / ${money(item.exit)}</strong></div>
        <div class="meta"><span>止损 / 目标</span><strong>${money(item.stop)} / ${money(item.target)}</strong></div>
        <div class="meta"><span>策略评分 / RR</span><strong>${money(strategy.score)} / 1:${money(strategy.rr || item.plannedR)}</strong></div>
        <div class="meta"><span>止损模型</span><strong>${strategy.stopModel || item.stopModel || "--"}</strong></div>
      </div>

      <div class="columns">
        <div class="panel">
          <h3>模型对齐</h3>
          <ul>
            <li><strong>策略模型：</strong>${model}</li>
            ${(alignment.mismatches || []).map((text) => `<li>${text}</li>`).join("")}
            ${(alignment.modelRules || []).map((text) => `<li><strong>模型规则：</strong>${text}</li>`).join("")}
            <li><strong>对齐结论：</strong>${alignment.verdict || alignment.diagnosis || "继续观察同类失败模式。"}</li>
          </ul>
        </div>
        <div class="panel">
          <h3>本单优化说明</h3>
          <ul>
            <li><strong>优化依据：</strong>${optimizationSummary.basedOnError || primaryError.title || item.reason || "--"}</li>
            <li><strong>优化结论：</strong>${optimizationSummary.narrative || optimization.reason || "暂无优化说明。"}</li>
            ${renderOptimizationItems(optimizationSummary, optimization, item)}
          </ul>
        </div>
      </div>

      <div class="columns">
        <div class="panel">
          <h3>失败证据</h3>
          <ul>
            ${(item.evidence || []).map((text) => `<li>${text}</li>`).join("") || `<li>${item.reason || "暂无证据"}</li>`}
            <li><strong>K 线复盘：</strong>${candle.summary || "暂无持仓 K 线。"}${candle.holdBarCount ? `（${candle.holdBarCount} 根）` : ""}</li>
            <li><strong>Gate 参考：</strong>${reference.summary || "暂无开仓参考数据。"}</li>
            <li><strong>15m 目标：</strong>${strategy.targetTimeNote || "--"}</li>
          </ul>
        </div>
        <div class="panel">
          <h3>市场环境</h3>
          <ul>
            <li><strong>市场过滤：</strong>${(market.filters || []).join("；") || "无明显过滤项"}</li>
            <li><strong>盘口/量能：</strong>量比 ${money(market.volume?.volumeRatio)}，价差 ${money(market.orderFlow?.spreadPct)}%，最优档失衡 ${money(market.orderFlow?.topImbalance)}</li>
            <li><strong>持仓/清算：</strong>主动多空比 ${money(market.positioning?.takerLongShortRatio)}，OI ${money(market.positioning?.openInterest)}，清算 ${market.liquidation?.longLiqCount ?? "--"}/${market.liquidation?.shortLiqCount ?? "--"}</li>
            <li><strong>优化状态：</strong>${optimization.changed ? "已写入策略参数" : (optimization.reason || "参数已在保守区间")}</li>
          </ul>
        </div>
      </div>
    </article>
  `;
}

function renderOptimizationItems(optimizationSummary, optimization, item) {
  const items = optimizationSummary.items || [];
  if (items.length) {
    return items.map((entry) => `
      <li>
        <strong>针对错误调整：</strong>${entry.change}
        <br><span class="muted">原因：${entry.purpose || entry.error || "--"}</span>
      </li>
    `).join("");
  }
  return renderOptimization(optimization, item);
}

function renderOptimization(optimization, item) {
  if (!optimization || !Object.keys(optimization).length) {
    return `<li>该笔为历史样本，尚未执行模型对齐优化。</li>`;
  }
  const lines = [];
  if (optimization.adjustments?.length) {
    lines.push(...optimization.adjustments.map((text) => `<li><strong>已调整：</strong>${text}</li>`));
  }
  const before = optimization.before?.strategySettings || {};
  const after = optimization.after?.strategySettings || {};
  if (before.sensitivity !== after.sensitivity || before.targetR !== after.targetR) {
    lines.push(`<li><strong>策略设置：</strong>敏感度 ${before.sensitivity ?? "--"} → ${after.sensitivity ?? "--"}，目标 R ${before.targetR ?? "--"} → ${after.targetR ?? "--"}</li>`);
  }
  const autoBefore = optimization.before?.autoTrader || {};
  const autoAfter = optimization.after?.autoTrader || {};
  if (autoBefore.minScore !== autoAfter.minScore || autoBefore.confirmationScans !== autoAfter.confirmationScans) {
    lines.push(`<li><strong>自动交易：</strong>最低分 ${autoBefore.minScore ?? "--"} → ${autoAfter.minScore ?? "--"}，确认 ${autoBefore.confirmationScans ?? "--"} → ${autoAfter.confirmationScans ?? "--"} 次，入场距离 ${money(autoBefore.maxEntryDistancePct)}% → ${money(autoAfter.maxEntryDistancePct)}%</li>`);
  }
  if (!lines.length) {
    lines.push(`<li>${optimization.reason || "复盘完成，当前参数无需进一步调整。"}</li>`);
  }
  return lines.join("");
}

function sideLabel(side) {
  return side === "SHORT" ? "空单" : "多单";
}

function categoryName(value) {
  const names = {
    stop_hit: "触发止损",
    manual_adverse: "逆向手动平仓",
    loss_close: "亏损平仓",
    stop_model: "止损模型问题",
    target_unreachable: "目标不可达",
    weak_signal: "信号偏弱",
    false_breakout: "假突破",
    low_volume: "量能不足",
    fast_adverse: "快速逆向",
    time_expired: "超时平仓",
    crowded_side: "方向拥挤"
  };
  return names[value] || value || "--";
}

refreshBtn.addEventListener("click", loadReviews);
loadReviews();
