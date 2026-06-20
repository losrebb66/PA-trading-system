import "dotenv/config";
import express from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { analyzePriceAction } from "./analysis.js";
import { AutoTrader } from "./autoTrader.js";
import { BitgetClient, normalizeBitgetStreamPayload } from "./bitget.js";
import { FailureReviewStore } from "./failureReview.js";
import { GateClient, normalizeGateStreamPayload } from "./gate.js";
import { buildMarketContext, inferFlowBias } from "./marketContext.js";
import { mockKlines, mockLivePriceFromReference, mockTicker } from "./mockData.js";
import { PaperTradeEngine } from "./paperTrade.js";
import { getCachedPrice, getHistoryAnchor, getReferencePrice, setReferencePrice } from "./priceFeed.js";
import { StrategySettingsStore, normalizeStrategySettings } from "./strategySettings.js";
import { TradeNotifier } from "./tradeNotifier.js";
import { optimizeFromTradeFailure } from "./strategyOptimizer.js";
import { enrichClosedTrade } from "./tradeContextCapture.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
const port = Number(process.env.PORT || 5174);
const gate = new GateClient();
const bitget = new BitgetClient();
const tradeNotifier = new TradeNotifier();
const strategySettings = new StrategySettingsStore();
let failureReview;
const paper = new PaperTradeEngine({
  onTradeOpened: (position) => {
    sendTradeNotification("trade_opened", position);
  },
  onTradeClosed: (trade) => {
    sendTradeNotification("trade_closed", trade);
    captureCloseContextAndReview(trade).catch((error) => {
      console.error("[close-context]", error.message);
      if (Number(trade.pnl) < 0) failureReview?.recordFailure(trade);
    });
  }
});
let autoTrader;

const subscriptions = new Map();
const clients = new Set();
const mockTickerTimers = new Map();
const mockCandles = new Map();
const klineCache = new Map();
const SYMBOLS_FOR_PAPER = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"];
const MOCK_STREAM_GRACE_MS = 4500;
const KLINE_CACHE_MS = 8_000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

failureReview = new FailureReviewStore({
  broadcast: (message) => broadcast(clients, message),
  getStrategySettings: () => strategySettings.snapshot(),
  getAutoTrader: () => autoTrader,
  onTradeOptimize: (failure) => {
    const result = optimizeFromTradeFailure(failure, { strategySettingsStore: strategySettings, autoTrader });
    if (result.changed) {
      autoTrader.updateStrategySettings(strategySettings.snapshot());
      broadcast(clients, {
        type: "strategyOptimized",
        optimization: result,
        strategySettings: strategySettings.snapshot(),
        auto: autoTrader.status()
      });
    }
    return result;
  },
  onReview: (review) => autoTrader?.applyFailureReview(review)
});
failureReview.start();

app.get("/api/config", (_req, res) => {
  res.json({
    restBase: gate.restBase,
    wsBase: gate.wsBase,
    fallbackRestBase: bitget.restBase,
    fallbackWsBase: bitget.wsBase,
    liveTrading: false,
    hasApiKey: false,
    paperTrading: true,
    notifications: tradeNotifier.status()
  });
});

autoTrader = new AutoTrader({
  gate,
  bitget,
  paper,
  strategySettings: strategySettings.snapshot(),
  broadcast: (message) => broadcast(clients, message)
});
autoTrader.normalizeReviewParams();

app.get("/api/markets", async (_req, res, next) => {
  try {
    const symbols = SYMBOLS_FOR_PAPER.map((symbol) => ({
      symbol,
      baseAsset: symbol.replace("USDT", ""),
      quoteAsset: "USDT",
      status: "TRADING",
      source: "gate"
    }));
    res.json({ symbols });
  } catch (error) {
    next(error);
  }
});

app.get("/api/klines", async (req, res, next) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol || "BTCUSDT");
    const interval = String(req.query.interval || "1m");
    const limit = Math.min(Number(req.query.limit || 160), 500);
    const strategySettings = requestStrategySettings(req.query);
    const cacheKey = `${symbol}:${interval}:${limit}`;
    const cached = klineCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < KLINE_CACHE_MS) {
      const enriched = await enrichMarketAnalysis(cached.payload.klines, strategySettings, symbol);
      res.json({
        ...cached.payload,
        ...enriched,
        strategySettings,
        cached: true
      });
      return;
    }
    let source = "gate";
    let klines;
    try {
      klines = await gate.klines(symbol, interval, limit);
      setReferencePrice(symbol, klines.at(-1)?.close, "gate-kline", { anchor: true });
    } catch (error) {
      try {
        klines = await bitget.klines(symbol, interval, limit);
        source = "bitget";
        setReferencePrice(symbol, klines.at(-1)?.close, "bitget-kline", { anchor: true });
      } catch {
        await getReferencePrice(symbol, { gate, bitget });
        const reference = getHistoryAnchor(symbol);
        source = reference?.source === "stale-reference" ? "stale-reference" : "unavailable";
        klines = Number.isFinite(Number(reference?.price))
          ? mockKlines(symbol, interval, limit, reference.price)
          : [];
      }
    }
    const marketPayload = { symbol, interval, klines, source, reference: getHistoryAnchor(symbol), latest: getCachedPrice(symbol) };
    klineCache.set(cacheKey, { cachedAt: Date.now(), payload: marketPayload });
    const enriched = await enrichMarketAnalysis(klines, strategySettings, symbol);
    res.json({ ...marketPayload, ...enriched, strategySettings });
  } catch (error) {
    next(error);
  }
});

app.get("/api/ticker", async (req, res, next) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol || "BTCUSDT");
    try {
      const ticker = await gate.ticker(symbol);
      setReferencePrice(symbol, ticker.price, "gate-futures-rest", { anchor: true });
      res.json({ symbol, ticker, source: "gate", price: ticker.price, reference: getCachedPrice(symbol) });
    } catch {
      try {
        const ticker = await bitget.ticker(symbol);
        setReferencePrice(symbol, ticker.price, "bitget-futures-rest", { anchor: true });
        res.json({ symbol, ticker, source: "bitget", price: ticker.price, reference: getCachedPrice(symbol) });
      } catch {
        const reference = await getReferencePrice(symbol, { gate, bitget });
        res.json({
          ...mockTicker(symbol, reference?.price || undefined),
          price: reference?.price,
          reference,
          source: reference?.source || "unavailable"
        });
      }
    }
  } catch (error) {
    next(error);
  }
});

app.get("/api/market/context", async (req, res, next) => {
  try {
    const symbol = normalizeSymbol(req.query.symbol || "BTCUSDT");
    const interval = String(req.query.interval || "1m");
    const limit = Math.min(Number(req.query.limit || 160), 500);
    const [klines, ticker] = await Promise.all([
      gate.klines(symbol, interval, limit),
      gate.ticker(symbol)
    ]);
    res.json(await buildMarketContext({ symbol, gate, klines, ticker }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/account", async (_req, res, next) => {
  try {
    res.status(410).json({ error: "Binance account API is disabled. 当前项目只使用 Gate 合约行情和纸面交易。" });
  } catch (error) {
    next(error);
  }
});

app.post("/api/orders/test", async (req, res, next) => {
  try {
    res.status(410).json({ error: "Binance test order API is disabled. 当前只保留模拟交易。" });
  } catch (error) {
    next(error);
  }
});

app.get("/api/paper/account", (_req, res) => {
  res.json(paper.snapshot({ prices: paperPriceMap() }));
});

app.get("/api/notifications/status", (_req, res) => {
  res.json(tradeNotifier.status());
});

app.get("/api/notifications/config", (_req, res) => {
  res.json(tradeNotifier.snapshotConfig());
});

app.post("/api/notifications/config", (req, res) => {
  res.json(tradeNotifier.updateConfig(req.body || {}));
});

app.post("/api/notifications/test", async (_req, res, next) => {
  try {
    res.json(await tradeNotifier.notifyTest());
  } catch (error) {
    next(error);
  }
});

app.post("/api/paper/open", async (req, res, next) => {
  try {
    const timeframe = String(req.body?.timeframe || "1m");
    const symbol = normalizeSymbol(req.body?.symbol || "BTCUSDT");
    const minRr = sanitizeTargetR(req.body?.targetR ?? req.body?.plan?.minRr ?? req.body?.plan?.targetR ?? 2);
    const [rules, openContext] = await Promise.all([
      contractRules(symbol),
      captureManualOpenContext(symbol, timeframe, req.body)
    ]);
    const payload = {
      ...req.body,
      symbol,
      rules,
      openContext,
      timeframe,
      requiredTimeframe: "1m",
      minRr,
      minScore: 68,
      leverage: 20,
      fillPrice: Number(req.body?.fillPrice ?? openContext?.candles?.at(-1)?.close ?? req.body?.lastClose)
    };
    paper.openFromPlan(payload);
    res.json(paper.snapshot({ prices: paperPriceMap() }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/paper/close", (req, res, next) => {
  try {
    paper.close(req.body?.reason || "manual", req.body?.price, req.body?.id || req.body?.symbol);
    res.json(paper.snapshot({ prices: paperPriceMap() }));
  } catch (error) {
    next(error);
  }
});

app.post("/api/paper/reset", (_req, res) => {
  paper.reset();
  res.json(paper.snapshot({ prices: paperPriceMap() }));
});

app.get("/api/auto/status", (_req, res) => {
  res.json(autoTrader.status());
});

app.get("/api/strategy/settings", (_req, res) => {
  res.json(strategySettings.snapshot());
});

app.post("/api/strategy/settings", (req, res) => {
  const settings = strategySettings.update(req.body || {});
  res.json(autoTrader.updateStrategySettings(settings));
});

app.get("/api/review/failures", (_req, res) => {
  res.json(failureReview.snapshot());
});

app.get("/api/review/failures/detail", (_req, res) => {
  res.json(failureReview.detailedSnapshot());
});

app.post("/api/review/failures/run", (_req, res) => {
  res.json(failureReview.review("manual"));
});

app.post("/api/auto/start", (_req, res) => {
  res.json(autoTrader.start());
});

app.post("/api/auto/stop", (_req, res) => {
  res.json(autoTrader.stop());
});

app.post("/api/orders", async (req, res, next) => {
  try {
    res.status(410).json({ error: "Live Binance order API is disabled. 当前只保留模拟交易。" });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  const status = error.status || 500;
  res.status(status).json({
    error: error.message || "Server error",
    details: error.details
  });
});

wss.on("connection", (socket) => {
  clients.add(socket);
  socket.send(JSON.stringify({ type: "hello", message: "PA Lens stream connected" }));

  socket.on("message", (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === "subscribe") {
        const symbols = (message.symbols || ["BTCUSDT"]).map(normalizeSymbol).slice(0, 12);
        subscribe(socket, symbols);
      }
    } catch (error) {
      socket.send(JSON.stringify({ type: "error", error: error.message }));
    }
  });

  socket.on("close", () => {
    clients.delete(socket);
    for (const [key, sub] of subscriptions.entries()) {
      sub.clients.delete(socket);
      if (sub.clients.size === 0) closeSubscription(key);
    }
  });
});

function subscribe(client, symbols) {
  const key = symbols.slice().sort().join(",");
  if (!subscriptions.has(key)) {
    const sub = { ws: null, clients: new Set(), symbols, retry: 0, reconnectTimer: null, liveConnected: false, lastLiveAt: 0, provider: "gate" };
    subscriptions.set(key, sub);
    openSubscription(key, symbols);
  }
  const sub = subscriptions.get(key);
  sub.clients.add(client);
  client.send(JSON.stringify({ type: "subscribed", symbols }));
  ensureMockTicker(key, symbols);
}

function openSubscription(key, symbols) {
  let sub = subscriptions.get(key);
  if (!sub) {
    sub = { ws: null, clients: new Set(), symbols, retry: 0, reconnectTimer: null, liveConnected: false, lastLiveAt: 0, provider: "gate" };
    subscriptions.set(key, sub);
  }
  const provider = sub.provider || "gate";
  const ws = new WebSocket(websocketUrlFor(provider, symbols));
  sub.ws = ws;
  sub.symbols = symbols;
  const connectTimer = setTimeout(() => {
    if (ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
  }, 3500);

  ws.on("open", () => {
    clearTimeout(connectTimer);
    sub.retry = 0;
    sub.liveConnected = true;
    sub.lastLiveAt = Date.now();
    if (provider === "gate") {
      gate.subscribePayload(symbols).forEach((payload) => ws.send(payload));
    } else if (provider === "bitget") {
      ws.send(bitget.subscribePayload(symbols));
    }
    broadcast(sub.clients, { type: "streamStatus", source: provider, connected: true, symbols });
  });

  ws.on("message", (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const data = normalizeProviderStreamPayload(provider, payload);
    if (!data) return;
    if (data.type === "ticker") {
      const closed = paper.updatePrice(data.symbol, data.price, data.eventTime);
      setReferencePrice(data.symbol, data.price, data.source);
      broadcast(clients, { type: "paperAccount", account: paper.snapshot({ prices: paperPriceMap() }) });
    }
    sub.lastLiveAt = Date.now();
    broadcast(sub.clients, data);
  });

  ws.on("close", () => {
    clearTimeout(connectTimer);
    if (!subscriptions.has(key) || subscriptions.get(key).ws !== ws) return;
    const current = subscriptions.get(key);
    current.liveConnected = false;
    broadcast(current.clients, { type: "streamStatus", source: provider, connected: false, symbols });
    if (current.clients.size === 0) {
      closeSubscription(key);
      return;
    }
    if (provider === "gate") {
      current.provider = "bitget";
      current.retry = 0;
      broadcast(current.clients, { type: "streamStatus", source: "bitget", connected: false, fallback: true, symbols });
      current.reconnectTimer = setTimeout(() => {
        if (!subscriptions.has(key)) return;
        openSubscription(key, symbols);
      }, 300);
      return;
    }
    const delay = Math.min(1000 * 2 ** current.retry, 15000);
    current.retry += 1;
    current.reconnectTimer = setTimeout(() => {
      if (!subscriptions.has(key)) return;
      openSubscription(key, symbols);
    }, delay);
  });

  ws.on("error", () => {
    clearTimeout(connectTimer);
    sub.liveConnected = false;
    broadcast(sub.clients, { type: "streamStatus", source: provider, connected: false, symbols });
    ws.close();
  });
}

function closeSubscription(key) {
  const sub = subscriptions.get(key);
  if (!sub) return;
  subscriptions.delete(key);
  if (sub.reconnectTimer) clearTimeout(sub.reconnectTimer);
  const timer = mockTickerTimers.get(key);
  if (timer) clearInterval(timer);
  mockTickerTimers.delete(key);
  sub.ws?.close();
}

function ensureMockTicker(key, symbols) {
  if (mockTickerTimers.has(key)) return;
  const timer = setInterval(() => {
    const sub = subscriptions.get(key);
    if (!sub || sub.clients.size === 0) return;
    const liveIsFresh = sub.liveConnected && Date.now() - Number(sub.lastLiveAt || 0) < MOCK_STREAM_GRACE_MS;
    if (liveIsFresh) return;
    for (const symbol of symbols) {
      const reference = getHistoryAnchor(symbol);
      if (!Number.isFinite(Number(reference?.price)) || Number(reference.price) <= 0) {
        broadcast(sub.clients, {
          type: "marketUnavailable",
          symbol,
          source: `${sub.provider || "futures"}-futures`,
          message: "Configured futures streams are unreachable from this machine."
        });
        continue;
      }
      const price = mockLivePriceFromReference(symbol, reference.price);
      setReferencePrice(symbol, price, "mock-stream");
      const update = {
        type: "ticker",
        symbol,
        price,
        changePct: Math.sin(Date.now() / 7000) * 1.8,
        high: price * 1.012,
        low: price * 0.988,
        volume: 0,
        eventTime: Date.now(),
        source: "mock"
      };
      const closed = paper.updatePrice(symbol, price, update.eventTime);
      broadcast(sub.clients, update);
      broadcast(sub.clients, mockKlineUpdate(symbol, price, update.eventTime));
      broadcast(clients, { type: "paperAccount", account: paper.snapshot({ prices: paperPriceMap() }) });
    }
  }, 1500);
  mockTickerTimers.set(key, timer);
}

function mockKlineUpdate(symbol, price, eventTime) {
  const minute = Math.floor(eventTime / 60_000) * 60_000;
  const key = `${symbol}:1m`;
  let candle = mockCandles.get(key);
  if (!candle || candle.openTime !== minute) {
    candle = {
      openTime: minute,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 0,
      closeTime: minute + 59_999
    };
    mockCandles.set(key, candle);
  } else {
    candle.high = Math.max(candle.high, price);
    candle.low = Math.min(candle.low, price);
    candle.close = price;
    candle.volume += 1;
  }

  return {
    type: "kline",
    symbol,
    interval: "1m",
    openTime: candle.openTime,
    closeTime: candle.closeTime,
    closed: eventTime >= candle.closeTime,
    candle: { ...candle },
    source: "mock"
  };
}

function paperPriceMap() {
  return new Map(SYMBOLS_FOR_PAPER.map((symbol) => [symbol, getCachedPrice(symbol).price]));
}

async function contractRules(symbol) {
  try {
    return await gate.symbolRules(symbol);
  } catch {
    // Gate rules include local contract fallbacks; retrying keeps this path Binance-free.
  }
  return gate.symbolRules(symbol);
}

async function captureCloseContextAndReview(trade) {
  const enriched = await enrichClosedTrade(trade, { gate, bitget });
  paper.updateClosedTrade(trade.id, {
    openContext: enriched.openContext,
    closeContext: enriched.closeContext
  });
  broadcast(clients, { type: "paperAccount", account: paper.snapshot({ prices: paperPriceMap() }) });
  if (Number(enriched.pnl) < 0) {
    failureReview?.recordFailure(enriched);
  }
}

async function captureManualOpenContext(symbol, timeframe, body = {}) {
  const settings = requestStrategySettings({
    sensitivity: body.sensitivity,
    targetR: body.targetR ?? body.plan?.targetR ?? body.plan?.minRr,
    model: body.strategyModel ?? body.model
  });
  try {
    const [klines, ticker] = await Promise.all([
      gate.klines(symbol, timeframe || "1m", 180),
      gate.ticker(symbol).catch(() => null)
    ]);
    const analysis = analyzePriceAction(klines, settings);
    const marketContext = await buildMarketContext({ symbol, gate, klines, ticker });
    return {
      capturedAt: Date.now(),
      symbol,
      timeframe,
      maxHoldBars: 25,
      score: Number(body.score ?? analysis.score ?? 0),
      strategySettings: settings,
      plan: analysis.plan || body.plan || {},
      analysis,
      marketContext,
      referenceData: marketContext.referenceSnapshot || null,
      candles: klines.slice(-80)
    };
  } catch {
    return {
      capturedAt: Date.now(),
      symbol,
      timeframe,
      score: Number(body.score || 0),
      strategySettings: settings,
      plan: body.plan || {},
      analysis: null,
      marketContext: null,
      candles: []
    };
  }
}

function websocketUrlFor(provider, symbols) {
  if (provider === "bitget") return bitget.websocketUrl();
  return gate.websocketUrl();
}

function normalizeProviderStreamPayload(provider, payload) {
  if (provider === "bitget") return normalizeBitgetStreamPayload(payload);
  return normalizeGateStreamPayload(payload);
}

function broadcast(targets, data) {
  const text = JSON.stringify(data);
  for (const client of targets) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(text);
    }
  }
}

function sendTradeNotification(event, trade) {
  const currentPrice = getCachedPrice(trade.symbol).price || trade.exit || trade.entry;
  const enriched = {
    ...trade,
    currentPrice,
    unrealizedPnl: Number(trade.unrealizedPnl || 0),
    pnl: Number(trade.pnl ?? trade.unrealizedPnl ?? 0),
    rMultiple: Number(trade.rMultiple || 0)
  };
  const job = event === "trade_closed"
    ? tradeNotifier.notifyTradeClosed(enriched)
    : tradeNotifier.notifyTradeOpened(enriched);
  job
    .then((result) => {
      broadcast(clients, { type: "tradeNotification", event, result });
    })
    .catch((error) => {
      console.error("[trade-notify]", error.message);
      broadcast(clients, { type: "tradeNotification", event, result: { sent: false, error: error.message } });
    });
}

server.listen(port, () => {
  console.log(`PA Lens running at http://127.0.0.1:${port}`);
});

function normalizeSymbol(symbol) {
  return String(symbol || "BTCUSDT").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function requestStrategySettings(source = {}) {
  return normalizeStrategySettings(source, strategySettings.snapshot());
}

async function enrichMarketAnalysis(klines, strategySettings, symbol) {
  let ticker = null;
  try {
    ticker = await gate.ticker(symbol);
  } catch {
    ticker = null;
  }
  let marketContext = null;
  let flowBias = null;
  try {
    marketContext = await buildMarketContext({ symbol, gate, klines, ticker });
    flowBias = inferFlowBias(marketContext);
  } catch {
    marketContext = null;
    flowBias = null;
  }
  const analysis = analyzePriceAction(klines, { ...strategySettings, flowBias, executionAtr: marketContext?.volatility?.atr });
  return { analysis, marketContext: marketContext ? { ...marketContext, flowBias } : null, flowBias };
}
