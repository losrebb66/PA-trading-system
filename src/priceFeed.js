const cache = new Map();
const historyAnchors = new Map();
const LIVE_TTL_MS = 30_000;

export async function getReferencePrice(symbol, sources) {
  const normalized = normalize(symbol);
  const cached = cache.get(normalized);
  if (cached && isReusableReference(cached)) {
    return cached;
  }

  const providers = normalizeSources(sources);
  try {
    const result = await firstValidPrice(normalized, providers);
    if (Number.isFinite(result.price) && result.price > 0) {
      const value = { symbol: normalized, price: result.price, source: result.source, updatedAt: Date.now() };
      cache.set(normalized, value);
      setHistoryAnchor(normalized, value.price, value.source);
      return value;
    }
  } catch {
    // Keep the latest known futures value only as a stale display reference.
  }

  const anchor = historyAnchors.get(normalized);
  if (anchor) {
    const stale = { ...anchor, source: "stale-reference", updatedAt: anchor.updatedAt };
    cache.set(normalized, stale);
    return stale;
  }

  const unavailable = { symbol: normalized, price: null, source: "unavailable", updatedAt: Date.now() };
  cache.set(normalized, unavailable);
  return unavailable;
}

export function setReferencePrice(symbol, price, source = "stream", { anchor = false } = {}) {
  const normalized = normalize(symbol);
  if (!Number.isFinite(Number(price)) || Number(price) <= 0) return;
  cache.set(normalized, {
    symbol: normalized,
    price: Number(price),
    source,
    updatedAt: Date.now()
  });
  if (anchor) {
    setHistoryAnchor(normalized, Number(price), source);
  }
}

export function getCachedPrice(symbol) {
  const normalized = normalize(symbol);
  return cache.get(normalized) || historyAnchors.get(normalized) || {
    symbol: normalized,
    price: null,
    source: "unavailable",
    updatedAt: Date.now()
  };
}

export function getHistoryAnchor(symbol) {
  const normalized = normalize(symbol);
  return historyAnchors.get(normalized) || cache.get(normalized) || null;
}

function setHistoryAnchor(symbol, price, source) {
  const normalized = normalize(symbol);
  historyAnchors.set(normalized, {
    symbol: normalized,
    price: Number(price),
    source,
    updatedAt: Date.now()
  });
}

async function firstValidPrice(symbol, sources) {
  const providers = normalizeSources(sources);
  const attempts = [];
  if (providers.gate) {
    attempts.push(providers.gate.ticker(symbol).then((ticker) => ({ price: Number(ticker.price), source: "gate-futures-rest" })));
  }
  if (providers.bitget) {
    attempts.push(providers.bitget.ticker(symbol).then((ticker) => ({ price: Number(ticker.price), source: "bitget-futures-rest" })));
  }

  if (!attempts.length) throw new Error("No futures price providers configured");
  return Promise.any(attempts.map((request) => request.then((value) => {
    const price = Number(value.price);
    if (!Number.isFinite(price) || price <= 0) throw new Error("Invalid price");
    return { price, source: value.source };
  })));
}

function isReusableReference(value) {
  const age = Date.now() - Number(value.updatedAt || 0);
  if (value.source === "mock-stream") return false;
  if (value.source === "stale-reference" || value.source === "unavailable") return false;
  return age < LIVE_TTL_MS;
}

function normalize(symbol) {
  return String(symbol || "BTCUSDT").toUpperCase();
}

function normalizeSources(sources) {
  if (!sources) return {};
  if (sources.gate || sources.bitget) return sources;
  return { gate: sources };
}
