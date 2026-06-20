const API_BASE = "";
const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"];
const { createChart, CandlestickSeries, HistogramSeries, LineStyle } = window.LightweightCharts;
const marketStrip = document.querySelector("#marketStrip");
const watchlist = document.querySelector("#watchlist");
const chart = document.querySelector("#chart");
const chartPanel = document.querySelector(".chart-panel");
const chartLoader = document.querySelector("#chartLoader");
const futuresPriceEl = document.querySelector("#futuresPrice");
const chartSymbolEl = document.querySelector("#chartSymbol");
const eventsEl = document.querySelector("#events");
const levelsEl = document.querySelector("#levels");
const notesEl = document.querySelector("#notes");
const checklistEl = document.querySelector("#checklist");
const riskBox = document.querySelector("#riskBox");
const paperBox = document.querySelector("#paperBox");
const autoBox = document.querySelector("#autoBox");
const callout = document.querySelector("#callout");
const scoreValue = document.querySelector("#scoreValue");
const scoreText = document.querySelector("#scoreText");
const titleEl = document.querySelector("#instrumentTitle");
const subEl = document.querySelector("#instrumentSub");
const stateChip = document.querySelector("#connState");
const paperOpenBtn = document.querySelector("#paperOpenBtn");
const timeframeButtons = [...document.querySelectorAll("#timeframeGroup button")];
const layerToggles = [...document.querySelectorAll(".layer-toggle")];
const sensitivityInput = document.querySelector("#sensitivity");
const sensitivityValue = document.querySelector("#sensitivityValue");
const targetRInput = document.querySelector("#targetR");
const targetRValue = document.querySelector("#targetRValue");
let tvChart;
let candleSeries;
let volumeSeries;
let priceLines = [];
let strategyReloadTimer;
let analysisRefreshTimer;

const state = {
  symbol: "BTCUSDT",
  timeframe: "1m",
  data: null,
  ws: null,
  layers: { ob: true, fvg: true, liq: true },
  strategy: { sensitivity: 4, targetR: 2 },
  live: false,
  wsConnected: false,
  marketSourceLabel: "",
  paper: null,
  snapshotRequestId: 0,
  snapshotAbortController: null,
  auto: null,
  tickers: new Map(),
  shouldFitChart: true,
  snapshotCache: new Map(),
  prefetchedGroups: new Set(),
  chartDataKey: "",
  chartLoading: false
};

const marketMeta = [
  { symbol: "BTCUSDT", label: "BTCUSDT", interval: "1m" },
  { symbol: "ETHUSDT", label: "ETHUSDT", interval: "1m" },
  { symbol: "SOLUSDT", label: "SOLUSDT", interval: "1m" },
  { symbol: "XRPUSDT", label: "XRPUSDT", interval: "1m" }
];

const watchItems = [
  { symbol: "BTCUSDT", name: "BTCUSDT", note: "Structure Shift" },
  { symbol: "ETHUSDT", name: "ETHUSDT", note: "Range High" },
  { symbol: "SOLUSDT", name: "SOLUSDT", note: "Liquidity Sweep" },
  { symbol: "XRPUSDT", name: "XRPUSDT", note: "Demand Retest" }
];

function money(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  return n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : n.toFixed(n < 10 ? 4 : 2);
}

function setStateChip(kind, text) {
  const dot = stateChip.querySelector(".state-dot");
  const label = stateChip.querySelector("span");
  label.textContent = text;
  dot.className = `state-dot ${kind}`;
}

function refreshMarketStateChip() {
  if (state.marketSourceLabel) {
    setStateChip(state.wsConnected ? "live" : "off", state.marketSourceLabel);
  }
}

function renderMarketStrip() {
  marketStrip.innerHTML = marketMeta.map((item) => `
    <div class="symbol-pill" data-symbol="${item.symbol}">
      <strong>${item.label}</strong>
      <span>${item.interval}</span>
      <span class="quote">${formatChange(getTicker(item.symbol)?.changePct)}</span>
    </div>
  `).join("");
}

function renderWatchlist() {
  watchlist.innerHTML = watchItems.map((item) => {
    const ticker = getTicker(item.symbol);
    const tone = Number(ticker?.changePct || 0) >= 0 ? "up" : "down";
    return `
    <div class="watch-item ${item.symbol === state.symbol ? "active" : ""}" data-symbol="${item.symbol}">
      <strong>${item.name}</strong>
      <span class="${tone}">${formatChange(ticker?.changePct)}</span>
      <small>${item.note}</small>
      <small>${tickerPriceText(ticker)}</small>
    </div>
  `;
  }).join("");
  watchlist.querySelectorAll(".watch-item").forEach((node) => {
    node.addEventListener("click", () => setSymbol(node.dataset.symbol));
  });
}

function getTicker(symbol) {
  return state.tickers.get(String(symbol || "").toUpperCase());
}

function formatChange(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "--";
  return `${Number(value) >= 0 ? "+" : ""}${Number(value).toFixed(2)}%`;
}

function updateTicker({ symbol, price, changePct, source, eventTime }) {
  const normalized = String(symbol || "").toUpperCase();
  if (!normalized) return;
  const current = state.tickers.get(normalized) || {};
  const next = {
    ...current,
    symbol: normalized,
    source: source || current.source,
    eventTime: eventTime || current.eventTime || Date.now()
  };
  if (Number.isFinite(Number(price)) && Number(price) > 0) next.price = Number(price);
  if (Number.isFinite(Number(changePct))) next.changePct = Number(changePct);
  state.tickers.set(normalized, next);
  patchTickerDom(normalized);
}

function patchTickerDom(symbol) {
  const ticker = getTicker(symbol);
  const changeText = formatChange(ticker?.changePct);
  const tone = Number(ticker?.changePct || 0) >= 0 ? "up" : "down";
  const priceText = tickerPriceText(ticker);
  if (symbol === state.symbol) updateFuturesPrice(symbol, ticker?.price);

  const pill = marketStrip.querySelector(`[data-symbol="${symbol}"]`);
  if (pill) {
    const quote = pill.querySelector(".quote");
    quote.textContent = changeText;
    quote.style.color = tone === "up" ? "var(--green)" : "var(--red)";
  }

  const row = watchlist.querySelector(`[data-symbol="${symbol}"]`);
  if (row) {
    const change = row.querySelector("span");
    const price = row.querySelectorAll("small")[1];
    change.textContent = changeText;
    change.className = tone;
    price.textContent = priceText;
  }
}

function tickerPriceText(ticker) {
  if (!hasTickerPrice(ticker)) return "--";
  const label = tickerSourceLabel(ticker);
  return label ? `${money(ticker.price)} · ${label}` : money(ticker.price);
}

function isLiveFuturesTicker(ticker) {
  const source = String(ticker?.source || "");
  return (source.startsWith("gate") || source.startsWith("bitget")) && Number.isFinite(Number(ticker?.price));
}

function hasTickerPrice(ticker) {
  return Number.isFinite(Number(ticker?.price)) && Number(ticker?.price) > 0;
}

function tickerSourceLabel(ticker) {
  const source = String(ticker?.source || "");
  if (source.startsWith("gate")) return "Gate 合约";
  if (source.startsWith("bitget")) return "Bitget 合约";
  if (source === "mock-stream" || source === "mock") return "模拟";
  if (source === "stale-reference") return "过期参考";
  if (source === "unavailable") return "不可达";
  return hasTickerPrice(ticker) ? "参考" : "";
}

function updateFuturesPrice(symbol = state.symbol, price = getTicker(symbol)?.price) {
  if (!futuresPriceEl) return;
  const ticker = getTicker(symbol);
  const label = tickerSourceLabel(ticker);
  futuresPriceEl.textContent = hasTickerPrice(ticker)
    ? `${money(price)} USDT${label ? ` · ${label}` : ""}`
    : "主网合约不可达";
  chartSymbolEl.textContent = futuresChartSymbol(symbol);
}

function setSymbol(symbol) {
  if (state.symbol === symbol) return;
  state.symbol = symbol;
  state.shouldFitChart = true;
  state.data = null;
  state.chartDataKey = "";
  renderWatchlist();
  renderAnalysisPending(symbol);
  clearChartData();
  updateFuturesPrice(symbol, getTicker(symbol)?.price);
  titleEl.textContent = `${symbol} USD-M Perpetual`;
  subEl.textContent = "正在加载该品种结构评分…";
  const cached = cachedSnapshot(symbol, state.timeframe);
  if (cached) {
    applySnapshot(cached, { fromCache: true });
  } else {
    resetChartForLoading(symbol);
  }
  loadSnapshot();
  connectSocket();
}

function setTimeframe(tf) {
  state.timeframe = tf;
  state.shouldFitChart = true;
  timeframeButtons.forEach((btn) => btn.classList.toggle("active", btn.dataset.tf === tf));
  resetChartForLoading(state.symbol);
  loadSnapshot();
}

function updateStrategyFromControls({ reload = true, syncAuto = true } = {}) {
  state.strategy.sensitivity = clampNumber(Math.round(Number(sensitivityInput?.value || 4)), 1, 5);
  state.strategy.targetR = Math.round(clampNumber(Number(targetRInput?.value || 2), 1, 5) * 10) / 10;
  if (sensitivityValue) sensitivityValue.textContent = `${state.strategy.sensitivity}/5`;
  if (targetRValue) targetRValue.textContent = `1:${state.strategy.targetR.toFixed(1)}`;
  if (syncAuto) syncStrategySettings();
  if (reload) {
    state.shouldFitChart = true;
    state.snapshotCache.clear();
    state.prefetchedGroups.clear();
    resetChartForLoading(state.symbol);
    renderAnalysisPending(state.symbol);
    loadSnapshot();
  }
}

async function syncStrategySettings() {
  await fetch("/api/strategy/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(state.strategy)
  }).catch(() => {});
}

async function loadStrategySettings() {
  try {
    const response = await fetch("/api/strategy/settings");
    if (!response.ok) throw new Error("策略设置加载失败");
    applyStrategySettings(await response.json());
  } catch {
    applyStrategySettings(state.strategy);
  }
}

function applyStrategySettings(settings = {}) {
  state.strategy.sensitivity = clampNumber(Math.round(Number(settings.sensitivity ?? state.strategy.sensitivity)), 1, 5);
  state.strategy.targetR = Math.round(clampNumber(Number(settings.targetR ?? settings.minRr ?? state.strategy.targetR), 1, 5) * 10) / 10;
  if (sensitivityInput) sensitivityInput.value = state.strategy.sensitivity;
  if (targetRInput) targetRInput.value = state.strategy.targetR;
  if (sensitivityValue) sensitivityValue.textContent = `${state.strategy.sensitivity}/5`;
  if (targetRValue) targetRValue.textContent = `1:${state.strategy.targetR.toFixed(1)}`;
}

function setupTypeLabel(plan = {}) {
  if (plan.flowAssisted) return "盘口推动";
  const labels = {
    flow: "盘口推动",
    sweep: "扫流动性",
    trend: "趋势回踩",
    micro: "微观结构",
    range: "区间失效"
  };
  return labels[plan.setupType] || "综合信号";
}

function marketContextRows(marketContext = {}) {
  const orderFlow = marketContext.orderFlow || {};
  const volume = marketContext.volume || {};
  const positioning = marketContext.positioning || {};
  const flowLabel = marketContext.flowBias === "bearish"
    ? "卖压"
    : marketContext.flowBias === "bullish"
      ? "买压"
      : orderFlow.flowDirection === "sell"
        ? "卖压"
        : orderFlow.flowDirection === "buy"
          ? "买压"
          : "中性";
  const volumeOk = Number(volume.volumeRatio) >= 0.48;
  const spreadOk = Number(orderFlow.spreadPct) <= 0.05;
  return [
    ["Gate 盘口", spreadOk, `价差 ${money(orderFlow.spreadPct)}%，失衡 ${money(orderFlow.imbalance)}，${flowLabel}`],
    ["Gate 成交量", volumeOk, `量比 ${money(volume.volumeRatio)}，主动成交失衡 ${money(volume.tradeImbalance)}`],
    ["Gate 持仓结构", !["crowded_long", "crowded_short"].includes(positioning.bias), positioning.bias === "crowded_long" ? "多头拥挤" : positioning.bias === "crowded_short" ? "空头拥挤" : "未明显拥挤"]
  ];
}

function scheduleStrategyUpdate() {
  updateStrategyFromControls({ reload: false, syncAuto: false });
  clearTimeout(strategyReloadTimer);
  strategyReloadTimer = setTimeout(() => updateStrategyFromControls(), 280);
}

function renderStaticPanels() {
  timeframeButtons.forEach((btn) => btn.classList.toggle("active", btn.dataset.tf === "1m"));
}

function currentOpenPosition(symbol = state.symbol) {
  const positions = state.paper?.openPositions || [];
  const open = positions.find((position) => position.symbol === symbol) || state.paper?.openPosition;
  return open && open.symbol === symbol ? open : null;
}

function renderOrderLevels(position) {
  if (!position) {
    return `
      <div class="level">
        <i class="mini-icon blue">-</i>
        <b>暂无持仓价位</b>
        <span>下单后显示</span>
      </div>
    `;
  }
  return [
    { icon: "E", tone: "teal", value: position.entry, note: "订单入场价" },
    { icon: "S", tone: "red", value: position.stop, note: "订单止损价" },
    { icon: "T", tone: "green", value: position.target, note: "订单目标价" }
  ].map((item) => `
    <div class="level">
      <i class="mini-icon ${item.tone}">${item.icon}</i>
      <b>${money(item.value)}</b>
      <span>${item.note}</span>
    </div>
  `).join("");
}

function renderAnalysisPending(symbol = state.symbol) {
  scoreValue.textContent = "--";
  scoreText.textContent = `正在计算 ${symbol} 的 1m 结构评分…`;
  if (checklistEl) {
    checklistEl.innerHTML = `<li class="pending">切换品种中，等待 ${symbol} 独立评分…</li>`;
  }
  if (riskBox) {
    riskBox.innerHTML = `<div class="risk-row"><span>评分状态</span><strong>加载 ${symbol}…</strong></div>`;
  }
  if (callout) callout.textContent = "正在加载该品种的结构分析与计划价。";
}

function renderAnalysis(analysis = {}, marketContext = null) {
  scoreValue.textContent = analysis.score ?? "--";
  scoreText.textContent = analysis.bias === "bullish"
    ? "技术面 + Gate 盘口/成交量支持做多。"
    : analysis.bias === "bearish"
      ? "技术面 + Gate 盘口/成交量支持做空。"
      : "等待更清晰的结构信号。";

  const plan = analysis.plan || {};
  const effectiveMinRr = plan.microScalp ? Number(plan.minRr ?? state.strategy.targetR) : state.strategy.targetR;
  const activePosition = currentOpenPosition();
  const qualifies = Boolean(
    (plan.rr || 0) >= effectiveMinRr
    && (analysis.score || 0) >= 68
    && state.timeframe === "1m"
    && plan.stopHealthOk !== false
    && plan.targetTimeOk !== false
    && plan.modelReady !== false
    && Boolean(plan.side)
  );
  paperOpenBtn.disabled = !qualifies;
  paperOpenBtn.title = qualifies
    ? `综合信号满足 1m + 1:${effectiveMinRr.toFixed(1)} 条件`
    : plan.modelNote || "需满足综合信号、1m 剥头皮、R、分数、短线可达与 20x 止损要求";

  const zones = analysis.zones || {};
  eventsEl.innerHTML = (analysis.events || []).map((event) => `
    <div class="event">
      <i class="mini-icon ${event.tone}">${event.type.slice(0, 1).toUpperCase()}</i>
      <b>${event.label}</b>
      <time>${state.timeframe}</time>
    </div>
  `).join("") || `<div class="event"><i class="mini-icon blue">-</i><b>等待结构确认</b><time>${state.timeframe}</time></div>`;

  levelsEl.innerHTML = renderOrderLevels(activePosition);

  notesEl.innerHTML = [
    "等待回踩，不追突破",
    "前高/前低附近分批止盈",
    "若收盘跌回 OB 下方取消"
  ].map((text, index) => `
    <div class="note">
      <i class="mini-icon ${["purple", "amber", "green"][index]}">${index + 1}</i>
      <b>${text}</b>
      <span>纪律</span>
    </div>
  `).join("");

  const structure = analysis.structure || {};
  const gateRows = marketContextRows(marketContext || state.data?.marketContext || {});
  checklistEl.innerHTML = [
    ["综合信号", plan.modelReady !== false, plan.modelNote || `${setupTypeLabel(plan)} 入场条件`],
    ["信号来源", Boolean(plan.setupType || plan.flowAssisted), setupTypeLabel(plan)],
    ["市场结构", structure.bosBull || structure.bosBear || structure.sweepDetected, "1m BOS、扫流动性或微观结构是否成立。"],
    ["入场位置", Boolean(zones.fvg || zones.orderBlock || plan.microScalp || plan.flowAssisted), "FVG/OB 重合区，或盘口推动快进快出。"],
    ["风报比", (plan.rr || 0) >= effectiveMinRr, `是否满足 1:${effectiveMinRr.toFixed(1)} 最低风报比。`],
    ["短线目标", plan.targetTimeOk !== false, plan.targetTimeNote || `是否预计 ${plan.targetTimeLimitMinutes || 8} 分钟内能打到目标。`],
    ["20x 止损", plan.stopHealthOk !== false, plan.stopHealthNote || "止损是否在 20x 健康区间。"],
    ...gateRows
  ].map(([title, ok, desc], index) => `
    <div class="setup-row">
      <i class="mini-icon ${ok ? "green" : index === 2 ? "amber" : "blue"}">${ok ? "✓" : "!"}</i>
      <div><strong>${title}</strong><span>${desc}</span></div>
    </div>
  `).join("");

  riskBox.innerHTML = `
    <h2>仓位计划</h2>
    <div class="risk-row"><span>分析模式</span><strong>综合1m信号</strong></div>
    <div class="risk-row"><span>信号来源</span><strong>${setupTypeLabel(plan)}</strong></div>
    <div class="risk-row"><span>信号状态</span><strong>${plan.modelNote || (plan.modelReady === false ? "未满足" : "可观察")}</strong></div>
    <div class="risk-row"><span>开仓门槛</span><strong>1m / R >= 1:${state.strategy.targetR.toFixed(1)}</strong></div>
    <div class="risk-row"><span>目标时限</span><strong>${plan.targetTimeNote || `${plan.targetTimeLimitMinutes || 8}m 内到目标`} / 最长 ${plan.maxHoldBars || 25} 根 1m</strong></div>
    <div class="risk-row"><span>结构敏感度</span><strong>${state.strategy.sensitivity} / 5</strong></div>
    <div class="risk-row"><span>合约杠杆</span><strong>${plan.leverage || 20}x</strong></div>
    <div class="risk-row"><span>账户风险</span><strong>${plan.maxRiskPct ?? "--"}%</strong></div>
    <div class="risk-row"><span>健康止损</span><strong>${plan.stopModel || "结构外侧 + 波动缓冲"}</strong></div>
    <div class="risk-row"><span>止损距离</span><strong>${plan.stopBuffer ? `${money(plan.stopBuffer)} / ${money(plan.stopDistancePct)}%` : analysis.structure?.atr ? money(analysis.structure.atr) : "--"}</strong></div>
    <div class="risk-row"><span>20x 适配</span><strong>${plan.stopHealthNote || "--"}</strong></div>
    <div class="risk-row"><span>建议仓位</span><strong>${paperQuantity(plan, analysis) || "待计算"}</strong></div>
    <div class="risk-row"><span>触发失效</span><strong>${plan.invalidation || "--"}</strong></div>
  `;
  callout.textContent = analysis.bias === "bullish"
    ? "当前计划偏向“等待回踩确认后执行”。若价格直接上破并收稳，可转为突破后回踩模型。"
    : analysis.bias === "bearish"
      ? "当前计划偏向空头顺势，优先等待回抽到供给区。"
      : "当前波动不够干净，继续等待更明确的扫单与结构切换。";

  syncRealtimeChart();
  renderAutoTrader();
}

function resetChartForLoading(symbol) {
  titleEl.textContent = `${symbol} USD-M Perpetual`;
  subEl.textContent = "正在加载 Gate USDT Futures 1m K 线与实时合约价格。";
  updateFuturesPrice(symbol, getTicker(symbol)?.price);
  state.data = null;
  state.chartDataKey = "";
  setChartLoading(true, `正在加载 ${symbol} ${mapInterval(state.timeframe)} 合约 K 线`);
  clearChartData();
}

function syncRealtimeChart() {
  chartSymbolEl.textContent = futuresChartSymbol(state.symbol);
  ensureRealtimeChart();
  drawRealtimeChart();
}

function futuresChartSymbol(symbol) {
  const ticker = getTicker(symbol);
  const source = String(ticker?.source || (state.data?.symbol === symbol ? state.data?.source : "") || "");
  const prefix = source.startsWith("bitget") ? "BITGET" : "GATEIO";
  return `${prefix}:${String(symbol || "BTCUSDT").toUpperCase()}.P`;
}

function ensureRealtimeChart() {
  if (tvChart) return;
  chart.innerHTML = "";
  tvChart = createChart(chart, {
    autoSize: true,
    layout: {
      background: { color: "#ffffff" },
      textColor: "#5f6368",
      fontFamily: "-apple-system, BlinkMacSystemFont, SF Pro Text, Helvetica Neue, Arial, sans-serif",
      attributionLogo: false
    },
    grid: {
      vertLines: { color: "rgba(29,29,31,0.06)" },
      horzLines: { color: "rgba(29,29,31,0.06)" }
    },
    rightPriceScale: {
      borderColor: "rgba(29,29,31,0.12)",
      scaleMargins: { top: 0.08, bottom: 0.24 }
    },
    timeScale: {
      borderColor: "rgba(29,29,31,0.12)",
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 8,
      barSpacing: 8
    },
    crosshair: {
      mode: 0,
      vertLine: { color: "rgba(0,113,227,0.42)", width: 1, style: LineStyle.Dashed, labelBackgroundColor: "#0071e3" },
      horzLine: { color: "rgba(0,113,227,0.42)", width: 1, style: LineStyle.Dashed, labelBackgroundColor: "#0071e3" }
    },
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
    handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true }
  });

  candleSeries = tvChart.addSeries(CandlestickSeries, {
    upColor: "#248a3d",
    downColor: "#d70015",
    borderUpColor: "#248a3d",
    borderDownColor: "#d70015",
    wickUpColor: "#248a3d",
    wickDownColor: "#d70015",
    priceLineColor: "#1d1d1f"
  });
  volumeSeries = tvChart.addSeries(HistogramSeries, {
    priceFormat: { type: "volume" },
    priceScaleId: "volume",
    lastValueVisible: false,
    priceLineVisible: false
  });
  tvChart.priceScale("volume").applyOptions({ scaleMargins: { top: 0.78, bottom: 0 } });
}

function drawRealtimeChart() {
  ensureRealtimeChart();
  if (!state.data || state.data.symbol !== state.symbol) {
    clearChartData();
    return;
  }
  const candles = normalizeCandles(state.data?.klines || []);
  const dataKey = chartDataKey(candles);
  if (dataKey && dataKey === state.chartDataKey) {
    refreshChartPriceLines();
    return;
  }
  clearPriceLines();
  if (!candles.length) {
    clearChartData();
    return;
  }
  candleSeries.applyOptions({ priceFormat: priceFormatFor(candles.at(-1)?.close) });
  candleSeries.setData(candles);
  volumeSeries.setData(candles.map(volumePoint));
  state.chartDataKey = dataKey;
  setChartLoading(false);
  drawPriceLevels();
  if (state.shouldFitChart) {
    tvChart.timeScale().fitContent();
    state.shouldFitChart = false;
  }
}

function clearChartData() {
  ensureRealtimeChart();
  clearPriceLines();
  candleSeries.setData([]);
  volumeSeries.setData([]);
  state.chartDataKey = "";
}

function updateRealtimeCandle(candle) {
  ensureRealtimeChart();
  const point = normalizeCandle(candle);
  if (!point || state.data?.symbol !== state.symbol || !Array.isArray(state.data?.klines)) return;
  const list = state.data.klines;
  const last = list.at(-1);
  if (last && Number(last.openTime) === Number(candle.openTime)) {
    list[list.length - 1] = candle;
  } else if (!last || Number(candle.openTime) > Number(last.openTime)) {
    list.push(candle);
    if (list.length > Number(historyLimitFor(state.timeframe))) list.shift();
  } else {
    return;
  }
  candleSeries.applyOptions({ priceFormat: priceFormatFor(point.close) });
  candleSeries.update(point);
  volumeSeries.update(volumePoint(point));
  state.chartDataKey = chartDataKey(normalizeCandles(state.data?.klines || []));
  scheduleAnalysisRefresh();
}

function scheduleAnalysisRefresh() {
  if (mapInterval(state.timeframe) !== "1m") return;
  clearTimeout(analysisRefreshTimer);
  analysisRefreshTimer = setTimeout(() => {
    if (state.symbol && state.data?.symbol === state.symbol) loadSnapshot();
  }, 1500);
}

function setChartLoading(loading, text = "正在加载行情") {
  state.chartLoading = loading;
  chartPanel?.classList.toggle("loading", loading);
  if (chartLoader) chartLoader.textContent = text;
}

function normalizeCandles(candles) {
  return candles.map(normalizeCandle).filter(Boolean).sort((a, b) => a.time - b.time);
}

function normalizeCandle(candle) {
  const time = Math.floor(Number(candle?.openTime) / 1000);
  const point = {
    time,
    open: Number(candle?.open),
    high: Number(candle?.high),
    low: Number(candle?.low),
    close: Number(candle?.close),
    volume: Number(candle?.volume || 0)
  };
  return Number.isFinite(time) && [point.open, point.high, point.low, point.close].every(Number.isFinite) ? point : null;
}

function volumePoint(point) {
  return {
    time: point.time,
    value: Number(point.volume || 0),
    color: point.close >= point.open ? "rgba(36,138,61,0.25)" : "rgba(215,0,21,0.22)"
  };
}

function priceFormatFor(price) {
  const value = Math.abs(Number(price) || 0);
  const precision = value < 1 ? 5 : value < 10 ? 4 : value < 100 ? 3 : 2;
  return { type: "price", precision, minMove: 1 / 10 ** precision };
}

function drawPriceLevels() {
  const position = currentOpenPosition();
  if (!position) return;
  addPriceLine(position.entry, "Order Entry", "#0071e3", LineStyle.Solid);
  addPriceLine(position.stop, "Order Stop", "#d70015", LineStyle.Dashed);
  addPriceLine(position.target, "Order Target", "#248a3d", LineStyle.Solid);
}

function addPriceLine(price, title, color, lineStyle) {
  if (!candleSeries || !Number.isFinite(Number(price))) return;
  priceLines.push(candleSeries.createPriceLine({
    price: Number(price),
    color,
    lineWidth: 1,
    lineStyle,
    axisLabelVisible: true,
    title
  }));
}

function clearPriceLines() {
  if (!candleSeries) return;
  for (const line of priceLines) candleSeries.removePriceLine(line);
  priceLines = [];
}

function refreshChartPriceLines() {
  if (!candleSeries) return;
  clearPriceLines();
  drawPriceLevels();
}

function chartDataKey(candles) {
  if (!candles.length) return "";
  const first = candles[0];
  const last = candles.at(-1);
  return `${state.symbol}:${state.timeframe}:${candles.length}:${first.time}:${last.time}:${last.close}:${last.volume}`;
}

async function loadSnapshot() {
  const requestId = state.snapshotRequestId + 1;
  state.snapshotRequestId = requestId;
  state.snapshotAbortController?.abort();
  const controller = new AbortController();
  state.snapshotAbortController = controller;
  const requestedSymbol = state.symbol;
  const requestedTimeframe = state.timeframe;
  try {
    if (!state.wsConnected) setStateChip("off", "加载行情");
    const url = new URL("/api/klines", window.location.origin);
    url.searchParams.set("symbol", requestedSymbol);
    url.searchParams.set("interval", mapInterval(requestedTimeframe));
    url.searchParams.set("limit", historyLimitFor(requestedTimeframe));
    url.searchParams.set("sensitivity", state.strategy.sensitivity);
    url.searchParams.set("targetR", state.strategy.targetR);
    const timer = setTimeout(() => controller.abort(), 3500);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error("行情加载失败");
    const payload = await response.json();
    if (
      requestId !== state.snapshotRequestId ||
      state.symbol !== requestedSymbol ||
      state.timeframe !== requestedTimeframe ||
      payload.symbol !== requestedSymbol
    ) {
      return;
    }
    cacheSnapshot(payload, requestedTimeframe);
    applySnapshot(payload);
    refreshMarketStateChip();
    schedulePrefetchSnapshots();
  } catch (error) {
    if (error.name === "AbortError") return;
    setStateChip("off", "主网合约不可达");
    subEl.textContent = "无法连接 Gate USDT Futures 主网行情，请检查网络或配置代理。";
    console.error(error);
  } finally {
    if (state.snapshotAbortController === controller) {
      state.snapshotAbortController = null;
    }
  }
}

function applySnapshot(payload, { fromCache = false } = {}) {
  if (payload.symbol !== state.symbol) return;
  state.data = payload;
  updateTickerFromSnapshot(payload);
  titleEl.textContent = `${payload.symbol} Perpetual`;
  subEl.textContent = fromCache
    ? `${analysisHeadline(payload.analysis)} · ${payload.symbol} 缓存校准中`
    : `${payload.symbol} · ${analysisHeadline(payload.analysis)}`;
  setChartLoading(false);
  renderAnalysis(payload.analysis, payload.marketContext);
  drawRealtimeChart();
}

function snapshotCacheKey(symbol, timeframe) {
  return [
    String(symbol || "").toUpperCase(),
    mapInterval(timeframe),
    state.strategy.sensitivity,
    state.strategy.targetR
  ].join(":");
}

function cachedSnapshot(symbol, timeframe) {
  const item = state.snapshotCache.get(snapshotCacheKey(symbol, timeframe));
  if (!item || Date.now() - item.cachedAt > 20_000) return null;
  return item.payload;
}

function cacheSnapshot(payload, timeframe = state.timeframe) {
  if (!payload?.symbol) return;
  state.snapshotCache.set(snapshotCacheKey(payload.symbol, timeframe), {
    cachedAt: Date.now(),
    payload
  });
}

function schedulePrefetchSnapshots() {
  const interval = mapInterval(state.timeframe);
  const groupKey = `${interval}:${state.strategy.sensitivity}:${state.strategy.targetR}`;
  if (state.prefetchedGroups.has(groupKey)) return;
  state.prefetchedGroups.add(groupKey);
  const schedule = window.requestIdleCallback || ((callback) => setTimeout(callback, 600));
  schedule(() => prefetchSnapshots(interval));
}

async function prefetchSnapshots(interval) {
  const symbols = SYMBOLS.filter((symbol) => symbol !== state.symbol && !cachedSnapshot(symbol, interval));
  for (const symbol of symbols) {
    if (symbol === state.symbol || cachedSnapshot(symbol, interval)) continue;
    const url = new URL("/api/klines", window.location.origin);
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("limit", historyLimitFor(interval));
    url.searchParams.set("sensitivity", state.strategy.sensitivity);
    url.searchParams.set("targetR", state.strategy.targetR);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) return;
      const payload = await response.json();
      cacheSnapshot(payload, interval);
      updateTickerFromSnapshot(payload);
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

function analysisHeadline(analysis) {
  if (!analysis) return "等待结构确认。";
  if (analysis.bias === "bullish") return "趋势从供给压制切换为需求吸收，当前价格位于回踩确认区。";
  if (analysis.bias === "bearish") return "趋势转入下行，优先关注回抽后继续下跌。";
  return "结构暂未给出明确方向，继续观察扫单与突破。";
}

function mapInterval(tf) {
  const normalized = String(tf || "1m").toLowerCase();
  if (normalized === "1m") return "1m";
  if (normalized === "15m") return "15m";
  if (normalized === "1h") return "1h";
  if (normalized === "4h") return "4h";
  if (normalized === "1d") return "1d";
  return "1m";
}

function historyLimitFor(tf) {
  const normalized = String(tf || "1m").toLowerCase();
  if (normalized === "1m") return "360";
  if (normalized === "1d") return "220";
  return "240";
}

function updateTickerFromSnapshot(payload) {
  const klines = payload.klines || [];
  const first = klines[0];
  const last = klines.at(-1);
  const price = Number(payload.latest?.price || payload.reference?.price || last?.close);
  const base = Number(first?.open);
  const close = Number(last?.close || price);
  const changePct = Number.isFinite(base) && base > 0 ? ((close - base) / base) * 100 : undefined;
  updateTicker({
    symbol: payload.symbol,
    price: Number.isFinite(price) && price > 0 ? price : close,
    changePct,
    source: normalizeSnapshotSource(payload),
    eventTime: payload.latest?.updatedAt || payload.reference?.updatedAt
  });
  state.marketSourceLabel = providerLabel(normalizeSnapshotSource(payload));
}

function normalizeSnapshotSource(payload) {
  if (payload.source === "unavailable" || payload.latest?.source === "unavailable") return "unavailable";
  if (payload.source === "gate" || String(payload.latest?.source || "").startsWith("gate")) return payload.latest?.source || "gate-futures-rest";
  if (payload.source === "bitget" || String(payload.latest?.source || "").startsWith("bitget")) return payload.latest?.source || "bitget-futures-rest";
  return payload.latest?.source || payload.source;
}

function connectSocket() {
  if (state.ws && [WebSocket.OPEN, WebSocket.CONNECTING].includes(state.ws.readyState)) {
    return;
  }
  try {
    const ws = new WebSocket(`${window.location.origin.replace("http", "ws")}/ws`);
    state.ws = ws;
    ws.addEventListener("open", () => {
      if (state.ws !== ws) return;
      setStateChip("", "行情通道");
      ws.send(JSON.stringify({ type: "subscribe", symbols: SYMBOLS }));
    });
    ws.addEventListener("message", async (event) => {
      if (state.ws !== ws) return;
      const data = JSON.parse(event.data);
      if (data.type === "streamStatus") {
        state.wsConnected = Boolean(data.connected);
        const sourceLabel = providerLabel(data.source);
        if (state.wsConnected) state.marketSourceLabel = sourceLabel;
        const fallbackLabel = data.fallback ? `切换 ${sourceLabel}` : "行情切换中";
        setStateChip(state.wsConnected ? "live" : "off", state.wsConnected ? sourceLabel : fallbackLabel);
      }
      if (data.type === "paperAccount") {
        state.paper = data.account;
        renderPaperAccount();
        refreshOrderLevels();
        refreshChartPriceLines();
      }
      if (data.type === "autoTrader") {
        state.auto = data.auto;
        if (data.account) {
          state.paper = data.account;
          renderPaperAccount();
          refreshOrderLevels();
          refreshChartPriceLines();
        }
        renderAutoTrader();
      }
      if (data.type === "strategyOptimized") {
        if (data.strategySettings) applyStrategySettings(data.strategySettings);
        if (data.auto) {
          state.auto = data.auto;
          renderAutoTrader();
        }
        if (data.optimization?.changed) {
          state.shouldFitChart = true;
          loadSnapshot();
        }
      }
      if (data.type === "ticker") {
        updateTicker(data);
      }
      if (data.type === "marketUnavailable" && data.symbol === state.symbol) {
        setStateChip("off", "主网合约不可达");
        updateFuturesPrice(data.symbol);
      }
      if (data.type === "kline" && data.symbol === state.symbol && state.data?.symbol === state.symbol && data.interval === mapInterval(state.timeframe)) {
        updateRealtimeCandle(data.candle);
        if (data.closed) await loadSnapshot();
      }
    });
    ws.addEventListener("close", () => {
      if (state.ws !== ws) return;
      state.wsConnected = false;
      setStateChip("off", "离线查看");
    });
    ws.addEventListener("error", () => {
      if (state.ws !== ws) return;
      state.wsConnected = false;
      setStateChip("off", "离线查看");
    });
  } catch {
    state.wsConnected = false;
    setStateChip("off", "主网不可达");
  }
}

function providerLabel(source) {
  const normalized = String(source || "").toLowerCase();
  if (normalized.startsWith("gate")) return "Gate 合约";
  if (normalized.startsWith("bitget")) return "Bitget 合约";
  if (normalized === "mock") return "模拟行情";
  if (normalized === "unavailable" || normalized === "stale-reference") return "主网合约不可达";
  return "Gate 合约";
}

async function openPaperPosition() {
  if (!state.data?.analysis?.plan) {
    alert("还没有可用交易计划。");
    return;
  }
  if (state.timeframe !== "1m") {
    alert("只允许 1 分钟周期开仓。");
    return;
  }
  const plan = state.data.analysis.plan || {};
  const effectiveMinRr = plan.microScalp ? Number(plan.minRr ?? state.strategy.targetR) : state.strategy.targetR;
  if ((plan.rr || 0) < effectiveMinRr || (state.data.analysis.score || 0) < 68 || plan.stopHealthOk === false || plan.targetTimeOk === false || plan.modelReady === false || !plan.side) {
    alert(`当前信号未满足 1m 剥头皮条件：${plan.modelNote || "分数、R、短线可达或止损条件未达标"}。`);
    return;
  }
  const body = {
    symbol: state.symbol,
    plan: state.data.analysis.plan,
    note: "价格行为模拟交易",
    timeframe: state.timeframe,
    score: state.data.analysis.score,
    sensitivity: state.strategy.sensitivity,
    targetR: state.strategy.targetR,
    strategyModel: "综合1m信号"
  };
  const resp = await fetch("/api/paper/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await resp.json();
  if (!resp.ok) {
    alert(data.error || "模拟开仓失败");
    return;
  }
  state.paper = data;
  renderPaperAccount();
  refreshOrderLevels();
  refreshChartPriceLines();
}

async function closePaperPosition() {
  const position = currentOpenPosition();
  const resp = await fetch("/api/paper/close", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "manual", id: position?.id, symbol: position?.symbol || state.symbol })
  });
  const data = await resp.json();
  if (!resp.ok) {
    alert(data.error || "模拟平仓失败");
    return;
  }
  state.paper = data;
  renderPaperAccount();
  refreshOrderLevels();
  refreshChartPriceLines();
}

async function resetPaperAccount() {
  const resp = await fetch("/api/paper/reset", { method: "POST" });
  state.paper = await resp.json();
  renderPaperAccount();
  refreshOrderLevels();
  refreshChartPriceLines();
}

async function loadPaperAccount() {
  const resp = await fetch("/api/paper/account");
  if (!resp.ok) return;
  state.paper = await resp.json();
  renderPaperAccount();
  refreshOrderLevels();
  refreshChartPriceLines();
}

function refreshOrderLevels() {
  if (!levelsEl) return;
  levelsEl.innerHTML = renderOrderLevels(currentOpenPosition());
}

async function loadAutoStatus() {
  const resp = await fetch("/api/auto/status");
  if (!resp.ok) return;
  state.auto = await resp.json();
  renderAutoTrader();
}

async function startAutoTrader() {
  const resp = await fetch("/api/auto/start", { method: "POST" });
  if (!resp.ok) return;
  state.auto = await resp.json();
  renderAutoTrader();
}

async function stopAutoTrader() {
  const resp = await fetch("/api/auto/stop", { method: "POST" });
  if (!resp.ok) return;
  state.auto = await resp.json();
  renderAutoTrader();
}

function renderPaperAccount() {
  if (!paperBox || !state.paper) return;
  const account = state.paper;
  const positions = account.openPositions || (account.openPosition ? [account.openPosition] : []);
  const open = currentOpenPosition();
  const pnlClass = Number(account.unrealizedPnl) >= 0 ? "var(--green)" : "var(--red)";
  const openHtml = open ? `
    <div class="risk-row"><span>当前持仓</span><strong>${open.side} ${open.quantity}</strong></div>
    <div class="risk-row"><span>杠杆 / 保证金</span><strong>${open.leverage || 20}x / ${money(open.margin)} USDT</strong></div>
    <div class="risk-row"><span>名义价值</span><strong>${money(open.notional)} USDT</strong></div>
    <div class="risk-row"><span>浮动盈亏</span><strong style="color:${pnlClass}">${money(account.unrealizedPnl)} USDT</strong></div>
    <div class="risk-row"><span>当前 R 倍数</span><strong style="color:${pnlClass}">${money(open.rMultiple)}R</strong></div>
    <div class="risk-row"><span>盈亏比</span><strong>1:${money(Math.abs((open.target - open.entry) / Math.max(Math.abs(open.entry - open.stop), Number.EPSILON)))}</strong></div>
    <div class="risk-row"><span>止损模型</span><strong>${open.stopModel || "结构外侧健康止损"}</strong></div>
    <div class="risk-row"><span>操作</span><strong><button class="text-button" id="paperCloseBtn" type="button">模拟平仓</button></strong></div>
  ` : `
    <div class="risk-row"><span>当前持仓</span><strong>空仓</strong></div>
    <div class="risk-row"><span>操作</span><strong><button class="text-button" id="paperResetBtn" type="button">重置账户</button></strong></div>
  `;

  paperBox.innerHTML = `
    <h2>模拟账户</h2>
    <div class="risk-row"><span>模拟权益</span><strong>${money(account.equity)} USDT</strong></div>
    <div class="risk-row"><span>已实现盈亏</span><strong>${money(account.realizedPnl)} USDT</strong></div>
    <div class="risk-row"><span>持仓数量</span><strong>${positions.length} / ${SYMBOLS.length}</strong></div>
    ${openHtml}
    <div class="risk-row"><span>胜率 / 交易数</span><strong>${account.stats.winRate}% / ${account.stats.total}</strong></div>
    <div class="risk-row"><span>盈亏因子</span><strong>${account.stats.profitFactor === null ? "--" : money(account.stats.profitFactor)}</strong></div>
    <div class="risk-row"><span>平均 R</span><strong>${money(account.stats.averageR)}R</strong></div>
  `;

  document.querySelector("#paperCloseBtn")?.addEventListener("click", closePaperPosition);
  document.querySelector("#paperResetBtn")?.addEventListener("click", resetPaperAccount);
  renderFailureReview(account);
}

function renderFailureReview(account) {
  const failed = (account.trades || []).find((trade) => trade.failureReason);
  const latest = (account.trades || [])[0];
  if (failed) {
    callout.textContent = `最近失败原因：${failed.failureReason}`;
    return;
  }
  if (latest?.status === "closed" && latest.pnl > 0) {
    callout.textContent = `最近模拟交易盈利 ${money(latest.pnl)} USDT，R 倍数 ${money(latest.rMultiple)}R。`;
  }
}

function renderAutoTrader() {
  if (!autoBox) return;
  const auto = state.auto || {};
  const enabled = Boolean(auto.enabled);
  autoBox.innerHTML = `
    <h2>自动模拟交易</h2>
    <div class="risk-row"><span>状态</span><strong>${enabled ? "运行中" : "已暂停"}</strong></div>
    <div class="risk-row"><span>周期</span><strong>1m 快进快出</strong></div>
    <div class="risk-row"><span>扫描周期</span><strong>${Math.round((auto.intervalMs || 20000) / 1000)}s / 每轮 1 单 / 最长 ${auto.maxHoldBars || 25} 根 K</strong></div>
    <div class="risk-row"><span>分析模式</span><strong>${auto.strategyModel || "综合1m信号"}</strong></div>
    <div class="risk-row"><span>门槛</span><strong>Score ${auto.minScore ?? 68} / R ${auto.minRr ?? 2}</strong></div>
    <div class="risk-row"><span>策略设置</span><strong>敏感度 ${auto.sensitivity ?? state.strategy.sensitivity} / 目标 1:${money(auto.minRr ?? state.strategy.targetR)}</strong></div>
    <div class="risk-row"><span>触发确认</span><strong>1 次扫描 / 入场 ${auto.maxEntryDistancePct ?? 0.18}%</strong></div>
    <div class="risk-row"><span>市场过滤</span><strong>${auto.lastDecision?.contextFilters?.slice(0, 2).join("；") || "正常"}</strong></div>
    <div class="risk-row"><span>单币参数</span><strong>${renderSymbolParams(auto.lastDecision?.params, auto.lastDecision?.symbol)}</strong></div>
    <div class="risk-row"><span>最近动作</span><strong>${auto.lastAction || "等待启动"}</strong></div>
    <div class="risk-row"><span>操作</span><strong>
      <button class="text-button" id="${enabled ? "autoStopBtn" : "autoStartBtn"}" type="button">${enabled ? "停止自动" : "启动自动"}</button>
    </strong></div>
    ${auto.lastDecision ? `<div class="risk-row"><span>最佳候选</span><strong>${auto.lastDecision.symbol} ${auto.lastDecision.score}/${auto.minScore}</strong></div>` : ""}
  `;

  document.querySelector("#autoStartBtn")?.addEventListener("click", startAutoTrader);
  document.querySelector("#autoStopBtn")?.addEventListener("click", stopAutoTrader);
}

function renderSymbolParams(params, symbol) {
  if (!params || !symbol) return "--";
  return `${symbol} · Score ${params.minScore ?? "--"} / R ${params.minRr ?? "--"} / 确认 ${params.confirmationScans ?? "--"} / 距离 ${params.maxEntryDistancePct ?? "--"}%`;
}

function paperQuantity(plan, analysis) {
  const equity = state.paper?.equity || 10000;
  if (!plan?.entry || !plan?.stop) return "";
  const risk = equity * ((plan.maxRiskPct || 0.75) / 100);
  const qty = risk / Math.max(Math.abs(plan.entry - plan.stop), Number.EPSILON);
  const notional = qty * Number(plan.entry || 0);
  const margin = notional / Number(plan.leverage || 20);
  return `${Math.round(qty * 100000) / 100000} ${state.symbol.replace("USDT", "")} / ${money(margin)} USDT 保证金`;
}

timeframeButtons.forEach((btn) => btn.addEventListener("click", () => setTimeframe(btn.dataset.tf)));
layerToggles.forEach((toggle) => toggle.addEventListener("change", (event) => {
  state.layers[event.target.dataset.layer] = event.target.checked;
  if (state.data) renderAnalysis(state.data.analysis, state.data.marketContext);
}));
sensitivityInput?.addEventListener("input", scheduleStrategyUpdate);
sensitivityInput?.addEventListener("change", () => updateStrategyFromControls());
targetRInput?.addEventListener("input", scheduleStrategyUpdate);
targetRInput?.addEventListener("change", () => updateStrategyFromControls());
paperOpenBtn.addEventListener("click", openPaperPosition);
window.addEventListener("resize", () => state.data && renderAnalysis(state.data.analysis, state.data.marketContext));

renderMarketStrip();
renderWatchlist();
renderStaticPanels();
syncRealtimeChart();
setStateChip("off", "加载中");
initApp();
setInterval(loadPaperAccount, 2000);
setInterval(loadAutoStatus, 5000);

function clampNumber(value, min, max) {
  return Math.min(Math.max(Number(value), min), max);
}

async function initApp() {
  await loadStrategySettings();
  loadSnapshot();
  loadPaperAccount();
  loadAutoStatus();
  connectSocket();
}
