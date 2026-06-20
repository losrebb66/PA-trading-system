import { sanitizeSensitivity, sanitizeTargetR } from "./strategySettings.js";
import { UNIFIED_MODEL } from "./analysis.js";

const LEGACY_MODELS = ["扫流动性后反转", "趋势延续回踩", "区间边界失效"];

export function optimizeFromTradeFailure(failure, { strategySettingsStore, autoTrader } = {}) {
  const currentSettings = strategySettingsStore?.snapshot?.() || {};
  const strategyModel = resolveStrategyModel(failure);
  const category = failure.category || "loss_close";
  const alignment = buildModelAlignment({ failure, strategyModel, category });
  const primaryError = buildPrimaryError({ failure, strategyModel, category, alignment });
  const reviewSummary = buildReviewSummary({ failure, strategyModel, category, alignment, primaryError });
  const patch = buildOptimizationPatch({ failure, strategyModel, category, alignment, currentSettings, autoTrader });

  const before = {
    strategySettings: { ...currentSettings },
    autoTrader: autoTrader ? snapshotAutoParams(autoTrader) : null
  };

  let strategyChanged = false;
  if (strategySettingsStore && patch.strategySettings && Object.keys(patch.strategySettings).length) {
    strategySettingsStore.update(patch.strategySettings);
    strategyChanged = true;
  }

  let autoResult = { changed: false, before: before.autoTrader, after: before.autoTrader };
  if (autoTrader && patch.autoTrader) {
    autoResult = autoTrader.applyOptimizationPatch(patch.autoTrader, { failure, strategyModel, category });
  }

  const afterSettings = strategySettingsStore?.snapshot?.() || currentSettings;
  const changed = strategyChanged || autoResult.changed;
  const optimizationSummary = buildOptimizationSummary({
    failure,
    strategyModel,
    category,
    primaryError,
    patch,
    alignment,
    before: {
      strategySettings: before.strategySettings,
      autoTrader: before.autoTrader
    },
    after: {
      strategySettings: afterSettings,
      autoTrader: autoResult.after || before.autoTrader
    },
    changed
  });

  return {
    changed,
    primaryError,
    optimizationSummary,
    reviewSummary,
    alignment,
    patch,
    before,
    after: {
      strategySettings: afterSettings,
      autoTrader: autoResult.after || before.autoTrader
    },
    adjustments: patch.adjustments || [],
    reason: optimizationSummary.narrative
  };
}

export function buildPrimaryError({ failure, strategyModel, category, alignment }) {
  const symbol = failure.symbol || "--";
  const side = failure.side === "SHORT" ? "空单" : "多单";
  const candle = failure.candleReview || {};
  const market = failure.marketSnapshot || {};
  const reference = failure.referenceReview || {};
  const plan = failure.strategySnapshot || failure.openContext?.plan || {};
  const score = round(failure.strategySnapshot?.score || failure.openContext?.score || 0);
  const rr = round(plan.rr || failure.plannedR || 0);
  const holdBars = Number(candle.holdBarCount || failure.closeContext?.candleCount || 0);
  const evidence = (failure.evidence || []).filter(Boolean);
  const mismatches = alignment?.mismatches || [];

  const profile = primaryErrorProfile(category);
  const factors = unique([
    ...profile.factors,
    ...mismatches.slice(0, 2),
    ...evidence.slice(0, 3)
  ]);

  if (candle.adverseFast && !factors.some((item) => item.includes("快速逆向") || item.includes("5 根"))) {
    factors.push(`持仓前段快速逆向 ${round(candle.firstFiveAdverseR)}R，最大逆向 ${round(candle.maxAdverseR)}R。`);
  }
  if (reference.againstSide && reference.reason) {
    factors.push(reference.reason);
  }
  if (Number(market.volume?.volumeRatio) < 0.72) {
    factors.push(`开仓时量比仅 ${round(market.volume.volumeRatio)}，量能不足以支撑 ${strategyModel} 入场。`);
  }
  if (Number(market.orderFlow?.spreadPct) > 0.035) {
    factors.push(`盘口价差 ${round(market.orderFlow.spreadPct)}% 偏大，执行环境不利于快进快出。`);
  }
  if (score < 72) {
    factors.push(`开仓评分 ${score} 低于模型可接受区间（<72）。`);
  }
  if (plan.targetTimeOk === false) {
    factors.push(plan.targetTimeNote || "目标位 15 分钟可达性不足仍强行开仓。");
  }
  if (holdBars >= 55 && category === "time_expired") {
    factors.push(`持仓 ${holdBars} 根 1m 仍未达目标，违背 60 根内快进快出约束。`);
  }

  const detail = [
    `${symbol} ${side} 亏损 ${round(failure.rMultiple)}R（${categoryLabel(category)}）。`,
    `当时使用「${strategyModel}」模型，评分 ${score}，计划盈亏比 1:${rr}。`,
    profile.detail,
    mismatches.length ? `与模型预期的偏差：${mismatches.join(" ")}` : "",
    candle.summary ? `K 线表现：${candle.summary}` : "",
    reference.summary && reference.summary !== "缺少完整 Gate 参考数据快照。" ? reference.summary : "",
    factors.length ? `综合判断：${factors.slice(0, 4).join(" ")}` : ""
  ].filter(Boolean).join(" ");

  return {
    title: profile.title,
    category,
    detail,
    factors: unique(factors).slice(0, 6),
    lesson: profile.lesson
  };
}

function primaryErrorProfile(category) {
  const profiles = {
    stop_hit: {
      title: "结构失效后仍按原计划持仓，止损被正常触发",
      detail: "价格已击穿计划止损位，说明开仓时所依赖的 1m 结构、流动性位置或方向判断失效，属于执行纪律内的止损而非偶然滑点。",
      lesson: "下次应先确认止损是否放在真实流动性外侧，并避免在结构尚未重新确认时追单。",
      factors: ["止损触发说明原入场逻辑已被市场否定。"]
    },
    fast_adverse: {
      title: "入场触发过早，价格尚未完成模型要求的回踩确认",
      detail: "开仓后短时间内价格即明显逆向运行，说明入场点落在回踩未完成区、追价区或结构确认不足的位置，不符合 1m 快进快出的入场节奏。",
      lesson: "同类信号应等待更深回踩到 OB/FVG 内部，并增加一次结构确认后再入场。",
      factors: ["开仓后前段 K 线即出现明显逆向波动。"]
    },
    false_breakout: {
      title: "假突破风险下过早入场，突破未能延续",
      detail: "开仓时市场已出现突破后快速收回、量能不配合或主动成交与突破方向背离，属于典型假突破环境，不应在第一次回踩时直接进场。",
      lesson: "假突破风险为高时，必须等待二次确认或放弃该轮信号。",
      factors: ["突破后缺乏量能与盘口配合，价格快速回到区间内。"]
    },
    weak_signal: {
      title: "信号质量不足仍强行开仓，结构分数偏低",
      detail: "该笔交易开仓评分低于模型可接受区间，结构、区域或触发条件并不完整，属于低质量信号被放行的情况。",
      lesson: "低分信号应直接过滤，不应依赖后续行情侥幸修复结构。",
      factors: ["结构评分低于 72，入场条件不充分。"]
    },
    low_volume: {
      title: "量能不足时开仓，结构缺少有效推动",
      detail: "开仓时成交量明显低于近期均值，说明当时市场参与度不足，价格行为信号缺乏量能确认，容易导致假突破或无效回踩。",
      lesson: "量比不足时应等待放量确认，或降低该品种当轮开仓权重。",
      factors: ["成交量低于近期均值，结构推动不足。"]
    },
    stop_model: {
      title: "止损模型与 1m 合约执行不匹配，风险距离失衡",
      detail: "开仓计划中的止损距离过近或过远，没有按 1m 快进快出所需的健康止损区间设置，导致在 20x 杠杆下风险收益比失真。",
      lesson: "应优先使用 1m 执行止损，避免锚定过远的大结构位。",
      factors: ["止损距离与 1m 执行模型不匹配。"]
    },
    target_unreachable: {
      title: "目标位超出 15 分钟可达窗口，持仓预期不合理",
      detail: "开仓时目标位距离过远，按 1m 快进快出规则在 15~60 根 K 线内难以合理到达，却仍按原计划持有，导致资金效率与胜率双双受损。",
      lesson: "目标不可达时应缩短目标、降低 targetR，或直接放弃该信号。",
      factors: ["目标位超出 15m 可达性评估。"]
    },
    manual_adverse: {
      title: "手动平仓时价格已逆向运行，入场或持仓判断失误",
      detail: "平仓时价格相对入场方向已经明显不利，说明要么入场过早，要么在结构失效后仍被动持有，最终人工止损离场。",
      lesson: "减少情绪性干预的同时，也要在结构失效时果断退出，不要被动等待。",
      factors: ["手动平仓时价格已逆向运行。"]
    },
    time_expired: {
      title: "持仓超时仍未达目标，快进快出节奏失败",
      detail: "该笔持仓接近或达到 60 根 1m 上限仍未触及目标，说明入场后行情缺乏足够顺向推动，目标设置或入场时机与快进快出模型不符。",
      lesson: "超时单应反推目标是否过远、入场是否过晚，以及是否应更早减仓或放弃。",
      factors: ["持仓超过 60 根 1m 仍未达目标。"]
    },
    crowded_side: {
      title: "开仓方向与盘口/持仓结构拥挤方向冲突",
      detail: "开仓时 Gate 参考数据显示资金费率、主动成交多空比或清算方向与交易方向明显拥挤，系统本应过滤却仍放行，属于方向性逆风交易。",
      lesson: "方向拥挤时必须服从 Gate 过滤，不与持仓结构和费率对着干。",
      factors: ["开仓参考数据与交易方向冲突。"]
    },
    loss_close: {
      title: "亏损平仓，入场与执行至少有一项未满足模型要求",
      detail: "该笔交易最终以亏损收场，虽然未归入单一高置信分类，但综合 K 线、盘口和模型规则看，至少有一项入场或执行条件不充分。",
      lesson: "继续累积同类样本，重点检查入场触发、止损位置和目标可达性。",
      factors: []
    }
  };
  return profiles[category] || profiles.loss_close;
}

export function buildOptimizationSummary({
  failure,
  strategyModel,
  category,
  primaryError,
  patch,
  alignment,
  before,
  after,
  changed
}) {
  const symbol = failure.symbol || "--";
  const items = buildOptimizationItems({
    failure,
    strategyModel,
    category,
    primaryError,
    patch,
    alignment,
    before,
    after
  });

  const headline = `针对本单主要错误「${primaryError.title}」的定向优化`;
  const narrative = changed
    ? [
        `本单 ${symbol} 的主要错误是：${primaryError.title}。`,
        primaryError.lesson,
        `优化思路：不一律抬高门槛，而是修正本单出错的环节。`,
        `已执行：${items.map((item) => item.change).join("；")}。`,
        `目的：避免后续再犯同类 ${categoryLabel(category)} 错误，同时不过度减少有效开仓机会。`
      ].join(" ")
    : [
        `本单 ${symbol} 的主要错误是：${primaryError.title}。`,
        primaryError.lesson,
        `当前参数已能覆盖该类错误，本单未做额外写入；后续继续按「${categoryLabel(category)}」定向观察。`
      ].join(" ");

  return {
    headline,
    narrative,
    items,
    basedOnError: primaryError.title,
    changed
  };
}

function buildOptimizationItems({ failure, strategyModel, category, primaryError, patch, alignment, before, after }) {
  const items = [];
  const symbol = failure.symbol;
  const strategyBefore = before.strategySettings || {};
  const strategyAfter = after.strategySettings || {};
  const autoBefore = before.autoTrader || {};
  const autoAfter = after.autoTrader || {};

  for (const adjustment of patch.adjustments || []) {
    items.push({
      error: primaryError.title,
      change: adjustment,
      purpose: adjustmentPurpose(adjustment, category, strategyModel)
    });
  }

  if (strategyBefore.sensitivity !== strategyAfter.sensitivity && !items.some((item) => item.change.includes("敏感度"))) {
    items.push({
      error: primaryError.title,
      change: `结构敏感度 ${strategyBefore.sensitivity} → ${strategyAfter.sensitivity}`,
      purpose: "降低结构识别激进程度，减少低质量信号放行。"
    });
  }
  if (strategyBefore.targetR !== strategyAfter.targetR && !items.some((item) => item.change.includes("targetR") || item.change.includes("盈亏比"))) {
    items.push({
      error: primaryError.title,
      change: `目标盈亏比 ${strategyBefore.targetR} → ${strategyAfter.targetR}`,
      purpose: "缩短目标距离，使 1m 快进快出目标更可达。"
    });
  }
  if (autoBefore.minScore !== autoAfter.minScore && !items.some((item) => item.change.includes("分数"))) {
    items.push({
      error: primaryError.title,
      change: `${symbol || "全局"} 最低开仓分数 ${autoBefore.minScore} → ${autoAfter.minScore}`,
      purpose: "提高开仓门槛，过滤本单同类的偏弱信号。"
    });
  }
  if (autoBefore.confirmationScans !== autoAfter.confirmationScans && !items.some((item) => item.change.includes("确认"))) {
    items.push({
      error: primaryError.title,
      change: `连续确认次数 ${autoBefore.confirmationScans} → ${autoAfter.confirmationScans}`,
      purpose: "要求更多轮扫描确认，避免本单这类过早触发。"
    });
  }
  if (autoBefore.maxEntryDistancePct !== autoAfter.maxEntryDistancePct && !items.some((item) => item.change.includes("入场距离"))) {
    items.push({
      error: primaryError.title,
      change: `最大入场距离 ${autoBefore.maxEntryDistancePct}% → ${autoAfter.maxEntryDistancePct}%`,
      purpose: "收紧价格与入场区的允许偏差，强制等待更近的回踩。"
    });
  }

  for (const action of alignment?.actions || []) {
    if (!items.some((item) => item.purpose === action)) {
      items.push({
        error: primaryError.title,
        change: "模型规则强化（未触发参数变更）",
        purpose: action
      });
    }
  }

  if (!items.length) {
    items.push({
      error: primaryError.title,
      change: "维持当前参数",
      purpose: `本单错误已记录为「${categoryLabel(category)}」，继续观察同类样本后再调整。`
    });
  }

  return items;
}

function adjustmentPurpose(adjustment, category, strategyModel) {
  if (adjustment.includes("确认")) return `针对「${categoryLabel(category)}」修正入场确认节奏，避免同类过早触发。`;
  if (adjustment.includes("入场距离")) return "修正价格与计划入场区的距离要求，改善回踩质量。";
  if (adjustment.includes("分数")) return "仅在信号质量不足时提高分数门槛，不是全局禁开。";
  if (adjustment.includes("冷却")) return "短时避开同一错误环境，冷却结束后恢复正常扫描。";
  if (adjustment.includes("敏感度")) return "修正结构识别粒度，让模型更贴合真实 1m 结构。";
  if (adjustment.includes("targetR") || adjustment.includes("盈亏比")) return "缩短目标距离，提高 1m 快进快出达成率。";
  if (adjustment.includes("扫流动性")) return `针对「${strategyModel}」修正扫单确认逻辑。`;
  if (adjustment.includes("趋势延续")) return `针对「${strategyModel}」修正回踩深度要求。`;
  if (adjustment.includes("区间失效")) return `针对「${strategyModel}」修正远目标问题。`;
  if (adjustment.includes("量能")) return "依赖 Gate 量比过滤，而不是简单减少开仓总数。";
  return `根据本单「${categoryLabel(category)}」错误做定向修正。`;
}

export function buildReviewSummary({ failure, strategyModel, category, alignment, primaryError }) {
  const symbol = failure.symbol || "--";
  const side = failure.side === "SHORT" ? "空单" : "多单";
  const r = round(failure.rMultiple);
  const evidence = (failure.evidence || []).slice(0, 2).join("；");
  return [
    `【主要错误】${primaryError.title}`,
    `${symbol} ${side} 亏损 ${r}R。${primaryError.detail}`,
    alignment?.verdict || "",
    evidence ? `关键证据：${evidence}。` : ""
  ].filter(Boolean).join(" ");
}

export function buildModelAlignment({ failure, strategyModel, category }) {
  const plan = failure.strategySnapshot || failure.openContext?.plan || {};
  const market = failure.marketSnapshot || failure.openContext?.marketContext || {};
  const candle = failure.candleReview || {};
  const mismatches = [];
  const modelRules = [];

  if (strategyModel === UNIFIED_MODEL) {
    modelRules.push("综合 1m 信号：技术面（BOS/扫流动性/FVG/OB/区间）与 Gate 盘口、成交量、持仓结构联合判定。");
    if (plan.flowAssisted || plan.setupType === "flow") {
      modelRules.push("盘口推动路径：Gate 买卖压需与入场方向一致。");
      if (category === "fast_adverse") mismatches.push("盘口推动后价格快速逆向，入场节奏过快。");
    }
    if (plan.setupType === "sweep" || failure.openContext?.analysis?.structure?.sweepDetected) {
      modelRules.push("扫流动性路径：先扫单再收回。");
      if (category === "false_breakout" || category === "fast_adverse") {
        mismatches.push("扫单后未等到充分收回/确认就入场。");
      }
    }
    if (plan.setupType === "trend" || plan.setupType === "micro") {
      modelRules.push("趋势/微观路径：需结构位置与方向一致。");
      if (category === "fast_adverse") mismatches.push("回踩或微观位置尚未确认就入场。");
    }
    if (plan.setupType === "range") {
      modelRules.push("区间失效路径：需假突破/边界失效证据。");
      if (market.falseBreakout?.risk === "low" && category !== "stop_hit") {
        mismatches.push("区间边界失效证据不足。");
      }
    }
  }

  if (strategyModel === "扫流动性后反转") {
    modelRules.push("要求先扫流动性、再收回并二次确认，不追第一次刺破。");
    if (category === "false_breakout" || category === "fast_adverse") {
      mismatches.push("扫单后未等到充分收回/确认就入场。");
    }
    if (category === "low_volume") {
      mismatches.push("扫单反转缺少量能回流支撑。");
    }
    if (category === "stop_hit" && !failure.openContext?.analysis?.structure?.sweepDetected) {
      mismatches.push("结构上没有明确扫流动性证据，模型匹配度偏低。");
    }
  }

  if (strategyModel === "趋势延续回踩") {
    modelRules.push("只在趋势方向上的 BOS 后等待回踩 OB/FVG 再入场。");
    if (category === "fast_adverse") {
      mismatches.push("回踩尚未完成或入场过浅，违背趋势延续节奏。");
    }
    if (category === "stop_model" || category === "stop_hit") {
      mismatches.push("止损可能仍锚在过远结构位，未按 1m 执行止损。");
    }
  }

  if (strategyModel === "区间边界失效") {
    modelRules.push("区间边界需出现假突破/失效证据后再反向，目标优先取近端流动性。");
    if (category === "target_unreachable") {
      mismatches.push("目标设置超出 15m 可达区间，与区间模型不匹配。");
    }
    if (market.falseBreakout?.risk === "low" && category !== "stop_hit") {
      mismatches.push("假突破证据不足时强行按区间失效模型交易。");
    }
  }

  if (Number(plan.targetDistanceAtr || 0) > 7.5) {
    mismatches.push(`目标距离 ${round(plan.targetDistanceAtr)} ATR 偏远，超出模型执行窗口。`);
  }
  if (candle.adverseFast) {
    mismatches.push("开仓后 5 根 K 内快速逆向，入场触发与模型节奏不一致。");
  }
  if (Number(failure.strategySnapshot?.score || failure.openContext?.score || 0) < 72) {
    mismatches.push("开仓评分低于模型可接受区间（<72）。");
  }

  const diagnosis = mismatches.length
    ? `与模型预期的偏差：${mismatches.join(" ")}`
    : "执行基本符合模型框架，但结果仍亏损，需针对失败环节修正。";

  const verdict = mismatches.length
    ? `结论：本次交易未充分满足「${strategyModel}」的入场条件，后续将修正对应环节而非一律加门槛。`
    : `结论：模型方向判断可能正确，但执行/风控参数需针对「${categoryLabel(category)}」做定向优化。`;

  return {
    model: strategyModel,
    category,
    modelRules,
    mismatches,
    diagnosis,
    verdict,
    actions: buildModelActions({ strategyModel, category, market, candle, plan })
  };
}

function buildModelActions({ strategyModel, category, market, candle, plan }) {
  const actions = [];
  if (strategyModel === "扫流动性后反转") {
    if (["false_breakout", "fast_adverse"].includes(category)) {
      actions.push("扫单后增加二次确认，禁止第一次刺破直接反手。");
    }
    if (category === "low_volume") {
      actions.push("扫单反转必须配合 Gate 量比过滤，不在缩量环境强行开仓。");
    }
  }
  if (strategyModel === "趋势延续回踩") {
    if (category === "fast_adverse") {
      actions.push("要求更深回踩到 OB/FVG 内部，修正入场时机而非单纯提高分数。");
    }
    if (["stop_model", "stop_hit"].includes(category)) {
      actions.push("统一使用 1m 执行止损，修正止损锚点而非减少开仓频率。");
    }
  }
  if (strategyModel === "区间边界失效") {
    if (category === "target_unreachable" || category === "time_expired") {
      actions.push("缩短 targetR，使目标贴合 1m 可达窗口。");
    }
    if (market.falseBreakout?.risk === "low") {
      actions.push("假突破证据不足时不触发区间失效反向单。");
    }
  }
  if (Number(plan?.targetDistanceAtr || 0) > 7.5) {
    actions.push("目标距离 >7.5 ATR 时优先缩短目标，而不是继续等待远目标。");
  }
  if (candle.adverseFast) {
    actions.push("快速逆向样本：修正入场确认节奏，而非全局抬高分数门槛。");
  }
  return actions.length ? actions : [`继续按「${strategyModel}」规则累积样本，观察重复失败模式后再定向调整。`];
}

function buildOptimizationPatch({ failure, strategyModel, category, alignment, currentSettings, autoTrader }) {
  const plan = failure.strategySnapshot || failure.openContext?.plan || {};
  const candle = failure.candleReview || {};
  const market = failure.marketSnapshot || {};
  const score = Number(failure.strategySnapshot?.score || failure.openContext?.score || 0);
  const symbol = failure.symbol;
  const adjustments = [];
  const strategySettings = {};
  const autoTraderPatch = { symbol };

  const add = (text) => adjustments.push(text);
  const bumpTargetR = (delta, reason) => {
    const currentR = sanitizeTargetR(currentSettings.targetR);
    const nextR = Math.max(roundSetting(currentR + delta), 1);
    if (nextR !== currentR) {
      strategySettings.targetR = nextR;
      add(`目标盈亏比 ${currentR} → ${nextR}（${reason}）`);
    }
  };
  const bumpSensitivity = (delta, reason) => {
    const current = sanitizeSensitivity(currentSettings.sensitivity);
    const next = clamp(current + delta, 1, 5);
    if (next !== current) {
      strategySettings.sensitivity = next;
      add(`结构敏感度 ${current} → ${next}（${reason}）`);
    }
  };

  switch (category) {
    case "weak_signal":
      if (score < 72) {
        autoTraderPatch.minScoreDelta = 1;
        add("信号偏弱：最低开仓分数 +1（只过滤低质量结构）");
      }
      bumpSensitivity(-1, "减少噪音结构误判");
      break;

    case "false_breakout":
      autoTraderPatch.confirmationScansDelta = 1;
      autoTraderPatch.modelOffset = { confirmationOffset: 1 };
      add("假突破：增加 1 次模型确认，等待二次确认后再入场");
      break;

    case "fast_adverse":
      autoTraderPatch.confirmationScansDelta = 1;
      autoTraderPatch.maxEntryDistancePctDelta = -0.02;
      autoTraderPatch.modelOffset = { confirmationOffset: 1, maxEntryDistanceOffset: -0.02 };
      add("入场过早：确认 +1，入场距离 -0.02%（修正触发时机，不抬高全局分数）");
      break;

    case "stop_model":
      autoTraderPatch.maxEntryDistancePctDelta = -0.02;
      bumpSensitivity(-1, "让止损锚点更贴近 1m 执行结构");
      add("止损模型问题：修正 1m 执行止损与结构敏感度");
      break;

    case "target_unreachable":
    case "time_expired":
      bumpTargetR(-0.2, "缩短远目标，提高 1m 快进快出达成率");
      add("目标/持仓窗口问题：优先缩短 targetR，而不是减少开仓机会");
      break;

    case "low_volume":
      autoTraderPatch.symbolPatch = { cooldownMinutes: 5 };
      autoTraderPatch.modelOffset = { minScoreOffset: 0, confirmationOffset: 0 };
      add("量能不足：该品种短时冷却 5 分钟，依赖 Gate 量比过滤而非抬高分数");
      break;

    case "crowded_side":
      autoTraderPatch.confirmationScansDelta = 1;
      autoTraderPatch.modelOffset = { confirmationOffset: 1 };
      add("方向拥挤：增加 Gate 方向冲突后的确认，不盲目抬高分数");
      break;

    case "stop_hit":
      if (candle.adverseFast) {
        autoTraderPatch.confirmationScansDelta = 1;
        autoTraderPatch.maxEntryDistancePctDelta = -0.02;
        add("止损且快速逆向：修正入场确认与回踩深度");
      } else if (score >= 72) {
        autoTraderPatch.modelOffset = { confirmationOffset: 1 };
        add("止损但分数不低：结构失效，增加模型确认而非抬高分数");
      } else {
        autoTraderPatch.minScoreDelta = 1;
        add("止损且分数偏低：最低分数 +1");
      }
      autoTraderPatch.symbolPatch = { cooldownMinutes: 5 };
      add("触发止损：品种短时冷却 5 分钟，避免同一错误环境连续开仓");
      break;

    case "manual_adverse":
      autoTraderPatch.confirmationScansDelta = 1;
      add("逆向手动平仓：增加确认次数，减少过早干预前的冲动入场");
      break;

    default:
      if (Number(plan.targetDistanceAtr || 0) > 7.5) {
        bumpTargetR(-0.2, "目标偏远，优先修正盈亏比");
      }
      break;
  }

  applyModelSpecificPatch({
    strategyModel,
    category,
    strategySettings,
    autoTraderPatch,
    adjustments,
    currentSettings,
    alignment,
    candle,
    market,
    score
  });

  const hasAutoPatch = Object.keys(autoTraderPatch).some((key) => key !== "symbol" && autoTraderPatch[key] !== undefined);
  return {
    strategySettings,
    autoTrader: hasAutoPatch ? autoTraderPatch : null,
    adjustments,
    optimizationMode: "targeted"
  };
}

function applyModelSpecificPatch({
  strategyModel,
  category,
  strategySettings,
  autoTraderPatch,
  adjustments,
  currentSettings,
  alignment,
  candle,
  market,
  score
}) {
  if (strategyModel === "扫流动性后反转") {
    if (["false_breakout", "fast_adverse"].includes(category) && !adjustments.some((item) => item.includes("确认"))) {
      autoTraderPatch.modelOffset = {
        ...autoTraderPatch.modelOffset,
        confirmationOffset: Math.max(Number(autoTraderPatch.modelOffset?.confirmationOffset || 0), 1)
      };
      adjustments.push("扫流动性模型：增加扫单后二次确认");
    }
    if (category === "stop_hit" && !candle.adverseFast && score >= 72) {
      adjustments.push("扫流动性模型：结构分不低但止损，保留分数门槛，只修正确认节奏");
    }
  }

  if (strategyModel === "趋势延续回踩") {
    if (["fast_adverse", "stop_model"].includes(category)) {
      autoTraderPatch.maxEntryDistancePctDelta = Math.min(Number(autoTraderPatch.maxEntryDistancePctDelta || 0), -0.02);
      if (!adjustments.some((item) => item.includes("回踩"))) {
        adjustments.push("趋势延续模型：修正回踩深度，而非减少开仓总数");
      }
    }
  }

  if (strategyModel === "区间边界失效" && ["target_unreachable", "time_expired"].includes(category)) {
    const currentR = sanitizeTargetR(currentSettings.targetR);
    const nextR = Math.max(roundSetting(currentR - 0.2), 1);
    if (nextR < currentR && !strategySettings.targetR) {
      strategySettings.targetR = nextR;
      adjustments.push(`区间失效模型：targetR ${currentR} → ${nextR}（缩短远目标）`);
    }
  }

  if (market.falseBreakout?.risk === "high" && category === "false_breakout" && !adjustments.some((item) => item.includes("假突破"))) {
    autoTraderPatch.confirmationScansDelta = Math.max(Number(autoTraderPatch.confirmationScansDelta || 0), 1);
    adjustments.push("假突破环境：增加确认，等待二次验证");
  }

  for (const action of alignment.actions || []) {
    if ((action.includes("targetR") || action.includes("缩短 targetR")) && !strategySettings.targetR) {
      const currentR = sanitizeTargetR(currentSettings.targetR);
      const nextR = Math.max(roundSetting(currentR - 0.2), 1);
      if (nextR < currentR) {
        strategySettings.targetR = nextR;
        adjustments.push(`模型对齐：targetR ${currentR} → ${nextR}`);
      }
    }
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function resolveStrategyModel(failure) {
  const raw = failure.strategyModel
    || failure.strategySnapshot?.model
    || failure.openContext?.strategySettings?.model
    || failure.modelAlignment?.model
    || failure.openContext?.plan?.setupType
    || UNIFIED_MODEL;
  if (raw === UNIFIED_MODEL || LEGACY_MODELS.includes(raw)) return UNIFIED_MODEL;
  return UNIFIED_MODEL;
}

function snapshotAutoParams(autoTrader) {
  return {
    minScore: autoTrader.minScore,
    minRr: autoTrader.minRr,
    sensitivity: autoTrader.sensitivity,
    strategyModel: autoTrader.strategyModel,
    confirmationScans: autoTrader.confirmationScans,
    maxEntryDistancePct: autoTrader.maxEntryDistancePct,
    modelParams: Object.fromEntries(autoTrader.modelParams || new Map()),
    symbolParams: Object.fromEntries(autoTrader.symbolParams || new Map())
  };
}

function categoryLabel(category) {
  const labels = {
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
  return labels[category] || category || "亏损";
}

function unique(items) {
  return [...new Set((items || []).filter(Boolean))];
}

function round(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function roundSetting(value) {
  return Math.round(Number(value) * 10) / 10;
}

export { UNIFIED_MODEL, LEGACY_MODELS, categoryLabel, resolveStrategyModel };
