import fs from "node:fs";
import path from "node:path";
import { optimizeFromTradeFailure } from "./strategyOptimizer.js";

const DEFAULT_REVIEW_INTERVAL_MS = Number(process.env.FAILURE_REVIEW_INTERVAL_MS || 5 * 60_000);

export class FailureReviewStore {
  constructor({
    filePath,
    reviewIntervalMs = DEFAULT_REVIEW_INTERVAL_MS,
    broadcast,
    onReview,
    onTradeOptimize,
    getStrategySettings,
    getAutoTrader
  } = {}) {
    this.filePath = filePath || path.join(process.cwd(), "data", "failure-reviews.json");
    this.reviewIntervalMs = reviewIntervalMs;
    this.broadcast = broadcast;
    this.onReview = onReview;
    this.onTradeOptimize = onTradeOptimize;
    this.getStrategySettings = getStrategySettings;
    this.getAutoTrader = getAutoTrader;
    this.data = {
      failures: [],
      reviews: [],
      summary: emptySummary()
    };
    this.timer = null;
    this.load();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.review("scheduled"), this.reviewIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  recordFailure(trade) {
    if (!trade || Number(trade.pnl) >= 0) return null;
    const diagnosis = diagnoseFailure(trade);
    const strategyModel = diagnosis.strategySnapshot?.model || inferStrategyModel(trade.openContext?.analysis, trade.openContext?.marketContext);
    const item = {
      id: trade.id,
      symbol: trade.symbol,
      side: trade.side,
      reason: diagnosis.reason,
      category: diagnosis.category,
      strategyModel,
      evidence: diagnosis.evidence,
      suggestions: diagnosis.suggestions,
      modelAlignment: diagnosis.modelAlignment,
      strategySnapshot: diagnosis.strategySnapshot,
      candleReview: diagnosis.candleReview,
      referenceReview: diagnosis.referenceReview,
      marketSnapshot: diagnosis.marketSnapshot,
      openedAt: trade.openedAt,
      closedAt: trade.closedAt || Date.now(),
      entry: trade.entry,
      stop: trade.stop,
      target: trade.target,
      exit: trade.exit,
      pnl: trade.pnl,
      rMultiple: trade.rMultiple,
      plannedR: trade.plannedR,
      stopDistance: trade.stopDistance,
      stopModel: trade.stopModel,
      note: trade.note,
      openContext: trade.openContext || null,
      closeContext: trade.closeContext || null,
      reviewed: false,
      reviewSummary: "",
      strategyOptimization: null
    };

    item.strategyOptimization = this.optimizeTrade(item);
    item.primaryError = item.strategyOptimization?.primaryError || null;
    item.optimizationSummary = item.strategyOptimization?.optimizationSummary || null;
    item.reviewSummary = item.strategyOptimization?.reviewSummary || buildQuickSummary(item);
    item.reviewed = true;
    item.reviewedAt = Date.now();

    this.data.failures.push(item);
    this.data.summary = buildSummary(this.data.failures);
    if (item.strategyOptimization?.changed) {
      const trader = this.getAutoTrader?.();
      if (trader) trader.lastOptimizedFailureCount = this.data.failures.length;
    }
    this.persist();

    const review = this.review("loss-close", { latestFailure: item });
    this.broadcast?.({
      type: "failureReview",
      review,
      summary: this.data.summary,
      failure: item,
      strategyOptimization: item.strategyOptimization
    });
    return item;
  }

  optimizeTrade(failure) {
    if (this.onTradeOptimize) {
      try {
        return this.onTradeOptimize(failure) || null;
      } catch (error) {
        return {
          changed: false,
          reason: `单票复盘完成，但策略优化失败：${error.message}`,
          reviewSummary: buildQuickSummary(failure)
        };
      }
    }
    return optimizeFromTradeFailure(failure, {
      strategySettingsStore: null,
      autoTrader: this.getAutoTrader?.() || null
    });
  }

  review(trigger = "manual", { latestFailure } = {}) {
    const summary = buildSummary(this.data.failures);
    const review = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      trigger,
      reviewedAt: Date.now(),
      sampleSize: this.data.failures.length,
      summary,
      suggestions: buildSuggestions(summary),
      latestTradeReview: latestFailure
        ? {
            symbol: latestFailure.symbol,
            reviewSummary: latestFailure.reviewSummary,
            strategyOptimization: latestFailure.strategyOptimization,
            modelAlignment: latestFailure.modelAlignment
          }
        : null
    };
    review.optimization = this.applyOptimization(review);
    this.data.summary = summary;
    this.data.reviews.push(review);
    this.data.reviews = this.data.reviews.slice(-100);
    this.persist();
    this.broadcast?.({ type: "failureReview", review, summary });
    return review;
  }

  snapshot() {
    const currentSettings = this.getStrategySettings?.() || null;
    return {
      summary: this.data.summary,
      latestReview: this.data.reviews.at(-1) || null,
      recentFailures: this.data.failures.slice(-20).reverse(),
      currentStrategySettings: currentSettings
    };
  }

  detailedSnapshot() {
    return {
      ...this.snapshot(),
      failures: this.data.failures.slice().reverse()
    };
  }

  load() {
    try {
      const text = fs.readFileSync(this.filePath, "utf8");
      this.data = { ...this.data, ...JSON.parse(text) };
      this.data.summary = buildSummary(this.data.failures || []);
    } catch {
      this.persist();
    }
  }

  persist() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
  }

  applyOptimization(review) {
    if (review.trigger === "loss-close" && review.latestTradeReview?.strategyOptimization) {
      return review.latestTradeReview.strategyOptimization;
    }
    if (!this.onReview || !review.sampleSize) return null;
    try {
      return this.onReview(review) || null;
    } catch (error) {
      return {
        changed: false,
        reason: `复查已完成，但参数优化失败：${error.message}`
      };
    }
  }
}

function buildSummary(failures) {
  if (!failures.length) return emptySummary();
  const normalized = failures.map((item) => ({
    ...item,
    strategyModel: item.strategyModel || item.strategySnapshot?.model || "unknown"
  }));
  const byCategory = countBy(normalized, "category");
  const bySymbol = countBy(normalized, "symbol");
  const byModel = countBy(normalized, "strategyModel");
  const totalLoss = normalized.reduce((sum, item) => sum + Math.abs(Number(item.pnl || 0)), 0);
  const averageR = normalized.reduce((sum, item) => sum + Number(item.rMultiple || 0), 0) / normalized.length;
  const topCategory = topEntry(byCategory);
  const topSymbol = topEntry(bySymbol);
  const topModel = topEntry(byModel);
  return {
    totalFailures: normalized.length,
    totalLoss: round(totalLoss),
    averageR: round(averageR),
    byCategory,
    bySymbol,
    byModel,
    topCategory,
    topSymbol,
    topModel,
    updatedAt: Date.now()
  };
}

function buildSuggestions(summary) {
  if (!summary.totalFailures) return ["暂无亏损样本，继续按既定规则观察。"];
  const suggestions = [];
  if (summary.topCategory?.key === "manual_adverse") {
    suggestions.push("手动平仓亏损占比最高：减少提前干预，除非结构失效或触及预设退出条件。");
  }
  if (summary.topCategory?.key === "stop_hit") {
    suggestions.push("止损亏损占比最高：复查是否追单、止损是否放在真实流动性外侧，以及入场是否等到回踩确认。");
  }
  if (summary.averageR < -0.45) {
    suggestions.push("平均亏损 R 偏大：将自动开仓的入场距离阈值收紧，或把连续确认次数提高。");
  }
  if (summary.topSymbol?.count >= 3) {
    suggestions.push(`${summary.topSymbol.key} 连续亏损较多：临时降低该品种权重，等待结构更清晰再恢复。`);
  }
  if (summary.topModel?.key && summary.topModel.key !== "unknown") {
    suggestions.push(`${summary.topModel.key} 模型亏损最集中：按该模型的失败原因收紧确认或调整目标。`);
  }
  return suggestions.length ? suggestions : ["亏损样本较分散：继续累积数据，优先检查入场触发和执行纪律。"];
}

function classifyFailure(trade) {
  if (trade.reason === "time_expired") {
    return { category: "time_expired", reason: trade.failureReason || "持仓超过 60 根 1m K 线，按快进快出规则时间平仓。" };
  }
  if (trade.reason === "stop") {
    return { category: "stop_hit", reason: trade.failureReason || "价格触发止损，结构失效。" };
  }
  const adverseMove = trade.side === "LONG" ? Number(trade.exit) < Number(trade.entry) : Number(trade.exit) > Number(trade.entry);
  if (adverseMove) {
    return { category: "manual_adverse", reason: trade.failureReason || "手动平仓时价格已逆向运行。" };
  }
  return { category: "loss_close", reason: trade.failureReason || "亏损平仓。" };
}

function diagnoseFailure(trade) {
  const base = classifyFailure(trade);
  const context = trade.openContext || {};
  const plan = context.plan || {};
  const analysis = context.analysis || {};
  const market = context.marketContext || {};
  const referenceData = context.referenceData || market.referenceSnapshot || null;
  const strategyModel = context.strategySettings?.model || trade.strategyModel || inferStrategyModel(analysis, market);
  const candles = getTradeCandles(trade);
  const candleReview = reviewCandles(candles, trade);
  const referenceReview = reviewReferenceData(trade, referenceData, market);
  const evidence = [];
  const suggestions = [];
  let category = base.category;
  let reason = base.reason;

  if (plan.stopHealthOk === false || Number(plan.stopDistancePct || 0) > 1.2) {
    category = "stop_model";
    reason = "开仓时止损模型偏宽或不适配 1m 合约执行。";
    evidence.push(`开仓计划止损距离 ${round(plan.stopDistancePct || 0)}%，模型：${plan.stopModel || trade.stopModel || "--"}`);
    suggestions.push("优先使用 1m 执行止损，避免用过远的大结构位承受 20x 波动。");
  }
  if (plan.targetTimeOk === false) {
    category = "target_unreachable";
    reason = "目标位在开仓时的 15 分钟可达性不足。";
    evidence.push(plan.targetTimeNote || "15m 可达性未通过。");
    suggestions.push("目标不可达时不应强行等待原目标，可缩短目标或放弃该信号。");
  }
  if (Number(analysis.score || context.score || 0) < 72) {
    category = "weak_signal";
    reason = "开仓时信号分数偏低，结构质量不够。";
    evidence.push(`开仓评分 ${round(analysis.score || context.score || 0)}。`);
    suggestions.push("低分信号需要更近入场和更明确的扫流动性/BOS 配合。");
  }
  if (market.falseBreakout?.risk === "high") {
    category = "false_breakout";
    reason = "开仓时已存在高假突破风险。";
    evidence.push(market.falseBreakout.filter || "突破后快速收回，假突破风险高。");
    suggestions.push("假突破风险高时等待二次确认，不做第一次回踩。");
  }
  if (market.volume?.volumeRatio && Number(market.volume.volumeRatio) < 0.62) {
    category = "low_volume";
    reason = "开仓时成交量不足，结构缺少推动。";
    evidence.push(`开仓量比 ${round(market.volume.volumeRatio)}。`);
    suggestions.push("量比不足时降低仓位或等待放量确认。");
  }
  if (referenceReview.againstSide) {
    category = referenceReview.category || category;
    reason = referenceReview.reason || reason;
    evidence.push(...referenceReview.evidence);
    suggestions.push(...referenceReview.suggestions);
  }
  if (candleReview.adverseFast) {
    category = "fast_adverse";
    reason = "开仓后很快逆向运行，入场位置可能太急。";
    evidence.push(candleReview.summary);
    suggestions.push("相同形态下增加一次回踩确认，或把入场限制到 OB/FVG 更深处。");
  }
  if (!evidence.length) {
    evidence.push(base.reason);
    suggestions.push("亏损样本暂未显示单一主因，继续观察同类信号的重复模式。");
  }

  return {
    category,
    reason,
    evidence: unique(evidence),
    suggestions: unique(suggestions),
    modelAlignment: alignModelOptimization({ strategyModel, category, market, candleReview, plan, referenceReview }),
    candleReview,
    referenceReview,
    strategySnapshot: {
      model: strategyModel,
      score: round(analysis.score || context.score || 0),
      bias: analysis.bias || "",
      rr: round(plan.rr || trade.plannedR || 0),
      targetTimeOk: plan.targetTimeOk,
      targetTimeNote: plan.targetTimeNote,
      stopHealthOk: plan.stopHealthOk,
      stopModel: plan.stopModel || trade.stopModel,
      sensitivity: context.strategySettings?.sensitivity,
      targetR: context.strategySettings?.targetR
    },
    marketSnapshot: {
      volatility: market.volatility || null,
      volume: market.volume || null,
      orderFlow: market.orderFlow || null,
      funding: market.funding || null,
      positioning: market.positioning || null,
      liquidation: market.liquidation || null,
      falseBreakout: market.falseBreakout || null,
      filters: market.filters || [],
      referenceData
    }
  };
}

function getTradeCandles(trade) {
  const closeContext = trade.closeContext || {};
  if (Array.isArray(closeContext.holdCandles) && closeContext.holdCandles.length) {
    return closeContext.holdCandles;
  }
  if (Array.isArray(closeContext.candles) && closeContext.candles.length) {
    return closeContext.candles.filter((candle) => Number(candle.openTime) >= Number(trade.openedAt || 0));
  }
  return Array.isArray(trade.openContext?.candles) ? trade.openContext.candles : [];
}

function reviewReferenceData(trade, referenceData, market) {
  const side = trade.side === "SHORT" ? "SHORT" : "LONG";
  const ref = referenceData || {};
  const summaryParts = [];
  const evidence = [];
  const suggestions = [];
  let againstSide = false;
  let category = "";
  let reason = "";

  const positioning = market.positioning || ref.marketContext?.positioning || {};
  const liquidation = market.liquidation || ref.marketContext?.liquidation || {};
  const orderFlow = market.orderFlow || ref.marketContext?.orderFlow || {};
  const funding = market.funding || ref.marketContext?.funding || {};
  const volume = market.volume || ref.marketContext?.volume || {};

  if (Number(orderFlow.spreadPct) > 0.035) {
    summaryParts.push(`价差 ${round(orderFlow.spreadPct)}%`);
    evidence.push(`开仓时盘口价差 ${round(orderFlow.spreadPct)}%，执行成本偏高。`);
    suggestions.push("价差过大时不追价，等待流动性恢复后再入场。");
  }
  if (Number(volume.volumeRatio) < 0.72) {
    summaryParts.push(`量比 ${round(volume.volumeRatio)}`);
  }
  if (Number.isFinite(Number(positioning.takerLongShortRatio))) {
    summaryParts.push(`主动多空比 ${round(positioning.takerLongShortRatio)}`);
  }
  if (Number.isFinite(Number(positioning.openInterest))) {
    summaryParts.push(`OI ${round(positioning.openInterest)}`);
  }
  if ((liquidation.longLiqCount || 0) + (liquidation.shortLiqCount || 0) > 0) {
    summaryParts.push(`清算 ${liquidation.longLiqCount || 0}/${liquidation.shortLiqCount || 0}`);
  }

  if (side === "LONG") {
    if (positioning.bias === "crowded_long" || funding.bias === "crowded_long") {
      againstSide = true;
      category = "crowded_side";
      reason = "开仓时多头拥挤，与做多方向冲突。";
      evidence.push(`主动多空比 ${round(positioning.takerLongShortRatio)}，资金费率 ${roundRate(funding.rate)}。`);
      suggestions.push("多头拥挤时降低做多权重，或等待费率/持仓结构回落。");
    }
    if (liquidation.bias === "long_flush") {
      evidence.push(`近期多头清算 ${liquidation.longLiqCount || 0} 笔，追多需更谨慎。`);
    }
    if (Number(orderFlow.topImbalance) < -0.35) {
      evidence.push(`最优档卖盘厚于买盘 (${round(orderFlow.topImbalance)})。`);
    }
  }

  if (side === "SHORT") {
    if (positioning.bias === "crowded_short" || funding.bias === "crowded_short") {
      againstSide = true;
      category = "crowded_side";
      reason = "开仓时空头拥挤，与做空方向冲突。";
      evidence.push(`主动多空比 ${round(positioning.takerLongShortRatio)}，资金费率 ${roundRate(funding.rate)}。`);
      suggestions.push("空头拥挤时降低做空权重，或等待结构重新平衡。");
    }
    if (liquidation.bias === "short_flush") {
      evidence.push(`近期空头清算 ${liquidation.shortLiqCount || 0} 笔，追空需更谨慎。`);
    }
    if (Number(orderFlow.topImbalance) > 0.35) {
      evidence.push(`最优档买盘厚于卖盘 (${round(orderFlow.topImbalance)})。`);
    }
  }

  return {
    summary: summaryParts.length ? `开仓参考数据：${summaryParts.join("，")}。` : "缺少完整 Gate 参考数据快照。",
    againstSide,
    category,
    reason,
    evidence: unique(evidence),
    suggestions: unique(suggestions),
    referenceData: ref || null
  };
}

function reviewCandles(candles, trade) {
  const openedAt = Number(trade.openedAt || 0);
  const closedAt = Number(trade.closedAt || 0);
  const holdCandles = candles.filter((candle) => {
    const openTime = Number(candle.openTime || 0);
    if (!openedAt) return true;
    if (closedAt) return openTime >= openedAt && openTime <= closedAt;
    return openTime >= openedAt;
  });
  const sample = holdCandles.length ? holdCandles : candles.slice(-20);
  if (!sample.length) {
    return {
      summary: trade.closeContext?.candleCount
        ? `已拉取 ${trade.closeContext.candleCount} 根持仓 K 线，但样本为空。`
        : "缺少开仓/持仓 K 线快照。",
      adverseFast: false,
      maxFavorableR: 0,
      maxAdverseR: 0,
      holdBarCount: 0,
      usedCloseContext: Boolean(trade.closeContext?.holdCandles?.length)
    };
  }
  const risk = Math.max(Math.abs(Number(trade.entry) - Number(trade.stop)), Number.EPSILON);
  const favorable = trade.side === "LONG"
    ? Math.max(...sample.map((candle) => Number(candle.high) - Number(trade.entry)))
    : Math.max(...sample.map((candle) => Number(trade.entry) - Number(candle.low)));
  const adverse = trade.side === "LONG"
    ? Math.max(...sample.map((candle) => Number(trade.entry) - Number(candle.low)))
    : Math.max(...sample.map((candle) => Number(candle.high) - Number(trade.entry)));
  const maxFavorableR = favorable / risk;
  const maxAdverseR = adverse / risk;
  const firstFive = sample.slice(0, 5);
  const firstFiveAdverse = firstFive.length
    ? (trade.side === "LONG"
      ? Math.max(...firstFive.map((candle) => Number(trade.entry) - Number(candle.low))) / risk
      : Math.max(...firstFive.map((candle) => Number(candle.high) - Number(trade.entry))) / risk)
    : 0;
  const adverseFast = firstFiveAdverse >= 0.55 && maxFavorableR < 0.45;
  const holdBarCount = holdCandles.length || sample.length;
  const sourceNote = trade.closeContext?.source === "gate-klines-range"
    ? `完整持仓 ${holdBarCount} 根 1m K 线`
    : `快照样本 ${sample.length} 根 K 线`;
  return {
    summary: `${sourceNote}：最大顺向 ${round(maxFavorableR)}R，最大逆向 ${round(maxAdverseR)}R。`,
    adverseFast,
    maxFavorableR: round(maxFavorableR),
    maxAdverseR: round(maxAdverseR),
    firstFiveAdverseR: round(firstFiveAdverse),
    candleCount: sample.length,
    holdBarCount,
    usedCloseContext: Boolean(trade.closeContext?.holdCandles?.length)
  };
}

function buildQuickSummary(failure) {
  const model = failure.strategyModel || failure.strategySnapshot?.model || "当前策略";
  const title = failure.primaryError?.title || failure.reason || "结构失效";
  return `【主要错误】${title}。${failure.symbol || "--"} 亏损 ${round(failure.rMultiple)}R，已对照「${model}」模型完成复盘。`;
}

function alignModelOptimization({ strategyModel, category, market, candleReview, plan, referenceReview }) {
  const actions = [];
  if (strategyModel === "扫流动性后反转") {
    if (category === "false_breakout" || category === "fast_adverse") {
      actions.push("扫流动性后必须等待收回并二次确认，减少第一次刺破后的直接反手。");
    }
    if (category === "low_volume") actions.push("扫单反转需要量能回流，量比不足时降低权重。");
  }
  if (strategyModel === "趋势延续回踩") {
    if (category === "fast_adverse") actions.push("趋势回踩模型需要更深回踩，避免在回踩尚未完成时入场。");
    if (category === "stop_model") actions.push("趋势延续使用 1m 执行止损，不再强制追远端结构止损。");
  }
  if (strategyModel === "区间边界失效") {
    if (category === "target_unreachable") actions.push("区间失效模型目标应优先取区间中轴或近端流动性，不追远目标。");
    if (market.falseBreakout?.risk === "low") actions.push("区间边界失效需要明确假突破证据，风险低时不强行反向。");
  }
  if (Number(plan?.targetDistanceAtr || 0) > 7.5) actions.push("目标距离偏远，模型后续应缩短目标或提高可达性要求。");
  if (candleReview.adverseFast) actions.push("开仓后快速逆向，模型后续提高入场确认或缩小入场距离。");
  if (referenceReview?.againstSide) actions.push("开仓参考数据与方向冲突，后续应更严格应用 Gate 盘口/持仓/清算过滤。");
  if (Number(candleReview.holdBarCount || 0) >= 55 && category === "time_expired") {
    actions.push("持仓接近 60 根 1m 仍未达目标，模型应缩短目标或提高 15m 可达性要求。");
  }
  return {
    model: strategyModel,
    actions: unique(actions.length ? actions : ["该模型暂无单一可优化动作，继续累积样本。"])
  };
}

function inferStrategyModel(analysis, market) {
  if (analysis?.structure?.sweepDetected) return "综合1m信号";
  if (market?.volatility?.regime === "normal" && (analysis?.structure?.bosBull || analysis?.structure?.bosBear)) return "综合1m信号";
  return "综合1m信号";
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function countBy(items, key) {
  return items.reduce((acc, item) => {
    const value = item[key] || "unknown";
    acc[value] = (acc[value] || 0) + 1;
    return acc;
  }, {});
}

function topEntry(counts) {
  const [key, count] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0] || [];
  return key ? { key, count } : null;
}

function emptySummary() {
  return {
    totalFailures: 0,
    totalLoss: 0,
    averageR: 0,
    byCategory: {},
    bySymbol: {},
    byModel: {},
    topCategory: null,
    topSymbol: null,
    topModel: null,
    updatedAt: Date.now()
  };
}

function round(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function roundRate(value) {
  return Math.round(Number(value || 0) * 1_000_000) / 1_000_000;
}
