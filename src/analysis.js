const DEFAULT_LEVERAGE = 20;
const MIN_HEALTHY_STOP_PCT = 0.0025;
const MAX_HEALTHY_STOP_PCT = 0.025;
export const UNIFIED_MODEL = "综合1m信号";
const LEGACY_MODELS = ["扫流动性后反转", "趋势延续回踩", "区间边界失效"];
export const SCALP_LIMITS = {
  flowMaxHoldBars: 12,
  microMaxHoldBars: 18,
  standardMaxHoldBars: 25,
  microTargetMinutes: 8,
  standardTargetMinutes: 12
};

export function analyzePriceAction(klines, options = {}) {
  if (!Array.isArray(klines) || klines.length < 20) {
    return emptyAnalysis();
  }
  const settings = normalizeSettings(options);
  const base = computeBaseStructure(klines, settings);
  if (Number.isFinite(Number(options.executionAtr))) {
    base.executionAtr = resolveExecutionAtr(
      base.candles,
      Number(base.last?.close),
      base.executionAtr,
      Number(options.executionAtr)
    );
  }
  return buildUnifiedPlan(base, settings);
}

function buildUnifiedPlan(base, settings) {
  const unified = { ...settings, model: UNIFIED_MODEL };
  const candidates = [
    tagUnifiedCandidate(buildTrendContinuationPlan(base, unified), "trend"),
    tagUnifiedCandidate(buildSweepReversalPlan(base, unified), "sweep"),
    tagUnifiedCandidate(buildRangeFailurePlan(base, unified), "range")
  ];
  const ready = candidates.filter((item) => item.plan?.modelReady && item.plan?.side);
  return ready.length ? pickBestUnifiedCandidate(ready) : candidates[0];
}

function tagUnifiedCandidate(result, setupType) {
  const microScalp = Boolean(result.plan?.microScalp);
  const resolvedSetupType = result.plan?.flowAssisted ? "flow" : microScalp ? "micro" : setupType;
  result.model = UNIFIED_MODEL;
  result.plan = {
    ...result.plan,
    model: UNIFIED_MODEL,
    setupType: resolvedSetupType
  };
  return result;
}

function pickBestUnifiedCandidate(candidates) {
  return [...candidates].sort((left, right) => {
    const scoreDiff = Number(right.score || 0) - Number(left.score || 0);
    if (scoreDiff !== 0) return scoreDiff;
    const priority = (item) => {
      if (item.plan?.flowAssisted) return 5;
      if (item.plan?.setupType === "sweep") return 4;
      if (item.plan?.setupType === "micro") return 3;
      if (item.plan?.setupType === "trend") return 2;
      return 1;
    };
    return priority(right) - priority(left);
  })[0];
}


export function normalizeSettings(options = {}) {
  const sensitivity = clamp(Math.round(Number(options.sensitivity ?? 4)), 1, 5);
  const targetR = clamp(Number(options.targetR ?? options.minRr ?? 2), 1, 5);
  const profiles = {
    1: { swingLookback: 36, recentLookback: 14, sweepLookback: 30, bosAtrBuffer: 0.08, sweepRangeAtr: 0.08, sweepRecoveryAtr: 0.6, fvgMinAtr: 0.14, orderBlockLookback: 24 },
    2: { swingLookback: 30, recentLookback: 11, sweepLookback: 24, bosAtrBuffer: 0.04, sweepRangeAtr: 0.11, sweepRecoveryAtr: 0.52, fvgMinAtr: 0.1, orderBlockLookback: 21 },
    3: { swingLookback: 24, recentLookback: 8, sweepLookback: 18, bosAtrBuffer: 0, sweepRangeAtr: 0.15, sweepRecoveryAtr: 0.45, fvgMinAtr: 0.06, orderBlockLookback: 18 },
    4: { swingLookback: 18, recentLookback: 6, sweepLookback: 14, bosAtrBuffer: -0.02, sweepRangeAtr: 0.2, sweepRecoveryAtr: 0.36, fvgMinAtr: 0.03, orderBlockLookback: 14 },
    5: { swingLookback: 12, recentLookback: 4, sweepLookback: 10, bosAtrBuffer: -0.05, sweepRangeAtr: 0.28, sweepRecoveryAtr: 0.28, fvgMinAtr: 0, orderBlockLookback: 10 }
  };
  return {
    sensitivity,
    targetR,
    minRr: targetR,
    model: UNIFIED_MODEL,
    flowBias: options.flowBias === "bearish" || options.flowBias === "bullish" ? options.flowBias : null,
    ...profiles[sensitivity]
  };
}

function computeBaseStructure(klines, settings) {
  const candles = normalizeCandles(klines);
  const last = candles.at(-1);
  const lastClose = Number(last.close);
  const saneCandles = filterSaneCandles(candles, lastClose);
  const prior = saneCandles.slice(0, -1);
  const recentSample = prior.slice(-settings.recentLookback);
  const swingSample = prior.slice(-settings.swingLookback);
  const swingHigh = Math.max(...swingSample.map((candle) => candle.high));
  const swingLow = Math.min(...swingSample.map((candle) => candle.low));
  const recentHigh = Math.max(...recentSample.map((candle) => candle.high));
  const recentLow = Math.min(...recentSample.map((candle) => candle.low));
  const atr = averageTrueRange(candles, 14);
  const executionAtr = resolveExecutionAtr(saneCandles, lastClose, atr);
  const smaFast = sma(saneCandles, 9);
  const smaSlow = sma(saneCandles, 21);
  const sweepWindow = prior.slice(-settings.sweepLookback);
  const lastSweepLow = sweepWindow.findLastIndex((candle) => candle.low < swingLow + executionAtr * settings.sweepRangeAtr && candle.close > candle.low + executionAtr * settings.sweepRecoveryAtr);
  const lastSweepHigh = sweepWindow.findLastIndex((candle) => candle.high > swingHigh - executionAtr * settings.sweepRangeAtr && candle.close < candle.high - executionAtr * settings.sweepRecoveryAtr);
  const bosBull = last.close > recentHigh + executionAtr * settings.bosAtrBuffer;
  const bosBear = last.close < recentLow - executionAtr * settings.bosAtrBuffer;
  const range = detectRange(saneCandles, executionAtr);
  const fvgBull = findFairValueGap(saneCandles, settings, "bullish");
  const fvgBear = findFairValueGap(saneCandles, settings, "bearish");
  const orderBlockBull = findOrderBlock(saneCandles, "bullish", settings);
  const orderBlockBear = findOrderBlock(saneCandles, "bearish", settings);

  return {
    candles: saneCandles,
    last,
    settings,
    swingHigh,
    swingLow,
    recentHigh,
    recentLow,
    atr,
    executionAtr,
    smaFast,
    smaSlow,
    lastSweepLow,
    lastSweepHigh,
    bosBull,
    bosBear,
    range,
    fvgBull,
    fvgBear,
    orderBlockBull,
    orderBlockBear,
    sweepDetected: lastSweepLow >= 0 || lastSweepHigh >= 0
  };
}

function filterSaneCandles(candles, lastClose, maxDeviation = 0.028) {
  if (!Number.isFinite(lastClose) || lastClose <= 0) return candles;
  const filtered = candles.filter((candle) => {
    const close = Number(candle.close);
    const high = Number(candle.high);
    const low = Number(candle.low);
    if (!Number.isFinite(close)) return false;
    const ref = Math.max(Math.abs(close), Math.abs(high), Math.abs(low));
    return Math.abs(close - lastClose) / Math.max(lastClose, Number.EPSILON) <= maxDeviation
      && Math.abs(high - lastClose) / Math.max(lastClose, Number.EPSILON) <= maxDeviation * 1.35
      && Math.abs(low - lastClose) / Math.max(lastClose, Number.EPSILON) <= maxDeviation * 1.35;
  });
  return filtered.length >= 20 ? filtered : candles.slice(-Math.min(candles.length, 96));
}

function resolveExecutionAtr(candles, lastClose, rawAtr, externalAtr) {
  const local = averageTrueRange(candles.slice(-24), 14);
  const recent = candles.slice(-6);
  const microRange = recent.length
    ? Math.max(...recent.map((candle) => candle.high)) - Math.min(...recent.map((candle) => candle.low))
    : local;
  let atr = Math.min(
    Number.isFinite(rawAtr) ? rawAtr : local,
    local,
    microRange * 0.9,
    lastClose * 0.004
  );
  const external = Number(externalAtr);
  if (Number.isFinite(external) && external > 0 && external < lastClose * 0.012) {
    atr = Math.min(atr, external * 1.1);
  }
  const floor = lastClose * 0.00035;
  const ceiling = lastClose * 0.0022;
  return Math.min(Math.max(atr, floor), ceiling);
}

function buildSweepReversalPlan(base, settings) {
  const sweptLow = base.lastSweepLow >= 0;
  const sweptHigh = base.lastSweepHigh >= 0;
  let bias = "neutral";
  let modelReady = false;
  let modelNote = "等待扫流动性触发";

  if (sweptLow && !sweptHigh) {
    bias = "bullish";
    modelReady = base.last.close > base.swingLow && base.last.close > base.last.low + base.atr * 0.12;
    modelNote = modelReady ? "低点流动性扫单后收回，市价做多" : "扫低点后尚未充分收回";
  } else if (sweptHigh && !sweptLow) {
    bias = "bearish";
    modelReady = base.last.close < base.swingHigh && base.last.close < base.last.high - base.atr * 0.12;
    modelNote = modelReady ? "高点流动性扫单后收回，市价做空" : "扫高点后尚未充分收回";
  } else if (sweptLow && sweptHigh) {
    modelNote = "双向扫单冲突，等待结构清晰";
  }

  const fvg = bias === "bullish" ? base.fvgBull : bias === "bearish" ? base.fvgBear : null;
  const orderBlock = bias === "bullish" ? base.orderBlockBull : bias === "bearish" ? base.orderBlockBear : null;
  const entry = buildEntry({ bias, fvg, orderBlock, last: base.last, atr: base.executionAtr, depth: 0.16 });
  const stopMeta = healthyStop({
    bias,
    entry,
    recentHigh: base.recentHigh,
    recentLow: base.recentLow,
    swingHigh: base.swingHigh,
    swingLow: base.swingLow,
    orderBlock,
    atr: base.executionAtr,
    structureAtr: base.atr,
    lastClose: base.last.close
  });
  const targetR = Math.min(settings.targetR, 1.25);
  const target = buildTarget({ bias, entry, stop: stopMeta.price, targetR });
  const targetTiming = targetReachability({ candles: base.candles, bias, entry, target, atr: base.executionAtr });
  const score = scoreSetup({
    bias,
    bosBull: false,
    bosBear: false,
    fvg,
    orderBlock,
    rr: calcRr(entry, stopMeta.price, target),
    minRr: settings.minRr,
    lastSweepLow: base.lastSweepLow,
    lastSweepHigh: base.lastSweepHigh,
    targetTiming,
    modelBonus: modelReady ? 10 : -12
  });

  return finalizeAnalysis({
    base,
    settings,
    bias,
    score,
    fvg,
    orderBlock,
    entry,
    stopMeta,
    target,
    targetR,
    targetTiming,
    modelReady,
    modelNote,
    events: buildEvents({
      bias,
      bosBull: false,
      bosBear: false,
      fvg,
      orderBlock,
      lastSweepLow: base.lastSweepLow,
      lastSweepHigh: base.lastSweepHigh
    })
  });
}

function buildTrendContinuationPlan(base, settings) {
  let bias = "neutral";
  let modelReady = false;
  let modelNote = "等待趋势方向确认";
  let microScalp = false;

  if (base.bosBull && base.smaFast >= base.smaSlow) {
    bias = "bullish";
    const pulledBack = base.last.close <= base.recentHigh && base.last.close >= base.recentLow;
    const inDemand = Boolean(base.orderBlockBull || base.fvgBull);
    modelReady = pulledBack && inDemand;
    modelNote = modelReady
      ? "上升趋势 BOS 后回踩需求区"
      : pulledBack
        ? "趋势向上，但回踩区未确认"
        : "突破后价格仍在高位，等待回踩";
  } else if (base.bosBear && base.smaFast <= base.smaSlow) {
    bias = "bearish";
    const pulledBack = base.last.close >= base.recentLow && base.last.close <= base.recentHigh;
    const inSupply = Boolean(base.orderBlockBear || base.fvgBear);
    modelReady = pulledBack && inSupply;
    modelNote = modelReady
      ? "下降趋势 BOS 后回踩供应区"
      : pulledBack
        ? "趋势向下，但回踩区未确认"
        : "跌破后价格仍在低位延伸，等待回踩";
  }

  let flowAssisted = false;
  if (!modelReady) {
    const flowMicro = settings.flowBias ? detectFlowMicroScalp(base, settings.flowBias) : null;
    const klineMicro = detectMicroTrend(base);
    const micro = flowMicro?.ready ? flowMicro : klineMicro?.ready ? klineMicro : null;
    if (micro?.ready) {
      bias = micro.direction;
      modelReady = true;
      microScalp = true;
      flowAssisted = Boolean(micro.flowAssisted);
      modelNote = micro.note;
    }
  }

  const fvg = bias === "bullish" ? base.fvgBull : bias === "bearish" ? base.fvgBear : null;
  const orderBlock = bias === "bullish" ? base.orderBlockBull : bias === "bearish" ? base.orderBlockBear : null;
  const entry = buildEntry({
    bias,
    fvg,
    orderBlock,
    last: base.last,
    atr: base.executionAtr,
    depth: microScalp ? (flowAssisted ? 0 : 0.1) : 0.28,
    useLastPrice: microScalp && flowAssisted
  });
  const stopMeta = healthyStop({
    bias,
    entry,
    recentHigh: base.recentHigh,
    recentLow: base.recentLow,
    swingHigh: base.swingHigh,
    swingLow: base.swingLow,
    orderBlock,
    atr: base.executionAtr,
    structureAtr: base.atr,
    microScalp,
    flowAssisted,
    lastClose: base.last.close
  });
  const effectiveMinRr = microScalp
    ? Math.min(settings.minRr, flowAssisted ? 1.08 : 1.12)
    : settings.minRr;
  const microTargetR = flowAssisted
    ? Math.min(settings.targetR, 1.25)
    : Math.min(settings.targetR, 1.2);
  const targetR = microScalp ? microTargetR : settings.targetR;
  const target = microScalp
    ? buildMicroScalpTarget({
      bias,
      entry,
      stop: stopMeta.price,
      atr: base.executionAtr,
      targetR: microTargetR,
      recentLow: base.recentLow,
      recentHigh: base.recentHigh,
      flowAssisted
    })
    : buildTarget({ bias, entry, stop: stopMeta.price, targetR });
  const targetTiming = targetReachability({
    candles: base.candles,
    bias,
    entry,
    target,
    atr: base.executionAtr,
    microScalp,
    flowAssisted
  });
  const score = scoreSetup({
    bias,
    bosBull: base.bosBull,
    bosBear: base.bosBear,
    fvg,
    orderBlock,
    rr: calcRr(entry, stopMeta.price, target),
    minRr: effectiveMinRr,
    lastSweepLow: -1,
    lastSweepHigh: -1,
    targetTiming,
    microScalp,
    modelBonus: modelReady ? (microScalp ? 14 : 8) : -10
  });

  return finalizeAnalysis({
    base,
    settings,
    bias,
    score,
    fvg,
    orderBlock,
    entry,
    stopMeta,
    target,
    targetR,
    targetTiming,
    modelReady,
    modelNote,
    microScalp,
    flowAssisted,
    effectiveMinRr,
    events: buildEvents({
      bias,
      bosBull: base.bosBull,
      bosBear: base.bosBear,
      fvg,
      orderBlock,
      lastSweepLow: -1,
      lastSweepHigh: -1,
      extra: microScalp
        ? [{ type: "micro", label: flowAssisted ? "盘口推动快剥" : "微观结构快剥", tone: "amber" }]
        : []
    })
  });
}

function buildRangeFailurePlan(base, settings) {
  const range = base.range;
  let bias = "neutral";
  let modelReady = false;
  let modelNote = "等待区间边界失效信号";
  const falseBreak = detectRangeFalseBreak(base);

  if (falseBreak.direction === "bullish") {
    bias = "bullish";
    modelReady = range.compressed && falseBreak.confirmed;
    modelNote = modelReady ? "区间下沿假跌破后收回，做多边界失效" : "下沿刺破后收回不充分";
  } else if (falseBreak.direction === "bearish") {
    bias = "bearish";
    modelReady = range.compressed && falseBreak.confirmed;
    modelNote = modelReady ? "区间上沿假突破后收回，做空边界失效" : "上沿刺破后收回不充分";
  } else if (range.compressed) {
    modelNote = "价格仍在区间内震荡，暂无边界失效";
  }

  const fvg = bias === "bullish" ? base.fvgBull : bias === "bearish" ? base.fvgBear : null;
  const orderBlock = bias === "bullish" ? base.orderBlockBull : bias === "bearish" ? base.orderBlockBear : null;
  const entry = buildEntry({ bias, fvg, orderBlock, last: base.last, atr: base.executionAtr, depth: 0.2 });
  const stopMeta = healthyStop({
    bias,
    entry,
    recentHigh: range.high,
    recentLow: range.low,
    swingHigh: base.swingHigh,
    swingLow: base.swingLow,
    orderBlock,
    atr: base.executionAtr,
    structureAtr: base.atr,
    lastClose: base.last.close
  });
  const targetR = Math.max(1, Math.min(settings.targetR, 1.35));
  const target = buildRangeTarget({ bias, entry, stop: stopMeta.price, targetR, range });
  const targetTiming = targetReachability({ candles: base.candles, bias, entry, target, atr: base.executionAtr });
  const score = scoreSetup({
    bias,
    bosBull: false,
    bosBear: false,
    fvg,
    orderBlock,
    rr: calcRr(entry, stopMeta.price, target),
    minRr: Math.min(settings.minRr, targetR),
    lastSweepLow: -1,
    lastSweepHigh: -1,
    targetTiming,
    modelBonus: modelReady ? 9 : -8
  });

  return finalizeAnalysis({
    base,
    settings,
    bias,
    score,
    fvg,
    orderBlock,
    entry,
    stopMeta,
    target,
    targetR,
    targetTiming,
    modelReady,
    modelNote,
    events: buildEvents({
      bias,
      bosBull: false,
      bosBear: false,
      fvg,
      orderBlock,
      lastSweepLow: -1,
      lastSweepHigh: -1,
      extra: falseBreak.confirmed ? [{ type: "range", label: "区间边界失效", tone: "amber" }] : []
    })
  });
}

function finalizeAnalysis({
  base,
  settings,
  bias,
  score,
  fvg,
  orderBlock,
  entry,
  stopMeta,
  target,
  targetR,
  targetTiming,
  modelReady,
  modelNote,
  microScalp = false,
  flowAssisted = false,
  effectiveMinRr = settings.minRr,
  events
}) {
  const stop = stopMeta.price;
  const rr = calcRr(entry, stop, target);
  return {
    bias,
    score,
    model: settings.model,
    structure: {
      swingHigh: roundToTick(base.swingHigh),
      swingLow: roundToTick(base.swingLow),
      recentHigh: roundToTick(base.recentHigh),
      recentLow: roundToTick(base.recentLow),
      atr: roundToTick(base.atr),
      executionAtr: roundToTick(base.executionAtr),
      bosBull: base.bosBull,
      bosBear: base.bosBear,
      sweepDetected: base.sweepDetected,
      sensitivity: settings.sensitivity,
      swingLookback: settings.swingLookback,
      recentLookback: settings.recentLookback,
      range: base.range
    },
    zones: {
      fvg,
      orderBlock,
      buySideLiquidity: roundToTick(base.swingHigh),
      sellSideLiquidity: roundToTick(base.swingLow)
    },
    plan: {
      side: bias === "bearish" ? "SHORT" : bias === "bullish" ? "LONG" : "",
      entry,
      stop,
      target,
      rr: Number(rr.toFixed(2)),
      targetR,
      minRr: effectiveMinRr,
      model: settings.model,
      modelReady: bias !== "neutral" && modelReady,
      modelNote,
      microScalp,
      flowAssisted,
      maxHoldBars: microScalp
        ? (flowAssisted ? SCALP_LIMITS.flowMaxHoldBars : SCALP_LIMITS.microMaxHoldBars)
        : SCALP_LIMITS.standardMaxHoldBars,
      targetTimeLimitMinutes: microScalp ? SCALP_LIMITS.microTargetMinutes : SCALP_LIMITS.standardTargetMinutes,
      targetTimeOk: targetTiming.ok,
      targetTimeScore: targetTiming.score,
      targetTimeNote: targetTiming.note,
      targetDistanceAtr: targetTiming.distanceAtr,
      projected15mMove: targetTiming.projectedMove,
      maxRiskPct: 0.75,
      leverage: DEFAULT_LEVERAGE,
      stopModel: stopMeta.model,
      stopBuffer: stopMeta.buffer,
      stopDistancePct: stopMeta.distancePct,
      stopHealthOk: stopMeta.healthy,
      stopHealthNote: stopMeta.healthy
        ? "20x 健康止损区间内"
        : "结构止损过远，不适合 20x 开仓",
      invalidation: bias === "bearish"
        ? `Close > ${roundToTick(stop)}`
        : bias === "bullish"
          ? `Close < ${roundToTick(stop)}`
          : "--"
    },
    events
  };
}

function buildEntry({ bias, fvg, orderBlock, last, atr, depth, useLastPrice = false }) {
  if (useLastPrice) return roundToTick(last.close);
  if (bias === "bearish") {
    return roundToTick((fvg?.upper || orderBlock?.upper || last.close) - atr * depth);
  }
  if (bias === "bullish") {
    return roundToTick((fvg?.lower || orderBlock?.lower || last.close) + atr * depth);
  }
  return roundToTick(last.close);
}

function buildTarget({ bias, entry, stop, targetR }) {
  if (bias === "bearish") return roundToTick(entry - Math.abs(entry - stop) * targetR);
  if (bias === "bullish") return roundToTick(entry + Math.abs(entry - stop) * targetR);
  return roundToTick(entry);
}

function buildMicroScalpTarget({ bias, entry, stop, atr, targetR, recentLow, recentHigh, flowAssisted = false }) {
  const risk = Math.abs(entry - stop);
  const price = Math.abs(entry);
  const boundedR = flowAssisted
    ? Math.min(Math.max(Number(targetR) || 1.1, 1.05), 1.28)
    : Math.min(Math.max(Number(targetR) || 1.1, 1.08), 1.35);
  const move = flowAssisted
    ? Math.min(risk * boundedR, price * 0.0022)
    : Math.min(
      Math.max(risk * boundedR, atr * 0.42),
      Math.min(Math.max(risk * 1.25, atr * 0.55), atr * 1.35)
    );
  if (bias === "bearish") return roundToTick(entry - move);
  if (bias === "bullish") return roundToTick(entry + move);
  return roundToTick(entry);
}

function detectFlowMicroScalp(base, flowBias) {
  const { last, candles, executionAtr, atr, recentHigh, recentLow } = base;
  const tick = executionAtr || atr;
  if (!flowBias || !Number.isFinite(tick) || tick <= 0 || candles.length < 6) return null;

  const lastClose = Number(last.close);
  const range = recentHigh - recentLow;
  const last3 = candles.slice(-3);

  if (flowBias === "bearish") {
    const inUpperRange = range > 0 && lastClose >= recentLow + range * 0.55;
    const nearHigh = lastClose >= recentHigh - tick * 0.35;
    const bearishCandles = last3.filter((candle) => candle.close < candle.open).length;
    const rejecting = bearishCandles >= 1 || lastClose < Number(last.open);
    const momentumDown = Number(last3[0].open) - lastClose > tick * 0.05;
    if ((nearHigh || inUpperRange) && (rejecting || momentumDown) && lastClose > recentLow + tick * 0.1) {
      return {
        direction: "bearish",
        ready: true,
        flowAssisted: true,
        note: "盘口卖压推动：近高区回落 + Gate 主动卖单占优"
      };
    }
  }

  if (flowBias === "bullish") {
    const inLowerRange = range > 0 && lastClose <= recentLow + range * 0.45;
    const nearLow = lastClose <= recentLow + tick * 0.35;
    const bullishCandles = last3.filter((candle) => candle.close > candle.open).length;
    const accepting = bullishCandles >= 1 || lastClose > Number(last.open);
    const momentumUp = lastClose - Number(last3[0].open) > tick * 0.05;
    if ((nearLow || inLowerRange) && (accepting || momentumUp) && lastClose < recentHigh - tick * 0.1) {
      return {
        direction: "bullish",
        ready: true,
        flowAssisted: true,
        note: "盘口买压推动：近低区反弹 + Gate 主动买单占优"
      };
    }
  }

  return null;
}

function detectMicroTrend(base) {
  const { last, candles, smaFast, smaSlow, executionAtr, atr, recentHigh, recentLow } = base;
  const tick = executionAtr || atr;
  if (!Number.isFinite(tick) || tick <= 0 || candles.length < 8) return null;

  const last5 = candles.slice(-5);
  const open5 = Number(last5[0].open);
  const close5 = Number(last5.at(-1).close);
  const downMove = open5 - close5;
  const upMove = close5 - open5;
  const lastClose = Number(last.close);

  const bearishStructure = smaFast <= smaSlow && lastClose <= smaFast && downMove >= tick * 0.2;
  const bearishPosition = lastClose <= recentHigh - tick * 0.06 && lastClose >= recentLow - tick * 0.15;
  if (bearishStructure && bearishPosition) {
    return {
      direction: "bearish",
      ready: true,
      note: "微观下行延续：均线偏空 + 近5根回落，配合盘口卖压快进快出"
    };
  }

  const bullishStructure = smaFast >= smaSlow && lastClose >= smaFast && upMove >= tick * 0.2;
  const bullishPosition = lastClose >= recentLow + tick * 0.06 && lastClose <= recentHigh + tick * 0.15;
  if (bullishStructure && bullishPosition) {
    return {
      direction: "bullish",
      ready: true,
      note: "微观上行延续：均线偏多 + 近5根反弹，配合盘口买压快进快出"
    };
  }

  return null;
}

function buildRangeTarget({ bias, entry, stop, targetR, range }) {
  const risk = Math.abs(entry - stop);
  const directionalTarget = bias === "bearish"
    ? entry - risk * targetR
    : entry + risk * targetR;
  const midTarget = range.mid;
  if (bias === "bullish") return roundToTick(Math.min(directionalTarget, midTarget + risk * 0.35));
  if (bias === "bearish") return roundToTick(Math.max(directionalTarget, midTarget - risk * 0.35));
  return roundToTick(entry);
}

function calcRr(entry, stop, target) {
  return Math.abs(target - entry) / Math.max(Math.abs(entry - stop), Number.EPSILON);
}

function detectRange(candles, atr) {
  const sample = candles.slice(-48);
  const high = Math.max(...sample.map((candle) => candle.high));
  const low = Math.min(...sample.map((candle) => candle.low));
  const mid = (high + low) / 2;
  const width = high - low;
  const compressed = width <= atr * 10;
  return {
    high: roundToTick(high),
    low: roundToTick(low),
    mid: roundToTick(mid),
    width: roundToTick(width),
    compressed
  };
}

function detectRangeFalseBreak(base) {
  const { last, range, atr } = base;
  const upperWick = last.high - Math.max(last.open, last.close);
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const rangeSize = Math.max(range.width, atr, Number.EPSILON);
  const brokeHighRejected = last.high > range.high && last.close < range.high && upperWick / rangeSize > 0.18;
  const brokeLowRejected = last.low < range.low && last.close > range.low && lowerWick / rangeSize > 0.18;
  if (brokeLowRejected) {
    return { direction: "bullish", confirmed: last.close > range.low + rangeSize * 0.08 };
  }
  if (brokeHighRejected) {
    return { direction: "bearish", confirmed: last.close < range.high - rangeSize * 0.08 };
  }
  return { direction: "neutral", confirmed: false };
}

function healthyStop({
  bias,
  entry,
  recentHigh,
  recentLow,
  swingHigh,
  swingLow,
  orderBlock,
  atr,
  structureAtr = atr,
  microScalp = false,
  flowAssisted = false,
  lastClose = entry
}) {
  if (microScalp || flowAssisted) {
    return healthyMicroStop({ bias, entry, atr, recentHigh, recentLow, lastClose, flowAssisted });
  }
  const price = Math.max(Math.abs(entry), Number.EPSILON);
  const minPctDistance = price * MIN_HEALTHY_STOP_PCT;
  const maxLeveragedDistance = price * MAX_HEALTHY_STOP_PCT;
  const structureAtrSafe = Math.min(structureAtr, price * 0.006);
  const preferredDistance = Math.min(Math.max(structureAtrSafe * 0.95, minPctDistance), price * 0.0045);
  const maxExecutionDistance = Math.min(maxLeveragedDistance * 0.55, price * 0.0035);
  const structureBuffer = Math.max(structureAtrSafe * 0.18, price * 0.0008);

  if (bias === "bearish") {
    const structuralLevel = Math.max(
      recentHigh,
      orderBlock?.upper || -Infinity,
      Number.isFinite(swingHigh) ? swingHigh - structureAtrSafe * 0.18 : -Infinity
    );
    const structuralStop = structuralLevel + structureBuffer;
    const executionStop = entry + preferredDistance;
    const structuralDistance = structuralStop - entry;
    const rawStop = structuralDistance > 0 && structuralDistance <= maxExecutionDistance
      ? Math.max(structuralStop, executionStop)
      : executionStop;
    const distance = rawStop - entry;
    const usedExecutionStop = structuralDistance <= 0 || structuralDistance > maxExecutionDistance;
    return {
      price: roundToTick(rawStop),
      buffer: roundToTick(distance),
      distancePct: roundPct(distance / price),
      healthy: distance <= maxLeveragedDistance,
      model: usedExecutionStop ? "1m 执行止损" : "近端结构止损"
    };
  }

  const structuralLevel = Math.min(
    recentLow,
    orderBlock?.lower || Infinity,
    Number.isFinite(swingLow) ? swingLow + structureAtrSafe * 0.18 : Infinity
  );
  const structuralStop = structuralLevel - structureBuffer;
  const executionStop = entry - preferredDistance;
  const structuralDistance = entry - structuralStop;
  const rawStop = structuralDistance > 0 && structuralDistance <= maxExecutionDistance
    ? Math.min(structuralStop, executionStop)
    : executionStop;
  const distance = entry - rawStop;
  const usedExecutionStop = structuralDistance <= 0 || structuralDistance > maxExecutionDistance;
  return {
    price: roundToTick(rawStop),
    buffer: roundToTick(distance),
    distancePct: roundPct(distance / price),
    healthy: distance <= maxLeveragedDistance,
    model: usedExecutionStop ? "1m 执行止损" : "近端结构止损"
  };
}

function healthyMicroStop({ bias, entry, atr, recentHigh, recentLow, lastClose, flowAssisted = false }) {
  const price = Math.max(Math.abs(entry), Number.EPSILON);
  const minDistance = Math.max(atr * 0.42, price * 0.00045);
  const maxDistance = Math.min(
    Math.max(minDistance, atr * (flowAssisted ? 0.95 : 1.05)),
    price * (flowAssisted ? 0.0012 : 0.0015)
  );
  let stopDistance = maxDistance;

  if (bias === "bullish") {
    const saneLow = recentLow < entry && entry - recentLow <= price * 0.0025
      ? recentLow - atr * 0.06
      : entry - stopDistance;
    const rawStop = Math.min(entry - minDistance, Math.max(saneLow, entry - maxDistance));
    const distance = entry - rawStop;
    return {
      price: roundToTick(rawStop),
      buffer: roundToTick(distance),
      distancePct: roundPct(distance / price),
      healthy: true,
      model: "1m 剥头皮执行止损"
    };
  }

  if (bias === "bearish") {
    const saneHigh = recentHigh > entry && recentHigh - entry <= price * 0.0025
      ? recentHigh + atr * 0.06
      : entry + stopDistance;
    const rawStop = Math.max(entry + minDistance, Math.min(saneHigh, entry + maxDistance));
    const distance = rawStop - entry;
    return {
      price: roundToTick(rawStop),
      buffer: roundToTick(distance),
      distancePct: roundPct(distance / price),
      healthy: true,
      model: "1m 剥头皮执行止损"
    };
  }

  return {
    price: roundToTick(entry),
    buffer: 0,
    distancePct: 0,
    healthy: false,
    model: "无效方向"
  };
}

function emptyAnalysis() {
  return {
    bias: "neutral",
    score: 0,
    model: UNIFIED_MODEL,
    structure: {},
    zones: {},
    plan: { model: UNIFIED_MODEL, modelReady: false, modelNote: "样本不足", setupType: "idle" },
    events: []
  };
}

function normalizeCandles(klines) {
  return klines.map((candle) => ({
    ...candle,
    open: Number(candle.open),
    high: Number(candle.high),
    low: Number(candle.low),
    close: Number(candle.close),
    volume: Number(candle.volume || 0)
  }));
}

function averageTrueRange(candles, period) {
  const start = Math.max(1, candles.length - period);
  const ranges = [];
  for (let i = start; i < candles.length; i += 1) {
    const current = candles[i];
    const previous = candles[i - 1];
    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }
  return ranges.reduce((sum, value) => sum + value, 0) / ranges.length;
}

function sma(candles, period) {
  const sample = candles.slice(-period);
  return sample.reduce((sum, candle) => sum + candle.close, 0) / sample.length;
}

function findFairValueGap(candles, settings, direction = null) {
  const atr = averageTrueRange(candles, 14);
  for (let i = candles.length - 1; i >= 2; i -= 1) {
    const left = candles[i - 2];
    const right = candles[i];
    if ((!direction || direction === "bullish") && left.high < right.low && right.low - left.high >= atr * settings.fvgMinAtr) {
      return {
        direction: "bullish",
        lower: roundToTick(left.high),
        upper: roundToTick(right.low),
        index: i
      };
    }
    if ((!direction || direction === "bearish") && left.low > right.high && left.low - right.high >= atr * settings.fvgMinAtr) {
      return {
        direction: "bearish",
        lower: roundToTick(right.high),
        upper: roundToTick(left.low),
        index: i
      };
    }
  }
  return null;
}

function findOrderBlock(candles, bias, settings) {
  const wantRed = bias !== "bearish";
  for (let i = candles.length - 2; i >= Math.max(0, candles.length - settings.orderBlockLookback); i -= 1) {
    const candle = candles[i];
    const isRed = candle.close < candle.open;
    if (isRed === wantRed) {
      return {
        direction: wantRed ? "bullish" : "bearish",
        lower: roundToTick(Math.min(candle.open, candle.close)),
        upper: roundToTick(Math.max(candle.open, candle.close)),
        index: i
      };
    }
  }
  return null;
}

function targetReachability({ candles, bias, entry, target, atr, microScalp = false, flowAssisted = false }) {
  const side = bias === "bearish" ? "SHORT" : "LONG";
  const recent = candles.slice(-15);
  if (recent.length < 10 || !Number.isFinite(atr) || atr <= 0 || bias === "neutral") {
    return {
      ok: false,
      score: 0,
      note: "1m 样本不足，暂不按剥头皮可达模型开仓",
      distanceAtr: 0,
      projectedMove: 0
    };
  }

  const targetDistance = Math.abs(Number(target) - Number(entry));
  const firstOpen = Number(recent[0].open);
  const lastClose = Number(recent.at(-1).close);
  const highest = Math.max(...recent.map((candle) => candle.high));
  const lowest = Math.min(...recent.map((candle) => candle.low));
  const range15 = highest - lowest;
  const avgRange = recent.reduce((sum, candle) => sum + Math.max(candle.high - candle.low, 0), 0) / recent.length;
  const directionalMove = side === "SHORT" ? firstOpen - lastClose : lastClose - firstOpen;
  const favorableExcursion = side === "SHORT" ? firstOpen - lowest : highest - firstOpen;
  const last5 = recent.slice(-5);
  const last5Move = side === "SHORT"
    ? Number(last5[0].open) - Number(last5.at(-1).close)
    : Number(last5.at(-1).close) - Number(last5[0].open);
  const avgVolume = candles.slice(-35, -15).reduce((sum, candle) => sum + Number(candle.volume || 0), 0) / 20 || 0;
  const recentVolume = recent.slice(-5).reduce((sum, candle) => sum + Number(candle.volume || 0), 0) / 5 || 0;
  const volumeRatio = avgVolume ? recentVolume / avgVolume : 1;
  const momentumAligned = directionalMove > atr * 0.18 || last5Move > atr * 0.08;
  const volumeOk = volumeRatio >= 0.62;
  const projectedMove = Math.max(
    range15 * 0.72,
    avgRange * 15 * 0.48,
    Math.max(favorableExcursion, 0) * 0.82,
    Math.max(directionalMove, 0) + atr * 1.2
  );
  const distanceAtr = targetDistance / Math.max(atr, Number.EPSILON);
  const reachRatio = projectedMove / Math.max(targetDistance, Number.EPSILON);
  if (microScalp) {
    const microMomentum = flowAssisted
      || last5Move > atr * 0.04
      || directionalMove > atr * 0.1
      || (side === "SHORT" && lastClose >= highest - atr * 0.2)
      || (side === "LONG" && lastClose <= lowest + atr * 0.2);
    const microVolumeOk = volumeRatio >= (flowAssisted ? 0.48 : 0.52);
    const microDistanceOk = flowAssisted ? distanceAtr <= 1.6 : distanceAtr <= 2.2;
    const microOk = microDistanceOk && microMomentum && microVolumeOk && reachRatio >= (flowAssisted ? 0.68 : 0.74);
    const microScore = Math.round(Math.min(99, Math.max(0, reachRatio * 40 + (microMomentum ? 24 : 0) + (microVolumeOk ? 16 : 0) + (microDistanceOk ? 14 : 0))));
    const windowLabel = flowAssisted ? "8m" : "12m";
    const microNote = microOk
      ? `1m 剥头皮：目标约 ${roundToTick(distanceAtr)} ATR，${windowLabel} 波动覆盖 ${roundToTick(reachRatio)}x`
      : !microDistanceOk
        ? `剥头皮目标过远：${roundToTick(distanceAtr)} ATR > ${flowAssisted ? 1.6 : 2.2}`
        : !microMomentum
          ? "短线动量未朝目标方向延续"
          : !microVolumeOk
            ? `短线量能不足，量比 ${roundToTick(volumeRatio)}`
            : `${windowLabel} 波动覆盖不足：${roundToTick(reachRatio)}x`;
    return {
      ok: microOk,
      score: microScore,
      note: microNote,
      distanceAtr: roundToTick(distanceAtr),
      projectedMove: roundToTick(projectedMove),
      reachRatio: roundToTick(reachRatio),
      volumeRatio: roundToTick(volumeRatio),
      momentumAligned: microMomentum,
      volumeOk: microVolumeOk
    };
  }
  const distanceOk = distanceAtr <= 9;
  const ok = reachRatio >= 1 && momentumAligned && volumeOk && distanceOk;
  const score = Math.round(Math.min(99, Math.max(0, reachRatio * 44 + (momentumAligned ? 26 : 0) + (volumeOk ? 18 : 0) + (distanceOk ? 12 : 0))));
  const note = ok
    ? `15m 可达：目标约 ${roundToTick(distanceAtr)} ATR，预估波动覆盖 ${roundToTick(reachRatio)}x`
    : !distanceOk
      ? `15m 不可达：目标距离 ${roundToTick(distanceAtr)} ATR，过远`
      : !momentumAligned
        ? "15m 不可达：短线动量未朝目标方向延续"
        : !volumeOk
          ? `15m 不可达：近 5 分钟量能不足，量比 ${roundToTick(volumeRatio)}`
          : `15m 不可达：预估波动只覆盖目标 ${roundToTick(reachRatio)}x`;

  return {
    ok,
    score,
    note,
    distanceAtr: roundToTick(distanceAtr),
    projectedMove: roundToTick(projectedMove),
    reachRatio: roundToTick(reachRatio),
    volumeRatio: roundToTick(volumeRatio),
    momentumAligned,
    volumeOk
  };
}

function scoreSetup({ bias, bosBull, bosBear, fvg, orderBlock, rr, minRr, lastSweepLow, lastSweepHigh, targetTiming, microScalp = false, modelBonus = 0 }) {
  let score = 34;
  if (bias !== "neutral") score += 12;
  if (bosBull || bosBear) score += 16;
  if (fvg) score += 12;
  if (orderBlock) score += 10;
  if (microScalp) score += 8;
  if (lastSweepLow >= 0 || lastSweepHigh >= 0) score += 8;
  if (rr >= minRr) score += 8;
  if (targetTiming?.ok) score += 6;
  if (targetTiming && !targetTiming.ok) score -= 8;
  score += modelBonus;
  return Math.min(96, Math.max(0, score));
}

function buildEvents({ bias, bosBull, bosBear, fvg, orderBlock, lastSweepLow, lastSweepHigh, extra = [] }) {
  const events = [...extra];
  if (lastSweepLow >= 0 || lastSweepHigh >= 0) events.push({ type: "sweep", label: "流动性扫单", tone: "red" });
  if (bosBull || bosBear) events.push({ type: "bos", label: bosBull ? "向上结构突破" : "向下结构突破", tone: bosBull ? "green" : "red" });
  if (fvg) events.push({ type: "fvg", label: `${fvg.direction === "bullish" ? "多头" : "空头"} FVG`, tone: "teal" });
  if (orderBlock) events.push({ type: "ob", label: `${bias === "bearish" ? "供应" : "需求"} Order Block`, tone: "blue" });
  return events;
}

export function sanitizeModel(value) {
  const text = String(value || UNIFIED_MODEL);
  if (text === UNIFIED_MODEL) return UNIFIED_MODEL;
  return LEGACY_MODELS.includes(text) ? UNIFIED_MODEL : UNIFIED_MODEL;
}

function roundPct(value) {
  return Math.round(Number(value) * 10_000) / 100;
}

function roundToTick(value) {
  if (!Number.isFinite(value)) return 0;
  if (value >= 1000) return Math.round(value * 10) / 10;
  return Math.round(value * 10000) / 10000;
}

function clamp(value, min, max) {
  return Math.min(Math.max(Number(value), min), max);
}
