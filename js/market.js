/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0-final2
 * Модуль получения публичных рыночных данных Binance Spot API.
 * В v1.0-final2 добавлен явный флаг isServerTimeSynced в ответ fetchAllMarketData(),
 * чтобы приложение отличало подтверждённое серверное время от локальных часов устройства.
 */
(function (root) {
  'use strict';

  const getConfig = () => {
    if (typeof module !== 'undefined' && module.exports) {
      return require('./config.js').ATE_CONFIG;
    }
    return root.ATE_CONFIG;
  };

  const getIndicatorEngine = () => {
    if (typeof module !== 'undefined' && module.exports) {
      return require('./indicators.js').IndicatorEngine;
    }
    return root.IndicatorEngine;
  };

  class MarketDataService {
    constructor(fetchImpl = null, initialBaseUrl = null) {
      const CFG = getConfig();
      this.fetchFn = fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
      this.fallbackUrls = [...CFG.API_ENDPOINTS];
      this.apiBaseUrl = initialBaseUrl && this.fallbackUrls.includes(initialBaseUrl)
        ? initialBaseUrl
        : this.fallbackUrls[0];
    }

    setApiBaseUrl(url) {
      if (this.fallbackUrls.includes(url)) {
        this.apiBaseUrl = url;
      }
    }

    async fetchWithFallback(path, timeoutMs = 8000) {
      if (!this.fetchFn) {
        throw new Error('Функция fetch недоступна в текущей среде.');
      }
      const candidates = [this.apiBaseUrl, ...this.fallbackUrls.filter(u => u !== this.apiBaseUrl)];
      let lastErr = null;
      for (const base of candidates) {
        try {
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
          const res = await this.fetchFn(`${base}${path}`, {
            signal: controller ? controller.signal : undefined,
            cache: 'no-store'
          });
          if (timer) clearTimeout(timer);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          this.apiBaseUrl = base;
          return data;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('Не удалось подключиться ни к одному публичному узлу Binance Spot API.');
    }

    static parseBinanceKlines(rawKlines) {
      if (!Array.isArray(rawKlines)) {
        throw new Error('Некорректный формат массива свечей от Binance API.');
      }
      const parsed = rawKlines.map(k => ({
        openTime: Number(k[0]),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
        closeTime: Number(k[6])
      }));
      const IE = getIndicatorEngine();
      const valid = parsed.filter(c => IE.isValidCandle(c));
      if (valid.length === 0) {
        throw new Error('Все полученные свечи содержат некорректные значения.');
      }
      return valid;
    }

    async fetchServerTime() {
      try {
        const res = await this.fetchWithFallback('/api/v3/time', 5000);
        const st = Number(res?.serverTime);
        return Number.isFinite(st) && st > 0 ? st : null;
      } catch (_) {
        return null;
      }
    }

    async fetchLivePrices() {
      const CFG = getConfig();
      const encoded = encodeURIComponent(JSON.stringify(CFG.SYMBOLS));
      const pricesRaw = await this.fetchWithFallback(`/api/v3/ticker/price?symbols=${encoded}`);
      if (!Array.isArray(pricesRaw)) {
        throw new Error('Некорректный формат ответа ticker/price.');
      }
      const prices = {};
      for (const item of pricesRaw) {
        const price = Number(item.price);
        if (CFG.SYMBOLS.includes(item.symbol) && Number.isFinite(price) && price > 0) {
          prices[item.symbol] = price;
        }
      }
      for (const sym of CFG.SYMBOLS) {
        if (!Number.isFinite(prices[sym]) || prices[sym] <= 0) {
          throw new Error(`Отсутствует корректная котировка для ${sym}.`);
        }
      }
      return prices;
    }

    async fetchKlinesRange(symbol, interval = '15m', startTimeMs, endTimeMs = Date.now(), maxPages = 10) {
      if (!Number.isFinite(startTimeMs) || startTimeMs <= 0 || startTimeMs >= endTimeMs) return [];
      const all = [];
      let cursor = Math.floor(startTimeMs);
      for (let page = 0; page < maxPages && cursor < endTimeMs; page++) {
        const raw = await this.fetchWithFallback(
          `/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${cursor}&endTime=${Math.floor(endTimeMs)}&limit=1000`
        );
        if (!Array.isArray(raw) || raw.length === 0) break;
        const parsed = MarketDataService.parseBinanceKlines(raw);
        for (const c of parsed) {
          if (c.openTime >= cursor) all.push(c);
        }
        const last = parsed[parsed.length - 1];
        if (!last || last.closeTime + 1 <= cursor || raw.length < 1000) break;
        cursor = last.closeTime + 1;
      }
      return all;
    }

    async fetchAllMarketData(localNowMs = Date.now()) {
      const CFG = getConfig();
      const IE = getIndicatorEngine();
      const [prices, serverTimeMs] = await Promise.all([
        this.fetchLivePrices(),
        this.fetchServerTime()
      ]);

      const isServerTimeSynced = Number.isFinite(serverTimeMs) && serverTimeMs > 0;
      const effectiveNowMs = isServerTimeSynced ? serverTimeMs : localNowMs;
      const clockSkewMs = isServerTimeSynced ? Math.abs(localNowMs - serverTimeMs) : 0;

      const result = {
        BTCUSDT: { livePrice: prices.BTCUSDT, klines: {}, snapshots: {} },
        ETHUSDT: { livePrice: prices.ETHUSDT, klines: {}, snapshots: {} },
        fetchedAt: effectiveNowMs,
        localFetchedAt: localNowMs,
        serverTimeMs: isServerTimeSynced ? serverTimeMs : null,
        isServerTimeSynced,
        clockSkewMs,
        endpointUsed: this.apiBaseUrl
      };

      const tasks = [];
      for (const sym of CFG.SYMBOLS) {
        for (const tf of CFG.TIMEFRAMES) {
          tasks.push(
            this.fetchWithFallback(`/api/v3/klines?symbol=${sym}&interval=${tf}&limit=250`)
              .then(raw => {
                const parsed = MarketDataService.parseBinanceKlines(raw);
                const closedOnly = IE.extractClosedCandles(parsed, effectiveNowMs);
                result[sym].klines[tf] = parsed;
                result[sym].snapshots[tf] = IE.computeFullSnapshot(closedOnly);
              })
          );
        }
      }
      await Promise.all(tasks);
      return result;
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MarketDataService };
  } else {
    root.MarketDataService = MarketDataService;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
