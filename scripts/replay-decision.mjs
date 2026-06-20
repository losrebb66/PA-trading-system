import { analyzePriceAction } from "../src/analysis.js";
import { buildMarketContext, inferFlowBias } from "../src/marketContext.js";
import { GateClient } from "../src/gate.js";
import { readFileSync } from "node:fs";

const symbol = process.argv[2] || "ETHUSDT";
const atMs = Number(process.argv[3] || Date.parse("2026-06-20T10:49:00+08:00"));
const settings = JSON.parse(readFileSync(new URL("../data/strategy-settings.json", import.meta.url), "utf8"));
const gate = new GateClient();

const fromMs = atMs - 500 * 60_000;
const toMs = atMs + 60_000;
const klines = await gate.klinesRange(symbol, "1m", fromMs, toMs);
const snapshot = klines.filter((c) => c.openTime <= atMs);
const trimmed = snapshot.slice(-500);
const last = trimmed.at(-1);
const ticker = await gate.ticker(symbol).catch(() => null);

const context = await buildMarketContext({ symbol, gate, klines: trimmed, ticker });
const flowBias = inferFlowBias(context);
const analysis = analyzePriceAction(trimmed, {
  sensitivity: settings.sensitivity,
  targetR: settings.targetR,
  flowBias
});
const plan = analysis.plan || {};
const rawScore = Number(analysis.score || 0);
const score = Math.max(0, Math.min(99, Math.round(rawScore + Number(context.scoreAdjustment || 0))));
const minScore = 70;
const effectiveMinScore = plan.microScalp ? Math.max(minScore - 6, 62) : minScore;
const minRr = Number(plan.minRr ?? settings.targetR);
const maxEntryDistancePct = 0.22;
const lastClose = Number(last?.close);

function evaluateTrigger() {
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
  const reasons = [];
  if (plan.modelReady === false) reasons.push(plan.modelNote || "综合信号未就绪");
  const directionalBreak = side === "LONG" ? structure.bosBull : structure.bosBear;
  if (!isMicroScalp && !flowAssisted && !structure.sweepDetected && !directionalBreak && (!hasZone || !zoneAligned)) {
    reasons.push("结构信号不足：需 BOS、扫流动性或 FVG/OB");
  }
  if (isMicroScalp || flowAssisted) {
    const atr = Number(structure.atr || 0);
    const tolerance = Math.max(atr * 0.12, lastClose * 0.0008);
    const structureAligned = side === "SHORT"
      ? lastClose <= Number(structure.recentHigh || plan.entry) + tolerance
      : lastClose >= Number(structure.recentLow || plan.entry) - tolerance;
    if (!hasZone && !zoneAligned && !structureAligned) reasons.push("微观结构：价格未贴近近期高/低点");
  }
  if (!nearEntry) reasons.push(`价格距入场 ${entryDistancePct.toFixed(2)}% > ${maxEntryDistancePct}%`);
  return { ok: !reasons.length, reasons, entryDistancePct, side, hasZone, zoneAligned, isMicroScalp };
}

function evaluateContextDirection() {
  const blocks = [];
  const microScalp = Boolean(plan.microScalp);
  const sellFlowConfirm = Number(context.volume?.tradeImbalance) < -0.32
    || context.orderFlow?.flowDirection === "sell"
    || Number(context.orderFlow?.imbalance) < -0.18
    || inferFlowBias(context) === "bearish";
  if (context.falseBreakout?.risk === "high") blocks.push("假突破风险高");
  if (context.volume?.volumeRatio < 0.48) blocks.push(`量比 ${context.volume?.volumeRatio} < 0.48`);
  if (Number(context.orderFlow?.spreadPct) > 0.05) blocks.push(`价差 ${context.orderFlow?.spreadPct}% 过大`);
  if (plan.side === "SHORT") {
    if (context.funding?.bias === "crowded_short" && !(microScalp && sellFlowConfirm)) blocks.push("资金费率空头拥挤");
    if (context.positioning?.bias === "crowded_short" && !(microScalp && sellFlowConfirm)) blocks.push("主动多空比偏空(拥挤)");
    if (microScalp && !sellFlowConfirm) blocks.push("微观做空：盘口卖压/主动卖单未确认");
    if (context.liquidation?.bias === "short_flush") blocks.push("近期空头清算偏多");
    if (context.orderFlow?.imbalance > 0.24 && context.orderFlow?.flowDirection === "buy") blocks.push("盘口买盘+主动买单偏强");
    if (Number(context.orderFlow?.topImbalance) > 0.35) blocks.push(`最优档买盘厚 topImbalance=${context.orderFlow?.topImbalance}`);
  }
  return blocks;
}

const trigger = evaluateTrigger();
const blocks = evaluateContextDirection();
const setupAllowed = plan.modelReady !== false
  && Boolean(plan.side)
  && Number(plan.rr || 0) >= minRr
  && score >= effectiveMinScore
  && plan.stopHealthOk !== false
  && plan.targetTimeOk !== false
  && Boolean(plan.entry && plan.stop && plan.target);

console.log(JSON.stringify({
  time: new Date(atMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }),
  symbol,
  model: analysis.model,
  lastClose,
  side: plan.side,
  rawScore,
  score,
  scoreAdjustment: context.scoreAdjustment,
  minScore,
  effectiveMinScore,
  microScalp: plan.microScalp,
  flowAssisted: plan.flowAssisted,
  flowBias,
  rr: plan.rr,
  minRr,
  modelReady: plan.modelReady,
  modelNote: plan.modelNote,
  targetTimeOk: plan.targetTimeOk,
  targetTimeNote: plan.targetTimeNote,
  stopHealthOk: plan.stopHealthOk,
  entry: plan.entry,
  stop: plan.stop,
  target: plan.target,
  setupAllowed,
  triggerOk: trigger.ok,
  triggerReasons: trigger.reasons,
  entryDistancePct: trigger.entryDistancePct,
  contextBlocks: blocks,
  contextFilters: context.filters,
  orderFlow: {
    spreadPct: context.orderFlow?.spreadPct,
    imbalance: context.orderFlow?.imbalance,
    topImbalance: context.orderFlow?.topImbalance,
    flowDirection: context.orderFlow?.flowDirection,
    bidNotional: context.orderFlow?.bidNotional,
    askNotional: context.orderFlow?.askNotional
  },
  volume: context.volume,
  positioning: context.positioning,
  structure: {
    bosBull: analysis.structure?.bosBull,
    bosBear: analysis.structure?.bosBear,
    bias: analysis.bias
  },
  wouldAllow: setupAllowed && trigger.ok && !blocks.length
}, null, 2));
