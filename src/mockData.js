export function mockKlines(symbol = "BTCUSDT", interval = "4h", limit = 180, referencePrice) {
  const base = Number(referencePrice) || fallbackPrice(symbol);
  const stepMs = intervalToMs(interval);
  const now = Date.now();
  const candles = [];
  let price = base;

  for (let i = 0; i < limit; i += 1) {
    const trend = i < limit * 0.34 ? -0.0009 : i < limit * 0.62 ? 0.0014 : 0.0006;
    const wave = Math.sin(i * 0.34) * base * 0.004 + Math.cos(i * 0.13) * base * 0.002;
    const impulse = i === Math.floor(limit * 0.55) ? -base * 0.018 : i === Math.floor(limit * 0.59) ? base * 0.024 : 0;
    const open = price;
    const close = open * (1 + trend) + wave * 0.18 + impulse;
    const high = Math.max(open, close) + base * (0.003 + Math.abs(Math.sin(i * 0.27)) * 0.004);
    const low = Math.min(open, close) - base * (0.003 + Math.abs(Math.cos(i * 0.22)) * 0.004);
    candles.push({
      openTime: now - (limit - i) * stepMs,
      open: round(open),
      high: round(high),
      low: round(low),
      close: round(close),
      volume: Math.round(1200 + Math.abs(Math.sin(i * 0.4)) * 9000),
      closeTime: now - (limit - i - 1) * stepMs
    });
    price = close + Math.sin(i * 0.2) * base * 0.001;
  }

  alignLastClose(candles, base);
  return candles;
}

export function mockTicker(symbol = "BTCUSDT", referencePrice) {
  const last = mockKlines(symbol, "1h", 2, referencePrice).at(-1);
  return {
    symbol,
    ticker: {
      symbol,
      lastPrice: String(last.close),
      priceChangePercent: "1.42",
      highPrice: String(last.high),
      lowPrice: String(last.low),
      volume: String(last.volume)
    },
    book: {
      symbol,
      bidPrice: String(last.close * 0.9998),
      askPrice: String(last.close * 1.0002)
    },
    source: "mock"
  };
}

export function mockLivePrice(symbol = "BTCUSDT") {
  const base = fallbackPrice(symbol);
  const t = Date.now() / 1000;
  const wave = Math.sin(t / 11) * base * 0.004 + Math.cos(t / 29) * base * 0.003;
  const micro = Math.sin(t * 1.7) * base * 0.0008;
  return round(base + wave + micro);
}

export function mockLivePriceFromReference(symbol = "BTCUSDT", referencePrice) {
  const base = Number(referencePrice) || fallbackPrice(symbol);
  const t = Date.now() / 1000;
  const wave = Math.sin(t / 11) * base * 0.004 + Math.cos(t / 29) * base * 0.003;
  const micro = Math.sin(t * 1.7) * base * 0.0008;
  return round(base + wave + micro);
}

function fallbackPrice(symbol) {
  if (symbol.startsWith("ETH")) return 1789;
  if (symbol.startsWith("SOL")) return 148;
  if (symbol.startsWith("XRP")) return 2.16;
  return 104700;
}

function alignLastClose(candles, referencePrice) {
  if (!candles.length || !Number.isFinite(Number(referencePrice))) return;
  const last = candles.at(-1);
  const previous = candles.at(-2) || last;
  const close = round(referencePrice);
  const open = round(previous.close);
  const span = Math.max(Math.abs(close - open), Math.abs(referencePrice) * 0.003);
  last.open = open;
  last.close = close;
  last.high = round(Math.max(open, close) + span * 0.55);
  last.low = round(Math.min(open, close) - span * 0.55);
}

function intervalToMs(interval) {
  const normalized = String(interval).toLowerCase();
  if (normalized.endsWith("m")) return Number(normalized.slice(0, -1)) * 60_000;
  if (normalized.endsWith("h")) return Number(normalized.slice(0, -1)) * 3_600_000;
  if (normalized.endsWith("d")) return Number(normalized.slice(0, -1)) * 86_400_000;
  return 3_600_000;
}

function round(value) {
  if (value >= 1000) return Math.round(value * 10) / 10;
  if (value >= 100) return Math.round(value * 100) / 100;
  return Math.round(value * 10000) / 10000;
}
