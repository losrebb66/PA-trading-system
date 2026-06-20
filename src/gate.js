const REST_BASE = process.env.GATE_REST_BASE || "https://api.gateio.ws";
const WS_BASE = process.env.GATE_WS_BASE || "wss://fx-ws.gateio.ws/v4/ws/usdt";
const SETTLE = "usdt";
const TIMEOUT_MS = Number(process.env.GATE_TIMEOUT_MS || 2500);

const FALLBACK_RULES = {
  BTCUSDT: { tickSize: 0.1, stepSize: 0.0001, minQty: 0.0001, maxQty: 1200, minNotional: 5 },
  ETHUSDT: { tickSize: 0.01, stepSize: 0.01, minQty: 0.01, maxQty: 50_000, minNotional: 5 },
  SOLUSDT: { tickSize: 0.001, stepSize: 0.1, minQty: 0.1, maxQty: 1_000_000, minNotional: 5 },
  XRPUSDT: { tickSize: 0.0001, stepSize: 1, minQty: 1, maxQty: 10_000_000, minNotional: 5 }
};

export class GateClient {
  constructor({
    restBase = REST_BASE,
    wsBase = WS_BASE,
    settle = SETTLE
  } = {}) {
    this.restBase = restBase.replace(/\/$/, "");
    this.wsBase = wsBase;
    this.settle = settle;
  }

  async ticker(symbol = "BTCUSDT") {
    const data = await this.publicGet(`/api/v4/futures/${this.settle}/tickers`, {
      contract: normalizeGateSymbol(symbol)
    });
    const item = Array.isArray(data) ? data[0] : data;
    return {
      symbol: normalizeSymbol(symbol),
      contract: item?.contract || normalizeGateSymbol(symbol),
      price: Number(item?.last || item?.mark_price || item?.index_price),
      markPrice: Number(item?.mark_price),
      indexPrice: Number(item?.index_price),
      fundingRate: Number(item?.funding_rate ?? item?.funding_rate_indicative),
      indicativeFundingRate: Number(item?.funding_rate_indicative),
      bestBid: Number(item?.highest_bid),
      bestAsk: Number(item?.lowest_ask),
      bestBidSize: Number(item?.highest_size),
      bestAskSize: Number(item?.lowest_size),
      volumeQuote24h: Number(item?.volume_24h_quote || item?.volume_24h_settle),
      changePrice: Number(item?.change_price),
      openInterestSize: Number(item?.total_size),
      changePct: Number(item?.change_percentage),
      high: Number(item?.high_24h),
      low: Number(item?.low_24h),
      volume: Number(item?.volume_24h_base || item?.volume_24h),
      eventTime: Date.now(),
      source: "gate-futures-rest"
    };
  }

  async klines(symbol = "BTCUSDT", interval = "1m", limit = 160) {
    const rows = await this.publicGet(`/api/v4/futures/${this.settle}/candlesticks`, {
      contract: normalizeGateSymbol(symbol),
      interval: toGateInterval(interval),
      limit: String(limit)
    });
    return normalizeKlineRows(rows, interval);
  }

  async klinesRange(symbol = "BTCUSDT", interval = "1m", fromMs, toMs, limit = 500) {
    const fromSec = Math.floor(Number(fromMs) / 1000);
    const toSec = Math.ceil(Number(toMs) / 1000);
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec <= fromSec) {
      throw new Error("Invalid kline time range.");
    }
    const rows = await this.publicGet(`/api/v4/futures/${this.settle}/candlesticks`, {
      contract: normalizeGateSymbol(symbol),
      interval: toGateInterval(interval),
      from: String(fromSec),
      to: String(toSec)
    });
    return normalizeKlineRows(rows, interval);
  }

  async orderBook(symbol = "BTCUSDT", limit = 20) {
    const data = await this.publicGet(`/api/v4/futures/${this.settle}/order_book`, {
      contract: normalizeGateSymbol(symbol),
      limit: String(Math.min(Math.max(Number(limit) || 20, 1), 100))
    });
    return {
      symbol: normalizeSymbol(symbol),
      current: Number(data.current),
      update: Number(data.update),
      asks: normalizeBookSide(data.asks),
      bids: normalizeBookSide(data.bids),
      source: "gate-futures-order-book"
    };
  }

  async recentTrades(symbol = "BTCUSDT", limit = 80) {
    const rows = await this.publicGet(`/api/v4/futures/${this.settle}/trades`, {
      contract: normalizeGateSymbol(symbol),
      limit: String(Math.min(Math.max(Number(limit) || 80, 1), 1000))
    });
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      id: row.id,
      symbol: normalizeSymbol(row.contract || symbol),
      price: Number(row.price),
      size: Number(row.size),
      side: Number(row.size) >= 0 ? "buy" : "sell",
      notional: Math.abs(Number(row.size || 0) * Number(row.price || 0)),
      createTime: Number(row.create_time_ms || row.create_time) * 1000
    })).filter((trade) => Number.isFinite(trade.price) && Number.isFinite(trade.size));
  }

  async fundingRate(symbol = "BTCUSDT", limit = 8) {
    const rows = await this.publicGet(`/api/v4/futures/${this.settle}/funding_rate`, {
      contract: normalizeGateSymbol(symbol),
      limit: String(Math.min(Math.max(Number(limit) || 8, 1), 1000))
    });
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      symbol: normalizeSymbol(symbol),
      rate: Number(row.r),
      time: Number(row.t) * 1000
    })).filter((item) => Number.isFinite(item.rate));
  }

  async contractStats(symbol = "BTCUSDT", limit = 2) {
    const rows = await this.publicGet(`/api/v4/futures/${this.settle}/contract_stats`, {
      contract: normalizeGateSymbol(symbol),
      limit: String(Math.min(Math.max(Number(limit) || 2, 1), 30))
    });
    const latest = Array.isArray(rows) ? rows[0] : rows;
    if (!latest) return null;
    return {
      symbol: normalizeSymbol(symbol),
      time: Number(latest.time) * 1000,
      markPrice: Number(latest.mark_price),
      openInterest: Number(latest.open_interest),
      openInterestUsd: Number(latest.open_interest_usd),
      takerLongShortRatio: Number(latest.lsr_taker),
      accountLongShortRatio: Number(latest.lsr_account),
      topTraderLongShortRatio: Number(latest.top_lsr_size),
      longTakerSize: Number(latest.long_taker_size),
      shortTakerSize: Number(latest.short_taker_size),
      longLiqUsd: Number(latest.long_liq_usd || latest.long_liq_usd_new || 0),
      shortLiqUsd: Number(latest.short_liq_usd || latest.short_liq_usd_new || 0),
      source: "gate-contract-stats"
    };
  }

  async liquidationOrders(symbol = "BTCUSDT", limit = 30) {
    const rows = await this.publicGet(`/api/v4/futures/${this.settle}/liq_orders`, {
      contract: normalizeGateSymbol(symbol),
      limit: String(Math.min(Math.max(Number(limit) || 30, 1), 100))
    });
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      symbol: normalizeSymbol(symbol),
      contract: row.contract,
      size: Number(row.size),
      orderSize: Number(row.order_size),
      fillPrice: Number(row.fill_price),
      orderPrice: Number(row.order_price),
      side: Number(row.size) >= 0 ? "long_liq" : "short_liq",
      time: Number(row.time) * 1000
    })).filter((row) => Number.isFinite(row.fillPrice));
  }

  async symbolRules(symbol = "BTCUSDT") {
    const normalized = normalizeSymbol(symbol);
    try {
      const contract = await this.publicGet(`/api/v4/futures/${this.settle}/contracts/${normalizeGateSymbol(normalized)}`);
      const tickSize = positiveNumber(contract.order_price_round || contract.mark_price_round, fallbackRules(normalized).tickSize);
      const multiplier = positiveNumber(contract.quanto_multiplier, 1);
      const stepSize = positiveNumber(multiplier, fallbackRules(normalized).stepSize);
      const minContracts = positiveNumber(contract.order_size_min, 1);
      const maxContracts = positiveNumber(contract.order_size_max, Infinity);
      return {
        symbol: normalized,
        tickSize,
        stepSize,
        minQty: minContracts * stepSize,
        maxQty: maxContracts * stepSize,
        minNotional: 5,
        maxLeverage: positiveNumber(contract.leverage_max, 200),
        source: "gate-contract-rules"
      };
    } catch {
      return fallbackRules(normalized);
    }
  }

  websocketUrl() {
    return this.wsBase;
  }

  subscribePayload(symbols) {
    const now = Math.floor(Date.now() / 1000);
    const contracts = symbols.map(normalizeGateSymbol);
    return [
      JSON.stringify({ time: now, channel: "futures.tickers", event: "subscribe", payload: contracts }),
      ...contracts.map((contract) => JSON.stringify({
        time: now,
        channel: "futures.candlesticks",
        event: "subscribe",
        payload: ["1m", contract]
      }))
    ];
  }

  async publicGet(path, params = {}) {
    const url = new URL(`${this.restBase}${path}`);
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, value);
      }
    });
    return readJson(url);
  }
}

export function normalizeGateStreamPayload(payload) {
  if (payload.event !== "update") return null;
  const result = payload.result;

  if (payload.channel === "futures.tickers") {
    const first = Array.isArray(result) ? result[0] : result;
    if (!first?.contract) return null;
    return {
      type: "ticker",
      symbol: normalizeSymbol(first.contract),
      price: Number(first.last || first.mark_price || first.index_price),
      markPrice: Number(first.mark_price),
      indexPrice: Number(first.index_price),
      fundingRate: Number(first.funding_rate ?? first.funding_rate_indicative),
      bestBid: Number(first.highest_bid),
      bestAsk: Number(first.lowest_ask),
      changePct: Number(first.change_percentage),
      high: Number(first.high_24h),
      low: Number(first.low_24h),
      volume: Number(first.volume_24h_base || first.volume_24h),
      eventTime: Number(first.t || payload.time_ms || Date.now()),
      source: "gate-futures-stream"
    };
  }

  if (payload.channel === "futures.candlesticks") {
    const first = Array.isArray(result) ? result[0] : result;
    if (!first?.n) return null;
    const contract = String(first.n).replace(/^[^_]+_/u, "");
    const symbol = normalizeSymbol(contract || first.contract);
    const openTime = Number(first.t) * 1000;
    const candle = {
      openTime,
      open: Number(first.o),
      high: Number(first.h),
      low: Number(first.l),
      close: Number(first.c),
      volume: Number(first.v || first.a || 0),
      closeTime: openTime + 59_999
    };
    return {
      type: "kline",
      symbol,
      interval: "1m",
      openTime: candle.openTime,
      closeTime: candle.closeTime,
      closed: Boolean(first.w),
      candle,
      source: "gate-futures-stream"
    };
  }

  return null;
}

export function normalizeGateSymbol(symbol) {
  const normalized = normalizeSymbol(symbol);
  if (normalized.endsWith("USDT")) return `${normalized.slice(0, -4)}_USDT`;
  return normalized.replace(/([A-Z0-9]+)(USD|BTC|ETH)$/u, "$1_$2");
}

function normalizeSymbol(symbol) {
  return String(symbol || "BTCUSDT").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function normalizeKlineRows(rows, interval) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    openTime: Number(row.t) * 1000,
    open: Number(row.o),
    high: Number(row.h),
    low: Number(row.l),
    close: Number(row.c),
    volume: Number(row.v || row.sum || 0),
    closeTime: Number(row.t) * 1000 + intervalToMs(interval) - 1
  })).sort((a, b) => a.openTime - b.openTime);
}

function toGateInterval(interval) {
  const normalized = String(interval || "1m").toLowerCase();
  if (["1m", "5m", "15m", "30m", "1h", "4h", "1d"].includes(normalized)) return normalized;
  return "1m";
}

function intervalToMs(interval) {
  const normalized = String(interval || "1m").toLowerCase();
  if (normalized.endsWith("m")) return Number(normalized.slice(0, -1)) * 60_000;
  if (normalized.endsWith("h")) return Number(normalized.slice(0, -1)) * 3_600_000;
  if (normalized.endsWith("d")) return Number(normalized.slice(0, -1)) * 86_400_000;
  return 60_000;
}

function fallbackRules(symbol) {
  return {
    symbol,
    ...(FALLBACK_RULES[symbol] || { tickSize: 0.01, stepSize: 0.001, minQty: 0.001, maxQty: Infinity, minNotional: 5 }),
    source: "fallback-gate-contract-rules"
  };
}

function normalizeBookSide(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    price: Number(row.p ?? row.price),
    size: Number(row.s ?? row.size),
    notional: Number(row.p ?? row.price) * Number(row.s ?? row.size)
  })).filter((row) => Number.isFinite(row.price) && Number.isFinite(row.size));
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

async function readJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "Mozilla/5.0"
      }
    });
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!response.ok || data.label) {
    throw httpError(response.status || 502, data.message || data.label || "Gate request failed", data);
  }
  return data;
}

function httpError(status, message, details) {
  const error = new Error(message);
  error.status = status;
  error.details = details;
  return error;
}
