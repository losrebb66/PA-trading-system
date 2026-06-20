import { analyzePriceAction, UNIFIED_MODEL } from "./analysis.js";
import { buildMarketContext, inferFlowBias } from "./marketContext.js";
import { mockKlines } from "./mockData.js";
import { getHistoryAnchor, getReferencePrice, setReferencePrice } from "./priceFeed.js";

export class AutoTrader {
  constructor({ gate, bitget, paper, broadcast, strategySettings = {}, symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"] }) {
    this.gate = gate;
    this.bitget = bitget;
    this.paper = paper;
    this.broadcast = broadcast;
    this.symbols = symbols;
    this.enabled = false;
    this.intervalMs = 20_000;
    this.timer = null;
    this.lastScanAt = null;
    this.lastAction = "等待启动";
    this.lastDecision = null;
    this.minScore = 68;
    this.minRr = sanitizeTargetR(strategySettings.targetR ?? strategySettings.minRr ?? 2);
    this.sensitivity = sanitizeSensitivity(strategySettings.sensitivity ?? 4);
    this.strategyModel = UNIFIED_MODEL;
    this.timeframe = "1m";
    this.maxHoldBars = 25;
    this.maxEntryDistancePct = 0.22;
    this.confirmationScans = 1;
    this.signalMemory = new Map();
    this.lastOptimizedFailureCount = 0;
    this.modelParams = new Map([[UNIFIED_MODEL, {
      minScoreOffset: 0,
      confirmationOffset: 0,
      maxEntryDistanceOffset: 0,
      lossCount: 0
    }]]);
    this.symbolParams = new Map(this.symbols.map((symbol) => [symbol, {
      minScore: this.minScore,
      minRr: this.minRr,
      confirmationScans: this.confirmationScans,
      maxEntryDistancePct: this.maxEntryDistancePct,
      cooldownUntil: 0,
      lossCount: 0
    }]));
    this.effectiveSymbolParams = new Map(this.symbolParams);
  }

  status() {
    return {
      enabled: this.enabled,
      intervalMs: this.intervalMs,
      symbols: this.symbols,
      timeframe: this.timeframe,
      maxHoldBars: this.maxHoldBars,
      sensitivity: this.sensitivity,
      minScore: this.minScore,
      minRr: this.minRr,
      maxEntryDistancePct: this.maxEntryDistancePct,
      confirmationScans: this.confirmationScans,
      strategyModel: this.strategyModel,
      modelParams: Object.fromEntries(this.modelParams),
      symbolParams: Object.fromEntries(this.symbolParams),
      effectiveSymbolParams: Object.fromEntries(this.effectiveSymbolParams),
      lastScanAt: this.lastScanAt,
      lastAction: this.lastAction,
      lastDecision: this.lastDecision
    };
  }

  start() {
    if (this.enabled) return this.status();
    this.enabled = true;
    this.lastAction = "自动模拟交易已启动";
    this.timer = setInterval(() => {
      this.scan().catch((error) => {
        this.lastAction = `扫描异常：${error.message}`;
        this.emit();
      });
    }, this.intervalMs);
    this.scan().catch((error) => {
      this.lastAction = `扫描异常：${error.message}`;
      this.emit();
    });
    this.emit();
    return this.status();
  }

  stop() {
    this.enabled = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.lastAction = "自动模拟交易已暂停";
    this.emit();
    return this.status();
  }

  async scan() {
    if (!this.enabled) return this.status();
    this.lastScanAt = Date.now();

    const snapshot = this.paper.snapshot();
    const openSymbols = new Set((snapshot.openPositions || []).map((position) => position.symbol));
    if (openSymbols.size >= this.symbols.length) {
      this.lastAction = "所有关注品种均已有持仓，等待止盈/止损或手动平仓";
      this.emit();
      return this.status();
    }

    const decisions = [];
    for (const symbol of this.symbols) {
      if (openSymbols.has(symbol)) {
        decisions.push({
          symbol,
          timeframe: this.timeframe,
          score: 0,
          rr: 0,
          allowed: false,
          reason: "该品种已有持仓",
          rank: -1,
          plan: {}
        });
        continue;
      }
      const decision = await this.evaluateSymbol(symbol);
      decisions.push(decision);
    }

    decisions.sort((a, b) => b.rank - a.rank);
    this.lastDecision = decisions[0] || null;
    const candidates = decisions.filter((item) => item.allowed);

    if (!candidates.length) {
      this.lastAction = this.lastDecision
        ? `未开仓：最佳 ${this.lastDecision.symbol} 分数 ${this.lastDecision.score}，R ${this.lastDecision.rr}`
        : "未找到可交易信号";
      this.emit();
      return this.status();
    }

    let account = null;
    const candidate = candidates[0];
    try {
      account = this.paper.openFromPlan({
        symbol: candidate.symbol,
        plan: candidate.plan,
        fillPrice: candidate.lastClose,
        note: `自动价格行为模拟交易 · ${this.strategyModel}`,
        timeframe: this.timeframe,
        score: candidate.score,
        minScore: candidate.params?.minScore || this.minScore,
        minRr: candidate.params?.minRr || this.minRr,
        requiredTimeframe: this.timeframe,
        leverage: 20,
          rules: await this.contractRules(candidate.symbol),
          openContext: candidate.openContext,
          maxHoldBars: Number(candidate.plan?.maxHoldBars) || this.maxHoldBars
        });
      this.lastAction = `本轮开仓 ${candidate.symbol} ${candidate.plan.side}（${this.strategyModel}）`;
    } catch (error) {
      this.lastAction = `未开仓：${candidate.symbol} ${error.message}`;
    }
    this.emit(account || this.paper.snapshot());
    return this.status();
  }

  async evaluateSymbol(symbol) {
    const [klines, ticker] = await Promise.all([
      this.loadKlines(symbol),
      this.loadTicker(symbol)
    ]);
    const paramsBase = this.baseParamsFor(symbol);
    const context = await buildMarketContext({ symbol, gate: this.gate, klines, ticker });
    const flowBias = inferFlowBias(context);
    const analysis = analyzePriceAction(klines, {
      sensitivity: this.sensitivity,
      targetR: paramsBase.minRr,
      flowBias,
      executionAtr: context?.volatility?.atr
    });
    const params = this.paramsFor(symbol, context);
    const lastClose = Number(klines.at(-1)?.close);
    const plan = analysis.plan || {};
    const rr = Number(plan.rr || 0);
    const effectiveMinRr = Number(plan.minRr ?? params.minRr);
    const rawScore = Number(analysis.score || 0);
    const score = clampScore(rawScore + Number(context.scoreAdjustment || 0));
    const trigger = evaluateTrigger({
      analysis,
      plan,
      lastClose,
      maxEntryDistancePct: params.maxEntryDistancePct
    });
    const directionFilter = evaluateContextDirection(plan.side, context, plan);
    const blockedByCooldown = Number(params.cooldownUntil || 0) > Date.now();
    const contextOk = !directionFilter.block && !blockedByCooldown;
    const effectiveMinScore = plan.microScalp ? Math.max(params.minScore - 6, 62) : params.minScore;
    const setupAllowed = plan.modelReady !== false
      && Boolean(plan.side)
      && rr >= effectiveMinRr
      && score >= effectiveMinScore
      && plan.stopHealthOk !== false
      && plan.targetTimeOk !== false
      && Boolean(plan.entry && plan.stop && plan.target);
    const memory = this.updateSignalMemory(symbol, setupAllowed && trigger.ok && contextOk, trigger.key);
    const confirmed = memory.count >= params.confirmationScans;
    const allowed = setupAllowed && trigger.ok && contextOk && confirmed;
    return {
      symbol,
      timeframe: this.timeframe,
      rawScore,
      score,
      rr,
      side: plan.side,
      lastClose,
      allowed,
      reason: allowed
        ? `一次确认通过，综合信号满足 1m 开仓条件`
        : blockedByCooldown
          ? `该品种亏损后冷却中，${Math.ceil((params.cooldownUntil - Date.now()) / 60_000)} 分钟后复查`
          : directionFilter.block
            ? directionFilter.reason
            : !plan.modelReady
              ? plan.modelNote || "综合信号入场条件未满足"
              : setupAllowed
                ? `${trigger.reason}，确认 ${memory.count}/1`
                : `分数 ${score}/${effectiveMinScore}，R ${rr}/${effectiveMinRr}，短线 ${plan.targetTimeNote || "--"}，止损 ${plan.stopHealthNote || "--"}`,
      rank: allowed ? score + rr * 10 : score + rr * 4,
      plan,
      context,
      openContext: buildOpenContext({
        symbol,
        timeframe: this.timeframe,
        klines,
        analysis,
        context,
        score,
        params,
        strategyModel: this.strategyModel,
        maxHoldBars: this.maxHoldBars
      }),
      params,
      contextFilters: [directionFilter.reason, ...(context.filters || [])].filter(Boolean)
    };
  }

  updateSignalMemory(symbol, ok, key) {
    const previous = this.signalMemory.get(symbol);
    if (!ok) {
      this.signalMemory.set(symbol, { key: "", count: 0 });
      return { key: "", count: 0 };
    }
    const count = previous?.key === key ? previous.count + 1 : 1;
    const next = { key, count };
    this.signalMemory.set(symbol, next);
    return next;
  }

  async loadKlines(symbol) {
    try {
      const klines = await this.gate.klines(symbol, this.timeframe, 500);
      setReferencePrice(symbol, klines.at(-1)?.close, "auto-gate-kline", { anchor: true });
      return klines;
    } catch {
      try {
        const klines = await this.bitget.klines(symbol, this.timeframe, 500);
        setReferencePrice(symbol, klines.at(-1)?.close, "auto-bitget-kline", { anchor: true });
        return klines;
      } catch {
        await getReferencePrice(symbol, { gate: this.gate, bitget: this.bitget });
        const reference = getHistoryAnchor(symbol);
        return mockKlines(symbol, this.timeframe, 500, reference?.price);
      }
    }
  }

  async loadTicker(symbol) {
    try {
      const ticker = await this.gate.ticker(symbol);
      setReferencePrice(symbol, ticker.price, "auto-gate-ticker", { anchor: true });
      return ticker;
    } catch {
      return null;
    }
  }

  async contractRules(symbol) {
    try {
      return await this.gate.symbolRules(symbol);
    } catch {
      return this.bitget ? this.bitgetSymbolRules(symbol) : this.gate.symbolRules(symbol);
    }
  }

  async bitgetSymbolRules(symbol) {
    return this.gate.symbolRules(symbol);
  }

  emit(account) {
    this.broadcast({ type: "autoTrader", auto: this.status(), account });
  }

  applyOptimizationPatch(patch = {}, { failure, strategyModel, category } = {}) {
    if (!patch || !Object.keys(patch).length) {
      return { changed: false, before: snapshotAutoParams(this), after: snapshotAutoParams(this) };
    }

    const before = snapshotAutoParams(this);
    const model = strategyModel || this.strategyModel;

    if (Number.isFinite(Number(patch.minScoreDelta))) {
      this.minScore = clampSetting(this.minScore + Number(patch.minScoreDelta), 64, 72);
    }
    if (Number.isFinite(Number(patch.maxEntryDistancePctDelta))) {
      this.maxEntryDistancePct = clampSetting(
        roundSetting(this.maxEntryDistancePct + Number(patch.maxEntryDistancePctDelta)),
        0.12,
        0.32
      );
    }

    if (patch.modelOffset && this.modelParams.has(model)) {
      const params = this.modelParams.get(model);
      if (Number.isFinite(Number(patch.modelOffset.minScoreOffset))) {
        params.minScoreOffset = clampSetting(Number(params.minScoreOffset || 0) + Number(patch.modelOffset.minScoreOffset), 0, 3);
      }
      if (Number.isFinite(Number(patch.modelOffset.maxEntryDistanceOffset))) {
        params.maxEntryDistanceOffset = clampSetting(
          roundSetting(Number(params.maxEntryDistanceOffset || 0) + Number(patch.modelOffset.maxEntryDistanceOffset)),
          -0.06,
          0.04
        );
      }
      params.lossCount = Number(params.lossCount || 0) + 1;
      this.modelParams.set(model, params);
    }

    const symbol = patch.symbol || failure?.symbol;
    if (symbol && patch.symbolPatch) {
      const params = this.symbolParams.get(symbol) || this.baseParamsFor(symbol);
      params.lossCount = Number(params.lossCount || 0) + 1;
      if (Number.isFinite(Number(patch.symbolPatch.minScoreDelta))) {
        params.minScore = clampSetting(Number(params.minScore || this.minScore) + Number(patch.symbolPatch.minScoreDelta), 64, 72);
      }
      if (Number.isFinite(Number(patch.symbolPatch.maxEntryDistancePctDelta))) {
        params.maxEntryDistancePct = clampSetting(
          roundSetting(Number(params.maxEntryDistancePct || this.maxEntryDistancePct) + Number(patch.symbolPatch.maxEntryDistancePctDelta)),
          0.12,
          0.32
        );
      }
      const cooldownMinutes = Number(patch.symbolPatch.cooldownMinutes || 0);
      if (cooldownMinutes > 0) {
        params.cooldownUntil = Date.now() + cooldownMinutes * 60_000;
      }
      this.symbolParams.set(symbol, params);
    }

    const after = snapshotAutoParams(this);
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    if (changed) {
      this.lastAction = failure?.symbol
        ? `${failure.symbol} 复盘后已定向优化 ${model}：Score ${after.minScore}，确认 ${after.confirmationScans} 次，入场距离 ${after.maxEntryDistancePct}%`
        : `复盘后已定向优化 ${model}：Score ${after.minScore}，确认 ${after.confirmationScans} 次`;
      this.emit();
    }
    return { changed, before, after, category, strategyModel: model };
  }

  normalizeReviewParams() {
    this.minScore = clampSetting(this.minScore, 64, 70);
    this.confirmationScans = 1;
    this.maxEntryDistancePct = clampSetting(this.maxEntryDistancePct, 0.18, 0.3);
    for (const [symbol, params] of this.symbolParams.entries()) {
      params.minScore = clampSetting(Number(params.minScore || this.minScore), 64, 70);
      params.maxEntryDistancePct = clampSetting(Number(params.maxEntryDistancePct || this.maxEntryDistancePct), 0.18, 0.3);
      params.confirmationScans = 1;
      if (Number(params.cooldownUntil || 0) > Date.now() + 10 * 60_000) {
        params.cooldownUntil = Date.now() + 5 * 60_000;
      }
      this.symbolParams.set(symbol, params);
    }
    for (const [model, params] of this.modelParams.entries()) {
      params.minScoreOffset = clampSetting(Number(params.minScoreOffset || 0), 0, 3);
      params.confirmationOffset = 0;
      params.maxEntryDistanceOffset = clampSetting(Number(params.maxEntryDistanceOffset || 0), -0.04, 0.02);
      this.modelParams.set(model, params);
    }
  }

  applyFailureReview(review) {
    const summary = review?.summary || {};
    if (!summary.totalFailures) {
      return { changed: false, reason: "暂无亏损样本，维持当前自动交易参数。" };
    }
    this.lastOptimizedFailureCount = summary.totalFailures;
    return {
      changed: false,
      reason: `定期复查完成（${summary.totalFailures} 笔样本）。参数优化已在每笔亏损复盘时定向应用，不再批量收紧全局门槛。`,
      summary: {
        topCategory: summary.topCategory,
        topSymbol: summary.topSymbol,
        topModel: summary.topModel
      }
    };
  }

  paramsFor(symbol, context) {
    const base = this.baseParamsFor(symbol);
    const modelParams = this.modelParams.get(this.strategyModel) || {};
    const next = {
      ...base,
      minScore: Math.max(Number(base.minScore || this.minScore), this.minScore) + Number(modelParams.minScoreOffset || 0),
      minRr: Math.max(Number(base.minRr || this.minRr), this.minRr),
      confirmationScans: 1,
      maxEntryDistancePct: Math.max(Number(base.maxEntryDistancePct || this.maxEntryDistancePct), this.maxEntryDistancePct) + Number(modelParams.maxEntryDistanceOffset || 0)
    };
    next.maxEntryDistancePct = Math.max(roundSetting(next.maxEntryDistancePct), 0.08);
    if (context?.volatility?.maxEntryDistancePct) {
      next.maxEntryDistancePct = Math.max(next.maxEntryDistancePct, context.volatility.maxEntryDistancePct);
    }
    if (context?.falseBreakout?.risk === "high") {
      next.minScore = Math.min(next.minScore + 3, 84);
    }
    if (context?.volume?.volumeRatio < 0.72) {
      next.minScore = Math.min(next.minScore + 2, 84);
    }
    this.effectiveSymbolParams.set(symbol, next);
    return next;
  }

  baseParamsFor(symbol) {
    return this.symbolParams.get(symbol) || {
      minScore: this.minScore,
      minRr: this.minRr,
      confirmationScans: this.confirmationScans,
      maxEntryDistancePct: this.maxEntryDistancePct,
      cooldownUntil: 0,
      lossCount: 0
    };
  }

  updateStrategySettings({ sensitivity, targetR } = {}) {
    if (Number.isFinite(Number(sensitivity))) {
      this.sensitivity = sanitizeSensitivity(sensitivity);
    }
    if (Number.isFinite(Number(targetR))) {
      this.minRr = sanitizeTargetR(targetR);
      for (const [symbol, params] of this.symbolParams.entries()) {
        this.symbolParams.set(symbol, { ...params, minRr: this.minRr });
      }
      for (const [symbol, params] of this.effectiveSymbolParams.entries()) {
        this.effectiveSymbolParams.set(symbol, { ...params, minRr: this.minRr });
      }
    }
    this.strategyModel = UNIFIED_MODEL;
    this.lastAction = `策略参数已更新：敏感度 ${this.sensitivity}，目标 R ${this.minRr}`;
    this.emit();
    return this.status();
  }
}

function buildOpenContext({ symbol, timeframe, klines, analysis, context, score, params, strategyModel, maxHoldBars }) {
  return {
    capturedAt: Date.now(),
    symbol,
    timeframe,
    maxHoldBars,
    score,
    strategySettings: {
      model: strategyModel,
      sensitivity: analysis?.structure?.sensitivity,
      targetR: analysis?.plan?.targetR,
      minScore: params?.minScore,
      minRr: params?.minRr,
      confirmationScans: params?.confirmationScans,
      maxEntryDistancePct: params?.maxEntryDistancePct,
      maxHoldBars
    },
    plan: analysis?.plan || {},
    analysis,
    marketContext: context,
    referenceData: context?.referenceSnapshot || null,
    candles: Array.isArray(klines) ? klines.slice(-80) : []
  };
}

function sanitizeSensitivity(value) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return 4;
  return Math.min(Math.max(number, 1), 5);
}

function sanitizeTargetR(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 2;
  return Math.round(Math.min(Math.max(number, 1), 5) * 10) / 10;
}

function evaluateTrigger({ analysis, plan, lastClose, maxEntryDistancePct }) {
  if (!Number.isFinite(lastClose) || !Number.isFinite(Number(plan.entry))) {
    return { ok: false, reason: "缺少可执行现价", key: "no-price" };
  }
  if (plan.modelReady === false) {
    return { ok: false, reason: plan.modelNote || "综合信号入场条件未满足", key: "model-not-ready" };
  }
  const structure = analysis.structure || {};
  const zones = analysis.zones || {};
  const side = plan.side === "SHORT" ? "SHORT" : "LONG";
  const isMicroScalp = Boolean(plan.microScalp);
  const flowAssisted = Boolean(plan.flowAssisted);
  const hasZone = Boolean(zones.fvg || zones.orderBlock);
  const zoneDirection = zones.fvg?.direction || zones.orderBlock?.direction || "";
  const zoneAligned = !zoneDirection
    || side === "LONG" && zoneDirection === "bullish"
    || side === "SHORT" && zoneDirection === "bearish";
  const entryDistancePct = Math.abs(lastClose - Number(plan.entry)) / Math.max(Math.abs(lastClose), Number.EPSILON) * 100;
  const nearEntry = entryDistancePct <= maxEntryDistancePct;
  const marketSweepReady = Boolean(structure.sweepDetected && plan.modelReady);
  const directionalBreak = side === "LONG" ? structure.bosBull : structure.bosBear;

  if (!isMicroScalp && !flowAssisted) {
    const structureOk = structure.sweepDetected || directionalBreak || (hasZone && zoneAligned);
    if (!structureOk) {
      return { ok: false, reason: "结构信号不足：需 BOS、扫流动性或 FVG/OB", key: triggerKey(side, plan, lastClose) };
    }
  }
  if (isMicroScalp || flowAssisted) {
    const atr = Number(structure.atr || 0);
    const tolerance = Math.max(atr * 0.12, lastClose * 0.0008);
    const structureAligned = side === "SHORT"
      ? lastClose <= Number(structure.recentHigh || plan.entry) + tolerance
      : lastClose >= Number(structure.recentLow || plan.entry) - tolerance;
    if (!hasZone && !zoneAligned && !structureAligned) {
      return { ok: false, reason: "微观结构：价格未贴近近期高/低点", key: triggerKey(side, plan, lastClose) };
    }
  }
  if (!nearEntry && !marketSweepReady && !isMicroScalp && !flowAssisted) {
    return { ok: false, reason: `价格距离入场区 ${entryDistancePct.toFixed(2)}%，等待回踩`, key: triggerKey(side, plan, lastClose) };
  }
  return { ok: true, reason: marketSweepReady ? "扫单确认：按市价执行" : "综合信号：结构、盘口与入场距离确认", key: triggerKey(side, plan, lastClose) };
}

function evaluateContextDirection(side, context, plan = {}) {
  if (!context) return { block: false, reason: "" };
  const normalized = side === "SHORT" ? "SHORT" : "LONG";
  const microScalp = Boolean(plan.microScalp);
  const flowAssisted = Boolean(plan.flowAssisted);
  const flowTrade = microScalp || flowAssisted;
  const sellFlowConfirm = Number(context.volume?.tradeImbalance) < -0.32
    || context.orderFlow?.flowDirection === "sell"
    || Number(context.orderFlow?.imbalance) < -0.18
    || inferFlowBias(context) === "bearish";
  const buyFlowConfirm = Number(context.volume?.tradeImbalance) > 0.32
    || context.orderFlow?.flowDirection === "buy"
    || Number(context.orderFlow?.imbalance) > 0.18
    || inferFlowBias(context) === "bullish";
  if (context.falseBreakout?.risk === "high") {
    return { block: true, reason: "假突破风险高，等待二次确认后再开仓" };
  }
  if (context.volume?.volumeRatio < 0.48) {
    return { block: true, reason: "成交量过低，盘口信号不足，不开仓" };
  }
  if (Number(context.orderFlow?.spreadPct) > 0.05) {
    return { block: true, reason: "盘口价差过大，暂不执行" };
  }
  if (normalized === "LONG") {
    if (context.funding?.bias === "crowded_long" && !(flowTrade && buyFlowConfirm)) {
      return { block: true, reason: "资金费率显示多头拥挤，做多过滤" };
    }
    if (context.positioning?.bias === "crowded_long" && !(flowTrade && buyFlowConfirm)) {
      return { block: true, reason: "主动成交多空比偏多，做多过滤" };
    }
    if (flowTrade && !buyFlowConfirm) {
      return { block: true, reason: "盘口做多：买压/主动买单未确认，暂不开仓" };
    }
    if (context.liquidation?.bias === "long_flush") return { block: true, reason: "近期多头清算偏多，避免抄底追多" };
    if (context.orderFlow?.imbalance < -0.24 && context.orderFlow?.flowDirection === "sell") {
      return { block: true, reason: "盘口卖压和主动卖单同时偏强，做多过滤" };
    }
    if (Number(context.orderFlow?.topImbalance) < -0.35) {
      return { block: true, reason: "最优档卖盘明显厚于买盘，做多过滤" };
    }
  }
  if (normalized === "SHORT") {
    if (context.funding?.bias === "crowded_short" && !(flowTrade && sellFlowConfirm)) {
      return { block: true, reason: "资金费率显示空头拥挤，做空过滤" };
    }
    if (context.positioning?.bias === "crowded_short" && !(flowTrade && sellFlowConfirm)) {
      return { block: true, reason: "主动成交多空比偏空，做空过滤" };
    }
    if (flowTrade && !sellFlowConfirm) {
      return { block: true, reason: "盘口做空：卖压/主动卖单未确认，暂不开仓" };
    }
    if (context.liquidation?.bias === "short_flush") return { block: true, reason: "近期空头清算偏多，避免追空" };
    if (context.orderFlow?.imbalance > 0.24 && context.orderFlow?.flowDirection === "buy") {
      return { block: true, reason: "盘口买盘和主动买单同时偏强，做空过滤" };
    }
    if (Number(context.orderFlow?.topImbalance) > 0.35) {
      return { block: true, reason: "最优档买盘明显厚于卖盘，做空过滤" };
    }
  }
  return { block: false, reason: "" };
}

function clampScore(value) {
  return Math.max(0, Math.min(99, Math.round(Number(value || 0))));
}

function triggerKey(side, plan, lastClose) {
  const entryBucket = Math.round(Number(plan.entry) * 1000) / 1000;
  const priceBucket = Math.round(Number(lastClose) * 1000) / 1000;
  return `${side}:${entryBucket}:${priceBucket}`;
}

function roundSetting(value) {
  return Math.round(Number(value) * 100) / 100;
}

function clampSetting(value, min, max) {
  return Math.min(max, Math.max(min, Number(value)));
}

function snapshotAutoParams(trader) {
  return {
    minScore: trader.minScore,
    minRr: trader.minRr,
    sensitivity: trader.sensitivity,
    strategyModel: trader.strategyModel,
    confirmationScans: trader.confirmationScans,
    maxEntryDistancePct: trader.maxEntryDistancePct,
    modelParams: Object.fromEntries(trader.modelParams),
    symbolParams: Object.fromEntries(trader.symbolParams)
  };
}
