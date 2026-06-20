import fs from "node:fs";
import path from "node:path";

const DEFAULT_BARK_SERVER = "https://api.day.app";
const TIMEOUT_MS = Number(process.env.NOTIFY_TIMEOUT_MS || 3500);

export class TradeNotifier {
  constructor({
    enabled = process.env.NOTIFY_ENABLED !== "false",
    barkDeviceKey = process.env.BARK_DEVICE_KEY,
    barkServerUrl = process.env.BARK_SERVER_URL || DEFAULT_BARK_SERVER,
    webhookUrl = process.env.NOTIFY_WEBHOOK_URL,
    filePath = path.join(process.cwd(), "data", "notification-config.json")
  } = {}) {
    this.filePath = filePath;
    this.enabled = enabled;
    this.barkDeviceKey = barkDeviceKey;
    this.barkServerUrl = barkServerUrl.replace(/\/$/, "");
    this.webhookUrl = webhookUrl;
    this.load();
  }

  status() {
    return {
      enabled: this.enabled,
      barkConfigured: Boolean(this.barkDeviceKey),
      webhookConfigured: Boolean(this.webhookUrl),
      barkServerUrl: this.barkServerUrl,
      barkDeviceKeyMasked: mask(this.barkDeviceKey),
      channels: [
        this.barkDeviceKey ? "bark" : null,
        this.webhookUrl ? "webhook" : null
      ].filter(Boolean)
    };
  }

  updateConfig(config = {}) {
    if (Object.hasOwn(config, "enabled")) this.enabled = Boolean(config.enabled);
    if (Object.hasOwn(config, "barkDeviceKey")) this.barkDeviceKey = cleanString(config.barkDeviceKey);
    if (Object.hasOwn(config, "barkServerUrl")) this.barkServerUrl = cleanString(config.barkServerUrl) || DEFAULT_BARK_SERVER;
    if (Object.hasOwn(config, "webhookUrl")) this.webhookUrl = cleanString(config.webhookUrl);
    this.barkServerUrl = this.barkServerUrl.replace(/\/$/, "");
    this.persist();
    return this.status();
  }

  snapshotConfig() {
    return {
      enabled: this.enabled,
      barkServerUrl: this.barkServerUrl,
      barkDeviceKey: this.barkDeviceKey || "",
      webhookUrl: this.webhookUrl || "",
      status: this.status()
    };
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.updateConfig({ ...data, enabled: data.enabled ?? this.enabled });
    } catch {
      this.persist();
    }
  }

  persist() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify({
      enabled: this.enabled,
      barkServerUrl: this.barkServerUrl,
      barkDeviceKey: this.barkDeviceKey || "",
      webhookUrl: this.webhookUrl || ""
    }, null, 2));
  }

  async notifyTradeOpened(position) {
    return this.notifyTrade("trade_opened", position);
  }

  async notifyTradeClosed(trade) {
    return this.notifyTrade("trade_closed", trade);
  }

  async notifyTest() {
    return this.notifyTrade("trade_opened", {
      symbol: "ETHUSDT",
      side: "LONG",
      leverage: 20,
      margin: 42.8,
      unrealizedPnl: 0,
      rMultiple: 0
    });
  }

  async notifyTrade(event, trade) {
    const message = formatTradeMessage(event, trade);
    if (!this.enabled) {
      return { sent: false, reason: "disabled", message };
    }
    const jobs = [];
    if (this.barkDeviceKey) jobs.push(this.sendBark(message));
    if (this.webhookUrl) jobs.push(this.sendWebhook(event, message, trade));
    if (!jobs.length) {
      console.log(`[trade-notify] ${message.title}\n${message.body}`);
      return { sent: false, reason: "not-configured", message };
    }
    const results = await Promise.allSettled(jobs);
    return {
      sent: results.some((result) => result.status === "fulfilled"),
      results: results.map((result) => result.status === "fulfilled"
        ? result.value
        : { channel: "unknown", ok: false, error: result.reason?.message || String(result.reason) }),
      message
    };
  }

  async sendBark(message) {
    const response = await fetchWithTimeout(`${this.barkServerUrl}/${encodeURIComponent(this.barkDeviceKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: message.title,
        body: message.body,
        group: "PA Lens",
        level: "timeSensitive"
      })
    });
    return parseNotifyResponse("bark", response);
  }

  async sendWebhook(event, message, trade) {
    const response = await fetchWithTimeout(this.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event,
        title: message.title,
        body: message.body,
        trade,
        sentAt: Date.now()
      })
    });
    return parseNotifyResponse("webhook", response);
  }
}

export function formatOpenMessage(position) {
  return formatTradeMessage("trade_opened", position);
}

export function formatCloseMessage(trade) {
  return formatTradeMessage("trade_closed", trade);
}

export function formatTradeMessage(event, trade) {
  const action = event === "trade_closed" ? "平仓" : "开单";
  const pnl = event === "trade_closed" ? trade.pnl : trade.unrealizedPnl;
  const title = `PA Lens ${action} ${trade.symbol} ${sideText(trade.side)}`;
  const body = [
    `币种：${trade.symbol}`,
    `方向：${sideText(trade.side)}`,
    `倍数：${trade.leverage || 20}x`,
    `保证金：${money(trade.margin)} USDT`,
    `当前收益：${money(pnl)} USDT / ${money(trade.rMultiple)}R`
  ].join("\n");
  return { title, body };
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function parseNotifyResponse(channel, response) {
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    throw new Error(`${channel} notification failed: ${response.status} ${text}`);
  }
  return { channel, ok: true, status: response.status, data };
}

function sideText(side) {
  return side === "SHORT" ? "SHORT 做空" : "LONG 做多";
}

function money(value) {
  const number = Number(value || 0);
  return Math.abs(number) >= 1000
    ? number.toLocaleString("en-US", { maximumFractionDigits: 2 })
    : number.toFixed(Math.abs(number) < 10 ? 4 : 2);
}

function cleanString(value) {
  return String(value || "").trim();
}

function mask(value) {
  const text = cleanString(value);
  if (!text) return "";
  if (text.length <= 8) return "****";
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}
