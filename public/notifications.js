const statusEl = document.querySelector("#status");
const resultEl = document.querySelector("#result");
const serverUrlEl = document.querySelector("#serverUrl");
const deviceKeyEl = document.querySelector("#deviceKey");
const webhookUrlEl = document.querySelector("#webhookUrl");
const saveBtn = document.querySelector("#saveBtn");
const testBtn = document.querySelector("#testBtn");

async function loadConfig() {
  const response = await fetch("/api/notifications/config");
  const config = await response.json();
  serverUrlEl.value = config.barkServerUrl || "https://api.day.app";
  deviceKeyEl.value = config.barkDeviceKey || "";
  webhookUrlEl.value = config.webhookUrl || "";
  renderStatus(config.status || {});
}

function renderStatus(status) {
  const items = [
    ["通知", status.enabled ? "已开启" : "已关闭", status.enabled],
    ["Bark", status.barkConfigured ? `已配置 ${status.barkDeviceKeyMasked || ""}` : "未配置", status.barkConfigured],
    ["通道", status.channels?.length ? status.channels.join(" / ") : "无", Boolean(status.channels?.length)]
  ];
  statusEl.innerHTML = items.map(([label, value, ok]) => `
    <div class="metric">
      <span>${label}</span>
      <strong class="${ok ? "ok" : "bad"}">${value}</strong>
    </div>
  `).join("");
}

async function saveConfig() {
  resultEl.textContent = "保存中...";
  const response = await fetch("/api/notifications/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      barkServerUrl: serverUrlEl.value,
      barkDeviceKey: deviceKeyEl.value,
      webhookUrl: webhookUrlEl.value
    })
  });
  const data = await response.json();
  renderStatus(data);
  resultEl.textContent = JSON.stringify(data, null, 2);
}

async function sendTest() {
  resultEl.textContent = "发送中...";
  const response = await fetch("/api/notifications/test", { method: "POST" });
  const data = await response.json();
  resultEl.textContent = JSON.stringify(data, null, 2);
  await loadConfig();
}

saveBtn.addEventListener("click", saveConfig);
testBtn.addEventListener("click", sendTest);
loadConfig();
