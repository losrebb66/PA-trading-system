import { buildMarketContext } from "./marketContext.js";

const PRE_OPEN_BARS = 20;
const INTERVAL_MS = 60_000;

export async function enrichClosedTrade(trade, { gate, bitget } = {}) {
  if (!trade?.symbol) return trade;

  const openedAt = Number(trade.openedAt || 0);
  const closedAt = Number(trade.closedAt || Date.now());
  const timeframe = trade.openContext?.timeframe || "1m";
  const fromMs = openedAt - PRE_OPEN_BARS * INTERVAL_MS;
  const toMs = closedAt + INTERVAL_MS;

  const [candles, closeReference] = await Promise.all([
    fetchTradeCandles({ symbol: trade.symbol, timeframe, fromMs, toMs, gate, bitget, fallback: trade.openContext?.candles || [] }),
    fetchCloseReferenceSnapshot({ symbol: trade.symbol, gate }).catch(() => null)
  ]);

  const normalized = candles.map(normalizeCandle).filter(Boolean);
  const holdCandles = normalized.filter((candle) => candle.openTime >= openedAt && candle.openTime <= closedAt);
  const preOpenCandles = normalized.filter((candle) => candle.openTime < openedAt).slice(-PRE_OPEN_BARS);
  const openContext = ensureOpenReferenceData(trade.openContext);

  const closeContext = {
    capturedAt: Date.now(),
    timeframe,
    openedAt,
    closedAt,
    holdMinutes: Math.max(0, Math.round((closedAt - openedAt) / INTERVAL_MS)),
    candleCount: holdCandles.length,
    preOpenBarCount: preOpenCandles.length,
    candles: normalized,
    holdCandles,
    preOpenCandles,
    referenceAtClose: closeReference,
    source: normalized.length ? "gate-klines-range" : "open-context-fallback"
  };

  return {
    ...trade,
    openContext,
    closeContext
  };
}

export function ensureOpenReferenceData(openContext) {
  if (!openContext || typeof openContext !== "object") return openContext;
  if (openContext.referenceData) return openContext;
  const snapshot = openContext.marketContext?.referenceSnapshot;
  if (!snapshot) return openContext;
  return {
    ...openContext,
    referenceData: snapshot
  };
}

async function fetchTradeCandles({ symbol, timeframe, fromMs, toMs, gate, bitget, fallback = [] }) {
  if (gate?.klinesRange) {
    try {
      const rows = await gate.klinesRange(symbol, timeframe, fromMs, toMs);
      if (rows.length) return rows;
    } catch {
      // try fallback providers below
    }
  }

  if (bitget?.klines) {
    try {
      const limit = Math.min(500, Math.ceil((toMs - fromMs) / INTERVAL_MS) + 5);
      const rows = await bitget.klines(symbol, timeframe, limit);
      const filtered = rows.filter((row) => row.openTime >= fromMs && row.openTime <= toMs);
      if (filtered.length) return filtered;
    } catch {
      // continue to open-context fallback
    }
  }

  return Array.isArray(fallback) ? fallback : [];
}

async function fetchCloseReferenceSnapshot({ symbol, gate }) {
  if (!gate) return null;
  const [ticker, klines] = await Promise.all([
    gate.ticker(symbol).catch(() => null),
    gate.klines(symbol, "1m", 30).catch(() => [])
  ]);
  const marketContext = await buildMarketContext({ symbol, gate, klines, ticker });
  return marketContext.referenceSnapshot || null;
}

function normalizeCandle(candle) {
  if (!candle) return null;
  const openTime = Number(candle.openTime);
  const open = Number(candle.open);
  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  if (![openTime, open, high, low, close].every(Number.isFinite)) return null;
  return {
    openTime,
    closeTime: Number(candle.closeTime || openTime + INTERVAL_MS - 1),
    open,
    high,
    low,
    close,
    volume: Number(candle.volume || 0)
  };
}
