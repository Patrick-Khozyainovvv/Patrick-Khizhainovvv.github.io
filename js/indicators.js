/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0
 * Модуль программного расчёта технических индикаторов (исключительно по завершённым свечам).
 */
(function (root) {
  'use strict';

  class IndicatorEngine {
    /**
     * Проверяет структурную и числовую корректность свечи.
     */
    static isValidCandle(k) {
      if (!k || typeof k !== 'object') return false;
      const fields = [k.openTime, k.closeTime, k.open, k.high, k.low, k.close, k.volume];
      if (!fields.every(v => typeof v === 'number' && Number.isFinite(v))) return false;
      if (k.open <= 0 || k.high <= 0 || k.low <= 0 || k.close <= 0) return false;
      if (k.volume < 0) return false;
      if (k.closeTime <= k.openTime) return false;
      if (k.high < k.low) return false;
      if (k.high < k.open || k.high < k.close) return false;
      if (k.low > k.open || k.low > k.close) return false;
      return true;
    }

    /**
     * Отделяет только строго завершённые и корректные свечи (closeTime < referenceNowMs),
     * отсортированные по возрастанию openTime без дубликатов.
     */
    static extractClosedCandles(klines, referenceNowMs = Date.now()) {
      if (!Array.isArray(klines)) return [];
      const seen = new Set();
      const closed = [];
      for (const k of klines) {
        if (!this.isValidCandle(k)) continue;
        if (k.closeTime < referenceNowMs && k.openTime < referenceNowMs) {
          if (!seen.has(k.openTime)) {
            seen.add(k.openTime);
            closed.push(k);
          }
        }
      }
      closed.sort((a, b) => a.openTime - b.openTime);
      return closed;
    }

    static calcSMA(values, period) {
      if (!Array.isArray(values) || period <= 0 || values.length < period) return null;
      let sum = 0;
      for (let i = values.length - period; i < values.length; i++) {
        sum += values[i];
      }
      return sum / period;
    }

    static calcEMASeries(values, period) {
      const result = new Array(values.length).fill(null);
      if (!Array.isArray(values) || period <= 0 || values.length < period) return result;
      let sum = 0;
      for (let i = 0; i < period; i++) sum += values[i];
      let ema = sum / period;
      result[period - 1] = ema;
      const k = 2 / (period + 1);
      for (let i = period; i < values.length; i++) {
        ema = (values[i] - ema) * k + ema;
        result[i] = ema;
      }
      return result;
    }

    /**
     * RSI(14) по классическому сглаживанию Уайлдера (Wilder's Smoothing).
     */
    static calcRSISeries(closes, period = 14) {
      const result = new Array(closes.length).fill(null);
      if (!Array.isArray(closes) || period <= 0 || closes.length <= period) return result;
      let gainSum = 0;
      let lossSum = 0;
      for (let i = 1; i <= period; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gainSum += diff;
        else lossSum -= diff;
      }
      let avgGain = gainSum / period;
      let avgLoss = lossSum / period;
      if (avgGain === 0 && avgLoss === 0) {
        result[period] = 50;
      } else if (avgLoss === 0) {
        result[period] = 100;
      } else {
        result[period] = 100 - (100 / (1 + avgGain / avgLoss));
      }
      for (let i = period + 1; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        const gain = diff > 0 ? diff : 0;
        const loss = diff < 0 ? -diff : 0;
        avgGain = (avgGain * (period - 1) + gain) / period;
        avgLoss = (avgLoss * (period - 1) + loss) / period;
        if (avgGain === 0 && avgLoss === 0) {
          result[i] = 50;
        } else if (avgLoss === 0) {
          result[i] = 100;
        } else {
          result[i] = 100 - (100 / (1 + avgGain / avgLoss));
        }
      }
      return result;
    }

    /**
     * MACD(12, 26, 9): EMA(12) - EMA(26), сигнальная EMA(9) от MACD, гистограмма.
     */
    static calcMACDSeries(closes, fast = 12, slow = 26, signal = 9) {
      const emaFast = this.calcEMASeries(closes, fast);
      const emaSlow = this.calcEMASeries(closes, slow);
      const macdLine = new Array(closes.length).fill(null);
      const validMacdValues = [];
      const validIndices = [];
      for (let i = 0; i < closes.length; i++) {
        if (emaFast[i] !== null && emaSlow[i] !== null) {
          const val = emaFast[i] - emaSlow[i];
          macdLine[i] = val;
          validMacdValues.push(val);
          validIndices.push(i);
        }
      }
      const signalLine = new Array(closes.length).fill(null);
      const histogram = new Array(closes.length).fill(null);
      if (validMacdValues.length >= signal) {
        const sigCompact = this.calcEMASeries(validMacdValues, signal);
        for (let j = 0; j < sigCompact.length; j++) {
          if (sigCompact[j] !== null) {
            const origIdx = validIndices[j];
            signalLine[origIdx] = sigCompact[j];
            histogram[origIdx] = macdLine[origIdx] - sigCompact[j];
          }
        }
      }
      return { macdLine, signalLine, histogram };
    }

    /**
     * Поиск локальных уровней поддержки и сопротивления по фракталам (pivot high/low).
     */
    static calcSupportResistance(closedCandles, lookback = 80) {
      const slice = closedCandles.slice(-lookback);
      if (slice.length < 10) {
        return { support: null, resistance: null, pivotsLow: [], pivotsHigh: [] };
      }
      const lastClose = slice[slice.length - 1].close;
      const pivotsHigh = [];
      const pivotsLow = [];
      const leftRight = 3;
      for (let i = leftRight; i < slice.length - leftRight; i++) {
        let isHigh = true;
        let isLow = true;
        for (let j = i - leftRight; j <= i + leftRight; j++) {
          if (j === i) continue;
          if (slice[j].high >= slice[i].high) isHigh = false;
          if (slice[j].low <= slice[i].low) isLow = false;
        }
        if (isHigh) pivotsHigh.push(slice[i].high);
        if (isLow) pivotsLow.push(slice[i].low);
      }
      const below = pivotsLow.filter(p => p < lastClose).sort((a, b) => b - a);
      const above = pivotsHigh.filter(p => p > lastClose).sort((a, b) => a - b);
      const recentLows = slice.slice(-25).map(c => c.low);
      const recentHighs = slice.slice(-25).map(c => c.high);
      const support = below.length > 0 ? below[0] : Math.min(...recentLows);
      const resistance = above.length > 0 ? above[0] : Math.max(...recentHighs);
      return {
        support,
        resistance,
        pivotsLow: below.slice(0, 3),
        pivotsHigh: above.slice(0, 3)
      };
    }

    /**
     * Полный детерминированный снимок индикаторов по массиву ЗАВЕРШЁННЫХ свечей.
     */
    static computeFullSnapshot(closedCandles) {
      if (!Array.isArray(closedCandles) || closedCandles.length < 35) {
        return null;
      }
      const closes = closedCandles.map(c => c.close);
      const volumes = closedCandles.map(c => c.volume);
      const lastIdx = closedCandles.length - 1;
      const lastCandle = closedCandles[lastIdx];

      const ema20Series = this.calcEMASeries(closes, 20);
      const ema50Series = this.calcEMASeries(closes, 50);
      const ema200Series = this.calcEMASeries(closes, 200);
      const rsi14Series = this.calcRSISeries(closes, 14);
      const macdSeries = this.calcMACDSeries(closes, 12, 26, 9);
      const sr = this.calcSupportResistance(closedCandles, 90);

      const volSma20 = this.calcSMA(volumes, 20);
      const lastVol = volumes[lastIdx];
      const rvol = volSma20 && volSma20 > 0 ? lastVol / volSma20 : 1.0;

      return {
        candleCount: closedCandles.length,
        lastOpenTime: lastCandle.openTime,
        lastCloseTime: lastCandle.closeTime,
        open: lastCandle.open,
        high: lastCandle.high,
        low: lastCandle.low,
        close: lastCandle.close,
        volume: lastVol,
        volSma20,
        rvol,
        rsi14: rsi14Series[lastIdx],
        macd: {
          line: macdSeries.macdLine[lastIdx],
          signal: macdSeries.signalLine[lastIdx],
          histogram: macdSeries.histogram[lastIdx]
        },
        ema: {
          ema20: ema20Series[lastIdx],
          ema50: ema50Series[lastIdx],
          ema200: ema200Series[lastIdx]
        },
        levels: {
          support: sr.support,
          resistance: sr.resistance,
          pivotsLow: sr.pivotsLow,
          pivotsHigh: sr.pivotsHigh
        },
        series: {
          ema20: ema20Series,
          ema50: ema50Series,
          ema200: ema200Series,
          rsi14: rsi14Series,
          macdLine: macdSeries.macdLine,
          macdSignal: macdSeries.signalLine,
          macdHist: macdSeries.histogram
        }
      };
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { IndicatorEngine };
  } else {
    root.IndicatorEngine = IndicatorEngine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
