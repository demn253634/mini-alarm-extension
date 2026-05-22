// Отлучатор 3000 — service worker (MV3)

const LOG_KEY = "absence_log_v1";           // [{type:"5"|"10", start:Number, end:Number}]
const ACTIVE_KEY = "active_timer_v1";       // {type,startTs,endTs,warned} | null
const LOG_RETENTION_DAYS = 31;

const GRAPH_SETTINGS_KEY = "graph_settings_v2";   // {sheetUrl, employeeRow}
const GRAPH_CACHE_KEY = "graph_cache_v2";         // parsed schedule for today
const GRAPH_REFRESH_KEY = "graph_refresh_v2";     // {lastAttemptTs,lastSuccessTs,lastError}
const GRAPH_ALARM_PREFIX = "graph_notice::";
const GRAPH_DAILY_ALARM = "graph_daily_refresh";
const GRAPH_TIMEZONE = "Europe/Moscow";

const ICON = chrome.runtime.getURL("icon-128.png");

const MONTH_STEMS = ["январ", "феврал", "март", "апрел", "май", "июн", "июл", "август", "сентябр", "октябр", "ноябр", "декабр"];
const BG_WORK = new Set(["B7E1CD", "EAD1DC", "FF0000"]);
const BG_GRAY = new Set(["CCCCCC"]);
const BG_EMPTY = new Set(["FFFFFF", "000000", "EFEFEF", ""]);

async function ensureOffscreen() {
  if (chrome.offscreen?.hasDocument) {
    const has = await chrome.offscreen.hasDocument();
    if (has) return;
  }
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["AUDIO_PLAYBACK"],
    justification: "Play alarm sounds when popup is closed"
  });
}

async function playOffscreen(kind) {
  try {
    await ensureOffscreen();
    await chrome.runtime.sendMessage({ offscreen: "play", kind }).catch(() => {});
    setTimeout(async () => {
      try {
        if (chrome.offscreen?.hasDocument) {
          const opened = await chrome.offscreen.hasDocument();
          if (opened) await chrome.offscreen.closeDocument().catch(() => {});
        }
      } catch {}
    }, 8000);
  } catch (e) {
    console.warn("[offscreen] error:", e);
  }
}

async function getState() {
  const st = await chrome.storage.local.get([
    LOG_KEY,
    ACTIVE_KEY,
    GRAPH_SETTINGS_KEY,
    GRAPH_CACHE_KEY,
    GRAPH_REFRESH_KEY
  ]);
  return {
    log: Array.isArray(st[LOG_KEY]) ? st[LOG_KEY] : [],
    active: st[ACTIVE_KEY] ?? null,
    graphSettings: st[GRAPH_SETTINGS_KEY] ?? { sheetUrl: "", employeeRow: "" },
    graphCache: st[GRAPH_CACHE_KEY] ?? null,
    graphRefresh: st[GRAPH_REFRESH_KEY] ?? null
  };
}

async function setState(patch) {
  return chrome.storage.local.set(patch);
}

function getLogRetentionCutoff(nowTs = Date.now()) {
  const d = new Date(nowTs);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (LOG_RETENTION_DAYS - 1));
  return d.getTime();
}

function pruneLogItems(log, nowTs = Date.now()) {
  if (!Array.isArray(log) || !log.length) return [];
  const cutoff = getLogRetentionCutoff(nowTs);
  return log
    .filter((item) => Number.isFinite(item?.start) && Number.isFinite(item?.end))
    .filter((item) => item.end >= cutoff)
    .sort((a, b) => a.start - b.start);
}

async function syncLogRetention(nowTs = Date.now()) {
  const st = await chrome.storage.local.get([LOG_KEY]);
  const current = Array.isArray(st[LOG_KEY]) ? st[LOG_KEY] : [];
  const pruned = pruneLogItems(current, nowTs);
  if (pruned.length !== current.length) {
    await chrome.storage.local.set({ [LOG_KEY]: pruned });
  }
  return pruned;
}

async function pushLogItem(item) {
  const { log } = await getState();
  const nextLog = pruneLogItems([...(Array.isArray(log) ? log : []), item]);
  await setState({ [LOG_KEY]: nextLog });
}

function typeByDuration(startTs, endTs) {
  const mins = Math.round((endTs - startTs) / 60000);
  return mins >= 10 ? "10" : "5";
}

async function finalizeIfOverdue() {
  const { active } = await getState();
  if (!active) return false;
  if (Date.now() >= active.endTs) {
    const t = typeByDuration(active.startTs, active.endTs);
    await pushLogItem({ type: t, start: active.startTs, end: active.endTs });
    await setState({ [ACTIVE_KEY]: null });
    chrome.alarms.clear("alarm_warn");
    chrome.alarms.clear("alarm_end");
    return true;
  }
  return false;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function getTzParts(ts = Date.now(), timeZone = GRAPH_TIMEZONE) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(ts))) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second)
  };
}

function getMoscowDateKey(ts = Date.now()) {
  const p = getTzParts(ts, GRAPH_TIMEZONE);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function buildMoscowTimestamp(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour - 3, minute, 0, 0);
}

function nextMoscowRefreshTs() {
  const now = getTzParts(Date.now(), GRAPH_TIMEZONE);
  return buildMoscowTimestamp(now.year, now.month, now.day + 1, 0, 10);
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeName(value) {
  return normalizeText(value).toLowerCase();
}

function parseSheetMeta(url) {
  const raw = String(url || "").trim();
  if (!raw) throw new Error("Не указана ссылка на Google Sheets.");

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Ссылка на график некорректна.");
  }

  const match = parsed.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!match?.[1]) throw new Error("Не удалось определить ID таблицы.");

  let gid = parsed.searchParams.get("gid") || "";
  if (!gid && parsed.hash) {
    const hashMatch = parsed.hash.match(/gid=(\d+)/);
    if (hashMatch?.[1]) gid = hashMatch[1];
  }

  return { spreadsheetId: match[1], gid };
}

function buildWorkbookExportUrls(sheetUrl) {
  const { spreadsheetId, gid } = parseSheetMeta(sheetUrl);
  const gidPart = gid ? `&gid=${gid}` : "";
  return [
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=xlsx${gidPart}`,
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?exportFormat=xlsx&format=xlsx${gidPart}`,
    `https://docs.google.com/spreadsheets/export?exportFormat=xlsx&format=xlsx&id=${spreadsheetId}${gidPart}`
  ];
}

function buildHtmlExportUrl(sheetUrl) {
  const { spreadsheetId, gid } = parseSheetMeta(sheetUrl);
  const gidPart = gid ? `&gid=${gid}` : "";
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=html${gidPart}`;
}

function normalizeColor(value) {
  const raw = String(value || "").trim().toUpperCase();
  if (!raw || raw === "TRANSPARENT" || raw === "NONE") return "";
  const hex = raw.startsWith("#") ? raw.slice(1) : raw;
  if (/^[0-9A-F]{8}$/.test(hex)) return hex.slice(2);
  if (/^[0-9A-F]{6}$/.test(hex)) return hex;
  return "";
}

function rgbToHex(str) {
  const m = String(str || "").match(/rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return "";
  return [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase();
}

function cssColorToHex(str) {
  const s = String(str || "").trim();
  if (!s) return "";
  if (s.startsWith("#")) return normalizeColor(s);
  if (/^rgba?/i.test(s)) return rgbToHex(s);
  if (/^(white)$/i.test(s)) return "FFFFFF";
  if (/^(black)$/i.test(s)) return "000000";
  if (/^(gray|grey)$/i.test(s)) return "808080";
  return "";
}

function excelSerialToDate(serial) {
  const ms = Math.round((Number(serial) - 25569) * 86400 * 1000);
  return new Date(ms);
}

function findEndOfCentralDirectory(view) {
  const min = Math.max(0, view.byteLength - 65557);
  for (let i = view.byteLength - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) return i;
  }
  throw new Error("Не удалось прочитать XLSX-архив.");
}

async function unzipEntries(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const decoder = new TextDecoder("utf-8");
  const eocd = findEndOfCentralDirectory(view);
  const total = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const entries = new Map();

  let offset = cdOffset;
  for (let i = 0; i < total; i += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("Структура XLSX-архива повреждена.");
    }

    const compression = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const fileNameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);

    const fileNameBytes = new Uint8Array(arrayBuffer, offset + 46, fileNameLength);
    const fileName = decoder.decode(fileNameBytes);

    const localSig = view.getUint32(localHeaderOffset, true);
    if (localSig !== 0x04034b50) throw new Error("Локальный заголовок XLSX повреждён.");

    const localNameLength = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const slice = arrayBuffer.slice(dataStart, dataStart + compressedSize);

    let content;
    if (compression === 0) {
      content = slice;
    } else if (compression === 8) {
      const ds = new DecompressionStream("deflate-raw");
      const stream = new Blob([slice]).stream().pipeThrough(ds);
      content = await new Response(stream).arrayBuffer();
    } else {
      throw new Error(`Неподдерживаемый тип сжатия XLSX: ${compression}`);
    }

    entries.set(fileName, content);
    offset += 46 + fileNameLength + extraLength + commentLength;
  }

  return entries;
}


function decodeXmlEntries(entries) {
  const decoder = new TextDecoder("utf-8");
  const textEntries = {};
  for (const [name, buf] of entries.entries()) {
    if (/\.xml$/i.test(name) || /\.rels$/i.test(name)) {
      textEntries[name] = decoder.decode(buf);
    }
  }
  return textEntries;
}

async function parseWorkbookViaOffscreen(textEntries, today) {
  await ensureOffscreen();
  const response = await chrome.runtime.sendMessage({
    offscreen: "parseWorkbookXml",
    textEntries,
    today
  }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
  if (!response?.ok || !response?.parsed) {
    throw new Error(response?.error || "Не удалось разобрать XLSX во вспомогательном окне.");
  }
  return response.parsed;
}

function parseXml(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("Не удалось разобрать XML таблицы.");
  }
  return doc;
}

function xmlNodes(node, localName) {
  return Array.from(node.getElementsByTagNameNS("*", localName));
}

function textOf(node) {
  return node?.textContent || "";
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (const ch of letters) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

function cellRefToCoords(ref) {
  const match = String(ref || "").match(/^([A-Z]+)(\d+)$/i);
  if (!match) return null;
  return { row: Number(match[2]) - 1, col: colLettersToIndex(match[1].toUpperCase()) };
}

function parseSharedStrings(doc) {
  return xmlNodes(doc, "si").map((si) => xmlNodes(si, "t").map((t) => textOf(t)).join(""));
}

function getBuiltinNumFmtCode(id) {
  const map = { 14: "m/d/yyyy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "m/d/yyyy h:mm", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0" };
  return map[id] || "";
}

function kindFromNumFmtCode(code) {
  const normalized = String(code || "").toLowerCase();
  if (!normalized) return "";
  const stripped = normalized.replace(/\[[^\]]+\]/g, "").replace(/\./g, "").replace(/"[^"]*"/g, "");
  const hasTime = /h|s|am\/pm/.test(stripped);
  const hasDateCore = /y|d/.test(stripped);
  if (hasTime && !hasDateCore) return "time";
  if (hasDateCore && !hasTime) return "date";
  if (hasDateCore && hasTime) return "datetime";
  return "";
}

function parseStyles(doc) {
  const numFmtMap = new Map();
  for (const numFmt of xmlNodes(doc, "numFmt")) {
    numFmtMap.set(Number(numFmt.getAttribute("numFmtId")), numFmt.getAttribute("formatCode") || "");
  }

  const fills = xmlNodes(doc, "fill").map((fill) => {
    const fg = xmlNodes(fill, "fgColor")[0];
    const bg = xmlNodes(fill, "bgColor")[0];
    const rgb = fg?.getAttribute("rgb") || bg?.getAttribute("rgb") || "";
    return normalizeColor(rgb);
  });

  const xfNodes = xmlNodes(doc, "cellXfs")[0] ? xmlNodes(xmlNodes(doc, "cellXfs")[0], "xf") : xmlNodes(doc, "xf");
  const xfs = xfNodes.map((xf) => {
    const fillId = Number(xf.getAttribute("fillId") || 0);
    const numFmtId = Number(xf.getAttribute("numFmtId") || 0);
    const formatCode = numFmtMap.get(numFmtId) || getBuiltinNumFmtCode(numFmtId);
    return { bg: fills[fillId] || "", kind: kindFromNumFmtCode(formatCode) };
  });

  return { xfs };
}

function convertCellValue(raw, type, style, sharedStrings, cellNode) {
  if (type === "s") return sharedStrings[Number(raw || 0)] || "";
  if (type === "inlineStr") return xmlNodes(cellNode, "t").map((t) => textOf(t)).join("");
  if (type === "str") return raw || "";
  if (type === "b") return raw === "1" ? "TRUE" : "FALSE";

  const num = Number(raw);
  if (!Number.isFinite(num)) return raw || "";

  if (style?.kind === "date" || style?.kind === "datetime") {
    const d = excelSerialToDate(num);
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
  }

  if (style?.kind === "time") {
    const d = excelSerialToDate(num);
    const hh = d.getHours();
    const mm = d.getMinutes();
    return `${pad2(hh)}:${pad2(mm)}`;
  }

  return String(raw ?? "");
}

function parseWorksheetToGrid(xmlText, sharedStrings, styles) {
  const doc = parseXml(xmlText);
  const root = xmlNodes(doc, "worksheet")[0] || doc.documentElement;
  const grid = [];
  let maxRow = 0;
  let maxCol = 0;

  for (const rowNode of xmlNodes(root, "row")) {
    for (const cell of Array.from(rowNode.children).filter((el) => el.localName === "c")) {
      const ref = cell.getAttribute("r");
      const coords = cellRefToCoords(ref);
      if (!coords) continue;
      const { row, col } = coords;
      if (!grid[row]) grid[row] = [];
      const styleIdx = Number(cell.getAttribute("s") || 0);
      const style = styles.xfs[styleIdx] || { bg: "", kind: "" };
      const type = cell.getAttribute("t") || "";
      const valueNode = xmlNodes(cell, "v")[0];
      const raw = textOf(valueNode);
      const text = normalizeText(convertCellValue(raw, type, style, sharedStrings, cell));
      grid[row][col] = { text, bg: style.bg || "" };
      if (row > maxRow) maxRow = row;
      if (col > maxCol) maxCol = col;
    }
  }

  for (const merge of xmlNodes(root, "mergeCell")) {
    const ref = merge.getAttribute("ref") || "";
    const parts = ref.split(":");
    if (parts.length !== 2) continue;
    const start = cellRefToCoords(parts[0]);
    const end = cellRefToCoords(parts[1]);
    if (!start || !end) continue;
    const source = grid[start.row]?.[start.col];
    if (!source) continue;
    for (let r = start.row; r <= end.row; r += 1) {
      if (!grid[r]) grid[r] = [];
      for (let c = start.col; c <= end.col; c += 1) {
        if (!grid[r][c]) grid[r][c] = { ...source };
      }
    }
    if (end.row > maxRow) maxRow = end.row;
    if (end.col > maxCol) maxCol = end.col;
  }

  return { grid, maxRow, maxCol };
}

function parseWorkbookEntries(entries) {
  const decoder = new TextDecoder("utf-8");
  const readText = (name) => {
    const buf = entries.get(name);
    if (!buf) throw new Error(`В XLSX не найден файл ${name}`);
    return decoder.decode(buf);
  };

  const workbookDoc = parseXml(readText("xl/workbook.xml"));
  const relsDoc = parseXml(readText("xl/_rels/workbook.xml.rels"));
  const stylesDoc = parseXml(readText("xl/styles.xml"));
  const sharedStringsDoc = entries.has("xl/sharedStrings.xml") ? parseXml(readText("xl/sharedStrings.xml")) : null;

  const relMap = new Map();
  for (const rel of xmlNodes(relsDoc, "Relationship")) relMap.set(rel.getAttribute("Id"), rel.getAttribute("Target"));

  const sheets = xmlNodes(workbookDoc, "sheet").map((sheet) => ({
    name: sheet.getAttribute("name") || "",
    state: sheet.getAttribute("state") || "visible",
    target: relMap.get(sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") || sheet.getAttribute("r:id") || "") || ""
  }));

  const sharedStrings = sharedStringsDoc ? parseSharedStrings(sharedStringsDoc) : [];
  const styles = parseStyles(stylesDoc);
  return { sheets, sharedStrings, styles, readText };
}

function chooseScheduleSheet(workbook, today) {
  const yearTail = String(today.year).slice(-2);
  const monthStem = MONTH_STEMS[today.month - 1] || "";
  const visible = workbook.sheets.filter((sheet) => sheet.state !== "hidden");

  const scored = visible.map((sheet) => {
    const name = normalizeName(sheet.name);
    let score = 0;
    if (name.includes("график")) score += 20;
    if (monthStem && name.includes(monthStem)) score += 50;
    if (yearTail && name.includes(yearTail)) score += 15;
    if (name.includes("шаблон")) score -= 30;
    return { sheet, score };
  }).sort((a, b) => b.score - a.score);

  const winner = scored[0]?.sheet;
  if (!winner?.target) throw new Error("Не удалось определить лист с графиком.");
  return winner;
}

function parseHourText(text) {
  const value = normalizeText(text).replace(/\./g, ":");
  const match = value.match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute, text: `${pad2(hour)}:${pad2(minute)}` };
}


function parseDateText(text, yearHint, monthHint) {
  const value = normalizeText(text).toLowerCase();
  if (!value) return null;

  const monthMap = {
    янв: 1, январ: 1, января: 1,
    фев: 2, феврал: 2, февраля: 2,
    мар: 3, март: 3, марта: 3,
    апр: 4, апрел: 4, апреля: 4,
    май: 5, мая: 5,
    июн: 6, июня: 6,
    июл: 7, июля: 7,
    авг: 8, август: 8, августа: 8,
    сен: 9, сент: 9, сентябр: 9, сентября: 9,
    окт: 10, октябр: 10, октября: 10,
    ноя: 11, ноябр: 11, ноября: 11,
    дек: 12, декабр: 12, декабря: 12
  };

  let m = value.match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (day < 1 || day > 31 || month < 1 || month > 12) return null;
    let year = Number(m[3] || yearHint || new Date().getFullYear());
    if (year < 100) year += 2000;
    return { day, month, year };
  }

  m = value.match(/^(\d{1,2})\s+([а-яa-z]+)$/i);
  if (m) {
    const day = Number(m[1]);
    const key6 = m[2].slice(0, 6);
    const key3 = m[2].slice(0, 3);
    const month = monthMap[key6] || monthMap[key3] || monthHint || null;
    if (!month || day < 1 || day > 31) return null;
    return { day, month: Number(month), year: Number(yearHint || new Date().getFullYear()) };
  }

  return null;
}

function safeCell(grid, row, col) {
  return grid[row]?.[col] || { text: "", bg: "" };
}

function detectHeaderRows(grid, maxRow, today) {
  const weekdayWords = new Set(["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"]);
  const candidates = [];
  let hourRow = -1;
  let hourScore = -1;

  for (let r = 0; r <= Math.min(maxRow, 12); r += 1) {
    let dates = 0;
    let times = 0;
    let weekdaysBelow = 0;
    let sameMonthDates = 0;
    const row = grid[r] || [];
    const rowBelow = grid[r + 1] || [];
    const width = Math.max(row.length, rowBelow.length);

    for (let c = 0; c < width; c += 1) {
      const cell = row[c];
      const below = rowBelow[c];

      if (cell?.text && parseHourText(cell.text)) times += 1;

      const parsedDate = cell?.text ? parseDateText(cell.text, today.year, today.month) : null;
      if (!parsedDate) continue;

      dates += 1;
      if (parsedDate.month === today.month) sameMonthDates += 1;

      const belowText = normalizeText(below?.text || "").toLowerCase();
      if (weekdayWords.has(belowText)) weekdaysBelow += 1;
    }

    if (times > hourScore) {
      hourScore = times;
      hourRow = r;
    }

    if (dates > 0) {
      candidates.push({
        row: r,
        dates,
        score: dates * 10 + weekdaysBelow * 50 + sameMonthDates * 5
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.row - b.row);

  const dateRow = candidates[0]?.row ?? -1;
  const dateScore = candidates[0]?.dates ?? 0;

  if (dateRow < 0 || dateScore < 1) {
    throw new Error("Не удалось найти строку с датами в графике.");
  }

  if (hourRow < 0 || hourScore < 2 || hourRow <= dateRow) {
    const fallbackRows = [dateRow + 3, dateRow + 2, dateRow + 1, dateRow + 4].filter((r) => r >= 0 && r <= maxRow);
    for (const r of fallbackRows) {
      let times = 0;
      const row = grid[r] || [];
      for (const cell of row) {
        if (parseHourText(cell?.text)) times += 1;
      }
      if (times >= 2) {
        hourRow = r;
        hourScore = times;
        break;
      }
    }
  }

  if (hourRow < 0 || hourScore < 2) {
    throw new Error("Не удалось найти строку с часами в графике.");
  }

  return { dateRow, hourRow };
}

function findEmployeeRow(grid, maxRow, employeeRow) {
  const rowNumber = Number(employeeRow);
  if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > maxRow + 1) {
    throw new Error("Укажите корректный номер строки сотрудника.");
  }
  return rowNumber - 1;
}


function buildDateMap(grid, maxCol, dateRow, today) {
  const map = new Array(maxCol + 1).fill(null);
  let currentDate = null;

  for (let c = 0; c <= maxCol; c += 1) {
    const parsed = parseDateText(safeCell(grid, dateRow, c).text, today.year, today.month);
    if (parsed) currentDate = parsed;
    map[c] = currentDate;
  }

  return map;
}

function classifyCell(cell) {
  const text = normalizeText(cell.text).toLowerCase();
  const bg = normalizeColor(cell.bg);
  if (!text && BG_GRAY.has(bg)) return "gray";
  if (text === "вых" || text === "выходной" || text === "от") return "off";
  if (BG_WORK.has(bg)) return "work";
  if (text && text !== "0") return "work";
  if (bg === "") return "unknown";
  if (BG_EMPTY.has(bg)) return "empty";
  return "empty";
}


function buildDaySlots(grid, maxCol, dateRow, hourRow, employeeRow, today) {
  const slots = [];
  const dateMap = buildDateMap(grid, maxCol, dateRow, today);

  for (let c = 0; c <= maxCol; c += 1) {
    const dateInfo = dateMap[c];
    if (!dateInfo) continue;
    if (dateInfo.year !== today.year || dateInfo.month !== today.month || dateInfo.day !== today.day) continue;

    const hourInfo = parseHourText(safeCell(grid, hourRow, c).text);
    if (!hourInfo) continue;

    const cell = safeCell(grid, employeeRow, c);
    slots.push({
      col: c,
      label: hourInfo.text,
      startTs: buildMoscowTimestamp(today.year, today.month, today.day, hourInfo.hour, hourInfo.minute),
      text: cell.text,
      bg: normalizeColor(cell.bg),
      kind: classifyCell(cell)
    });
  }
  return slots.sort((a, b) => a.startTs - b.startTs);
}

function markBreaks(slots) {
  const result = slots.map((slot) => ({ ...slot }));
  const activeIndexes = result
    .map((slot, idx) => (slot.kind === "work" || slot.kind === "gray") ? idx : -1)
    .filter((idx) => idx >= 0);
  if (!activeIndexes.length) return result.map((slot) => ({ ...slot, kind: "off" }));

  const first = activeIndexes[0];
  const last = activeIndexes[activeIndexes.length - 1];

  const nearestActiveKindLeft = (index) => {
    for (let i = index - 1; i >= first; i -= 1) {
      if (result[i].kind === "work" || result[i].kind === "gray") return result[i].kind;
    }
    return "";
  };

  const nearestActiveKindRight = (index) => {
    for (let i = index + 1; i <= last; i += 1) {
      if (result[i].kind === "work" || result[i].kind === "gray") return result[i].kind;
    }
    return "";
  };

  for (let i = 0; i < result.length; i += 1) {
    if (result[i].kind === "unknown") {
      if (i <= first || i >= last) {
        result[i].kind = "off";
        continue;
      }

      const leftKind = nearestActiveKindLeft(i);
      const rightKind = nearestActiveKindRight(i);
      result[i].kind = leftKind || rightKind || "off";
      continue;
    }

    if (result[i].kind !== "empty") continue;
    if (i > first && i < last) result[i].kind = "break";
    else result[i].kind = "off";
  }
  return result;
}

function intervalLabel(kind) {
  if (kind === "work") return "Работа";
  if (kind === "gray") return "Серые часы";
  if (kind === "break") return "Обед";
  return "Пусто";
}

function formatMoscowHM(ts) {
  const parts = getTzParts(ts, GRAPH_TIMEZONE);
  return `${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

function buildIntervals(slots) {
  const items = slots.filter((slot) => slot.kind === "work" || slot.kind === "gray" || slot.kind === "break");
  if (!items.length) return [];

  const intervals = [];
  let current = null;
  for (let i = 0; i < items.length; i += 1) {
    const slot = items[i];
    const nextSlot = items[i + 1];
    const slotEndTs = nextSlot ? nextSlot.startTs : slot.startTs + 60 * 60 * 1000;

    if (!current || current.kind !== slot.kind || current.endTs !== slot.startTs) {
      current = { kind: slot.kind, startTs: slot.startTs, endTs: slotEndTs };
      intervals.push(current);
    } else {
      current.endTs = slotEndTs;
    }
  }

  return intervals.map((item) => ({ ...item, label: intervalLabel(item.kind), startLabel: formatMoscowHM(item.startTs), endLabel: formatMoscowHM(item.endTs) }));
}

function buildReminderEvents(intervals) {
  const reminders = [];

  for (const item of intervals) {
    if (item.kind === "work") {
      reminders.push({
        kind: "work",
        title: "Отлучатор 3000",
        message: "Через пять минут у вас начинаются рабочие часы.",
        notifyTs: item.startTs - 5 * 60 * 1000,
        atTs: item.startTs,
        notifyLabel: formatMoscowHM(item.startTs - 5 * 60 * 1000),
        atLabel: formatMoscowHM(item.startTs)
      });
    }
    if (item.kind === "break") {
      reminders.push({
        kind: "break",
        title: "Отлучатор 3000",
        message: "Через пять минут у вас обед.",
        notifyTs: item.startTs - 5 * 60 * 1000,
        atTs: item.startTs,
        notifyLabel: formatMoscowHM(item.startTs - 5 * 60 * 1000),
        atLabel: formatMoscowHM(item.startTs)
      });
    }
    if (item.kind === "gray") {
      reminders.push({
        kind: "gray",
        title: "Отлучатор 3000",
        message: "Через пять минут у вас начинаются серые часы.",
        notifyTs: item.startTs - 5 * 60 * 1000,
        atTs: item.startTs,
        notifyLabel: formatMoscowHM(item.startTs - 5 * 60 * 1000),
        atLabel: formatMoscowHM(item.startTs)
      });
    }
  }

  const last = intervals[intervals.length - 1];
  if (last) {
    reminders.push({
      kind: "shift_end",
      title: "Отлучатор 3000",
      message: "Через пять минут вы заканчиваете.",
      notifyTs: last.endTs - 5 * 60 * 1000,
      atTs: last.endTs,
      notifyLabel: formatMoscowHM(last.endTs - 5 * 60 * 1000),
      atLabel: formatMoscowHM(last.endTs)
    });
  }

  return reminders.filter((item) => Number.isFinite(item.notifyTs)).sort((a, b) => a.notifyTs - b.notifyTs);
}

async function clearGraphAlarms() {
  const alarms = await chrome.alarms.getAll();
  await Promise.all(alarms.filter((alarm) => alarm.name.startsWith(GRAPH_ALARM_PREFIX) || alarm.name === GRAPH_DAILY_ALARM).map((alarm) => chrome.alarms.clear(alarm.name)));
}

async function scheduleGraphAlarms(cache) {
  await clearGraphAlarms();
  for (const reminder of cache?.reminders || []) {
    if (!reminder.notifyTs || reminder.notifyTs <= Date.now()) continue;
    const name = `${GRAPH_ALARM_PREFIX}${cache.dateKey}::${reminder.kind}::${reminder.notifyTs}`;
    chrome.alarms.create(name, { when: reminder.notifyTs });
  }
  const nextRefresh = nextMoscowRefreshTs();
  if (nextRefresh > Date.now()) chrome.alarms.create(GRAPH_DAILY_ALARM, { when: nextRefresh });
}

function parseHtmlTableGrid(htmlText) {
  const doc = new DOMParser().parseFromString(htmlText, "text/html");
  const table = doc.querySelector("table");
  if (!table) throw new Error("В HTML-экспорте не найдена таблица.");

  const grid = [];
  let maxRow = 0;
  let maxCol = 0;

  const place = (r, c, cell) => {
    if (!grid[r]) grid[r] = [];
    grid[r][c] = cell;
    if (r > maxRow) maxRow = r;
    if (c > maxCol) maxCol = c;
  };

  const rows = Array.from(table.querySelectorAll("tr"));
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    if (!grid[r]) grid[r] = [];
    let c = 0;
    while (grid[r][c]) c += 1;

    for (const td of Array.from(row.children)) {
      while (grid[r][c]) c += 1;
      const text = normalizeText(td.textContent || "");
      const rowspan = Math.max(1, Number(td.getAttribute("rowspan") || 1));
      const colspan = Math.max(1, Number(td.getAttribute("colspan") || 1));
      const style = td.getAttribute("style") || "";
      const bgcolor = td.getAttribute("bgcolor") || "";
      const bgMatch = style.match(/background(?:-color)?\s*:\s*([^;]+)/i);
      const bg = normalizeColor(bgcolor) || cssColorToHex(bgMatch?.[1] || "");
      for (let rr = 0; rr < rowspan; rr += 1) {
        for (let cc = 0; cc < colspan; cc += 1) {
          place(r + rr, c + cc, { text, bg });
        }
      }
      c += colspan;
    }
  }

  return { grid, maxRow, maxCol };
}


async function fetchGraphFromWorkbookExport(sheetUrl) {
  const today = getTzParts(Date.now(), GRAPH_TIMEZONE);
  let lastError = "Не удалось получить XLSX-экспорт графика.";

  for (const url of buildWorkbookExportUrls(sheetUrl)) {
    try {
      const response = await fetch(url, {
        method: "GET",
        credentials: "include",
        redirect: "follow",
        cache: "no-store"
      });

      if (!response.ok) {
        lastError = `Ошибка XLSX-экспорта: HTTP ${response.status}`;
        continue;
      }

      const buf = await response.arrayBuffer();
      if (!buf || buf.byteLength < 1000) {
        lastError = "XLSX-экспорт вернул слишком мало данных.";
        continue;
      }

      const entries = await unzipEntries(buf);
      const textEntries = decodeXmlEntries(entries);
      const parsed = await parseWorkbookViaOffscreen(textEntries, today);
      return parsed;
    } catch (e) {
      lastError = e?.message || String(e);
    }
  }

  throw new Error(lastError || "Не удалось получить XLSX-экспорт графика.");
}

async function waitForTabLoaded(tabId, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("Не удалось открыть вкладку с графиком.");
    if (tab.status === "complete") {
      await new Promise((resolve) => setTimeout(resolve, 2200));
      return tab;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("Вкладка с графиком загружалась слишком долго.");
}

async function extractGraphFromBackgroundTab(sheetUrl) {
  const tempTab = await chrome.tabs.create({ url: sheetUrl, active: false });
  if (!tempTab?.id) throw new Error("Не удалось открыть вкладку с графиком.");

  try {
    await waitForTabLoaded(tempTab.id);
    await chrome.scripting.executeScript({ target: { tabId: tempTab.id }, files: ["sheet_sync.js"] });
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tempTab.id },
      func: async (url) => {
        if (typeof window.__otluchatorExtractGraph !== "function") {
          return { ok: false, error: "Скрипт чтения графика не инициализирован." };
        }
        return await window.__otluchatorExtractGraph({ sheetUrl: url });
      },
      args: [sheetUrl]
    });
    const payload = result?.result;
    if (!payload?.ok || !payload?.parsed) {
      throw new Error(payload?.error || "Не удалось прочитать данные графика из фоновой вкладки.");
    }
    return payload.parsed;
  } finally {
    await chrome.tabs.remove(tempTab.id).catch(() => {});
  }
}

function buildGraphCache(settings, sheetName, today, slots, intervals, reminders) {
  const dateKey = `${today.year}-${pad2(today.month)}-${pad2(today.day)}`;
  const fetchedAt = Date.now();
  const upcoming = reminders.filter((item) => item.notifyTs > Date.now()).sort((a, b) => a.notifyTs - b.notifyTs);
  return {
    sheetUrl: settings.sheetUrl,
    employeeRow: settings.employeeRow,
    sheetName,
    dateKey,
    dateLabel: `${pad2(today.day)}.${pad2(today.month)}.${today.year}`,
    fetchedAt,
    slots: slots.map((slot) => ({ label: slot.label, kind: slot.kind, startTs: slot.startTs })),
    intervals,
    reminders,
    nextReminder: upcoming[0] || null
  };
}

function buildGraphDataFromParsed(parsed, settings) {
  const { dateRow, hourRow } = detectHeaderRows(parsed.grid, parsed.maxRow, parsed.today);
  const employeeRow = findEmployeeRow(parsed.grid, parsed.maxRow, settings.employeeRow);
  const slots = markBreaks(buildDaySlots(parsed.grid, parsed.maxCol, dateRow, hourRow, employeeRow, parsed.today));
  const intervals = buildIntervals(slots);
  const reminders = buildReminderEvents(intervals);
  return buildGraphCache(settings, parsed.sheetName, parsed.today, slots, intervals, reminders);
}

async function refreshGraphSchedule(force = false) {
  const state = await getState();
  const settings = {
    sheetUrl: String(state.graphSettings?.sheetUrl || "").trim(),
    employeeRow: String(state.graphSettings?.employeeRow || "").trim()
  };

  if (!settings.sheetUrl || !settings.employeeRow) throw new Error("Заполните ссылку на график и номер строки сотрудника.");

  const todayKey = getMoscowDateKey();
  if (!force && state.graphCache?.dateKey === todayKey && state.graphCache?.sheetUrl === settings.sheetUrl && String(state.graphCache?.employeeRow || "") === settings.employeeRow) {
    await scheduleGraphAlarms(state.graphCache);
    return { cache: state.graphCache, refresh: state.graphRefresh };
  }

  await setState({ [GRAPH_REFRESH_KEY]: { lastAttemptTs: Date.now(), lastSuccessTs: state.graphRefresh?.lastSuccessTs || null, lastError: "" } });

  try {
    const parsed = await fetchGraphFromWorkbookExport(settings.sheetUrl);
    const cache = buildGraphDataFromParsed(parsed, settings);
    const refresh = { lastAttemptTs: Date.now(), lastSuccessTs: Date.now(), lastError: "" };
    await setState({ [GRAPH_CACHE_KEY]: cache, [GRAPH_REFRESH_KEY]: refresh });
    await scheduleGraphAlarms(cache);
    return { cache, refresh };
  } catch (e) {
    const refresh = {
      lastAttemptTs: Date.now(),
      lastSuccessTs: state.graphRefresh?.lastSuccessTs || null,
      lastError: e?.message || String(e)
    };
    await setState({ [GRAPH_REFRESH_KEY]: refresh });
    throw Object.assign(new Error(refresh.lastError), { refresh, cache: state.graphCache || null });
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const st = await chrome.storage.local.get([LOG_KEY, ACTIVE_KEY, GRAPH_SETTINGS_KEY, GRAPH_CACHE_KEY, GRAPH_REFRESH_KEY]);
  if (!Array.isArray(st[LOG_KEY])) await setState({ [LOG_KEY]: [] });
  else await syncLogRetention();
  if (st[ACTIVE_KEY] === undefined) await setState({ [ACTIVE_KEY]: null });
  if (st[GRAPH_SETTINGS_KEY] === undefined) await setState({ [GRAPH_SETTINGS_KEY]: { sheetUrl: "", employeeRow: "" } });
  if (st[GRAPH_CACHE_KEY] === undefined) await setState({ [GRAPH_CACHE_KEY]: null });
  if (st[GRAPH_REFRESH_KEY] === undefined) await setState({ [GRAPH_REFRESH_KEY]: null });
  chrome.alarms.clear("alarm_warn");
  chrome.alarms.clear("alarm_end");
  await clearGraphAlarms();
});

chrome.runtime.onStartup.addListener(async () => {
  await syncLogRetention();
  await finalizeIfOverdue();
  try { await refreshGraphSchedule(false); } catch (e) { console.warn("[graph] startup refresh failed:", e); }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.cmd === "ping") return sendResponse({ ok: true, pong: true });
      if (msg?.cmd === "syncFinalize") return sendResponse({ ok: true, fixed: await finalizeIfOverdue() });
      if (msg?.cmd === "getLog") return sendResponse({ ok: true, log: await syncLogRetention() });
      if (msg?.cmd === "getActive") return sendResponse({ ok: true, active: (await getState()).active });

      if (msg?.cmd === "getGraphSettings") {
        const state = await getState();
        return sendResponse({ ok: true, settings: state.graphSettings, cache: state.graphCache, refresh: state.graphRefresh });
      }

      if (msg?.cmd === "saveGraphSettings") {
        const settings = { sheetUrl: String(msg.sheetUrl || "").trim(), employeeRow: String(msg.employeeRow || "").trim() };
        await setState({ [GRAPH_SETTINGS_KEY]: settings });
        if (!settings.sheetUrl || !settings.employeeRow) {
          await setState({ [GRAPH_CACHE_KEY]: null });
          await clearGraphAlarms();
          const refresh = { lastAttemptTs: Date.now(), lastSuccessTs: null, lastError: "" };
          await setState({ [GRAPH_REFRESH_KEY]: refresh });
          return sendResponse({ ok: true, settings, cache: null, refresh });
        }
        const stateNow = await getState();
        return sendResponse({ ok: true, settings, cache: stateNow.graphCache || null, refresh: stateNow.graphRefresh || null });
      }

      if (msg?.cmd === "refreshGraph") {
        try {
          const result = await refreshGraphSchedule(Boolean(msg.force));
          return sendResponse({ ok: true, cache: result.cache, refresh: result.refresh });
        } catch (e) {
          return sendResponse({ ok: false, cache: e?.cache || null, refresh: e?.refresh || null, error: e?.message || String(e) });
        }
      }

      if (msg?.cmd === "startTimer" && (msg.mins === 5 || msg.mins === 10)) {
        const startTs = Date.now();
        const endTs = startTs + msg.mins * 60_000;
        chrome.alarms.create("alarm_end", { when: endTs });
        const warnAt = endTs - 5_000;
        if (warnAt > Date.now()) chrome.alarms.create("alarm_warn", { when: warnAt });
        else chrome.alarms.clear("alarm_warn");
        await setState({ [ACTIVE_KEY]: { type: String(msg.mins), startTs, endTs, warned: false } });
        return sendResponse({ ok: true });
      }

      if (msg?.cmd === "extendTimer") {
        const st = await getState();
        if (!st.active) {
          const startTs = Date.now();
          const endTs = startTs + 5 * 60_000;
          chrome.alarms.create("alarm_end", { when: endTs });
          const warnAt = endTs - 5_000;
          if (warnAt > Date.now()) chrome.alarms.create("alarm_warn", { when: warnAt });
          await setState({ [ACTIVE_KEY]: { type: "5", startTs, endTs, warned: false } });
          return sendResponse({ ok: true, started: true });
        }
        const extendedEnd = st.active.endTs + 5 * 60_000;
        st.active.endTs = extendedEnd;
        await setState({ [ACTIVE_KEY]: st.active });
        chrome.alarms.clear("alarm_end");
        chrome.alarms.create("alarm_end", { when: extendedEnd });
        chrome.alarms.clear("alarm_warn");
        const warnAt = extendedEnd - 5_000;
        if (warnAt > Date.now()) chrome.alarms.create("alarm_warn", { when: warnAt });
        return sendResponse({ ok: true, extendedTo: extendedEnd });
      }

      if (msg?.cmd === "stopTimer") {
        await setState({ [ACTIVE_KEY]: null });
        chrome.alarms.clear("alarm_warn");
        chrome.alarms.clear("alarm_end");
        return sendResponse({ ok: true });
      }

      if (msg?.cmd === "clearLog") {
        await setState({ [LOG_KEY]: [] });
        return sendResponse({ ok: true });
      }

      return sendResponse({ ok: false, error: "Unknown command" });
    } catch (e) {
      console.error("[bg] onMessage error:", e);
      return sendResponse({ ok: false, error: e?.message || String(e) });
    }
  })();
  return true;
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    await finalizeIfOverdue();

    if (alarm.name === "alarm_warn") {
      chrome.notifications.create({ type: "basic", iconUrl: ICON, title: "Отлучатор 3000", message: "До окончания осталось 5 секунд.", silent: false }).catch(() => {});
      await playOffscreen("warn");
      chrome.runtime.sendMessage({ evt: "warn" }).catch(() => {});
      return;
    }

    if (alarm.name === "alarm_end") {
      const { active } = await getState();
      if (!active) return;
      const end = Math.max(active.endTs, Date.now());
      const t = typeByDuration(active.startTs, end);
      await pushLogItem({ type: t, start: active.startTs, end });
      await setState({ [ACTIVE_KEY]: null });
      chrome.notifications.create({ type: "basic", iconUrl: ICON, title: "Отлучатор 3000", message: "Таймер завершён.", silent: false }).catch(() => {});
      await playOffscreen("end");
      chrome.runtime.sendMessage({ evt: "end" }).catch(() => {});
      return;
    }

    if (alarm.name === GRAPH_DAILY_ALARM) {
      try { await refreshGraphSchedule(true); } catch (e) { console.warn("[graph] daily refresh failed:", e); }
      return;
    }

    if (alarm.name.startsWith(GRAPH_ALARM_PREFIX)) {
      const { graphCache } = await getState();
      const reminder = (graphCache?.reminders || []).find((item) => `${GRAPH_ALARM_PREFIX}${graphCache.dateKey}::${item.kind}::${item.notifyTs}` === alarm.name);
      if (!reminder) return;
      chrome.notifications.create({ type: "basic", iconUrl: ICON, title: reminder.title || "Отлучатор 3000", message: reminder.message, silent: false }).catch(() => {});
      chrome.runtime.sendMessage({ evt: "graph_reminder", reminder }).catch(() => {});
    }
  } catch (e) {
    console.error("[bg] alarms error:", e);
  }
});
