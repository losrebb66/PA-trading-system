const CONTEXT_CACHE_MS = 12_000;
const cache = new Map();

export function inferFlowBias(context) {
  if (!context) return null;
  const tradeImbalance = Number(context.volume?.tradeImbalance);
  const imbalance = Number(context.orderFlow?.imbalance);
  const topImbalance = Number(context.orderFlow?.topImbalance);
  const flowDirection = context.orderFlow?.flowDirection;
  const bidNotional = Number(context.orderFlow?.bidNotional);
  const askNotional = Number(context.orderFlow?.askNotional);
  const bookSellHeavy = imbalance < -0.22
    || topImbalance < -0.28
    || (askNotional > bidNotional * 1.35 && imbalance < -0.12);
  const bookBuyHeavy = imbalance > 0.22
    || topImbalance > 0.28
    || (bidNotional > askNotional * 1.35 && imbalance > 0.12);
  const sell = tradeImbalance < -0.28
    || (flowDirection === "sell" && imbalance < -0.12)
    || (flowDirection === "sell" && tradeImbalance < -0.18)
    || bookSellHeavy;
  const buy = tradeImbalance > 0.28
    || (flowDirection === "buy" && imbalance > 0.12)
    || (flowDirection === "buy" && tradeImbalance > 0.18)
    || bookBuyHeavy;
  if (sell && !buy) return "bearish";
  if (buy && !sell) return "bullish";
  return null;
}

export async function buildMarketContext({ symbol, gate, klines = [], ticker, limit = 80 }) {
  const normalized = normalizeSymbol(symbol);
  const cached = cache.get(normalized);
  if (cached && Date.now() - cached.updatedAt < CONTEXT_CACHE_MS) return cached.context;

  const [bookResult, tradesResult, fundingResult, statsResult, liqResult] = await Promise.allSettled([
    gate.orderBook(normalized, 20),
    gate.recentTrades(normalized, limit),
    gate.fundingRate(normalized, 8),
    gate.contractStats?.(normalized, 2),
    gate.liquidationOrders?.(normalized, 30)
  ]);

  const orderBook = settledValue(bookResult);
  const trades = settledValue(tradesResult) || [];
  const fundingRates = settledValue(fundingResult) || [];
  const contractStats = settledValue(statsResult);
  const liquidations = settledValue(liqResult) || [];
  const context = summarizeMarketContext({
    symbol: normalized,
    klines,
    ticker,
    orderBook,
    trades,
    fundingRates,
    contractStats,
    liquidations
  });
  context.referenceSnapshot = buildReferenceSnapshot({
    symbol: normalized,
    ticker,
    orderBook,
    trades,
    fundingRates,
    contractStats,
    liquidations,
    marketContext: context
  });
  cache.set(normalized, { updatedAt: Date.now(), context });
  return context;
}

export function buildReferenceSnapshot({
  symbol,
  ticker,
  orderBook,
  trades = [],
  fundingRates = [],
  contractStats,
  liquidations = [],
  marketContext
}) {
  const bids = orderBook?.bids || [];
  const asks = orderBook?.asks || [];
  const buyTrades = trades.filter((trade) => trade.side === "buy");
  const sellTrades = trades.filter((trade) => trade.side === "sell");

  return {
    capturedAt: Date.now(),
    symbol: normalizeSymbol(symbol),
    marketContext: marketContext ? cloneMarketContextForSnapshot(marketContext) : null,
    ticker: ticker ? {
      price: round(Number(ticker.price)),
      markPrice: round(Number(ticker.markPrice)),
      bestBid: round(Number(ticker.bestBid)),
      bestAsk: round(Number(ticker.bestAsk)),
      bestBidSize: round(Number(ticker.bestBidSize)),
      bestAskSize: round(Number(ticker.bestAskSize)),
      fundingRate: round(Number(ticker.fundingRate), 6),
      volume24h: round(Number(ticker.volume)),
      volumeQuote24h: round(Number(ticker.volumeQuote24h)),
      changePct: round(Number(ticker.changePct)),
      openInterestSize: round(Number(ticker.openInterestSize))
    } : null,
    orderBook: orderBook ? {
      current: Number(orderBook.current),
      update: Number(orderBook.update),
      bids: bids.slice(0, 10).map((row) => ({ price: round(row.price), size: round(row.size), notional: round(row.notional) })),
      asks: asks.slice(0, 10).map((row) => ({ price: round(row.price), size: round(row.size), notional: round(row.notional) })),
      bidNotionalTop10: round(bids.slice(0, 10).reduce((sum, row) => sum + row.notional, 0)),
      askNotionalTop10: round(asks.slice(0, 10).reduce((sum, row) => sum + row.notional, 0))
    } : null,
    trades: {
      count: trades.length,
      buyCount: buyTrades.length,
      sellCount: sellTrades.length,
      buyNotional: round(buyTrades.reduce((sum, trade) => sum + trade.notional, 0)),
      sellNotional: round(sellTrades.reduce((sum, trade) => sum + trade.notional, 0)),
      sample: trades.slice(0, 15).map((trade) => ({
        side: trade.side,
        price: round(trade.price),
        size: round(trade.size),
        notional: round(trade.notional),
        createTime: trade.createTime
      }))
    },
    funding: fundingRates.slice(0, 8).map((item) => ({
      rate: round(item.rate, 6),
      time: item.time
    })),
    contractStats: contractStats ? { ...contractStats } : null,
    liquidations: liquidations.slice(0, 15).map((item) => ({
      side: item.side,
      fillPrice: round(item.fillPrice),
      size: round(item.size),
      time: item.time
    })),
    source: marketContext?.source || {}
  };
}

export function summarizeMarketContext({
  symbol,
  klines = [],
  ticker,
  orderBook,
  trades = [],
  fundingRates = [],
  contractStats,
  liquidations = []
}) {
  const candles = normalizeCandles(klines);
  const volatility = volatilityModel(candles);
  const volume = volumeModel(candles, trades, ticker);
  const orderFlow = orderBookModel(orderBook, trades, ticker);
  const funding = fundingModel(ticker, fundingRates);
  const positioning = positioningModel(contractStats);
  const liquidation = liquidationModel(liquidations);
  const falseBreakout = falseBreakoutModel(candles, volume, orderFlow);

  return {
    symbol: normalizeSymbol(symbol),
    updatedAt: Date.now(),
    volatility,
    volume,
    orderFlow,
    funding,
    positioning,
    liquidation,
    falseBreakout,
    scoreAdjustment: round(
      volatility.scoreAdjustment
      + volume.scoreAdjustment
      + orderFlow.scoreAdjustment
      + funding.scoreAdjustment
      + positioning.scoreAdjustment
      + liquidation.scoreAdjustment
      + falseBreakout.scoreAdjustment
    ),
    filters: [
      volatility.filter,
      volume.filter,
      orderFlow.filter,
      funding.filter,
      positioning.filter,
      liquidation.filter,
      falseBreakout.filter
    ].filter(Boolean),
    source: {
      orderBook: orderBook?.source || "unavailable",
      trades: trades.length ? "gate-futures-trades" : "unavailable",
      funding: fundingRates.length || Number.isFinite(Number(ticker?.fundingRate)) ? "gate-futures-funding" : "unavailable",
      contractStats: contractStats?.source || "unavailable",
      liquidations: liquidations.length ? "gate-futures-liq-orders" : "unavailable"
    }
  };
}

function volatilityModel(candles) {
  const last = candles.at(-1);
  const atr = averageTrueRange(candles, 14);
  const price = Math.max(Math.abs(Number(last?.close || 0)), Number.EPSILON);
  const atrPct = atr / price * 100;
  const sample = candles.slice(-60);
  const ranges = sample.map((candle) => (candle.high - candle.low) / Math.max(Math.abs(candle.close), Number.EPSILON) * 100);
  const median = percentile(ranges, 0.5);
  const p80 = percentile(ranges, 0.8);

  let regime = "normal";
  let filter = null;
  let scoreAdjustment = 0;
  let maxEntryDistancePct = 0.18;
  if (atrPct > Math.max(0.65, p80 * 1.8)) {
    regime = "expansion";
    filter = "波动率扩张：只接受更近的回踩入场，并扩大结构确认要求。";
    scoreAdjustment = -4;
    maxEntryDistancePct = 0.12;
  } else if (atrPct < Math.max(0.06, median * 0.65)) {
    regime = "compression";
    filter = "波动率压缩：等待放量突破，避免窄幅区间内频繁开仓。";
    scoreAdjustment = -3;
    maxEntryDistancePct = 0.1;
  }

  return {
    regime,
    atr: round(atr),
    atrPct: round(atrPct),
    medianRangePct: round(median),
    scoreAdjustment,
    maxEntryDistancePct,
    filter
  };
}

function volumeModel(candles, trades, ticker) {
  const recent = candles.slice(-20);
  const last = candles.at(-1);
  const avgVolume = average(recent.slice(0, -1).map((candle) => candle.volume));
  const volumeRatio = avgVolume ? Number(last?.volume || 0) / avgVolume : 1;
  const buyNotional = trades.filter((trade) => trade.side === "buy").reduce((sum, trade) => sum + trade.notional, 0);
  const sellNotional = trades.filter((trade) => trade.side === "sell").reduce((sum, trade) => sum + trade.notional, 0);
  const tradeImbalance = signedRatio(buyNotional - sellNotional, buyNotional + sellNotional);
  const recent5mVolume = recent.slice(-5).reduce((sum, candle) => sum + Number(candle.volume || 0), 0);

  let filter = null;
  let scoreAdjustment = 0;
  if (volumeRatio < 0.72) {
    filter = "成交量不足：结构信号缺少量能确认。";
    scoreAdjustment = -6;
  } else if (volumeRatio > 1.25) {
    scoreAdjustment = 3;
  }

  return {
    volumeRatio: round(volumeRatio),
    tradeImbalance: round(tradeImbalance),
    buyNotional: round(buyNotional),
    sellNotional: round(sellNotional),
    recent5mVolume: round(recent5mVolume),
    volume24h: round(Number(ticker?.volume || 0)),
    volumeQuote24h: round(Number(ticker?.volumeQuote24h || 0)),
    scoreAdjustment,
    filter
  };
}

function orderBookModel(orderBook, trades, ticker) {
  const bids = orderBook?.bids || [];
  const asks = orderBook?.asks || [];
  const bidNotional = bids.slice(0, 12).reduce((sum, row) => sum + row.notional, 0);
  const askNotional = asks.slice(0, 12).reduce((sum, row) => sum + row.notional, 0);
  const imbalance = signedRatio(bidNotional - askNotional, bidNotional + askNotional);
  const bestBid = bids[0]?.price || ticker?.bestBid;
  const bestAsk = asks[0]?.price || ticker?.bestAsk;
  const bestBidSize = Number(bids[0]?.size || ticker?.bestBidSize || 0);
  const bestAskSize = Number(asks[0]?.size || ticker?.bestAskSize || 0);
  const topImbalance = signedRatio(bestBidSize - bestAskSize, bestBidSize + bestAskSize);
  const mid = Number.isFinite(bestBid) && Number.isFinite(bestAsk) ? (bestBid + bestAsk) / 2 : null;
  const spreadPct = mid ? (bestAsk - bestBid) / mid * 100 : null;
  const aggressiveBuyCount = trades.filter((trade) => trade.side === "buy").length;
  const aggressiveSellCount = trades.filter((trade) => trade.side === "sell").length;
  const flowDirection = aggressiveBuyCount > aggressiveSellCount * 1.25
    ? "buy"
    : aggressiveSellCount > aggressiveBuyCount * 1.25
      ? "sell"
      : "neutral";

  let filter = null;
  let scoreAdjustment = 0;
  if (Number(spreadPct) > 0.035) {
    filter = "盘口价差偏大：暂不追价，等待流动性恢复。";
    scoreAdjustment = -5;
  } else if (Math.abs(imbalance) > 0.18) {
    scoreAdjustment = 2;
  }

  return {
    bidNotional: round(bidNotional),
    askNotional: round(askNotional),
    imbalance: round(imbalance),
    topImbalance: round(topImbalance),
    bestBidSize: round(bestBidSize),
    bestAskSize: round(bestAskSize),
    spreadPct: round(spreadPct),
    flowDirection,
    scoreAdjustment,
    filter
  };
}

function positioningModel(contractStats) {
  if (!contractStats) {
    return {
      takerLongShortRatio: null,
      accountLongShortRatio: null,
      topTraderLongShortRatio: null,
      openInterest: null,
      bias: "neutral",
      scoreAdjustment: 0,
      filter: null
    };
  }

  const takerRatio = Number(contractStats.takerLongShortRatio);
  const topRatio = Number(contractStats.topTraderLongShortRatio);
  let bias = "neutral";
  let filter = null;
  let scoreAdjustment = 0;

  if (Number.isFinite(takerRatio)) {
    if (takerRatio > 1.18) bias = "crowded_long";
    if (takerRatio < 0.82) bias = "crowded_short";
  }

  return {
    takerLongShortRatio: round(takerRatio),
    accountLongShortRatio: round(contractStats.accountLongShortRatio),
    topTraderLongShortRatio: round(topRatio),
    openInterest: round(contractStats.openInterest),
    openInterestUsd: round(contractStats.openInterestUsd),
    longTakerSize: round(contractStats.longTakerSize),
    shortTakerSize: round(contractStats.shortTakerSize),
    bias,
    scoreAdjustment,
    filter
  };
}

function liquidationModel(liquidations) {
  const recent = liquidations.slice(0, 20);
  const longLiq = recent.filter((item) => item.side === "long_liq").length;
  const shortLiq = recent.filter((item) => item.side === "short_liq").length;
  const bias = longLiq > shortLiq * 1.4
    ? "long_flush"
    : shortLiq > longLiq * 1.4
      ? "short_flush"
      : "neutral";

  let filter = null;
  let scoreAdjustment = 0;
  if (longLiq + shortLiq >= 6 && bias === "long_flush") {
    filter = "近期多头清算偏多：追多需要更谨慎。";
    scoreAdjustment = -3;
  } else if (longLiq + shortLiq >= 6 && bias === "short_flush") {
    filter = "近期空头清算偏多：追空需要更谨慎。";
    scoreAdjustment = -3;
  }

  return {
    longLiqCount: longLiq,
    shortLiqCount: shortLiq,
    bias,
    scoreAdjustment,
    filter
  };
}

function fundingModel(ticker, fundingRates) {
  const latest = Number(ticker?.fundingRate);
  const latestFromHistory = Number(fundingRates[0]?.rate);
  const fundingRate = Number.isFinite(latest) ? latest : latestFromHistory;
  const averageRate = fundingRates.length ? average(fundingRates.map((item) => item.rate)) : fundingRate || 0;
  const absRate = Math.abs(Number(fundingRate || 0));

  let bias = "neutral";
  let filter = null;
  let scoreAdjustment = 0;
  if (absRate >= 0.0003) {
    bias = fundingRate > 0 ? "crowded_long" : "crowded_short";
    filter = fundingRate > 0
      ? "资金费率偏高：多头拥挤，做多需要额外确认。"
      : "资金费率偏低：空头拥挤，做空需要额外确认。";
    scoreAdjustment = -3;
  }

  return {
    rate: round(fundingRate, 6),
    averageRate: round(averageRate, 6),
    bias,
    scoreAdjustment,
    filter
  };
}

function falseBreakoutModel(candles, volume, orderFlow) {
  const last = candles.at(-1);
  const prior = candles.slice(-25, -1);
  const recentHigh = Math.max(...prior.map((candle) => candle.high));
  const recentLow = Math.min(...prior.map((candle) => candle.low));
  const upperWick = last ? last.high - Math.max(last.open, last.close) : 0;
  const lowerWick = last ? Math.min(last.open, last.close) - last.low : 0;
  const range = last ? Math.max(last.high - last.low, Number.EPSILON) : 1;
  const upperWickRatio = upperWick / range;
  const lowerWickRatio = lowerWick / range;
  const brokeHighAndRejected = last?.high > recentHigh && last?.close < recentHigh && upperWickRatio > 0.38;
  const brokeLowAndRejected = last?.low < recentLow && last?.close > recentLow && lowerWickRatio > 0.38;
  const lowVolumeBreak = Number(volume.volumeRatio) < 0.9;
  const flowAgainstBreak = brokeHighAndRejected && orderFlow.flowDirection === "sell"
    || brokeLowAndRejected && orderFlow.flowDirection === "buy";
  const risk = brokeHighAndRejected || brokeLowAndRejected
    ? lowVolumeBreak || flowAgainstBreak ? "high" : "medium"
    : "low";

  return {
    risk,
    brokeHighAndRejected: Boolean(brokeHighAndRejected),
    brokeLowAndRejected: Boolean(brokeLowAndRejected),
    upperWickRatio: round(upperWickRatio),
    lowerWickRatio: round(lowerWickRatio),
    scoreAdjustment: risk === "high" ? -8 : risk === "medium" ? -4 : 0,
    filter: risk === "high" ? "假突破风险高：突破后被快速收回，等待二次确认。" : null
  };
}

function normalizeCandles(klines) {
  return (Array.isArray(klines) ? klines : []).map((candle) => ({
    open: Number(candle.open),
    high: Number(candle.high),
    low: Number(candle.low),
    close: Number(candle.close),
    volume: Number(candle.volume || 0)
  })).filter((candle) => [candle.open, candle.high, candle.low, candle.close].every(Number.isFinite));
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
  return average(ranges);
}

function percentile(values, percentileValue) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * percentileValue)));
  return sorted[index];
}

function average(values) {
  const clean = values.filter(Number.isFinite);
  return clean.length ? clean.reduce((sum, value) => sum + value, 0) / clean.length : 0;
}

function signedRatio(diff, total) {
  return total ? diff / total : 0;
}

function settledValue(result) {
  return result.status === "fulfilled" ? result.value : null;
}

function normalizeSymbol(symbol) {
  return String(symbol || "BTCUSDT").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function cloneMarketContextForSnapshot(context) {
  if (!context || typeof context !== "object") return null;
  const { referenceSnapshot, ...rest } = context;
  return { ...rest };
}

function round(value, digits = 4) {
  if (!Number.isFinite(Number(value))) return 0;
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}
