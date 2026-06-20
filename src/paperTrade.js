import fs from "node:fs";
import path from "node:path";

export class PaperTradeEngine {
  constructor({
    startingBalance = 10_000,
    defaultLeverage = 20,
    defaultMaxHoldBars = 25,
    onTradeOpened,
    onTradeClosed,
    filePath = path.join(process.cwd(), "data", "paper-trades.json")
  } = {}) {
    this.startingBalance = startingBalance;
    this.balance = startingBalance;
    this.equity = startingBalance;
    this.defaultLeverage = defaultLeverage;
    this.defaultMaxHoldBars = defaultMaxHoldBars;
    this.filePath = filePath;
    this.openPositions = new Map();
    this.trades = [];
    this.lastPrices = new Map();
    this.onTradeOpened = onTradeOpened;
    this.onTradeClosed = onTradeClosed;
    this.persistTimer = null;
    this.load();
  }

  snapshot({ prices } = {}) {
    this.markToMarket();
    const openPositions = [...this.openPositions.values()];
    const closed = this.trades.filter((trade) => trade.status === "closed");
    const grossProfit = closed.filter((trade) => trade.pnl > 0).reduce((sum, trade) => sum + trade.pnl, 0);
    const grossLoss = Math.abs(closed.filter((trade) => trade.pnl < 0).reduce((sum, trade) => sum + trade.pnl, 0));
    const wins = closed.filter((trade) => trade.pnl > 0).length;
    const losses = closed.filter((trade) => trade.pnl < 0).length;
    const withCurrentPrice = (trade) => ({
      ...trade,
      currentPrice: marketPriceFor(trade, prices, this.lastPrices)
    });

    return {
      balance: round(this.balance),
      equity: round(this.equity),
      startingBalance: this.startingBalance,
      unrealizedPnl: round(openPositions.reduce((sum, position) => sum + Number(position.unrealizedPnl || 0), 0)),
      realizedPnl: round(this.balance - this.startingBalance),
      openPosition: openPositions[0] ? withCurrentPrice(openPositions[0]) : null,
      openPositions: openPositions.map(withCurrentPrice),
      stats: {
        total: closed.length,
        wins,
        losses,
        winRate: closed.length ? roundPct(wins / closed.length) : 0,
        profitFactor: grossLoss ? round(grossProfit / grossLoss) : grossProfit > 0 ? Infinity : 0,
        averageR: closed.length ? round(closed.reduce((sum, trade) => sum + trade.rMultiple, 0) / closed.length) : 0
      },
      trades: this.trades.slice(-24).reverse().map(withCurrentPrice)
    };
  }

  updatePrice(symbol, price, eventTime = Date.now()) {
    if (!symbol || !Number.isFinite(Number(price))) return null;
    this.lastPrices.set(symbol, { price: Number(price), eventTime });
    this.markToMarket();
    const closed = this.checkExit(symbol, Number(price), eventTime);
    if (!closed) this.schedulePersist();
    return closed;
  }

  openFromPlan({
    symbol,
    plan,
    quantity,
    note,
    requiredTimeframe = "1m",
    minRr = 2,
    minScore = 68,
    score,
    timeframe,
    leverage = this.defaultLeverage,
    maxHoldBars = this.defaultMaxHoldBars,
    rules,
    openContext,
    fillPrice
  }) {
    if (this.openPositions.has(symbol)) {
      throw httpError(409, `${symbol} 已有模拟持仓，先平仓再开新仓。`);
    }
    if (!plan?.entry || !plan?.stop || !plan?.target) {
      throw httpError(400, "缺少入场、止损或目标价。");
    }
    if (String(timeframe || "").toLowerCase() !== String(requiredTimeframe).toLowerCase()) {
      throw httpError(400, `开仓只允许使用 ${requiredTimeframe} 周期信号。`);
    }
    if (Number(plan.rr || 0) < Number(minRr)) {
      throw httpError(400, `盈亏比不足 1:${minRr}，当前为 1:${plan.rr || 0}。`);
    }
    if (Number(score || 0) < Number(minScore)) {
      throw httpError(400, `信号分数不足 ${minScore}，当前为 ${score || 0}。`);
    }
    if (plan.targetTimeOk === false) {
      throw httpError(400, plan.targetTimeNote || "目标位短线可达性不足，暂不开仓。");
    }
    if (plan.modelReady === false) {
      throw httpError(400, plan.modelNote || "当前策略模型入场条件未满足，暂不开仓。");
    }
    if (!plan.side) {
      throw httpError(400, "当前策略模型未形成明确方向。");
    }

    const side = plan.side === "SHORT" ? "SHORT" : "LONG";
    const contractRules = normalizeRules(symbol, rules);
    const tradeLeverage = sanitizeLeverage(leverage, this.defaultLeverage);
    const execution = resolveExecutionPrices({ plan, side, fillPrice, contractRules });
    const entry = execution.entry;
    const stop = execution.stop;
    const target = execution.target;
    const planEntry = execution.planEntry;
    const stopDistance = Math.abs(entry - stop);
    const minHealthyStopDistance = Math.max(entry * 0.0025, contractRules.tickSize * 8);
    const maxHealthyStopDistance = entry * 0.025;
    const maxRisk = this.equity * (Number(plan.maxRiskPct || 0.75) / 100);
    const rawQuantity = quantity ? Number(quantity) : maxRisk / Math.max(stopDistance, Number.EPSILON);
    const computedQuantity = normalizeQuantity(rawQuantity, contractRules, entry);
    const notional = computedQuantity * entry;
    const margin = notional / tradeLeverage;

    if (!Number.isFinite(computedQuantity) || computedQuantity <= 0) {
      throw httpError(400, "模拟仓位数量无效。");
    }
    if (stopDistance < minHealthyStopDistance) {
      throw httpError(400, `止损距离过近。20x 合约下至少需要 ${roundMarketPrice(minHealthyStopDistance)} 的健康缓冲。`);
    }
    if (stopDistance > maxHealthyStopDistance) {
      throw httpError(400, `止损距离过远。20x 合约下当前结构风险超过健康区间，不开仓。`);
    }
    if (notional < contractRules.minNotional) {
      throw httpError(400, `名义价值不足交易所最小要求 ${contractRules.minNotional} USDT。`);
    }
    if (margin > this.equity) {
      throw httpError(400, `20x 保证金 ${round(margin)} USDT 超过当前模拟权益 ${round(this.equity)} USDT。`);
    }

    const position = {
      id: cryptoRandomId(),
      symbol,
      side,
      entry,
      planEntry,
      executionMode: execution.mode,
      stop,
      target,
      quantity: roundQty(computedQuantity),
      openedAt: Date.now(),
      note: note || "价格行为计划入场",
      leverage: tradeLeverage,
      notional: round(notional),
      margin: round(margin),
      maxRisk: round(maxRisk),
      stopDistance: round(stopDistance),
      minHealthyStopDistance: roundMarketPrice(minHealthyStopDistance),
      maxHealthyStopDistance: roundMarketPrice(maxHealthyStopDistance),
      plannedR: round(Math.abs(target - entry) / Math.max(Math.abs(entry - stop), Number.EPSILON)),
      stopModel: plan.stopModel || "结构外侧健康止损",
      maxHoldBars: sanitizeMaxHoldBars(maxHoldBars, this.defaultMaxHoldBars),
      maxHoldMs: sanitizeMaxHoldBars(maxHoldBars, this.defaultMaxHoldBars) * 60_000,
      exchangeRules: summarizeRules(contractRules),
      openContext: normalizeOpenContext(openContext, { score, timeframe, plan }),
      unrealizedPnl: 0,
      rMultiple: 0
    };

    this.openPositions.set(symbol, position);
    this.trades.push({ ...position, status: "open" });
    this.markToMarket();
    this.onTradeOpened?.(position);
    this.persist();
    return this.snapshot();
  }

  close(reason = "manual", price, symbol) {
    const position = this.findOpenPosition(symbol);
    if (!position) {
      throw httpError(404, "当前没有模拟持仓。");
    }
    const market = price || this.lastPrices.get(position.symbol)?.price || position.entry;
    return this.closeAt(position, Number(market), reason, Date.now());
  }

  checkExit(symbol, price, eventTime) {
    const position = this.openPositions.get(symbol);
    if (!position || position.symbol !== symbol) return null;

    const hitStop = position.side === "LONG" ? price <= position.stop : price >= position.stop;
    const hitTarget = position.side === "LONG" ? price >= position.target : price <= position.target;
    const maxHoldMs = Number(position.maxHoldMs || this.defaultMaxHoldBars * 60_000);
    const expired = Number(eventTime || Date.now()) - Number(position.openedAt || 0) >= maxHoldMs;
    if (hitStop) return this.closeAt(position, position.stop, "stop", eventTime);
    if (hitTarget) return this.closeAt(position, position.target, "target", eventTime);
    if (expired) return this.closeAt(position, price, "time_expired", eventTime);
    return null;
  }

  closeAt(position, exitPrice, reason, closedAt) {
    const pnl = calcPnl(position, exitPrice);
    const rMultiple = pnl / Math.max(position.maxRisk, Number.EPSILON);
    this.balance += pnl;
    this.openPositions.delete(position.symbol);

    const closed = {
      ...position,
      exit: round(exitPrice),
      closedAt,
      pnl: round(pnl),
      rMultiple: round(rMultiple),
      status: "closed",
      reason,
      failureReason: pnl < 0 ? failureReason({ position, exitPrice, reason }) : ""
    };

    const index = this.trades.findIndex((trade) => trade.id === position.id);
    if (index >= 0) this.trades[index] = closed;
    else this.trades.push(closed);
    this.onTradeClosed?.(closed);
    this.markToMarket();
    this.persist();
    return closed;
  }

  updateClosedTrade(id, patch = {}) {
    const index = this.trades.findIndex((trade) => trade.id === id && trade.status === "closed");
    if (index < 0) return null;
    this.trades[index] = { ...this.trades[index], ...patch };
    this.persist();
    return this.trades[index];
  }

  reset() {
    this.balance = this.startingBalance;
    this.equity = this.startingBalance;
    this.openPositions.clear();
    this.trades = [];
    this.persist();
    return this.snapshot();
  }

  markToMarket() {
    const openPositions = [...this.openPositions.values()];
    if (!openPositions.length) {
      this.equity = this.balance;
      return;
    }
    let totalUnrealized = 0;
    for (const position of openPositions) {
      const price = this.lastPrices.get(position.symbol)?.price || position.entry;
      const unrealizedPnl = calcPnl(position, price);
      position.unrealizedPnl = round(unrealizedPnl);
      position.rMultiple = round(unrealizedPnl / Math.max(position.maxRisk, Number.EPSILON));
      totalUnrealized += unrealizedPnl;

      const index = this.trades.findIndex((trade) => trade.id === position.id);
      if (index >= 0) {
        this.trades[index] = { ...this.trades[index], ...position };
      }
    }
    this.equity = this.balance + totalUnrealized;
  }

  findOpenPosition(symbolOrId) {
    if (!symbolOrId) return [...this.openPositions.values()][0] || null;
    const normalized = String(symbolOrId).toUpperCase();
    return this.openPositions.get(normalized)
      || [...this.openPositions.values()].find((position) => position.id === symbolOrId)
      || null;
  }

  exportState() {
    return {
      version: 1,
      startingBalance: this.startingBalance,
      balance: this.balance,
      equity: this.equity,
      defaultLeverage: this.defaultLeverage,
      openPositions: [...this.openPositions.values()],
      trades: this.trades,
      lastPrices: [...this.lastPrices.entries()],
      updatedAt: Date.now()
    };
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.startingBalance = positiveNumber(data.startingBalance, this.startingBalance);
      this.balance = positiveNumber(data.balance, this.balance);
      this.equity = positiveNumber(data.equity, this.equity);
      this.defaultLeverage = positiveNumber(data.defaultLeverage, this.defaultLeverage);
      this.openPositions = new Map((data.openPositions || []).map((position) => [position.symbol, position]));
      this.trades = Array.isArray(data.trades) ? data.trades : [];
      this.lastPrices = new Map(Array.isArray(data.lastPrices) ? data.lastPrices : []);
      this.markToMarket();
      this.persist();
    } catch {
      this.persist();
    }
  }

  persist() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.exportState(), null, 2));
  }

  schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist();
    }, 5000);
    this.persistTimer.unref?.();
  }
}

function normalizeOpenContext(context, fallback = {}) {
  const source = context && typeof context === "object" ? context : {};
  const candles = Array.isArray(source.candles) ? source.candles.slice(-80) : [];
  const referenceData = source.referenceData || source.marketContext?.referenceSnapshot || null;
  return {
    capturedAt: source.capturedAt || Date.now(),
    symbol: source.symbol || fallback.symbol || "",
    timeframe: source.timeframe || fallback.timeframe || "1m",
    maxHoldBars: source.maxHoldBars || fallback.maxHoldBars || 60,
    score: Number(source.score ?? fallback.score ?? 0),
    plan: source.plan || fallback.plan || {},
    analysis: source.analysis || null,
    marketContext: source.marketContext || null,
    referenceData,
    strategySettings: source.strategySettings || null,
    candles: candles.map((candle) => ({
      openTime: candle.openTime,
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume || 0)
    })).filter((candle) => [candle.open, candle.high, candle.low, candle.close].every(Number.isFinite))
  };
}

function calcPnl(position, price) {
  const direction = position.side === "LONG" ? 1 : -1;
  return (Number(price) - position.entry) * direction * position.quantity;
}

function marketPriceFor(trade, prices, lastPrices) {
  const external = prices instanceof Map
    ? prices.get(trade.symbol)
    : prices?.[trade.symbol];
  const live = lastPrices.get(trade.symbol)?.price;
  const fallback = trade.status === "closed" ? trade.exit : trade.entry;
  const price = [external, live, fallback].find((value) => Number.isFinite(Number(value)) && Number(value) > 0);
  return roundMarketPrice(price);
}

function normalizeRules(symbol, rules = {}) {
  return {
    symbol,
    tickSize: positiveNumber(rules.tickSize, 0.01),
    stepSize: positiveNumber(rules.stepSize, 0.001),
    minQty: positiveNumber(rules.minQty, 0.001),
    maxQty: positiveNumber(rules.maxQty, Infinity),
    minNotional: positiveNumber(rules.minNotional, 5),
    source: rules.source || "local-contract-rules"
  };
}

function roundPrice(price, rules) {
  const tick = positiveNumber(rules.tickSize, 0.01);
  const value = Number(price);
  if (!Number.isFinite(value) || value <= 0) {
    throw httpError(400, "价格不符合交易所规则。");
  }
  return roundByStep(Math.round(value / tick) * tick, tick);
}

function normalizeQuantity(quantity, rules, entry) {
  const step = positiveNumber(rules.stepSize, 0.001);
  const minQty = positiveNumber(rules.minQty, step);
  const maxQty = positiveNumber(rules.maxQty, Infinity);
  const minByNotional = positiveNumber(rules.minNotional, 5) / Math.max(Number(entry), Number.EPSILON);
  const target = Math.max(Number(quantity), minQty, minByNotional);
  const stepped = Math.ceil(target / step) * step;
  const capped = Math.min(stepped, maxQty);
  return roundByStep(capped, step);
}

function sanitizeMaxHoldBars(value, fallback = 25) {
  const number = Math.trunc(Number(value) || fallback);
  return Math.min(Math.max(number, 5), 30);
}

function sanitizeLeverage(leverage, fallback) {
  const value = Math.trunc(Number(leverage) || fallback);
  return Math.min(Math.max(value, 1), 125);
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function roundByStep(value, step) {
  const decimals = decimalPlaces(step);
  return Number(Number(value).toFixed(decimals));
}

function decimalPlaces(value) {
  const text = String(value);
  if (text.includes("e-")) return Number(text.split("e-")[1]);
  return text.includes(".") ? text.split(".")[1].replace(/0+$/, "").length : 0;
}

function summarizeRules(rules) {
  return {
    tickSize: rules.tickSize,
    stepSize: rules.stepSize,
    minQty: rules.minQty,
    minNotional: rules.minNotional,
    source: rules.source
  };
}

function failureReason({ position, exitPrice, reason }) {
  if (reason === "time_expired") {
    return `持仓超过 ${position.maxHoldBars || 25} 根 1m K 线仍未达目标，按剥头皮时间规则平仓。`;
  }
  if (reason === "stop") {
    return "价格触发止损，原计划结构失效。优先复查是否追单、止损是否放在真实流动性外侧，以及入场是否等待回踩确认。";
  }
  const adverseMove = position.side === "LONG" ? exitPrice < position.entry : exitPrice > position.entry;
  if (adverseMove) {
    return "手动平仓时价格已逆向运行，可能入场位置过早或趋势确认不足。";
  }
  return "亏损平仓，建议复盘结构、入场触发与仓位风险是否一致。";
}

function cryptoRandomId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-5);
}

function round(value) {
  return Math.round(Number(value) * 100) / 100;
}

function roundMarketPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n >= 1000) return Math.round(n * 100) / 100;
  if (n >= 10) return Math.round(n * 1000) / 1000;
  return Math.round(n * 10000) / 10000;
}

function roundPct(value) {
  return Math.round(Number(value) * 10_000) / 100;
}

function roundQty(value) {
  return Math.round(Number(value) * 100_000) / 100_000;
}

function resolveExecutionPrices({ plan, side, fillPrice, contractRules }) {
  const planEntry = roundPrice(plan.entry, contractRules);
  const planStop = roundPrice(plan.stop, contractRules);
  const planTarget = roundPrice(plan.target, contractRules);
  const market = Number(fillPrice);

  if (!Number.isFinite(market) || market <= 0) {
    return {
      entry: planEntry,
      stop: planStop,
      target: planTarget,
      planEntry,
      mode: "plan"
    };
  }

  const entry = roundPrice(market, contractRules);
  const risk = Math.abs(planEntry - planStop);
  const reward = Math.abs(planEntry - planTarget);
  const stop = side === "SHORT"
    ? roundPrice(entry + risk, contractRules)
    : roundPrice(entry - risk, contractRules);
  const target = side === "SHORT"
    ? roundPrice(entry - reward, contractRules)
    : roundPrice(entry + reward, contractRules);

  return {
    entry,
    stop,
    target,
    planEntry,
    mode: "market"
  };
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
