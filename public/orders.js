const summary = document.querySelector("#summary");
const body = document.querySelector("#ordersBody");
const emptyState = document.querySelector("#emptyState");
const refreshBtn = document.querySelector("#refreshBtn");
const failureReview = document.querySelector("#failureReview");
const orderFilter = document.querySelector("#orderFilter");
const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"];

let ws;
let reconnectTimer;
let latestAccount = null;
let latestReview = null;
let activeFilter = "all";

function money(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "--";
  const n = Number(value);
  return n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : n.toFixed(n < 10 ? 4 : 2);
}

function time(value) {
  if (!value) return "--";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

function ratio(trade) {
  const planned = trade.plannedR || Math.abs((trade.target - trade.entry) / Math.max(Math.abs(trade.entry - trade.stop), Number.EPSILON));
  return `1:${money(planned)}`;
}

function pnlTone(value) {
  return Number(value) >= 0 ? "green" : "red";
}

async function loadOrders() {
  const [accountResponse, reviewResponse] = await Promise.all([
    fetch("/api/paper/account"),
    fetch("/api/review/failures")
  ]);
  const account = await accountResponse.json();
  latestReview = reviewResponse.ok ? await reviewResponse.json() : latestReview;
  renderAccount(account);
  renderFailureReview(latestReview);
}

function renderAccount(account) {
  latestAccount = account;
  renderSummary(latestAccount);
  renderOrders(latestAccount.trades || []);
  renderFailureReview(latestReview);
}

function renderSummary(account) {
  const positions = account.openPositions || (account.openPosition ? [account.openPosition] : []);
  const open = positions[0];
  const items = [
    ["模拟权益", `${money(account.equity)} USDT`],
    ["已实现盈亏", `${money(account.realizedPnl)} USDT`],
    ["浮动盈亏", `${money(account.unrealizedPnl)} USDT`],
    ["持仓数量", `${positions.length} / ${SYMBOLS.length}`],
    ["合约杠杆", positions.length ? `${positions[0].leverage || 20}x` : "20x"],
    ["保证金", positions.length ? `${money(positions.reduce((sum, item) => sum + Number(item.margin || 0), 0))} USDT` : "--"]
  ];
  summary.innerHTML = items.map(([label, value]) => `
    <div class="card">
      <span>${label}</span>
      <strong>${value}</strong>
    </div>
  `).join("");
}

function renderOrders(trades) {
  const filtered = filterTrades(trades);
  emptyState.style.display = filtered.length ? "none" : "block";
  emptyState.textContent = emptyMessage(trades.length, filtered.length);
  body.innerHTML = filtered.map((trade) => {
    const isOpen = trade.status === "open";
    const pnl = isOpen ? trade.unrealizedPnl : trade.pnl;
    const currentPrice = trade.currentPrice ?? (isOpen ? trade.entry : trade.exit);
    return `
      <tr>
        <td>${time(trade.openedAt)}</td>
        <td><strong>${trade.symbol}</strong></td>
        <td><span class="pill ${trade.side === "LONG" ? "green" : "red"}">${trade.side}</span></td>
        <td><span class="pill ${isOpen ? "blue" : pnlTone(pnl)}">${isOpen ? "持仓中" : "已平仓"}</span></td>
        <td><span class="pill blue">${trade.leverage || 20}x</span></td>
        <td>${money(trade.entry)}</td>
        <td>${money(trade.stop)}</td>
        <td>${money(trade.target)}</td>
        <td><strong>${money(currentPrice)}</strong></td>
        <td>${money(trade.margin)} USDT</td>
        <td>${money(trade.notional)} USDT</td>
        <td><strong>${ratio(trade)}</strong></td>
        <td><span class="pill ${pnlTone(trade.rMultiple)}">${money(trade.rMultiple)}R</span></td>
        <td><strong style="color:var(--${pnlTone(pnl)})">${money(pnl)} USDT</strong></td>
        <td>${isOpen ? `<button class="button close-order" type="button" data-id="${trade.id}" data-symbol="${trade.symbol}">平仓</button>` : "--"}</td>
        <td class="failure">${trade.failureReason || (isOpen ? trade.stopModel || "结构外侧健康止损" : "按计划结束")}</td>
      </tr>
    `;
  }).join("");
  body.querySelectorAll(".close-order").forEach((button) => {
    button.addEventListener("click", () => closeOrder(button.dataset.id, button.dataset.symbol));
  });
}

function filterTrades(trades) {
  if (activeFilter === "profit") return trades.filter((trade) => tradePnl(trade) > 0);
  if (activeFilter === "loss") return trades.filter((trade) => tradePnl(trade) < 0);
  return trades;
}

function tradePnl(trade) {
  return Number(trade.status === "open" ? trade.unrealizedPnl : trade.pnl);
}

function emptyMessage(total, visible) {
  if (!total) return "暂无订单。";
  if (!visible && activeFilter === "profit") return "当前没有盈利订单。";
  if (!visible && activeFilter === "loss") return "当前没有亏损订单。";
  return "暂无订单。";
}

function renderFailureReview(data) {
  if (!failureReview) return;
  const reviewSummary = data?.summary || {};
  const latest = data?.latestReview;
  const failures = data?.recentFailures || [];
  const suggestions = latest?.suggestions?.length ? latest.suggestions : ["暂无亏损样本，系统会在亏损平仓后自动记录并复查。"];
  const topCategory = reviewSummary.topCategory ? `${categoryName(reviewSummary.topCategory.key)} / ${reviewSummary.topCategory.count} 次` : "--";
  const topSymbol = reviewSummary.topSymbol ? `${reviewSummary.topSymbol.key} / ${reviewSummary.topSymbol.count} 次` : "--";
  const optimization = latest?.optimization?.reason || "等待下一次亏损复查后评估参数。";

  failureReview.innerHTML = `
    <div>
      <div class="review-head">
        <h2>失败复盘数据库</h2>
        <button class="button" id="runReviewBtn" type="button">立即复查</button>
      </div>
      <div class="review-grid">
        <div class="metric"><span>亏损样本</span><strong>${reviewSummary.totalFailures || 0}</strong></div>
        <div class="metric"><span>累计亏损</span><strong>${money(reviewSummary.totalLoss || 0)} USDT</strong></div>
        <div class="metric"><span>高频原因</span><strong>${topCategory}</strong></div>
        <div class="metric"><span>高频品种</span><strong>${topSymbol}</strong></div>
      </div>
    </div>
    <div>
      <div class="review-head">
        <h2>复查建议</h2>
        <span class="pill blue">${latest ? time(latest.reviewedAt) : "等待数据"}</span>
      </div>
      <ul class="review-list">
        ${suggestions.map((item) => `<li class="review-item">${item}</li>`).join("")}
        <li class="review-item"><strong>参数优化：</strong>${optimization}</li>
        ${failures.slice(0, 3).map((item) => `
          <li class="review-item"><strong>${item.symbol} ${item.side}</strong> ${categoryName(item.category)}，${item.reason || "亏损平仓"}，${money(item.rMultiple)}R</li>
        `).join("")}
      </ul>
    </div>
  `;

  document.querySelector("#runReviewBtn")?.addEventListener("click", runFailureReview);
}

async function runFailureReview() {
  const response = await fetch("/api/review/failures/run", { method: "POST" });
  if (!response.ok) return;
  latestReview = {
    ...(latestReview || {}),
    latestReview: await response.json()
  };
  await loadOrders();
}

function categoryName(value) {
  const names = {
    stop_hit: "触发止损",
    manual_adverse: "逆向手动平仓",
    loss_close: "亏损平仓"
  };
  return names[value] || value || "--";
}

refreshBtn.addEventListener("click", loadOrders);

orderFilter?.querySelectorAll("button").forEach((button) => {
  button.addEventListener("click", () => {
    activeFilter = button.dataset.filter || "all";
    orderFilter.querySelectorAll("button").forEach((item) => {
      item.classList.toggle("active", item === button);
    });
    renderOrders(latestAccount?.trades || []);
  });
});

async function closeOrder(id, symbol) {
  const response = await fetch("/api/paper/close", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, symbol, reason: "manual" })
  });
  const account = await response.json();
  if (!response.ok) {
    alert(account.error || "平仓失败");
    return;
  }
  renderAccount(account);
  await loadOrders();
}

function connectOrdersStream() {
  if (ws) ws.close();
  ws = new WebSocket(`${window.location.origin.replace("http", "ws")}/ws`);

  ws.addEventListener("open", () => {
    clearTimeout(reconnectTimer);
    ws.send(JSON.stringify({ type: "subscribe", symbols: SYMBOLS }));
  });

  ws.addEventListener("message", (event) => {
    const data = JSON.parse(event.data);
    if (data.type === "paperAccount" && data.account) {
      renderAccount(data.account);
    }
    if (data.type === "failureReview") {
      latestReview = {
        ...(latestReview || {}),
        summary: data.summary,
        latestReview: data.review
      };
      renderFailureReview(latestReview);
    }
  });

  ws.addEventListener("close", scheduleReconnect);
  ws.addEventListener("error", scheduleReconnect);
}

function scheduleReconnect() {
  if (ws) {
    ws.onclose = null;
    ws.onerror = null;
    ws = null;
  }
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectOrdersStream, 1500);
}

loadOrders();
connectOrdersStream();
setInterval(loadOrders, 10000);
