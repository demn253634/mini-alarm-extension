// Отлучатор 3000 — UI попапа

const $ = (sel) => (String(sel).startsWith("#") ? document.querySelector(sel) : document.getElementById(sel));
const need = (id) => {
  const el = $(id);
  if (!el) console.error("[popup] element not found:", id);
  return el;
};

const sndWarn = () => need("sndWarn");
const sndEnd = () => need("sndEnd");

async function playWarn(){ try { await sndWarn()?.play(); } catch {} }
async function playEnd(){ try { await sndEnd()?.play(); } catch {} }

function toHM(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function toDMY(ts) {
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yy = d.getFullYear();
  const wd = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"][d.getDay()];
  return `${dd}.${mm}.${yy} (${wd})`;
}

function msToMMSS(ms) {
  if (ms < 0) ms = 0;
  const s = Math.ceil(ms / 1000);
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function pluralMin(m) {
  return `${m} минут${(m % 10 === 1 && m % 100 !== 11) ? "а" : (m % 10 >= 2 && m % 10 <= 4 && (m % 100 < 12 || m % 100 > 14)) ? "ы" : ""}`;
}

function setStatus(text) { need("status").textContent = text; }
function setActiveLabel(text) { need("activeLabel").textContent = text; }
function setCountdownText(text) { need("countdown").textContent = text; }
function setStopEnabled(on) {
  const b = need("btnStop");
  if (b) {
    b.disabled = !on;
    b.style.opacity = on ? "1" : ".6";
  }
}
function setTotalBold(mins) { need("totalLine").textContent = `Общее время отсутствия: ${pluralMin(mins)}.`; }

function fmtDateTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${dd}.${mm}.${yy} ${hh}:${mi}`;
}

let tickId = null;
let graphOpen = true;
const GRAPH_PANEL_OPEN_KEY = "graph_panel_open_v1";

async function drawActive() {
  const res = await chrome.runtime.sendMessage({ cmd: "getActive" });
  const active = res?.active || null;

  if (tickId) {
    clearInterval(tickId);
    tickId = null;
  }

  if (!active) {
    setActiveLabel("Таймер не запущен");
    setCountdownText("--:--");
    setStopEnabled(false);
    return;
  }

  setActiveLabel(`Активен: ${active.type} минут`);
  setStopEnabled(true);

  const update = () => {
    const rem = active.endTs - Date.now();
    setCountdownText(msToMMSS(rem));
    if (rem <= 0 && tickId) {
      clearInterval(tickId);
      tickId = null;
    }
  };

  update();
  tickId = setInterval(update, 200);
}

function buildReportData(log = []) {
  if (!Array.isArray(log) || !log.length) {
    return {
      text:
`Отсутствовал:
— 5 минут:
    (нет записей)
— 10 минут:
    (нет записей)

Общее время отсутствия: 0 минут.`,
      total: 0
    };
  }

  const items = [...log].sort((a, b) => a.start - b.start);
  const byDate = new Map();

  for (const ev of items) {
    const key = toDMY(ev.start);
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key).push(ev);
  }

  const lines = ["Отсутствовал:"];

  for (const [date, evs] of byDate) {
    const g5 = [];
    const g10 = [];
    let dayTotal = 0;

    lines.push("");
    lines.push(date);

    for (const ev of evs) {
      const mins = Math.round((ev.end - ev.start) / 60000);
      dayTotal += mins;
      const line = `    • ${toHM(ev.start)}–${toHM(ev.end)}`;
      if (ev.type === "5") g5.push(line);
      else g10.push(line);
    }

    lines.push(g5.length ? "    5 минут:" : "    5 минут: (нет)");
    if (g5.length) lines.push(...g5);

    lines.push(g10.length ? "    10 минут:" : "    10 минут: (нет)");
    if (g10.length) lines.push(...g10);

    lines.push("");
    lines.push(`Общее время отсутствия: ${pluralMin(dayTotal)}.`);
  }

  return { text: lines.join("\n"), total: null };
}

async function refreshReport() {
  const res = await chrome.runtime.sendMessage({ cmd: "getLog" });
  const log = res?.log || [];
  const { text, total } = buildReportData(log);
  need("reportArea").value = text;
  need("totalLine").textContent = total === null ? "" : `Общее время отсутствия: ${pluralMin(total)}.`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Отчёт скопирован");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      setStatus("Отчёт скопирован");
    } catch {
      setStatus("Не удалось скопировать");
    } finally {
      document.body.removeChild(ta);
    }
  }
}

async function startTimer(mins) {
  await chrome.runtime.sendMessage({ cmd: "syncFinalize" });
  const res = await chrome.runtime.sendMessage({ cmd: "startTimer", mins });
  if (!res?.ok) {
    setStatus("Не удалось запустить таймер");
    return false;
  }
  return true;
}

async function stopTimer() {
  const res = await chrome.runtime.sendMessage({ cmd: "stopTimer" });
  return !!res?.ok;
}

async function extend5() {
  const res = await chrome.runtime.sendMessage({ cmd: "extendTimer" });
  if (res?.ok && res.started) setStatus("Запущен таймер на 5 мин.");
  else if (res?.ok) setStatus("Таймер продлён на 5 минут");
  else setStatus("Не удалось продлить таймер");
  await drawActive();
}

function setGraphOpen(open) {
  graphOpen = !!open;
  const body = need("graphBody");
  if (body) body.hidden = !graphOpen;
  const btn = need("btnGraphClose");
  if (btn) btn.textContent = graphOpen ? "Скрыть" : "Показать";
  chrome.storage.local.set({ [GRAPH_PANEL_OPEN_KEY]: graphOpen }).catch(() => {});
}

async function restoreGraphOpenState() {
  const st = await chrome.storage.local.get([GRAPH_PANEL_OPEN_KEY]);
  setGraphOpen(st[GRAPH_PANEL_OPEN_KEY] !== false);
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function graphLabel(kind) {
  if (kind === "work") return "Работа";
  if (kind === "gray") return "Серые часы";
  if (kind === "break") return "Обед";
  return "Пусто";
}

function renderTimeline(slots = []) {
  const root = need("graphTimeline");
  root.innerHTML = "";

  if (!slots.length) {
    root.innerHTML = `<div class="empty-note">На сегодня интервалов не найдено.</div>`;
    return;
  }

  for (const slot of slots) {
    const el = document.createElement("div");
    el.className = `slot ${slot.kind}`;
    el.innerHTML = `
      <span class="slot-time">${slot.label || "—"}</span>
      <span class="slot-kind">${graphLabel(slot.kind)}</span>
    `;
    root.appendChild(el);
  }
}

function renderIntervals() {
  const root = need("graphIntervals");
  if (!root) return;
  root.innerHTML = "";
  root.hidden = true;
}

function renderGraphCache(cache, refreshMeta) {
  const summary = need("graphSummary");
  const nextReminder = need("graphNextReminder");
  const updatedAt = need("graphUpdatedAt");

  if (!cache) {
    summary.textContent = refreshMeta?.lastError || "Укажите ссылку на Google Sheets и номер строки сотрудника. Нажмите «Обновить», чтобы подтянуть график на сегодня.";
    nextReminder.textContent = "На сегодня напоминаний больше нет";
    updatedAt.textContent = refreshMeta?.lastSuccessTs ? fmtDateTime(refreshMeta.lastSuccessTs) : (refreshMeta?.lastAttemptTs ? fmtDateTime(refreshMeta.lastAttemptTs) : "—");
    renderTimeline([]);
    renderIntervals([]);
    return;
  }

  const employee = cache.employeeRow ? `Строка ${cache.employeeRow}` : "";
  const dateLabel = normalizeText(cache.dateLabel);
  summary.textContent = employee && dateLabel ? `${employee} • ${dateLabel}` : "График на сегодня загружен.";

  if (cache.nextReminder?.message && cache.nextReminder?.notifyTs) {
    nextReminder.textContent = `${fmtDateTime(cache.nextReminder.notifyTs)} — ${cache.nextReminder.message}`;
  } else {
    nextReminder.textContent = "На сегодня напоминаний больше нет";
  }

  updatedAt.textContent = cache.fetchedAt ? fmtDateTime(cache.fetchedAt) : (refreshMeta?.lastSuccessTs ? fmtDateTime(refreshMeta.lastSuccessTs) : "—");
  renderTimeline(cache.slots || []);
  renderIntervals(cache.intervals || []);
}

async function loadGraphState() {
  const res = await chrome.runtime.sendMessage({ cmd: "getGraphSettings" });
  const settings = res?.settings || {};
  need("graphUrl").value = settings.sheetUrl || "";
  need("graphEmployee").value = settings.employeeRow || "";
  renderGraphCache(res?.cache || null, res?.refresh || null);
  if (res?.refresh?.lastError) setStatus(res.refresh.lastError);
}

async function saveGraphSettings() {
  const sheetUrl = need("graphUrl").value.trim();
  const employeeRow = need("graphEmployee").value.trim();

  const res = await chrome.runtime.sendMessage({ cmd: "saveGraphSettings", sheetUrl, employeeRow });

  if (!res?.ok) {
    if (res?.settings) {
      need("graphUrl").value = res.settings.sheetUrl || "";
      need("graphEmployee").value = res.settings.employeeRow || "";
    }
    renderGraphCache(res?.cache || null, res?.refresh || null);
    setStatus(res?.error || "Не удалось сохранить график");
    return;
  }

  renderGraphCache(res.cache || null, res.refresh || null);
  setStatus("Настройки графика сохранены. Нажмите «Обновить».");
}

async function refreshGraph(force = true) {
  setStatus("Обновляю график на сегодня…");
  const res = await chrome.runtime.sendMessage({ cmd: "refreshGraph", force });
  if (!res?.ok) {
    renderGraphCache(res?.cache || null, res?.refresh || null);
    setStatus(res?.error || "Не удалось обновить график");
    return;
  }
  renderGraphCache(res.cache || null, res.refresh || null);
  setStatus("График обновлён");
}

async function openGraphSource() {
  const url = need("graphUrl").value.trim();
  if (!url) {
    setStatus("Сначала укажите ссылку на лист");
    return;
  }
  window.open(url, "_blank");
}

function init() {
  need("btn5")?.addEventListener("click", async () => { if (await startTimer(5)) { setStatus("Запущен таймер на 5 мин."); drawActive(); } });
  need("btn10")?.addEventListener("click", async () => { if (await startTimer(10)) { setStatus("Запущен таймер на 10 мин."); drawActive(); } });
  need("btnExtend")?.addEventListener("click", extend5);
  need("btnStop")?.addEventListener("click", async () => { if (await stopTimer()) { setStatus("Таймер отменён"); drawActive(); } });
  need("btnReport")?.addEventListener("click", refreshReport);
  need("btnCopy")?.addEventListener("click", async () => { const ta = need("reportArea"); if (!ta.value.trim()) await refreshReport(); await copyText(ta.value); });
  need("btnClear")?.addEventListener("click", async () => { const res = await chrome.runtime.sendMessage({ cmd: "clearLog" }); if (res?.ok) { await refreshReport(); setStatus("Журнал очищен"); } });

  restoreGraphOpenState();
  need("btnGraphClose")?.addEventListener("click", () => setGraphOpen(!graphOpen));
  need("btnGraphSave")?.addEventListener("click", saveGraphSettings);
  need("btnGraphRefresh")?.addEventListener("click", () => refreshGraph(true));
  need("btnGraphOpenSource")?.addEventListener("click", openGraphSource);

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.evt === "warn") playWarn();
    if (msg?.evt === "end") { playEnd(); refreshReport(); drawActive(); }
    if (msg?.evt === "graph_reminder" && msg?.reminder?.message) { setStatus(msg.reminder.message); loadGraphState(); }
  });

  chrome.runtime.sendMessage({ cmd: "syncFinalize" }).then(async () => {
    await refreshReport();
    await drawActive();
    await loadGraphState();
    setStatus("Готов");
  });
}

document.addEventListener("DOMContentLoaded", init);
