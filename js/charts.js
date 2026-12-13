/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0
 * Модуль отрисовки HTML5 Canvas графиков:
 * - Свечной график + объём + EMA 20/50/200 + уровни поддержки/сопротивления
 * - Осцилляторы RSI(14) и MACD(12,26,9)
 * - Кривая капитала ATE против пассивных портфелей (BTC B&H, ETH B&H, 50/50)
 */
(function (root) {
  'use strict';

  class ChartRenderer {
    static _prepareCanvas(canvas) {
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(240, Math.floor(rect.width || canvas.parentElement?.clientWidth || 320));
      const height = Math.max(120, Math.floor(rect.height || canvas.parentElement?.clientHeight || 200));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      return { ctx, width, height };
    }

    static _drawEmpty(canvas, message) {
      const prep = this._prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, width, height } = prep;
      ctx.fillStyle = '#080c16';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#64748b';
      ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(message, width / 2, height / 2);
    }

    /**
     * Рисует свечной график закрытых свечей, EMA20/50/200, объёмы и уровни S/R.
     */
    static renderPriceChart(canvas, closedCandles, snapshot, openPosition = null) {
      if (!closedCandles || closedCandles.length < 10 || !snapshot) {
        this._drawEmpty(canvas, 'Нет завершённых свечей для отображения графика');
        return;
      }
      const prep = this._prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, width, height } = prep;

      const visibleCount = Math.min(closedCandles.length, 75);
      const startIdx = closedCandles.length - visibleCount;
      const candles = closedCandles.slice(startIdx);

      const padLeft = 8;
      const padRight = 64;
      const padTop = 12;
      const padBottom = 20;
      const chartW = width - padLeft - padRight;
      const chartH = height - padTop - padBottom;
      const volH = Math.floor(chartH * 0.18);
      const priceH = chartH - volH - 6;

      let minP = Infinity;
      let maxP = -Infinity;
      let maxVol = 0;

      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        if (c.low < minP) minP = c.low;
        if (c.high > maxP) maxP = c.high;
        if (c.volume > maxVol) maxVol = c.volume;
        const gIdx = startIdx + i;
        for (const sKey of ['ema20', 'ema50', 'ema200']) {
          const v = snapshot.series[sKey]?.[gIdx];
          if (v !== null && v !== undefined) {
            if (v < minP) minP = v;
            if (v > maxP) maxP = v;
          }
        }
      }

      if (snapshot.levels?.support && snapshot.levels.support > 0) {
        minP = Math.min(minP, snapshot.levels.support);
      }
      if (snapshot.levels?.resistance && snapshot.levels.resistance > 0) {
        maxP = Math.max(maxP, snapshot.levels.resistance);
      }
      if (openPosition) {
        minP = Math.min(minP, openPosition.stopLoss);
        maxP = Math.max(maxP, openPosition.takeProfit);
      }

      const range = Math.max(maxP - minP, maxP * 0.002);
      minP -= range * 0.06;
      maxP += range * 0.06;
      const finalRange = maxP - minP;

      const yOf = (price) => padTop + ((maxP - price) / finalRange) * priceH;
      const stepX = chartW / candles.length;
      const candleW = Math.max(2, Math.floor(stepX * 0.65));

      // Фон и горизонтальная сетка
      ctx.fillStyle = '#080c16';
      ctx.fillRect(0, 0, width, height);

      ctx.strokeStyle = 'rgba(51, 65, 85, 0.35)';
      ctx.lineWidth = 1;
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = '#64748b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';

      const gridLines = 4;
      for (let i = 0; i <= gridLines; i++) {
        const y = padTop + (priceH / gridLines) * i;
        const pVal = maxP - (finalRange / gridLines) * i;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        ctx.fillText(pVal >= 1000 ? pVal.toFixed(0) : pVal.toFixed(2), width - padRight + 4, y);
      }

      // Уровни поддержки и сопротивления
      const drawHLine = (price, color, dashed = true, label = null) => {
        if (!Number.isFinite(price)) return;
        const y = yOf(price);
        if (y < padTop || y > padTop + priceH) return;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        if (dashed) ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        if (label) {
          ctx.fillStyle = color;
          ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillText(label, padLeft + 4, y - 6);
        }
        ctx.restore();
      };

      if (snapshot.levels?.support) drawHLine(snapshot.levels.support, 'rgba(52, 211, 153, 0.7)', true);
      if (snapshot.levels?.resistance) drawHLine(snapshot.levels.resistance, 'rgba(251, 113, 133, 0.7)', true);

      // Если есть открытая позиция — показываем Entry / SL / TP
      if (openPosition) {
        drawHLine(openPosition.entryPrice, '#38bdf8', false, 'ENTRY');
        drawHLine(openPosition.stopLoss, '#f43f5e', true, 'SL');
        drawHLine(openPosition.takeProfit, '#10b981', true, 'TP');
      }

      // Объёмы внизу графика
      const volBaseY = padTop + priceH + volH + 4;
      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        const x = padLeft + i * stepX + (stepX - candleW) / 2;
        const barH = maxVol > 0 ? (c.volume / maxVol) * volH : 0;
        const isUp = c.close >= c.open;
        ctx.fillStyle = isUp ? 'rgba(16, 185, 129, 0.28)' : 'rgba(244, 63, 94, 0.28)';
        ctx.fillRect(x, volBaseY - barH, candleW, barH);
      }

      // Свечи
      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        const cx = padLeft + i * stepX + stepX / 2;
        const x = cx - candleW / 2;
        const isUp = c.close >= c.open;
        const color = isUp ? '#10b981' : '#f43f5e';
        const yHigh = yOf(c.high);
        const yLow = yOf(c.low);
        const yOpen = yOf(c.open);
        const yClose = yOf(c.close);

        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, yHigh);
        ctx.lineTo(cx, yLow);
        ctx.stroke();

        const bodyTop = Math.min(yOpen, yClose);
        const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
        ctx.fillStyle = color;
        ctx.fillRect(x, bodyTop, candleW, bodyH);
      }

      // Линии EMA 20 / 50 / 200
      const drawSeriesLine = (series, color) => {
        if (!series) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < candles.length; i++) {
          const val = series[startIdx + i];
          if (val === null || val === undefined) continue;
          const x = padLeft + i * stepX + stepX / 2;
          const y = yOf(val);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      };

      drawSeriesLine(snapshot.series.ema20, '#fbbf24');
      drawSeriesLine(snapshot.series.ema50, '#38bdf8');
      drawSeriesLine(snapshot.series.ema200, '#c084fc');

      // Временные метки снизу
      ctx.fillStyle = '#64748b';
      ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      const labelStep = Math.max(1, Math.floor(candles.length / 4));
      for (let i = 0; i < candles.length; i += labelStep) {
        const d = new Date(candles[i].closeTime);
        const txt = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        ctx.fillText(txt, padLeft + i * stepX + stepX / 2, height - 6);
      }
    }

    /**
     * Рисует подграфик RSI(14) (верхняя половина) и MACD(12,26,9) (нижняя половина).
     */
    static renderOscChart(canvas, closedCandles, snapshot) {
      if (!closedCandles || closedCandles.length < 35 || !snapshot) {
        this._drawEmpty(canvas, 'Недостаточно свечей для RSI / MACD');
        return;
      }
      const prep = this._prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, width, height } = prep;

      const visibleCount = Math.min(closedCandles.length, 75);
      const startIdx = closedCandles.length - visibleCount;
      const padLeft = 8;
      const padRight = 46;
      const chartW = width - padLeft - padRight;
      const stepX = chartW / visibleCount;

      ctx.fillStyle = '#080c16';
      ctx.fillRect(0, 0, width, height);

      // Верхняя зона: RSI(14)
      const rsiTop = 6;
      const rsiH = Math.floor(height * 0.44);
      const yRsi = (v) => rsiTop + ((100 - v) / 100) * rsiH;

      // Зоны 30 / 70
      ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
      ctx.setLineDash([3, 3]);
      for (const lvl of [30, 70]) {
        const y = yRsi(lvl);
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.fillStyle = '#64748b';
      ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.fillText('70', width - padRight + 4, yRsi(70) + 3);
      ctx.fillText('30', width - padRight + 4, yRsi(30) + 3);

      ctx.strokeStyle = '#818cf8';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < visibleCount; i++) {
        const v = snapshot.series.rsi14?.[startIdx + i];
        if (v === null || v === undefined) continue;
        const x = padLeft + i * stepX + stepX / 2;
        const y = yRsi(v);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Разделитель
      const divY = rsiTop + rsiH + 6;
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.6)';
      ctx.beginPath();
      ctx.moveTo(0, divY);
      ctx.lineTo(width, divY);
      ctx.stroke();

      // Нижняя зона: MACD
      const macdTop = divY + 4;
      const macdH = height - macdTop - 6;
      let maxAbs = 0;
      for (let i = 0; i < visibleCount; i++) {
        const g = startIdx + i;
        for (const k of ['macdLine', 'macdSignal', 'macdHist']) {
          const val = snapshot.series[k]?.[g];
          if (val !== null && val !== undefined) {
            maxAbs = Math.max(maxAbs, Math.abs(val));
          }
        }
      }
      maxAbs = Math.max(maxAbs, 1e-6);
      const midY = macdTop + macdH / 2;
      const yMacd = (v) => midY - (v / maxAbs) * (macdH * 0.44);

      // Нулевая линия
      ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
      ctx.beginPath();
      ctx.moveTo(padLeft, midY);
      ctx.lineTo(width - padRight, midY);
      ctx.stroke();

      // Гистограмма
      const barW = Math.max(1.5, stepX * 0.55);
      for (let i = 0; i < visibleCount; i++) {
        const hVal = snapshot.series.macdHist?.[startIdx + i];
        if (hVal === null || hVal === undefined) continue;
        const x = padLeft + i * stepX + (stepX - barW) / 2;
        const y = yMacd(hVal);
        ctx.fillStyle = hVal >= 0 ? 'rgba(16, 185, 129, 0.6)' : 'rgba(244, 63, 94, 0.6)';
        ctx.fillRect(x, Math.min(midY, y), barW, Math.max(1, Math.abs(y - midY)));
      }

      // Линии MACD и Signal
      const drawMacdSeries = (arr, color) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        let st = false;
        for (let i = 0; i < visibleCount; i++) {
          const v = arr?.[startIdx + i];
          if (v === null || v === undefined) continue;
          const x = padLeft + i * stepX + stepX / 2;
          const y = yMacd(v);
          if (!st) { ctx.moveTo(x, y); st = true; }
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      };
      drawMacdSeries(snapshot.series.macdLine, '#38bdf8');
      drawMacdSeries(snapshot.series.macdSignal, '#fbbf24');
    }

    /**
     * Рисует кривую капитала ATE против пассивных бенчмарков (BTC, ETH, 50/50).
     */
    static renderEquityChart(canvas, equityHistory) {
      if (!equityHistory || equityHistory.length < 2) {
        this._drawEmpty(canvas, 'Накопите минимум 2 точки истории капитала для построения кривой');
        return;
      }
      const prep = this._prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, width, height } = prep;

      const padLeft = 10;
      const padRight = 56;
      const padTop = 14;
      const padBottom = 22;
      const chartW = width - padLeft - padRight;
      const chartH = height - padTop - padBottom;

      const keys = [
        { k: 'equity', color: '#38bdf8', width: 2.2 },
        { k: 'btcVal', color: '#fbbf24', width: 1.3 },
        { k: 'ethVal', color: '#c084fc', width: 1.3 },
        { k: 'mixVal', color: '#34d399', width: 1.3 }
      ];

      let minV = Infinity;
      let maxV = -Infinity;
      for (const pt of equityHistory) {
        for (const s of keys) {
          if (Number.isFinite(pt[s.k])) {
            minV = Math.min(minV, pt[s.k]);
            maxV = Math.max(maxV, pt[s.k]);
          }
        }
      }
      if (!Number.isFinite(minV) || !Number.isFinite(maxV)) {
        this._drawEmpty(canvas, 'Некорректные данные кривой капитала');
        return;
      }

      const span = Math.max(maxV - minV, 10);
      minV -= span * 0.08;
      maxV += span * 0.08;
      const finalSpan = maxV - minV;

      const xOf = (idx) => padLeft + (idx / Math.max(1, equityHistory.length - 1)) * chartW;
      const yOf = (val) => padTop + ((maxV - val) / finalSpan) * chartH;

      ctx.fillStyle = '#080c16';
      ctx.fillRect(0, 0, width, height);

      // Сетка
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.35)';
      ctx.fillStyle = '#64748b';
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (let i = 0; i <= 4; i++) {
        const y = padTop + (chartH / 4) * i;
        const val = maxV - (finalSpan / 4) * i;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        ctx.fillText(`$${val.toFixed(0)}`, width - padRight + 4, y);
      }

      // Базовая линия 1000 USDT
      const y1000 = yOf(1000);
      if (y1000 >= padTop && y1000 <= padTop + chartH) {
        ctx.save();
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(padLeft, y1000);
        ctx.lineTo(width - padRight, y1000);
        ctx.stroke();
        ctx.restore();
      }

      // Отрисовка линий
      for (const s of keys) {
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < equityHistory.length; i++) {
          const val = equityHistory[i][s.k];
          if (!Number.isFinite(val)) continue;
          const x = xOf(i);
          const y = yOf(val);
          if (!started) { ctx.moveTo(x, y); started = true; }
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
  }

  root.ChartRenderer = ChartRenderer;
})(typeof globalThis !== 'undefined' ? globalThis : window);
