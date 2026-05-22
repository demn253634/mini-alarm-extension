(() => {
  const GRAPH_TIMEZONE = "Europe/Moscow";

  const MONTH_NAMES = {
    января: 1, январь: 1, янв: 1,
    февраля: 2, февраль: 2, фев: 2,
    марта: 3, март: 3, мар: 3,
    апреля: 4, апрель: 4, апр: 4,
    мая: 5, май: 5,
    июня: 6, июнь: 6, июн: 6,
    июля: 7, июль: 7, июл: 7,
    августа: 8, август: 8, авг: 8,
    сентября: 9, сентябрь: 9, сент: 9, сен: 9,
    октября: 10, октябрь: 10, окт: 10,
    ноября: 11, ноябрь: 11, ноя: 11,
    декабря: 12, декабрь: 12, дек: 12,
  };

  function pad2(n) {
    return String(n).padStart(2, "0");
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
    if (/^white$/i.test(s)) return "FFFFFF";
    if (/^black$/i.test(s)) return "000000";
    if (/^(gray|grey)$/i.test(s)) return "808080";
    return "";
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

  function parseA1(ref) {
    const match = String(ref || "").toUpperCase().match(/^([A-Z]+)(\d+)$/);
    if (!match) return null;
    let col = 0;
    for (const ch of match[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
    return { row: Number(match[2]) - 1, col: col - 1 };
  }

  function parseDateText(text, yearHint, monthHint) {
    const value = normalizeText(text).toLowerCase();
    if (!value) return null;

    let m = value.match(/(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?/);
    if (m) {
      let year = Number(m[3] || yearHint || new Date().getFullYear());
      if (year < 100) year += 2000;
      return { day: Number(m[1]), month: Number(m[2]), year };
    }

    m = value.match(/(\d{1,2})\s+([а-яa-z]+)/i);
    if (m) {
      const monthWord = String(m[2]).toLowerCase();
      const month = MONTH_NAMES[monthWord] || MONTH_NAMES[monthWord.slice(0, 3)] || monthHint || null;
      if (!month) return null;
      return { day: Number(m[1]), month: Number(month), year: Number(yearHint || new Date().getFullYear()) };
    }

    return null;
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

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function hasRenderedSheetSurface() {
    const strongSelectors = [
      '[role="grid"]',
      '[role="gridcell"]',
      '[role="columnheader"]',
      '.grid-container',
      '#waffle-grid-container',
      '.waffle-grid-container',
      '.docs-sheet-tab',
      '.docs-sheet-active-tab'
    ];
    if (strongSelectors.some((sel) => document.querySelector(sel))) return true;

    const visibleSignals = Array.from(document.querySelectorAll('div,span'))
      .filter((el) => {
        const text = normalizeText(el.textContent || '');
        if (!text || text.length > 40) return false;
        if (!(/[0-9]/.test(text) || /[а-яё]/i.test(text))) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 6 && rect.height > 6 && rect.left >= 0 && rect.top >= 0;
      });

    const hasNames = visibleSignals.some((el) => /[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+/u.test(el.textContent || ''));
    const hasDates = visibleSignals.some((el) => !!parseDateText(el.textContent || '', new Date().getFullYear(), null));
    const hasHours = visibleSignals.some((el) => !!parseHourText(el.textContent || ''));
    return hasNames && (hasDates || hasHours);
  }

  async function waitForSheetPaint() {
    const directTable = document.querySelector("table");
    if (directTable && directTable.querySelector("tr")) {
      await wait(250);
      return;
    }

    if (hasRenderedSheetSurface()) {
      await wait(1200);
      return;
    }

    await new Promise((resolve, reject) => {
      let done = false;
      let settleTimer = null;
      const cleanup = () => {
        if (done) return;
        done = true;
        try { observer.disconnect(); } catch {}
        if (settleTimer) clearTimeout(settleTimer);
        clearTimeout(safetyTimer);
      };
      const finish = () => {
        cleanup();
        resolve();
      };
      const fail = () => {
        cleanup();
        reject(new Error('Таблица Google Sheets не появилась на странице.'));
      };
      const scheduleFinish = () => {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, 1200);
      };
      const observer = new MutationObserver(() => {
        if ((document.querySelector("table") && document.querySelector("table tr")) || hasRenderedSheetSurface()) scheduleFinish();
      });
      observer.observe(document.documentElement || document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true
      });

      const safetyTimer = setTimeout(fail, 60000);
      const probe = async () => {
        for (;;) {
          if (done) return;
          if ((document.querySelector("table") && document.querySelector("table tr")) || hasRenderedSheetSurface()) {
            scheduleFinish();
            return;
          }
          await wait(250);
        }
      };
      probe();
    });
  }

  function buildGridFromTable(table) {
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
        const text = normalizeText(td.textContent || td.getAttribute("aria-label") || "");
        const computed = getComputedStyle(td);
        const bg = normalizeColor(td.getAttribute("bgcolor") || "") || cssColorToHex(computed.backgroundColor) || cssColorToHex(td.style.backgroundColor || "");
        const rowspan = Math.max(1, Number(td.getAttribute("rowspan") || 1));
        const colspan = Math.max(1, Number(td.getAttribute("colspan") || 1));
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

  function buildGridFromAriaCells() {
    const cells = Array.from(document.querySelectorAll('[role="gridcell"][aria-colindex], [role="columnheader"][aria-colindex], [data-row][data-col]'));
    if (!cells.length) throw new Error("На странице не найден доступный набор ячеек Google Sheets.");

    const grid = [];
    let maxRow = 0;
    let maxCol = 0;

    for (const el of cells) {
      const row = Number(el.getAttribute("aria-rowindex") || el.dataset.row || 1) - 1;
      const col = Number(el.getAttribute("aria-colindex") || el.dataset.col || 1) - 1;
      if (!Number.isFinite(row) || !Number.isFinite(col) || row < 0 || col < 0) continue;
      if (!grid[row]) grid[row] = [];
      const computed = getComputedStyle(el);
      const text = normalizeText(el.textContent || el.getAttribute("aria-label") || "");
      const bg = cssColorToHex(computed.backgroundColor) || cssColorToHex(el.style.backgroundColor || "");
      grid[row][col] = { text, bg };
      if (row > maxRow) maxRow = row;
      if (col > maxCol) maxCol = col;
    }

    if (!maxCol && !maxRow) throw new Error("Доступные ячейки найдены, но данных графика в них нет.");
    return { grid, maxRow, maxCol };
  }

  function buildGridFromRenderedDom() {
    const interesting = Array.from(document.querySelectorAll('div, span'))
      .filter((el) => {
        const text = normalizeText(el.textContent || "");
        if (!text) return false;
        if (text.length > 40) return false;
        if (!(/[0-9]/.test(text) || /[а-яё]/i.test(text))) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 6 && rect.height > 6 && rect.left >= 0 && rect.top >= 0;
      })
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const parentStyle = el.parentElement ? getComputedStyle(el.parentElement) : null;
        return {
          text: normalizeText(el.textContent || ""),
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          bg: cssColorToHex(style.backgroundColor) || cssColorToHex(parentStyle?.backgroundColor || "") || ""
        };
      });

    if (!interesting.length) throw new Error("Видимые элементы графика на странице не найдены.");

    const uniqueX = [...new Set(interesting.map((i) => i.left))].sort((a, b) => a - b);
    const uniqueY = [...new Set(interesting.map((i) => i.top))].sort((a, b) => a - b);
    if (uniqueX.length < 8 || uniqueY.length < 4) throw new Error("Страница графика ещё не дорисовалась.");

    const cluster = (values, threshold = 10) => {
      const result = [];
      for (const value of values) {
        const last = result[result.length - 1];
        if (!last || Math.abs(last - value) > threshold) result.push(value);
      }
      return result;
    };

    const xs = cluster(uniqueX);
    const ys = cluster(uniqueY);
    const grid = [];
    let maxRow = 0;
    let maxCol = 0;

    for (const item of interesting) {
      const row = ys.findIndex((y) => Math.abs(y - item.top) <= 10);
      const col = xs.findIndex((x) => Math.abs(x - item.left) <= 10);
      if (row < 0 || col < 0) continue;
      if (!grid[row]) grid[row] = [];
      if (!grid[row][col] || (!grid[row][col].text && item.text)) grid[row][col] = { text: item.text, bg: item.bg };
      if (row > maxRow) maxRow = row;
      if (col > maxCol) maxCol = col;
    }

    if (!grid.length) throw new Error("Не удалось восстановить сетку из визуального DOM.");
    return { grid, maxRow, maxCol };
  }

  function chooseSheetName() {
    const titleBits = [
      document.title,
      ...Array.from(document.querySelectorAll('[aria-label], [data-tooltip], .docs-sheet-tab-name, .docs-sheet-active-tab, h1, h2, caption')).map((el) => el.getAttribute('aria-label') || el.getAttribute('data-tooltip') || el.textContent || '')
    ]
      .map((v) => normalizeText(v))
      .filter(Boolean);
    const hit = titleBits.find((v) => /график|янв|фев|мар|апр|май|июн|июл|авг|сен|окт|ноя|дек/i.test(v));
    return hit || document.title || "Google Sheets";
  }

  function scoreGrid(candidate, today) {
    let dates = 0;
    let times = 0;
    let names = 0;
    let colored = 0;
    let nonEmpty = 0;
    for (const row of candidate.grid) {
      for (const cell of row || []) {
        const text = normalizeText(cell?.text || "");
        const bg = normalizeColor(cell?.bg || "");
        if (bg) colored += 1;
        if (text) nonEmpty += 1;
        if (!text) continue;
        if (parseDateText(text, today.year, today.month)) dates += 1;
        if (parseHourText(text)) times += 1;
        if (/^[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+/u.test(text)) names += 1;
      }
    }
    return dates * 40 + times * 10 + names * 4 + colored * 2 + nonEmpty + (candidate.maxCol || 0);
  }

  function pickBestGrid(today) {
    const candidates = [];

    const tables = Array.from(document.querySelectorAll("table"));
    for (const table of tables) {
      try {
        const grid = buildGridFromTable(table);
        candidates.push({ source: "table", ...grid });
      } catch {}
    }

    try {
      candidates.push({ source: "aria", ...buildGridFromAriaCells() });
    } catch {}

    try {
      candidates.push({ source: "rendered", ...buildGridFromRenderedDom() });
    } catch {}

    if (!candidates.length) throw new Error("Google Sheets не отдала данные таблицы в DOM. Попробуйте ещё раз через «Обновить»." );

    return candidates
      .map((candidate) => ({ ...candidate, score: scoreGrid(candidate, today) }))
      .sort((a, b) => b.score - a.score)[0];
  }

  async function extractGraph(payload = {}) {
    await waitForSheetPaint();

    const today = getTzParts(Date.now(), GRAPH_TIMEZONE);
    const best = pickBestGrid(today);
    if (!best || !best.grid?.length) throw new Error("Не удалось извлечь сетку графика из страницы Google Sheets.");

    return {
      grid: best.grid,
      maxRow: best.maxRow,
      maxCol: best.maxCol,
      today,
      sheetName: chooseSheetName(),
      source: best.source,
      requestedSheetUrl: payload?.sheetUrl || ""
    };
  }

  window.__otluchatorExtractGraph = async function __otluchatorExtractGraph(payload = {}) {
    try {
      const parsed = await extractGraph(payload || {});
      return { ok: true, parsed };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };
})();
