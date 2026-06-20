const REST_BASE = process.env.BITGET_REST_BASE || "https://api.bitget.com";
const WS_BASE = process.env.BITGET_WS_BASE || "wss://ws.bitget.com/v2/ws/public";
const PRODUCT_TYPE = "USDT-FUTURES";
const TIMEOUT_MS = Number(process.env.BITGET_TIMEOUT_MS || 2500);

export class BitgetClient {
  constructor({
    restBase = REST_BASE,
    wsBase = WS_BASE,
    productType = PRODUCT_TYPE
  } = {}) {
    this.restBase = restBase.replace(/\/$/, "");
    this.wsBase = wsBase;
    this.productType = productType;
  }

  async ticker(symbol = "BTCUSDT") {
    const data = await this.publicGet("/api/v2/mix/market/ticker", {
      symbol: normalizeBitgetSymbol(symbol),
      productType: this.productType
    });
    const item = Array.isArray(data.data) ? data.data[0] : data.data;
    return {
      symbol: normalizeBitgetSymbol(symbol),
      price: Number(item?.lastPr || item?.last || item?.markPrice),
      changePct: Number(item?.change24h) * 100,
      high: Number(item?.high24h),
      low: Number(item?.low24h),
      volume: Number(item?.baseVolume || item?.volume24h || item?.usdtVolume),
      eventTime: Number(item?.ts || Date.now()),
      source: "bitget-futures-rest"
    };
  }

  async klines(symbol = "BTCUSDT", interval = "1m", limit = 160) {
    const data = await this.publicGet("/api/v2/mix/market/candles", {
      symbol: normalizeBitgetSymbol(symbol),
      productType: this.productType,
      granularity: toBitgetGranularity(interval),
      limit: String(limit)
    });
    const rows = Array.isArray(data.data) ? data.data : [];
    return rows.map((row) => ({
      openTime: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: Number(row[0]) + intervalToMs(interval) - 1
    })).sort((a, b) => a.openTime - b.openTime);
  }

  websocketUrl() {
    return this.wsBase;
  }

  subscribePayload(symbols) {
    const args = symbols.flatMap((symbol) => {
      const instId = normalizeBitgetSymbol(symbol);
      return [
        { instType: this.productType, channel: "ticker", instId },
        { instType: this.productType, channel: "candle1m", instId }
      ];
    });
    return JSON.stringify({ op: "subscribe", args });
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

export function normalizeBitgetSymbol(symbol) {
  return String(symbol || "BTCUSDT").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

export function normalizeBitgetStreamPayload(payload) {
  if (payload.event) return null;
  const arg = payload.arg || {};
  const rows = Array.isArray(payload.data) ? payload.data : [];
  const first = rows[0];
  if (!first || !arg.instId) return null;

  if (arg.channel === "ticker") {
    return {
      type: "ticker",
      symbol: normalizeBitgetSymbol(arg.instId),
      price: Number(first.lastPr || first.last || first.markPrice),
      changePct: Number(first.change24h) * 100,
      high: Number(first.high24h),
      low: Number(first.low24h),
      volume: Number(first.baseVolume || first.volume24h || first.usdtVolume),
      eventTime: Number(first.ts || Date.now()),
      source: "bitget-futures-stream"
    };
  }

  if (arg.channel === "candle1m") {
    const openTime = Number(first[0]);
    const candle = {
      openTime,
      open: Number(first[1]),
      high: Number(first[2]),
      low: Number(first[3]),
      close: Number(first[4]),
      volume: Number(first[5]),
      closeTime: openTime + 59_999
    };
    return {
      type: "kline",
      symbol: normalizeBitgetSymbol(arg.instId),
      interval: "1m",
      openTime: candle.openTime,
      closeTime: candle.closeTime,
      closed: false,
      candle,
      source: "bitget-futures-stream"
    };
  }

  return null;
}

function toBitgetGranularity(interval) {
  const normalized = String(interval || "1m").toLowerCase();
  if (normalized === "1m") return "1m";
  if (normalized === "15m") return "15m";
  if (normalized === "1h") return "1H";
  if (normalized === "4h") return "4H";
  if (normalized === "1d") return "1D";
  return "1m";
}

function intervalToMs(interval) {
  const normalized = String(interval || "1m").toLowerCase();
  if (normalized.endsWith("m")) return Number(normalized.slice(0, -1)) * 60_000;
  if (normalized.endsWith("h")) return Number(normalized.slice(0, -1)) * 3_600_000;
  if (normalized.endsWith("d")) return Number(normalized.slice(0, -1)) * 86_400_000;
  return 60_000;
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
  if (!response.ok || data.code && data.code !== "00000") {
    throw httpError(response.status || 502, data.msg || data.message || "Bitget request failed", data);
  }
  return data;
}

function httpError(status, message, details) {
  const error = new Error(message);
  error.status = status;
  error.details = details;
  return error;
}
