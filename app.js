/**
 * Verdo Elpris — single-chart static JS app.
 *
 * Fetches hourly electricity prices from Verdo's public API and renders one
 * combined chart:
 *   • Positive Y: total price for each hour (bars going up, green → red)
 *   • Negative Y: optimal charging window (bars going down, green)
 *
 * Hovering a bar shows the price breakdown: base price + grid tariff +
 * energy duty (= total price).
 *
 * No build step, no dependencies — static HTML/JS/CSS.
 *
 * CORS note: api-shop.verdo.com does not send Access-Control-Allow-Origin for
 * browser origins, so a direct fetch from a hosted static page will be blocked
 * by CORS. Run `python3 proxy.py` (or `node proxy.js`) and set PROXY_URL below.
 */

(function () {
  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------
  const API_BASE = "https://api-shop.verdo.com/api/v1";
  const DEFAULT_MARKET_ID = "dk";
  const DEFAULT_LANG = "da";
  const DEFAULT_REGION = "west";

  const CHARGE_POWER_KW_DEFAULT = 11;
  const BATTERY_CAPACITY_KWH_DEFAULT = 64;
  const CURRENT_SOC_PERCENT_DEFAULT = 20;
  const TARGET_SOC_PERCENT_DEFAULT = 100;

  // Verdo's API rejects dates older than 14 days ("Date must be between today
  // and 14 days in the past"). We therefore show up to 15 days incl. selected day.
  const HISTORY_DAYS_REQUESTED = 30;
  const API_MAX_DAYS_BACK = 14;
  const HISTORY_CONCURRENCY = 4;

  const PROXY_URL = "http://localhost:8080/proxy";

  // ---------------------------------------------------------------------------
  // DOM refs
  // ---------------------------------------------------------------------------
  function $(id) {
    return document.getElementById(id);
  }
  const els = {
    dateInput: $("dateInput"),
    regionSelect: $("regionSelect"),
    chargeHoursInput: $("chargeHours"),
    chargePowerInput: $("chargePower"),
    batteryCapacityInput: $("batteryCapacity"),
    currentSocInput: $("currentSoc"),
    targetSocInput: $("targetSoc"),
    includeTaxes: $("includeTaxes"),
    refreshBtn: $("refreshBtn"),
    refreshBtnLabel: $("refreshBtnLabel"),
    regionChip: $("regionChip"),
    windowChip: $("windowChip"),
    priceChart: $("priceChart"),
    chartLoading: $("chartLoading"),
    tooltip: $("chartTooltip"),
    historyChart: $("historyChart"),
    historyLoading: $("historyLoading"),
    historyTooltip: $("historyTooltip"),
    historyRange: $("historyRange"),
    historyChip: $("historyChip"),
    historyNote: $("historyNote"),
    summaryCheapest: $("summaryCheapest"),
    summaryCheapestDetail: $("summaryCheapestDetail"),
    summaryMostExpensive: $("summaryMostExpensive"),
    summaryMostExpensiveDetail: $("summaryMostExpensiveDetail"),
    summaryAverage: $("summaryAverage"),
    summaryWindow: $("summaryWindow"),
    summaryWindowDetail: $("summaryWindowDetail"),
    summaryWindowCost: $("summaryWindowCost"),
    summaryWindowCostDetail: $("summaryWindowCostDetail"),
    summarySavings: $("summarySavings"),
    corsBanner: $("corsBanner"),
    corsMessage: $("corsMessage"),
  };

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function parseDkNumber(value) {
    if (value == null) return 0;
    return parseFloat(String(value).trim().replace(",", ".")) || 0;
  }

  function formatPrice(value) {
    return value.toFixed(2).replace(".", ",");
  }

  function formatKwh(value) {
    return value.toFixed(1).replace(".", ",");
  }

  function priceColor(price, min, max) {
    const span = max - min;
    const t = span === 0 ? 0.5 : Math.min(1, Math.max(0, (price - min) / span));
    // Soft green -> amber -> red, tuned to match the UI palette.
    const hue = Math.round(142 * (1 - t) + 6 * t); // 142 (green) to 6 (red)
    const sat = Math.round(58 + 12 * t);
    const light = Math.round(42 - 4 * t);
    return `hsl(${hue}, ${sat}%, ${light}%)`;
  }

  function timeLabel(startTime) {
    const parts = String(startTime).split(".");
    const h = parts[0].padStart(2, "0");
    const m = (parts[1] || "00").padStart(2, "0");
    return `${h}:${m}`;
  }

  function hourRange(entry) {
    return `${timeLabel(entry.start)} - ${timeLabel(entry.end)}`;
  }

  function formatSlotLabel(p) {
    const base = `${timeLabel(p.start)} – ${timeLabel(p.end)}`;
    return p && p.dayOffset === 1 ? `${base} (næste dag)` : base;
  }

  function isSameLocalDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function toLocalISODate(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function parseLocalISODate(value) {
    // Parse YYYY-MM-DD as local midnight (avoids UTC parsing shift from new Date("YYYY-MM-DD")).
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
    if (!m) {
      const now = new Date();
      now.setHours(0, 0, 0, 0);
      return now;
    }
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  // ---------------------------------------------------------------------------
  // API
  // ---------------------------------------------------------------------------

  async function fetchJson(url, useProxy) {
    const target = useProxy && PROXY_URL
      ? `${PROXY_URL}?url=${encodeURIComponent(url)}`
      : url;
    // Note: do NOT set User-Agent from browser JS (forbidden header). The local
    // proxy sets a browser-like UA when forwarding to Verdo.
    const res = await fetch(target, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  const dayDataCache = new Map();

  async function fetchDayData(targetDate, region, marketId, lang, preferProxy) {
    const dateStr = toLocalISODate(targetDate);
    const cacheKey = `${region}|${dateStr}`;
    if (dayDataCache.has(cacheKey)) return dayDataCache.get(cacheKey);

    const url = `${API_BASE}/${marketId}/${lang}/ElectricityPrice?date=${dateStr}`;
    let data;
    if (preferProxy && PROXY_URL) {
      // For many dates avoid a guaranteed CORS failure per date.
      data = await fetchJson(url, true);
    } else {
      try {
        data = await fetchJson(url, false);
      } catch (directErr) {
        if (!PROXY_URL) throw directErr;
        data = await fetchJson(url, true);
      }
    }

    const regionKey = region === "east" ? "east60Min" : "west60Min";
    const blob = data[regionKey];
    if (!blob || !Array.isArray(blob.prices)) {
      throw new Error(`No price data for region "${region}"`);
    }
    const result = {
      date: dateStr,
      prices: blob.prices.map((p) => ({
        start: p.startTime,
        end: p.endTime,
        variable: parseDkNumber(p.variableEnergyPriceInclVat),
        gridTariff: parseDkNumber(p.gridTariffInclVat),
        energyDuty: parseDkNumber(p.energyDutyInclVat),
        total: parseDkNumber(p.totalPriceInclVat),
        missing: false,
      })),
      averageVariable: parseDkNumber(blob.averageVariableEnergyPriceInclVat),
      averageTotal: parseDkNumber(blob.averageTotalPriceInclVat),
    };
    dayDataCache.set(cacheKey, result);
    return result;
  }

  async function fetchDayPrices(targetDate, region, marketId, lang) {
    const result = await fetchDayData(targetDate, region, marketId, lang, false);
    return result.prices;
  }

  function makeMissing(hour, dayOffset) {
    return {
      start: `${hour}.0`,
      end: `${hour + 1}.0`,
      variable: null,
      gridTariff: null,
      energyDuty: null,
      total: null,
      missing: true,
      dayOffset,
      hour,
    };
  }

  function buildTimeline(dayPrices, nextPrices) {
    const slots = [];
    for (let h = 0; h < 24; h++) {
      const p = dayPrices.find((x) => parseInt(String(x.start).split(".")[0], 10) === h);
      slots.push(p ? { ...p, dayOffset: 0, hour: h } : makeMissing(h, 0));
    }
    for (let h = 0; h < 6; h++) {
      const p = nextPrices
        ? nextPrices.find((x) => parseInt(String(x.start).split(".")[0], 10) === h)
        : null;
      slots.push(p ? { ...p, dayOffset: 1, hour: h } : makeMissing(h, 1));
    }
    return slots;
  }

  async function fetchPrices(targetDate, region, marketId, lang) {
    let dayPrices;
    try {
      dayPrices = await fetchDayPrices(targetDate, region, marketId, lang);
    } catch (err) {
      // Preserve friendly CORS message for the primary day.
      if (err instanceof Error && err.message && /Failed to fetch|NetworkError|Load failed/i.test(err.message)) {
        throw new CORSError(err);
      }
      // If direct fetch failed with CORS-like TypeError and proxy also failed, show CORS help.
      if (err && err.name === "TypeError") throw new CORSError(err);
      throw err;
    }

    const nextDate = new Date(targetDate);
    nextDate.setDate(nextDate.getDate() + 1);
    let nextPrices = null;
    try {
      nextPrices = await fetchDayPrices(nextDate, region, marketId, lang);
    } catch (e) {
      // Next-day prices may not be published yet; show grey bars.
      console.info("Next-day prices unavailable:", e && e.message ? e.message : e);
      nextPrices = null;
    }

    const prices = buildTimeline(dayPrices, nextPrices);
    return { day: targetDate, region, prices };
  }

  class CORSError extends Error {
    constructor(cause) {
      super(
        "Could not reach Verdo's electricity price API from the browser. " +
          "api-shop.verdo.com does not send CORS headers, so direct fetch is blocked."
      );
      this.name = "CORSError";
      this.cause = cause;
    }
  }

  // ---------------------------------------------------------------------------
  // Daily-average history
  // ---------------------------------------------------------------------------

  function getHistoryDates(endDate) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const earliest = new Date(today);
    earliest.setDate(today.getDate() - API_MAX_DAYS_BACK);

    const start = new Date(endDate);
    start.setDate(start.getDate() - (HISTORY_DAYS_REQUESTED - 1));
    if (start.getTime() < earliest.getTime()) start.setTime(earliest.getTime());
    if (start.getTime() > endDate.getTime()) start.setTime(endDate.getTime());

    const dates = [];
    for (let d = new Date(start); d.getTime() <= endDate.getTime(); d.setDate(d.getDate() + 1)) {
      dates.push(new Date(d));
    }
    return dates;
  }

  function formatDateShort(date) {
    return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}`;
  }

  async function fetchHistoryDays(dates, region, marketId, lang, useTotal) {
    const results = new Array(dates.length);
    let cursor = 0;
    const valueKey = useTotal ? "total" : "variable";

    async function worker() {
      while (cursor < dates.length) {
        const i = cursor++;
        const date = dates[i];
        try {
          const data = await fetchDayData(date, region, marketId, lang, true);
          let avg = useTotal ? data.averageTotal : data.averageVariable;
          if (!Number.isFinite(avg) || avg <= 0) {
            const vals = data.prices.map((p) => p[valueKey]).filter(Number.isFinite);
            avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
          }
          results[i] = { date, dateStr: data.date, avg, missing: !Number.isFinite(avg) };
        } catch (e) {
          results[i] = { date, dateStr: toLocalISODate(date), avg: null, missing: true, error: e };
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(HISTORY_CONCURRENCY, Math.max(1, dates.length)) }, worker)
    );
    return results;
  }

  // ---------------------------------------------------------------------------
  // Canvas charting
  // ---------------------------------------------------------------------------

  function resizeCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    return ctx;
  }

  function niceStep(range, nTicks) {
    const rawStep = range / nTicks;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
    let step = magnitude;
    const rescaled = rawStep / magnitude;
    if (rescaled > 5) step = magnitude * 10;
    else if (rescaled > 2) step = magnitude * 5;
    else if (rescaled > 1) step = magnitude * 2;
    return step;
  }

  function drawChart(ctx, prices, opts = {}) {
    const {
      min = 0,
      max = 1,
      highlight = new Set(),
      startIconIndex = -1,
      valueKey = "total",
      selectedDay = null,
      windowLabel = "",
    } = opts;
    const dpr = window.devicePixelRatio || 1;
    const w = ctx.canvas.width / dpr;
    const h = ctx.canvas.height / dpr;
    const pad = { left: 62, right: 18, top: 30, bottom: 40 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;
    const n = prices.length;
    if (n === 0) return { hitRegions: [], pad, plotW, n };
    const slot = plotW / n;
    const barW = Math.max(6, slot * 0.66);
    const gap = (slot - barW) / 2;

    ctx.clearRect(0, 0, w, h);

    // Soft plot background
    ctx.fillStyle = "#fcfefd";
    ctx.fillRect(pad.left, pad.top, plotW, plotH);

    const midY = pad.top + plotH / 2;

    // Highlight the best charging window as a subtle band (more natural than icon markers)
    const highlightIndices = [];
    highlight.forEach((i) => highlightIndices.push(i));
    highlightIndices.sort((a, b) => a - b);
    if (highlightIndices.length > 0) {
      const startIdx = highlightIndices[0];
      const endIdx = highlightIndices[highlightIndices.length - 1];
      const x0 = pad.left + startIdx * slot + 2;
      const x1 = pad.left + (endIdx + 1) * slot - 2;
      const bandW = Math.max(0, x1 - x0);
      const bandY = pad.top + 2;
      const bandH = plotH - 4;

      // Background band across the plot
      ctx.save();
      ctx.fillStyle = "rgba(31, 143, 95, 0.07)";
      roundRect(ctx, x0, bandY, bandW, bandH, 8);
      ctx.fill();
      ctx.strokeStyle = "rgba(31, 143, 95, 0.25)";
      ctx.lineWidth = 1;
      roundRect(ctx, x0, bandY, bandW, bandH, 8);
      ctx.stroke();
      ctx.restore();

      // Label
      const label = windowLabel || "Bedste opladningsvindue";
      ctx.save();
      ctx.font = "600 11px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
      const textW = ctx.measureText(label).width;
      const pillW = textW + 18;
      const pillH = 22;
      const pillX = Math.min(Math.max(x0 + 8, pad.left + 4), pad.left + plotW - pillW - 4);
      const pillY = pad.top + 8;
      ctx.fillStyle = "rgba(232, 245, 239, 0.96)";
      roundRect(ctx, pillX, pillY, pillW, pillH, 11);
      ctx.fill();
      ctx.strokeStyle = "rgba(31, 143, 95, 0.25)";
      ctx.lineWidth = 1;
      roundRect(ctx, pillX, pillY, pillW, pillH, 11);
      ctx.stroke();
      ctx.fillStyle = "#1a7f55";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label, pillX + 9, pillY + pillH / 2 + 0.5);
      ctx.restore();
    }

    // Day boundary (between 23:00 selected day and 00:00 next day)
    const boundaryIndex = prices.findIndex((p) => p.dayOffset === 1);
    if (boundaryIndex > 0) {
      const bx = pad.left + boundaryIndex * slot;
      ctx.save();
      ctx.strokeStyle = "#c9d7d1";
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(bx) + 0.5, pad.top);
      ctx.lineTo(Math.round(bx) + 0.5, pad.top + plotH);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#7b8b84";
      ctx.font = "10px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText("Næste dag", bx + 6, pad.top + 34);
    }

    // Y-axis grid + labels (positive side)
    const posSpan = max - min;
    const posStep = niceStep(posSpan === 0 ? 1 : posSpan, 5);
    const posTickMin = Math.floor(min / posStep) * posStep;
    const posTickMax = Math.ceil(max / posStep) * posStep;

    ctx.font = "11px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let v = posTickMin; v <= posTickMax + posStep / 100; v += posStep) {
      const rel = posSpan === 0 ? 0 : (v - min) / posSpan;
      const y = midY - rel * (plotH / 2);
      if (y < pad.top - 1 || y > midY + 1) continue;
      ctx.beginPath();
      ctx.strokeStyle = "#e7eeeb";
      ctx.lineWidth = 1;
      ctx.moveTo(pad.left, Math.round(y) + 0.5);
      ctx.lineTo(w - pad.right, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillStyle = "#6b7c76";
      ctx.fillText(formatPrice(v), pad.left - 10, y);
    }

    // Subtle negative-side grid (for charging window context)
    const negTicks = 3;
    for (let i = 1; i <= negTicks; i++) {
      const y = midY + (i / negTicks) * (plotH / 2);
      ctx.beginPath();
      ctx.strokeStyle = "#eef3f1";
      ctx.lineWidth = 1;
      ctx.moveTo(pad.left, Math.round(y) + 0.5);
      ctx.lineTo(w - pad.right, Math.round(y) + 0.5);
      ctx.stroke();
    }

    // Zero / mid line
    ctx.beginPath();
    ctx.strokeStyle = "#9fb2a9";
    ctx.lineWidth = 1;
    ctx.moveTo(pad.left, Math.round(midY) + 0.5);
    ctx.lineTo(w - pad.right, Math.round(midY) + 0.5);
    ctx.stroke();

    // Axis labels
    ctx.fillStyle = "#7b8b84";
    ctx.font = "11px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText("Pris (kr/kWh)", pad.left + 2, 6);
    ctx.textBaseline = "bottom";
    ctx.fillText("Opladningsvindue", pad.left + 2, h - 2);

    const hitRegions = [];
    prices.forEach((p, i) => {
      const x = pad.left + i * slot + gap;
      const isHighlighted = highlight.has(i);
      const isMissing = !!p.missing;
      const value = isMissing ? null : p[valueKey];

      // Positive bar (price)
      if (isMissing) {
        const placeholderH = (plotH / 2) * 0.18;
        const y = midY - placeholderH;
        ctx.fillStyle = "#d7dedd";
        roundRect(ctx, x, y, barW, placeholderH, { tl: 3, tr: 3, br: 0, bl: 0 });
        ctx.fill();
        ctx.strokeStyle = "#c7d2cd";
        ctx.lineWidth = 1;
        roundRect(ctx, x, y, barW, placeholderH, { tl: 3, tr: 3, br: 0, bl: 0 });
        ctx.stroke();
      } else {
        const rel = posSpan === 0 ? 0.5 : (value - min) / posSpan;
        const posHeight = Math.max(0, rel * (plotH / 2));
        const posY = midY - posHeight;
        const radius = Math.min(4, barW / 2, posHeight);

        ctx.fillStyle = priceColor(value, min, max);
        roundRect(ctx, x, posY, barW, posHeight, { tl: radius, tr: radius, br: 0, bl: 0 });
        ctx.fill();

        if (isHighlighted) {
          ctx.save();
          ctx.strokeStyle = "#1f7a57";
          ctx.lineWidth = 1.25;
          roundRect(ctx, x, posY, barW, posHeight, { tl: radius, tr: radius, br: 0, bl: 0 });
          ctx.stroke();
          ctx.restore();
        }
      }

      // Negative bar (optimal charge window) - only for real priced slots
      if (isHighlighted && !isMissing) {
        const rel = posSpan === 0 ? 0.5 : (value - min) / posSpan;
        const negHeight = Math.max(10, (plotH / 2) * (0.30 + rel * 0.35));
        const negY = midY;
        const nr = Math.min(4, barW / 2, negHeight);
        const grad = ctx.createLinearGradient(0, negY, 0, negY + negHeight);
        grad.addColorStop(0, "#39b07a");
        grad.addColorStop(1, "#1f8f5f");
        ctx.fillStyle = grad;
        roundRect(ctx, x, negY, barW, negHeight, { tl: 0, tr: 0, br: nr, bl: nr });
        ctx.fill();
      }

      hitRegions.push({ x0: x, x1: x + barW, index: i, price: p });
    });

    // Current time marker (if within the displayed range)
    if (selectedDay) {
      const start = new Date(selectedDay);
      start.setHours(0, 0, 0, 0);
      const now = new Date();
      const diffMin = (now - start) / 60000;
      const totalMin = n * 60;
      if (diffMin >= 0 && diffMin <= totalMin) {
        const x = pad.left + (diffMin / totalMin) * plotW;
        ctx.save();
        ctx.strokeStyle = "#2563eb";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, pad.top);
        ctx.lineTo(Math.round(x) + 0.5, pad.top + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "#2563eb";
        ctx.beginPath();
        ctx.arc(x, pad.top + 1, 3, 0, Math.PI * 2);
        ctx.fill();

        // "Nu" label
        const label = "Nu";
        ctx.font = "600 10px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
        const tw = ctx.measureText(label).width;
        const px = Math.min(Math.max(x - tw / 2 - 6, pad.left), pad.left + plotW - tw - 12);
        const py = pad.top - 18;
        ctx.fillStyle = "#2563eb";
        roundRect(ctx, px, py, tw + 12, 16, 8);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(label, px + 6, py + 8);
        ctx.restore();
      }
    }

    // X-axis hour labels
    ctx.fillStyle = "#6f8079";
    ctx.font = "10px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    prices.forEach((p, i) => {
      const hour = parseInt(String(p.start).split(".")[0], 10);
      const isBoundary = p.dayOffset === 1 && hour === 0;
      const show = hour % 2 === 0 || isBoundary || i === n - 1;
      if (!show) return;
      const x = pad.left + i * slot + slot / 2;
      ctx.fillStyle = p.dayOffset === 1 ? "#557066" : "#6f8079";
      ctx.fillText(timeLabel(p.start), x, midY + plotH / 2 + 8);
    });

    return { hitRegions, pad, plotW, n };
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = typeof r === "number" ? { tl: r, tr: r, br: r, bl: r } : r;
    const tl = Math.max(0, Math.min(rr.tl || 0, w / 2, h / 2));
    const tr = Math.max(0, Math.min(rr.tr || 0, w / 2, h / 2));
    const br = Math.max(0, Math.min(rr.br || 0, w / 2, h / 2));
    const bl = Math.max(0, Math.min(rr.bl || 0, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + tl, y);
    ctx.lineTo(x + w - tr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + tr);
    ctx.lineTo(x + w, y + h - br);
    ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
    ctx.lineTo(x + bl, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - bl);
    ctx.lineTo(x, y + tl);
    ctx.quadraticCurveTo(x, y, x + tl, y);
    ctx.closePath();
  }

  function attachChartTooltip(canvas, hitRegions, useTotal) {
    const tooltip = els.tooltip;
    if (!tooltip) return;

    const dpr = window.devicePixelRatio || 1;

    const show = (index) => {
      const p = hitRegions[index].price;
      if (p.missing) {
        tooltip.innerHTML = `
          <div class="tt-title">${formatSlotLabel(p)}</div>
          <div class="tt-row"><span class="lbl">Status</span><span class="val">Ingen pris endnu</span></div>
          <div class="tt-total"><span>Pris</span><span>Ikke tilgængelig</span></div>
        `;
        tooltip.style.display = "block";
        return;
      }
      const price = useTotal ? p.total : p.variable;
      const label = useTotal ? "Samlet pris" : "Elpris (uden afgifter)";
      tooltip.innerHTML = `
        <div class="tt-title">${formatSlotLabel(p)}</div>
        <div class="tt-row"><span class="lbl">Elpris (grundpris)</span><span class="val">${formatPrice(p.variable)} kr/kWh</span></div>
        <div class="tt-row"><span class="lbl">Netstarif</span><span class="val">${formatPrice(p.gridTariff)} kr/kWh</span></div>
        <div class="tt-row"><span class="lbl">Energiafgift (staten)</span><span class="val">${formatPrice(p.energyDuty)} kr/kWh</span></div>
        <div class="tt-total"><span>${label}</span><span>${formatPrice(price)} kr/kWh</span></div>
      `;
      tooltip.style.display = "block";
    };

    const hide = () => {
      tooltip.style.display = "none";
    };

    const onMove = (evt) => {
      const rect = canvas.getBoundingClientRect();
      const mx = (evt.clientX - rect.left) * dpr;
      let hit = -1;
      for (let i = 0; i < hitRegions.length; i++) {
        const r = hitRegions[i];
        if (mx >= r.x0 * dpr && mx <= r.x1 * dpr) { hit = i; break; }
      }
      if (hit >= 0) {
        show(hit);
        // Position tooltip, keep inside viewport
        const pad = 14;
        tooltip.style.left = "0px";
        tooltip.style.top = "0px";
        const tw = tooltip.offsetWidth || 260;
        const th = tooltip.offsetHeight || 140;
        let left = evt.clientX + pad;
        let top = evt.clientY + pad;
        if (left + tw > window.innerWidth - 8) left = evt.clientX - tw - pad;
        if (top + th > window.innerHeight - 8) top = evt.clientY - th - pad;
        tooltip.style.left = Math.max(8, left) + "px";
        tooltip.style.top = Math.max(8, top) + "px";
      } else {
        hide();
      }
    };

    canvas.onmousemove = onMove;
    canvas.onmouseleave = hide;
    canvas.onmouseout = hide;
  }

  function drawHistoryChart(ctx, days, opts = {}) {
    const { useTotal = true, selectedDate = null, periodAvg = null } = opts;
    const dpr = window.devicePixelRatio || 1;
    const w = ctx.canvas.width / dpr;
    const h = ctx.canvas.height / dpr;
    const pad = { left: 62, right: 18, top: 24, bottom: 40 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;
    const n = days.length;
    if (n === 0) return { hitRegions: [] };

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#fcfefd";
    ctx.fillRect(pad.left, pad.top, plotW, plotH);

    const known = days.filter((d) => !d.missing && Number.isFinite(d.avg));
    if (known.length === 0) return { hitRegions: [] };
    const values = known.map((d) => d.avg);
    const dataMin = Math.min(...values);
    const dataMax = Math.max(...values);
    const rawMax = Math.max(dataMax * 1.12, dataMin + 0.2, 0.5);
    const step = niceStep(rawMax, 5);
    const axisMax = Math.ceil(rawMax / step) * step;

    // Y-axis grid + labels (always from 0)
    ctx.font = "11px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let v = 0; v <= axisMax + step / 100; v += step) {
      const y = pad.top + plotH - (v / axisMax) * plotH;
      ctx.beginPath();
      ctx.strokeStyle = "#e7eeeb";
      ctx.lineWidth = 1;
      ctx.moveTo(pad.left, Math.round(y) + 0.5);
      ctx.lineTo(w - pad.right, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillStyle = "#6b7c76";
      ctx.fillText(formatPrice(v), pad.left - 10, y);
    }

    ctx.fillStyle = "#7b8b84";
    ctx.font = "11px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText("Gns. pris (kr/kWh)", pad.left + 2, 4);

    const slot = plotW / n;
    const barW = Math.max(8, slot * 0.66);
    const gap = (slot - barW) / 2;
    const selectedStr = selectedDate ? toLocalISODate(selectedDate) : null;
    const hitRegions = [];

    days.forEach((d, i) => {
      const x = pad.left + i * slot + gap;
      const isSelected = d.dateStr === selectedStr;
      const isMissing = d.missing || !Number.isFinite(d.avg);

      if (isMissing) {
        const ph = plotH * 0.12;
        const y = pad.top + plotH - ph;
        ctx.fillStyle = "#d7dedd";
        roundRect(ctx, x, y, barW, ph, { tl: 3, tr: 3, br: 0, bl: 0 });
        ctx.fill();
        ctx.strokeStyle = "#c7d2cd";
        ctx.lineWidth = 1;
        roundRect(ctx, x, y, barW, ph, { tl: 3, tr: 3, br: 0, bl: 0 });
        ctx.stroke();
      } else {
        const barH = Math.max(1, (d.avg / axisMax) * plotH);
        const y = pad.top + plotH - barH;
        const radius = Math.min(4, barW / 2, barH);
        ctx.fillStyle = priceColor(d.avg, dataMin, dataMax);
        roundRect(ctx, x, y, barW, barH, { tl: radius, tr: radius, br: 0, bl: 0 });
        ctx.fill();
        if (isSelected) {
          ctx.save();
          ctx.strokeStyle = "#1f7a57";
          ctx.lineWidth = 2;
          roundRect(ctx, x, y, barW, barH, { tl: radius, tr: radius, br: 0, bl: 0 });
          ctx.stroke();
          ctx.restore();
        }
      }

      hitRegions.push({ x0: x, x1: x + barW, index: i, day: d });
    });

    // Period-average horizontal line (hover shows the amount)
    let avgLine = null;
    if (Number.isFinite(periodAvg) && periodAvg > 0) {
      const avgY = pad.top + plotH - (Math.min(periodAvg, axisMax) / axisMax) * plotH;
      ctx.save();
      ctx.beginPath();
      ctx.strokeStyle = "#33463e";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.moveTo(pad.left, Math.round(avgY) + 0.5);
      ctx.lineTo(w - pad.right, Math.round(avgY) + 0.5);
      ctx.stroke();
      ctx.restore();
      avgLine = { y: avgY, value: periodAvg };
    }

    // X-axis labels
    ctx.fillStyle = "#6f8079";
    ctx.font = "10px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    days.forEach((d, i) => {
      const show = i === 0 || i === n - 1 || i % (n > 15 ? 2 : 1) === 0;
      if (!show) return;
      const x = pad.left + i * slot + slot / 2;
      ctx.fillStyle = d.dateStr === selectedStr ? "#1a7f55" : "#6f8079";
      ctx.fillText(formatDateShort(d.date), x, pad.top + plotH + 8);
    });

    // Selected-day marker label
    const selectedIndex = days.findIndex((d) => d.dateStr === selectedStr);
    if (selectedIndex >= 0) {
      const x = pad.left + selectedIndex * slot + slot / 2;
      const label = "Valgt dag";
      ctx.font = "600 10px Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif";
      const tw = ctx.measureText(label).width;
      const px = Math.min(Math.max(x - tw / 2 - 6, pad.left), pad.left + plotW - tw - 12);
      const py = pad.top + 4;
      ctx.fillStyle = "rgba(232, 245, 239, 0.96)";
      roundRect(ctx, px, py, tw + 12, 16, 8);
      ctx.fill();
      ctx.strokeStyle = "rgba(31, 143, 95, 0.25)";
      ctx.lineWidth = 1;
      roundRect(ctx, px, py, tw + 12, 16, 8);
      ctx.stroke();
      ctx.fillStyle = "#1a7f55";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label, px + 6, py + 8);
    }

    return { hitRegions, avgLine };
  }

  function attachHistoryTooltip(canvas, hitRegions, useTotal, selectedDate, avgLine) {
    const tooltip = els.historyTooltip;
    if (!tooltip) return;
    const dpr = window.devicePixelRatio || 1;
    const selectedStr = selectedDate ? toLocalISODate(selectedDate) : null;
    const priceLabel = useTotal ? "Samlet pris" : "Elpris (uden afgifter)";

    const show = (index) => {
      const d = hitRegions[index].day;
      if (d.missing || !Number.isFinite(d.avg)) {
        tooltip.innerHTML = `
          <div class="tt-title">${d.dateStr}</div>
          <div class="tt-row"><span class="lbl">Status</span><span class="val">Ingen data</span></div>
          <div class="tt-total"><span>Gns. pris</span><span>Ikke tilgængelig</span></div>
        `;
      } else {
        tooltip.innerHTML = `
          <div class="tt-title">${d.dateStr}${d.dateStr === selectedStr ? " · valgt dag" : ""}</div>
          <div class="tt-row"><span class="lbl">Måling</span><span class="val">${priceLabel}</span></div>
          <div class="tt-row"><span class="lbl">Dage siden</span><span class="val">${Math.round((selectedDate - d.date) / 86400000)}</span></div>
          <div class="tt-total"><span>Gns. pris</span><span>${formatPrice(d.avg)} kr/kWh</span></div>
        `;
      }
      tooltip.style.display = "block";
    };

    const showAverage = () => {
      tooltip.innerHTML = `
        <div class="tt-title">Periodens gennemsnit</div>
        <div class="tt-row"><span class="lbl">Måling</span><span class="val">${priceLabel}</span></div>
        <div class="tt-total"><span>Gns. pris</span><span>${formatPrice(avgLine.value)} kr/kWh</span></div>
      `;
      tooltip.style.display = "block";
    };

    const hide = () => { tooltip.style.display = "none"; };
    const place = (evt) => {
      const pad = 14;
      tooltip.style.left = "0px";
      tooltip.style.top = "0px";
      const tw = tooltip.offsetWidth || 240;
      const th = tooltip.offsetHeight || 100;
      let left = evt.clientX + pad;
      let top = evt.clientY + pad;
      if (left + tw > window.innerWidth - 8) left = evt.clientX - tw - pad;
      if (top + th > window.innerHeight - 8) top = evt.clientY - th - pad;
      tooltip.style.left = Math.max(8, left) + "px";
      tooltip.style.top = Math.max(8, top) + "px";
    };

    // Horizontal extent of the plotted bars, used to bound the average line hover.
    let xMin = Infinity;
    let xMax = -Infinity;
    hitRegions.forEach((r) => {
      xMin = Math.min(xMin, r.x0);
      xMax = Math.max(xMax, r.x1);
    });

    const onMove = (evt) => {
      const rect = canvas.getBoundingClientRect();
      const mx = (evt.clientX - rect.left) * dpr;
      const my = (evt.clientY - rect.top) * dpr;

      // Hovering near the period-average dashed line shows its amount.
      if (
        avgLine && Number.isFinite(avgLine.value) &&
        mx >= xMin * dpr - 6 * dpr && mx <= xMax * dpr + 6 * dpr &&
        Math.abs(my - avgLine.y * dpr) <= 6 * dpr
      ) {
        showAverage();
        place(evt);
        return;
      }

      let hit = -1;
      for (let i = 0; i < hitRegions.length; i++) {
        const r = hitRegions[i];
        if (mx >= r.x0 * dpr && mx <= r.x1 * dpr) { hit = i; break; }
      }
      if (hit < 0) { hide(); return; }
      show(hit);
      place(evt);
    };
    canvas.onmousemove = onMove;
    canvas.onmouseleave = hide;
    canvas.onmouseout = hide;
  }

  // ---------------------------------------------------------------------------
  // Charging planner
  // ---------------------------------------------------------------------------

  // Absolute start datetime of a timeline slot, based on the selected day.
  function slotStartDate(baseDate, slot) {
    const d = new Date(baseDate);
    d.setDate(d.getDate() + (slot.dayOffset || 0));
    d.setHours(slot.hour || 0, 0, 0, 0);
    return d;
  }

  // A slot can be charged in if its hour has not fully elapsed yet (the hour
  // ending in the future counts, since charging can still start within it).
  function buildChargeableMask(prices, baseDate, now) {
    return prices.map((p) => {
      if (!p || p.missing) return false;
      const end = slotStartDate(baseDate, p);
      end.setHours(end.getHours() + 1);
      return end.getTime() > now.getTime();
    });
  }

  function findCheapestWindow(prices, hours, useTotal, mask) {
    let best = null;
    for (let i = 0; i <= prices.length - hours; i++) {
      let sum = 0;
      let valid = true;
      for (let j = 0; j < hours; j++) {
        const p = prices[i + j];
        if (!p || p.missing) { valid = false; break; }
        if (mask && !mask[i + j]) { valid = false; break; }
        sum += useTotal ? p.total : p.variable;
      }
      if (!valid) continue;
      if (!best || sum < best.sum) {
        best = { start: i, end: i + hours - 1, sum, avg: sum / hours };
      }
    }
    return best;
  }

  function findMostExpensiveWindow(prices, hours, useTotal, mask) {
    let best = null;
    for (let i = 0; i <= prices.length - hours; i++) {
      let sum = 0;
      let valid = true;
      for (let j = 0; j < hours; j++) {
        const p = prices[i + j];
        if (!p || p.missing) { valid = false; break; }
        if (mask && !mask[i + j]) { valid = false; break; }
        sum += useTotal ? p.total : p.variable;
      }
      if (!valid) continue;
      if (!best || sum > best.sum) {
        best = { start: i, end: i + hours - 1, sum, avg: sum / hours };
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  let currentRegion = DEFAULT_REGION;
  let currentDay = new Date();

  function activeHourIndex(prices) {
    const hour = new Date().getHours();
    return prices.findIndex((p) => parseInt(p.start.split(".")[0], 10) === hour);
  }

  function showChartError(message) {
    const el = $("chartError");
    el.innerHTML = `<div class="err-title">Kunne ikke indlæse priser</div><div style="font-size:12px">${message}</div>`;
    el.style.display = "block";
    els.priceChart.style.display = "none";
  }

  function hideChartError() {
    $("chartError").style.display = "none";
    els.priceChart.style.display = "block";
  }

  function setLoading(isLoading) {
    if (els.chartLoading) els.chartLoading.style.display = isLoading ? "flex" : "none";
    if (els.refreshBtn) {
      els.refreshBtn.disabled = !!isLoading;
      els.refreshBtn.setAttribute("aria-busy", isLoading ? "true" : "false");
    }
    if (els.refreshBtnLabel) els.refreshBtnLabel.textContent = isLoading ? "Henter…" : "Opdater";
    document.body.style.cursor = isLoading ? "progress" : "";
  }

  function showCorsError(message) {
    els.corsBanner.style.display = "flex";
    els.corsMessage.innerHTML = message;
    showChartError(message);
  }

  function hideCorsError() {
    els.corsBanner.style.display = "none";
  }

  let renderSeq = 0;

  async function render() {
    const seq = ++renderSeq;
    const region = currentRegion;
    const useTotal = els.includeTaxes.checked;
    const chargeHours = Math.min(24, Math.max(1, parseInt(els.chargeHoursInput.value, 10) || 1));
    const chargePowerKw = parseFloat(els.chargePowerInput.value) || CHARGE_POWER_KW_DEFAULT;
    const batteryCapacityKwh = parseFloat(els.batteryCapacityInput.value) || BATTERY_CAPACITY_KWH_DEFAULT;
    const currentSoc = parseFloat(els.currentSocInput.value) || CURRENT_SOC_PERCENT_DEFAULT;
    const targetSoc = parseFloat(els.targetSocInput.value) || TARGET_SOC_PERCENT_DEFAULT;

    els.regionChip.textContent = region === "east" ? "Øst (DK2)" : "Vest (DK1)";
    els.windowChip.textContent = `${chargeHours}t vindue`;
    hideCorsError();
    hideChartError();
    setLoading(true);

    try {
      const data = await fetchPrices(currentDay, region, DEFAULT_MARKET_ID, DEFAULT_LANG);
      if (seq !== renderSeq) return; // stale response
      const prices = data.prices;

      const active = useTotal ? "total" : "variable";
      const known = prices.filter((p) => !p.missing && Number.isFinite(p[active]));
      if (known.length === 0) {
        throw new Error("Ingen prisdata tilgængelig for den valgte dag.");
      }
      const values = known.map((p) => p[active]);
      const min = Math.min(...values);
      const max = Math.max(...values);
      const avg = values.reduce((a, b) => a + b, 0) / values.length;

      // Only future hours can be charged in: hours that have already passed
      // are masked out of the window search.
      const now = new Date();
      const chargeMask = buildChargeableMask(prices, currentDay, now);

      const windowResult = findCheapestWindow(prices, chargeHours, useTotal, chargeMask);
      const highlight = new Set();
      if (windowResult) {
        for (let i = windowResult.start; i <= windowResult.end; i++) highlight.add(i);
      }

      const windowLabel = windowResult
        ? `Bedste opladning: ${timeLabel(prices[windowResult.start].start)}–${timeLabel(prices[windowResult.end].end)}`
        : "";

      const ctx = resizeCanvas(els.priceChart);
      const chartResult = drawChart(ctx, prices, {
        min,
        max,
        highlight,
        startIconIndex: windowResult ? windowResult.start : -1,
        valueKey: active,
        selectedDay: currentDay,
        windowLabel,
      });

      attachChartTooltip(els.priceChart, chartResult.hitRegions, useTotal);

      const cheapestHour = known.reduce((a, b) => (b[active] < a[active] ? b : a));
      const mostExpensiveHour = known.reduce((a, b) => (b[active] > a[active] ? b : a));

      els.summaryCheapest.textContent = `${hourRange(cheapestHour)} — ${formatPrice(cheapestHour[active])} kr/kWh`;
      els.summaryCheapestDetail.textContent = `Grundpris ${formatPrice(cheapestHour.variable)} + nettarif ${formatPrice(cheapestHour.gridTariff)} + afgift ${formatPrice(cheapestHour.energyDuty)}`;
      els.summaryMostExpensive.textContent = `${hourRange(mostExpensiveHour)} — ${formatPrice(mostExpensiveHour[active])} kr/kWh`;
      els.summaryMostExpensiveDetail.textContent = `Grundpris ${formatPrice(mostExpensiveHour.variable)} + nettarif ${formatPrice(mostExpensiveHour.gridTariff)} + afgift ${formatPrice(mostExpensiveHour.energyDuty)}`;
      els.summaryAverage.textContent = formatPrice(avg) + " kr/kWh";

      if (windowResult) {
        const startSlot = prices[windowResult.start];
        const endSlot = prices[windowResult.end];
        const mostExpensiveWindow = findMostExpensiveWindow(prices, chargeHours, useTotal, chargeMask);
        const savings = mostExpensiveWindow ? (mostExpensiveWindow.sum - windowResult.sum) : 0;
        const windowKwh = chargePowerKw * chargeHours;
        const windowCostKr = chargePowerKw * windowResult.sum;

        els.summaryWindow.textContent = `${formatSlotLabel(startSlot)} → ${timeLabel(endSlot.end)}${endSlot.dayOffset === 1 ? " (næste dag)" : ""}`;
        els.summaryWindowDetail.textContent = `${chargeHours} timer · ${formatKwh(windowKwh)} kWh${mostExpensiveWindow ? "" : ""}`;
        els.summaryWindowCost.textContent = formatPrice(windowCostKr) + " kr";
        els.summaryWindowCostDetail.textContent = `${chargeHours} t × ${chargePowerKw} kW`;
        els.summarySavings.textContent = savings > 0 ? `-${formatPrice(chargePowerKw * savings)} kr` : "—";
      } else {
        const futureHours = chargeMask.filter(Boolean).length;
        els.summaryWindow.textContent = "Ikke tilgængeligt";
        els.summaryWindowDetail.textContent =
          futureHours === 0
            ? "Alle timer for den valgte dag er allerede passerede"
            : `Kun ${futureHours} time${futureHours === 1 ? "" : "r"} med pris igen – ikke nok til et ${chargeHours}t vindue`;
        els.summaryWindowCost.textContent = "—";
        els.summaryWindowCostDetail.textContent = "—";
        els.summarySavings.textContent = "—";
      }
    } catch (err) {
      if (seq !== renderSeq) return;
      console.error(err);
      if (err instanceof CORSError) {
        showCorsError(
          `<div>${err.message}</div>
           <div style="margin-top:8px; color:#6d4a4a;">Sørg for at den lokale proxy kører, og åbn siden via en lokal webserver.</div>
           <ul style="margin:8px 0 0 18px; padding:0;">
             <li>Kør proxy: <code>python3 proxy.py</code> (i <code>verdo-price-app</code>)</li>
             <li>Servér appen: <code>python3 -m http.server 8000</code></li>
             <li>Åbn: <code>http://localhost:8000</code></li>
           </ul>`
        );
      } else {
        showChartError((err && err.message) ? err.message : "Unknown error loading prices");
      }
    } finally {
      if (seq === renderSeq) setLoading(false);
    }
  }

  let historySeq = 0;

  function setHistoryLoading(isLoading) {
    if (els.historyLoading) els.historyLoading.style.display = isLoading ? "flex" : "none";
    if (els.historyChart) els.historyChart.setAttribute("aria-busy", isLoading ? "true" : "false");
  }

  function showHistoryError(message) {
    const el = $("historyError");
    if (!el) return;
    el.innerHTML = `<div class="err-title">Kunne ikke indlæse historik</div><div style="font-size:12px">${message}</div>`;
    el.style.display = "block";
    if (els.historyChart) els.historyChart.style.display = "none";
    if (els.historyTooltip) els.historyTooltip.style.display = "none";
  }

  function hideHistoryError() {
    const el = $("historyError");
    if (el) el.style.display = "none";
    if (els.historyChart) els.historyChart.style.display = "block";
  }

  async function renderHistory() {
    const seq = ++historySeq;
    const useTotal = els.includeTaxes && els.includeTaxes.checked;
    const selectedDay = new Date(currentDay);
    const dates = getHistoryDates(selectedDay);
    const first = dates[0];
    const last = dates[dates.length - 1];

    if (els.historyRange) {
      els.historyRange.textContent = `${formatDateShort(first)} – ${formatDateShort(last)} ${last.getFullYear()}`;
    }
    if (els.historyChip) els.historyChip.textContent = `${dates.length} dage`;
    if (els.historyNote) {
      els.historyNote.textContent = dates.length >= 15
        ? "Verdos API tillader kun 14 dage tilbage (15 dage inkl. valgt dato). 30 dage er derfor ikke muligt med dette API."
        : "Grafen viser tilgængelige dage op til den valgte dato. Verdos API tillader maks. 14 dage tilbage.";
    }

    hideHistoryError();
    setHistoryLoading(true);

    try {
      const days = await fetchHistoryDays(
        dates,
        currentRegion,
        DEFAULT_MARKET_ID,
        DEFAULT_LANG,
        !!useTotal
      );
      if (seq !== historySeq) return;

      const known = days.filter((d) => !d.missing && Number.isFinite(d.avg));
      if (known.length === 0) {
        throw new Error("Ingen daglige gennemsnit tilgængelige for perioden.");
      }

      const ctx = resizeCanvas(els.historyChart);
      const periodAvg = known.reduce((a, d) => a + d.avg, 0) / known.length;
      const result = drawHistoryChart(ctx, days, {
        useTotal: !!useTotal,
        selectedDate: selectedDay,
        periodAvg,
      });
      attachHistoryTooltip(els.historyChart, result.hitRegions, !!useTotal, selectedDay, result.avgLine);
    } catch (err) {
      if (seq !== historySeq) return;
      console.error(err);
      showHistoryError((err && err.message) ? err.message : "Ukendt fejl");
    } finally {
      if (seq === historySeq) setHistoryLoading(false);
    }
  }

  function init() {
    try {
      // --- Canvas self-test: draw a colored box so we know canvas works ---
      const ctxTest = els.priceChart.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      const rect = els.priceChart.getBoundingClientRect();
      els.priceChart.width = Math.max(1, Math.round(rect.width * dpr));
      els.priceChart.height = Math.max(1, Math.round(rect.height * dpr));
      ctxTest.scale(dpr, dpr);
      ctxTest.fillStyle = "#f3f6f5";
      ctxTest.fillRect(0, 0, els.priceChart.width / dpr, els.priceChart.height / dpr);
      ctxTest.fillStyle = "#7b8b84";
      ctxTest.font = "14px Inter, sans-serif";
      ctxTest.textAlign = "center";
      ctxTest.textBaseline = "middle";
      ctxTest.fillText("Indlæser priser…", els.priceChart.width / dpr / 2, els.priceChart.height / dpr / 2);

      const today = new Date();
      today.setHours(0, 0, 0, 0);
      // Always default to the actual current local date on load/reload.
      // (Avoid valueAsDate which uses UTC and can shift the day in some timezones.)
      els.dateInput.value = toLocalISODate(today);
      currentDay = new Date(today);
      // Verdo API accepts today−14 days … tomorrow only (anything else is a
      // 404: "Date must be between today and 14 days in the past.").
      const earliest = new Date(today);
      earliest.setDate(today.getDate() - API_MAX_DAYS_BACK);
      const latest = new Date(today);
      latest.setDate(today.getDate() + 1);
      els.dateInput.min = toLocalISODate(earliest);
      els.dateInput.max = toLocalISODate(latest);

      if (!els.chargePowerInput.value) els.chargePowerInput.value = CHARGE_POWER_KW_DEFAULT;
      if (!els.batteryCapacityInput.value) els.batteryCapacityInput.value = BATTERY_CAPACITY_KWH_DEFAULT;
      if (!els.currentSocInput.value) els.currentSocInput.value = CURRENT_SOC_PERCENT_DEFAULT;
      if (!els.targetSocInput.value) els.targetSocInput.value = TARGET_SOC_PERCENT_DEFAULT;

      function updateChargeHoursFromConfig() {
        const power = parseFloat(els.chargePowerInput.value) || CHARGE_POWER_KW_DEFAULT;
        const cap = parseFloat(els.batteryCapacityInput.value) || BATTERY_CAPACITY_KWH_DEFAULT;
        const cur = parseFloat(els.currentSocInput.value) || CURRENT_SOC_PERCENT_DEFAULT;
        const tgt = parseFloat(els.targetSocInput.value) || TARGET_SOC_PERCENT_DEFAULT;
        const neededKwh = ((tgt - cur) / 100) * cap;
        const defaultHours = power > 0 ? neededKwh / power : 4;
        els.chargeHoursInput.value = Math.min(24, Math.max(1, Math.round(defaultHours * 10) / 10));
      }
      updateChargeHoursFromConfig();

      const onChange = () => {
        currentRegion = els.regionSelect.value;
        currentDay = parseLocalISODate(els.dateInput.value);
        render();
        renderHistory();
      };

      const onEvConfigInput = () => {
        updateChargeHoursFromConfig();
        render();
      };

      const onTaxChange = () => {
        render();
        renderHistory();
      };

      const onRefresh = () => {
        render();
        renderHistory();
      };

      els.dateInput.addEventListener("change", onChange);
      els.regionSelect.addEventListener("change", onChange);
      els.chargeHoursInput.addEventListener("input", render);
      els.chargePowerInput.addEventListener("input", onEvConfigInput);
      els.batteryCapacityInput.addEventListener("input", onEvConfigInput);
      els.currentSocInput.addEventListener("input", onEvConfigInput);
      els.targetSocInput.addEventListener("input", onEvConfigInput);
      els.includeTaxes.addEventListener("change", onTaxChange);
      els.refreshBtn.addEventListener("click", onRefresh);
      window.addEventListener("resize", () => {
        render();
        renderHistory();
      });

      render();
      renderHistory();
    } catch (err) {
      console.error("Init error:", err);
      showChartError("Init error: " + err.message);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
