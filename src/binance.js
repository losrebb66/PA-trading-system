import crypto from "node:crypto";

const DEFAULT_REST_BASES = [
  "https://fapi.binance.com",
  "https://fapi1.binance.com",
  "https://fapi2.binance.com",
  "https://fapi3.binance.com",
  "https://fapi4.binance.com"
];
const DEFAULT_REST_BASE = DEFAULT_REST_BASES[0];
const DEFAULT_WS_BASE = "wss://fstream.binance.com/market";
const EXCHANGE_INFO_TTL_MS = 10 * 60_000;

const FALLBACK_RULES = {
  BTCUSDT: { tickSize: 0.1, stepSize: 0.001, minQty: 0.001, maxQty: 120, minNotional: 50 },
  ETHUSDT: { tickSize: 0.01, stepSize: 0.001, minQty: 0.001, maxQty: 2000, minNotional: 20 },
  SOLUSDT: { tickSize: 0.001, stepSize: 0.01, minQty: 0.01, maxQty: 20000, minNotional: 5 },
  XRPUSDT: { tickSize: 0.0001, stepSize: 0.1, minQty: 0.1, maxQty: 2_000_000, minNotional: 5 }
};

export class BinanceClient {
  constructor({
    restBase = process.env.BINANCE_REST_BASE || DEFAULT_REST_BASE,
    wsBase = process.env.BINANCE_WS_BASE || DEFAULT_WS_BASE,
    apiKey = process.env.BINANCE_API_KEY || "",
    apiSecret = process.env.BINANCE_API_SECRET || "",
    liveTrading = process.env.ENABLE_LIVE_TRADING === "true"
  } = {}) {
    this.restBase = restBase.replace(/\/$/, "");
    this.wsBase = wsBase.replace(/\/$/, "");
    this.publicRestBases = unique([this.restBase, ...DEFAULT_REST_BASES]).map((base) => base.replace(/\/$/, ""));
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.liveTrading = liveTrading;
    this.exchangeInfoCache = null;
  }

  websocketUrl(symbols) {
    const streams = symbols
      .map((symbol) => `${symbol.toLowerCase()}@ticker/${symbol.toLowerCase()}@kline_1m`)
      .join("/");
    return `${this.wsBase}/stream?streams=${streams}`;
  }

  async exchangeInfo() {
    return this.publicGet("/fapi/v1/exchangeInfo");
  }

  async symbolRules(symbol = "BTCUSDT") {
    const normalized = normalizeSymbol(symbol);
    try {
      const info = await this.cachedExchangeInfo();
      const item = info.symbols?.find((entry) => entry.symbol === normalized);
      if (!item) return fallbackRules(normalized);
      return parseSymbolRules(item);
    } catch {
      return fallbackRules(normalized);
    }
  }

  async ticker(symbol = "BTCUSDT") {
    return this.publicGet("/fapi/v1/ticker/24hr", { symbol: normalizeSymbol(symbol) });
  }

  async latestPrice(symbol = "BTCUSDT") {
    const data = await this.publicGet("/fapi/v2/ticker/price", { symbol: normalizeSymbol(symbol) });
    return Number(Array.isArray(data) ? data[0]?.price : data.price);
  }

  async markPrice(symbol = "BTCUSDT") {
    const data = await this.publicGet("/fapi/v1/premiumIndex", { symbol: normalizeSymbol(symbol) });
    return Number(Array.isArray(data) ? data[0]?.markPrice : data.markPrice);
  }

  async bookTicker(symbol = "BTCUSDT") {
    return this.publicGet("/fapi/v1/ticker/bookTicker", { symbol: normalizeSymbol(symbol) });
  }

  async klines(symbol = "BTCUSDT", interval = "1h", limit = 160) {
    const rows = await this.publicGet("/fapi/v1/klines", {
      symbol: normalizeSymbol(symbol),
      interval,
      limit: String(limit)
    });
    return rows.map((row) => ({
      openTime: row[0],
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: row[6]
    }));
  }

  async accountSnapshot() {
    return this.signedGet("/fapi/v3/account");
  }

  async testOrder(order) {
    if (!this.apiKey || !this.apiSecret) {
      throw httpError(400, "Missing BINANCE_API_KEY or BINANCE_API_SECRET.");
    }

    await this.changeInitialLeverage(order.symbol, order.leverage || 20);
    const body = {
      symbol: normalizeSymbol(order.symbol),
      side: order.side,
      type: order.type || "MARKET",
      quantity: order.quantity,
      recvWindow: "5000"
    };

    if (order.price) body.price = order.price;
    if (order.timeInForce) body.timeInForce = order.timeInForce;
    return this.signedPost("/fapi/v1/order/test", body);
  }

  async changeInitialLeverage(symbol = "BTCUSDT", leverage = 20) {
    if (!this.apiKey || !this.apiSecret) {
      throw httpError(400, "Missing BINANCE_API_KEY or BINANCE_API_SECRET.");
    }
    return this.signedPost("/fapi/v1/leverage", {
      symbol: normalizeSymbol(symbol),
      leverage: String(Math.trunc(Number(leverage) || 20)),
      recvWindow: "5000"
    });
  }

  async createOrder(order) {
    if (!this.liveTrading) {
      throw httpError(403, "Live trading is disabled. Set ENABLE_LIVE_TRADING=true after adding explicit safeguards.");
    }

    await this.changeInitialLeverage(order.symbol, order.leverage || 20);
    const body = {
      symbol: normalizeSymbol(order.symbol),
      side: order.side,
      type: order.type || "MARKET",
      quantity: order.quantity,
      recvWindow: "5000"
    };

    if (order.price) body.price = order.price;
    if (order.timeInForce) body.timeInForce = order.timeInForce;
    return this.signedPost("/fapi/v1/order", body);
  }

  async publicGet(path, params = {}) {
    let lastError;
    for (const base of this.publicRestBases) {
      try {
        return await readJson(this.url(path, params, base));
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  async publicGetPrimary(path, params = {}) {
    return readJson(this.url(path, params, this.restBase));
  }

  async cachedExchangeInfo() {
    const now = Date.now();
    if (this.exchangeInfoCache && now - this.exchangeInfoCache.updatedAt < EXCHANGE_INFO_TTL_MS) {
      return this.exchangeInfoCache.data;
    }
    const data = await this.exchangeInfo();
    this.exchangeInfoCache = { data, updatedAt: now };
    return data;
  }

  async signedGet(path, params = {}) {
    return this.signedRequest("GET", path, params);
  }

  async signedPost(path, params = {}) {
    return this.signedRequest("POST", path, params);
  }

  async signedRequest(method, path, params = {}) {
    if (!this.apiKey || !this.apiSecret) {
      throw httpError(400, "Missing BINANCE_API_KEY or BINANCE_API_SECRET.");
    }

    const signedParams = {
      ...params,
      timestamp: String(Date.now())
    };
    const query = new URLSearchParams(signedParams);
    const signature = crypto
      .createHmac("sha256", this.apiSecret)
      .update(query.toString())
      .digest("hex");
    query.set("signature", signature);

    const url = `${this.restBase}${path}`;
    const options = {
      method,
      headers: {
        "X-MBX-APIKEY": this.apiKey
      }
    };

    if (method === "GET") {
      return readJson(`${url}?${query.toString()}`, options);
    }

    options.headers["Content-Type"] = "application/x-www-form-urlencoded";
    options.body = query.toString();
    return readJson(url, options);
  }

  url(path, params = {}, base = this.restBase) {
    const url = new URL(`${base}${path}`);
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, value);
      }
    });
    return url;
  }
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

export function normalizeSymbol(symbol) {
  return String(symbol || "BTCUSDT").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function parseSymbolRules(info) {
  const filters = new Map((info.filters || []).map((filter) => [filter.filterType, filter]));
  const priceFilter = filters.get("PRICE_FILTER") || {};
  const lotFilter = filters.get("MARKET_LOT_SIZE") || filters.get("LOT_SIZE") || {};
  const minNotionalFilter = filters.get("MIN_NOTIONAL") || filters.get("NOTIONAL") || {};
  return {
    symbol: info.symbol,
    baseAsset: info.baseAsset,
    quoteAsset: info.quoteAsset,
    pricePrecision: Number(info.pricePrecision),
    quantityPrecision: Number(info.quantityPrecision),
    tickSize: Number(priceFilter.tickSize) || 0.01,
    minPrice: Number(priceFilter.minPrice) || 0,
    maxPrice: Number(priceFilter.maxPrice) || Infinity,
    stepSize: Number(lotFilter.stepSize) || 0.001,
    minQty: Number(lotFilter.minQty) || 0.001,
    maxQty: Number(lotFilter.maxQty) || Infinity,
    minNotional: Number(minNotionalFilter.notional || minNotionalFilter.minNotional) || 5,
    source: "binance-exchange-info"
  };
}

function fallbackRules(symbol) {
  return {
    symbol,
    ...(FALLBACK_RULES[symbol] || { tickSize: 0.01, stepSize: 0.001, minQty: 0.001, maxQty: Infinity, minNotional: 5 }),
    source: "fallback-contract-rules"
  };
}

async function readJson(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.BINANCE_TIMEOUT_MS || 2000));
  let response;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!response.ok) {
    throw httpError(response.status, data.msg || data.message || `Binance request failed with ${response.status}`, data);
  }

  return data;
}

function httpError(status, message, details) {
  const error = new Error(message);
  error.status = status;
  error.details = details;
  return error;
}
