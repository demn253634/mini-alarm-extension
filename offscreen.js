function play(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.currentTime = 0;
  el.play().catch(() => {});
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeColor(value) {
  const raw = String(value || "").trim().toUpperCase();
  if (!raw || raw === "TRANSPARENT" || raw === "NONE") return "";
  const hex = raw.startsWith("#") ? raw.slice(1) : raw;
  if (/^[0-9A-F]{8}$/.test(hex)) return hex.slice(2);
  if (/^[0-9A-F]{6}$/.test(hex)) return hex;
  return "";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

const MONTH_STEMS = ["январ", "феврал", "март", "апрел", "май", "июн", "июл", "август", "сентябр", "октябр", "ноябр", "декабр"];

function parseXml(xmlText) {
  const doc = new DOMParser().parseFromString(String(xmlText || ""), "application/xml");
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

function excelSerialToDate(serial) {
  const ms = Math.round((Number(serial) - 25569) * 86400 * 1000);
  return new Date(ms);
}

function excelSerialToDateParts(serial) {
  const ms = Math.round((Number(serial) - 25569) * 86400 * 1000);
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes()
  };
}

function excelSerialToTimeText(serial) {
  const num = Number(serial);
  if (!Number.isFinite(num)) return "";
  const dayFraction = ((num % 1) + 1) % 1;
  let totalMinutes = Math.round(dayFraction * 24 * 60);
  totalMinutes %= 24 * 60;
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  return `${pad2(hour)}:${pad2(minute)}`;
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
  const map = {
    14: "m/d/yyyy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy",
    18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss",
    22: "m/d/yyyy h:mm", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0"
  };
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

  const cellXfs = xmlNodes(doc, "cellXfs")[0];
  const xfNodes = cellXfs ? xmlNodes(cellXfs, "xf") : xmlNodes(doc, "xf");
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
    const d = excelSerialToDateParts(num);
    return `${pad2(d.day)}.${pad2(d.month)}.${d.year}`;
  }

  if (style?.kind === "time") {
    return excelSerialToTimeText(num);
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

function parseWorkbookEntries(textEntries) {
  const readText = (name) => {
    const text = textEntries?.[name];
    if (!text) throw new Error(`В XLSX не найден файл ${name}`);
    return text;
  };

  const workbookDoc = parseXml(readText("xl/workbook.xml"));
  const relsDoc = parseXml(readText("xl/_rels/workbook.xml.rels"));
  const stylesDoc = parseXml(readText("xl/styles.xml"));
  const sharedStringsDoc = textEntries["xl/sharedStrings.xml"] ? parseXml(readText("xl/sharedStrings.xml")) : null;

  const relMap = new Map();
  for (const rel of xmlNodes(relsDoc, "Relationship")) {
    relMap.set(rel.getAttribute("Id"), rel.getAttribute("Target"));
  }

  const sheets = xmlNodes(workbookDoc, "sheet").map((sheet) => ({
    name: sheet.getAttribute("name") || "",
    state: sheet.getAttribute("state") || "visible",
    target: relMap.get(
      sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ||
      sheet.getAttribute("r:id") ||
      ""
    ) || ""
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
    const name = normalizeText(sheet.name).toLowerCase();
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

async function parseWorkbookXmlPayload(textEntries, today) {
  const workbook = parseWorkbookEntries(textEntries);
  const sheet = chooseScheduleSheet(workbook, today);
  const xmlName = `xl/${String(sheet.target || "").replace(/^\/+/, "")}`;
  const parsed = parseWorksheetToGrid(workbook.readText(xmlName), workbook.sharedStrings, workbook.styles);
  return {
    sheetName: sheet.name,
    today,
    grid: parsed.grid,
    maxRow: parsed.maxRow,
    maxCol: parsed.maxCol
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.offscreen === "play") {
        if (msg.kind === "warn") play("warn");
        if (msg.kind === "end") play("end");
        return sendResponse({ ok: true });
      }

      if (msg?.offscreen === "parseWorkbookXml") {
        const parsed = await parseWorkbookXmlPayload(msg.textEntries || {}, msg.today || {});
        return sendResponse({ ok: true, parsed });
      }

      return sendResponse({ ok: false, error: "Unknown offscreen command" });
    } catch (e) {
      return sendResponse({ ok: false, error: e?.message || String(e) });
    }
  })();
  return true;
});
