/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0-final2
 * Модуль риск-менеджмента, валидации сигналов Gemini Argon и консервативного симулятора.
 *
 * Доработки v1.0-final2:
 * - Корректная обработка участка свечи входа после position.entryTime:
 *   поддержка 1m суб-свечей после входа + консервативная проверка close закрытой свечи входа
 *   без использования pre-entry экстремумов High/Low.
 * - Безопасное поведение при потере синхронизации серверного времени Binance:
 *   запрет сброса дневной базы по локальным часам и блокировка новых BUY до восстановления /api/v3/time.
 */
(function (root) {
  'use strict';

  const getConfig = () => {
    if (typeof module !== 'undefined' && module.exports) {
      return require('./config.js').ATE_CONFIG;
    }
    return root.ATE_CONFIG;
  };

  class RiskAndSimulatorEngine {
    static computeSignalFingerprint(signal, contextCandleCloseTime = 0) {
      const norm = [
        String(signal.symbol || '').toUpperCase().trim(),
        String(signal.decision || '').toUpperCase().trim(),
        signal.entry_price != null ? Number(signal.entry_price).toFixed(4) : 'null',
        signal.stop_loss != null ? Number(signal.stop_loss).toFixed(4) : 'null',
        signal.take_profit != null ? Number(signal.take_profit).toFixed(4) : 'null',
        String(signal.reasoning || '').trim().slice(0, 120),
        String(contextCandleCloseTime || 0)
      ].join('|');
      let hash = 2166136261;
      for (let i = 0; i < norm.length; i++) {
        hash ^= norm.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return 'sig_' + (hash >>> 0).toString(16).padStart(8, '0');
    }

    static computeCycleKey(symbol, candleCloseTime30m) {
      if (!symbol || !Number.isFinite(candleCloseTime30m) || candleCloseTime30m <= 0) return null;
      return `${String(symbol).toUpperCase().trim()}_${candleCloseTime30m}`;
    }

    static parseArgonJson(rawText) {
      if (typeof rawText !== 'string' || !rawText.trim()) {
        return { ok: false, error: 'Пустой ответ. Вставьте JSON-ответ от Gemini Argon.' };
      }
      let cleaned = rawText.trim();
      const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fenced && fenced[1]) {
        cleaned = fenced[1].trim();
      } else {
        const firstBrace = cleaned.indexOf('{');
        const lastBrace = cleaned.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          cleaned = cleaned.slice(firstBrace, lastBrace + 1);
        }
      }
      try {
        const parsed = JSON.parse(cleaned);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, error: 'JSON должен представлять собой объект {...}.' };
        }
        return { ok: true, data: parsed };
      } catch (err) {
        return { ok: false, error: `Синтаксическая ошибка JSON: ${err.message}` };
      }
    }

    static getMonotonicNow(accountState, referenceNowMs = Date.now()) {
      const prevMax = Number(accountState?.maxObservedTimeMs || 0);
      const safeRef = Number.isFinite(referenceNowMs) && referenceNowMs > 0 ? referenceNowMs : Date.now();
      return Math.max(prevMax, safeRef);
    }

    static computePhaseStatus(accountState, nowMs = Date.now()) {
      const CFG = getConfig();
      const effectiveNow = this.getMonotonicNow(accountState, nowMs);
      const phase = accountState?.phase || CFG.PHASES.CALIBRATION;
      const startedAt = Number.isFinite(accountState?.phaseStartedAt) ? accountState.phaseStartedAt : null;

      if (!startedAt) {
        return {
          phase,
          startedAt: null,
          elapsedMs: 0,
          elapsedDays: 0,
          targetDays: phase === CFG.PHASES.MAIN_EXPERIMENT ? CFG.MAIN_EXPERIMENT_DAYS : CFG.CALIBRATION_DAYS,
          isCalibrationReadyToGraduate: false,
          isMainExperimentExpired: false,
          isWaitingForFirstQuotes: true
        };
      }

      const elapsedMs = Math.max(0, effectiveNow - startedAt);
      const elapsedDays = Math.floor(elapsedMs / CFG.DAY_MS);
      const isCalibrationReadyToGraduate = phase === CFG.PHASES.CALIBRATION && elapsedMs >= CFG.CALIBRATION_DAYS * CFG.DAY_MS;
      const isMainExperimentExpired = phase === CFG.PHASES.MAIN_EXPERIMENT && elapsedMs >= CFG.MAIN_EXPERIMENT_DAYS * CFG.DAY_MS;
      const effectivePhase = isMainExperimentExpired ? CFG.PHASES.COMPLETED : phase;

      return {
        phase: effectivePhase,
        startedAt,
        elapsedMs,
        elapsedDays,
        targetDays: effectivePhase === CFG.PHASES.CALIBRATION ? CFG.CALIBRATION_DAYS : CFG.MAIN_EXPERIMENT_DAYS,
        isCalibrationReadyToGraduate,
        isMainExperimentExpired,
        isWaitingForFirstQuotes: false
      };
    }

    /**
     * Вычисляет метрики портфеля строго для активной фазы эксперимента.
     * options.isServerTimeSynced:
     *   - true (по умолчанию): переход на новые UTC-сутки (>) разрешён по подтверждённому серверному времени.
     *   - false: серверное время недоступно → сброс dailyBaseDate/dailyBaseEquity по локальным часам ЗАПРЕЩЁН.
     */
    static computePortfolioMetrics(accountState, positions, livePricesMap, nowMs = Date.now(), options = {}) {
      const CFG = getConfig();
      const isServerTimeSynced = options.isServerTimeSynced !== false;
      const activePhase = accountState?.phase || CFG.PHASES.CALIBRATION;
      const openPositions = (positions || []).filter(
        p => p.status === 'OPEN' && (!p.phase || p.phase === activePhase || (activePhase === CFG.PHASES.COMPLETED && p.phase === CFG.PHASES.MAIN_EXPERIMENT))
      );

      let unrealizedPnl = 0;
      let openMarketValue = 0;
      let openRiskUSDT = 0;

      for (const pos of openPositions) {
        const liveP = livePricesMap && Number.isFinite(livePricesMap[pos.symbol]) && livePricesMap[pos.symbol] > 0
          ? livePricesMap[pos.symbol]
          : pos.entryPrice;
        const estExitPrice = liveP * (1 - CFG.SLIPPAGE_RATE);
        const grossVal = pos.quantity * estExitPrice;
        const estExitFee = grossVal * CFG.FEE_RATE;
        const netExitVal = grossVal - estExitFee;
        const totalEntryCost = pos.notionalCost + pos.entryFee;
        const posUnrealized = netExitVal - totalEntryCost;

        unrealizedPnl += posUnrealized;
        openMarketValue += netExitVal;

        const stopExec = pos.stopLoss * (1 - CFG.SLIPPAGE_RATE);
        const stopGross = pos.quantity * stopExec;
        const stopExitFee = stopGross * CFG.FEE_RATE;
        const netIfStopped = stopGross - stopExitFee;
        const riskIfStopped = Math.max(0, totalEntryCost - netIfStopped);
        openRiskUSDT += riskIfStopped;
      }

      const cash = Number(accountState.cash);
      const equity = cash + openMarketValue;
      const peakEquity = Math.max(Number(accountState.peakEquity || CFG.INITIAL_CAPITAL), equity);
      const totalPnl = equity - CFG.INITIAL_CAPITAL;
      const totalReturnPct = (totalPnl / CFG.INITIAL_CAPITAL) * 100;
      const currentDrawdownPct = peakEquity > 0
        ? Math.max(0, (peakEquity - equity) / peakEquity)
        : 0;

      const effectiveNow = isServerTimeSynced
        ? this.getMonotonicNow(accountState, nowMs)
        : Number(accountState.maxObservedTimeMs || 0) || nowMs;
      const currentUtcDateStr = new Date(effectiveNow).toISOString().slice(0, 10);
      const savedDateStr = typeof accountState.dailyBaseDate === 'string' ? accountState.dailyBaseDate : null;

      let effectiveDailyBaseDate = savedDateStr || currentUtcDateStr;
      let dailyBaseEquity = Number(accountState.dailyBaseEquity);

      if (!Number.isFinite(dailyBaseEquity) || dailyBaseEquity <= 0 || !savedDateStr) {
        effectiveDailyBaseDate = currentUtcDateStr;
        dailyBaseEquity = equity;
      } else if (isServerTimeSynced && currentUtcDateStr > savedDateStr) {
        // Сброс дневной базы допускается ТОЛЬКО при подтверждённом серверном времени и движении UTC-даты вперёд
        effectiveDailyBaseDate = currentUtcDateStr;
        dailyBaseEquity = equity;
      }

      const dailyNetPnl = equity - dailyBaseEquity;
      const dailyReturnPct = dailyBaseEquity > 0 ? (dailyNetPnl / dailyBaseEquity) * 100 : 0;
      const dailyLossPct = dailyNetPnl < 0 && dailyBaseEquity > 0
        ? Math.abs(dailyNetPnl) / dailyBaseEquity
        : 0;

      const isDailyLimitLockedToday = accountState.dailyLimitLockedDate === effectiveDailyBaseDate;
      const isDailyLimitHit = dailyLossPct >= CFG.MAX_DAILY_LOSS || isDailyLimitLockedToday;
      const openRiskPct = equity > 0 ? (openRiskUSDT / equity) * 100 : 0;
      const maxDrawdownRecorded = Math.max(Number(accountState.maxDrawdownRecorded || 0), currentDrawdownPct);

      return {
        cash,
        equity,
        peakEquity,
        maxDrawdownRecorded,
        openMarketValue,
        unrealizedPnl,
        totalPnl,
        totalReturnPct,
        openRiskUSDT,
        openRiskPct,
        effectiveNowMs: effectiveNow,
        isServerTimeSynced,
        dailyBaseDate: effectiveDailyBaseDate,
        dailyBaseEquity,
        dailyNetPnl,
        dailyReturnPct,
        dailyLossPct,
        currentDrawdownPct,
        openPositionsCount: openPositions.length,
        isDailyLimitHit,
        isMaxDrawdownHit: currentDrawdownPct >= CFG.MAX_DRAWDOWN,
        isOpenRiskLimitHit: equity > 0 ? (openRiskUSDT / equity) >= CFG.MAX_TOTAL_OPEN_RISK : true
      };
    }

    static evaluateSignal(signal, marketContext) {
      const CFG = getConfig();
      const errors = [];
      const warnings = [];

      if (!signal || typeof signal !== 'object' || Array.isArray(signal)) {
        return { valid: false, errors: ['Ответ не является корректным JSON-объектом.'], warnings };
      }

      const baseRequired = ['symbol', 'decision', 'confidence', 'reasoning'];
      for (const f of baseRequired) {
        if (!(f in signal) || signal[f] === undefined || signal[f] === null) {
          errors.push(`Отсутствует обязательное поле "${f}".`);
        }
      }
      if (errors.length > 0) return { valid: false, errors, warnings };

      if (typeof signal.symbol !== 'string') errors.push('Поле "symbol" должно быть строкой.');
      if (typeof signal.decision !== 'string') errors.push('Поле "decision" должно быть строкой.');
      if (typeof signal.confidence !== 'number' || !Number.isFinite(signal.confidence)) {
        errors.push('Поле "confidence" должно быть числом (number) от 0.0 до 1.0.');
      }
      if (typeof signal.reasoning !== 'string' || !signal.reasoning.trim()) {
        errors.push('Поле "reasoning" должно быть непустой строкой.');
      }
      if (errors.length > 0) return { valid: false, errors, warnings };

      const symbol = signal.symbol.toUpperCase().trim();
      const decision = signal.decision.toUpperCase().trim();
      const confidence = signal.confidence;
      const reasoning = signal.reasoning.trim();
      const invalidConditions = typeof signal.invalid_conditions === 'string'
        ? signal.invalid_conditions.trim()
        : '';

      if (!CFG.SYMBOLS.includes(symbol)) {
        errors.push(`Недопустимый тикер "${symbol}". Разрешены только ${CFG.SYMBOLS.join(', ')}.`);
      }
      if (!['BUY', 'SELL', 'HOLD'].includes(decision)) {
        errors.push(`Недопустимое решение "${decision}". Разрешены только BUY, SELL, HOLD.`);
      }
      if (confidence < 0 || confidence > 1) {
        errors.push('Поле "confidence" должно быть в диапазоне от 0.0 до 1.0.');
      }

      if (
        !marketContext ||
        !marketContext.isConnected ||
        !Number.isFinite(marketContext.livePrice) ||
        marketContext.livePrice <= 0 ||
        !Number.isFinite(marketContext.dataAgeMs) ||
        marketContext.dataAgeMs < 0 ||
        marketContext.dataAgeMs > CFG.MAX_DATA_AGE_MS
      ) {
        errors.push('Рыночные данные устарели, некорректны или отсутствует соединение с Binance Spot API. Операции заблокированы.');
      }

      const cycleCloseTime = marketContext?.contextCandleCloseTime || 0;
      const fingerprint = this.computeSignalFingerprint(signal, cycleCloseTime);
      if (Array.isArray(marketContext?.processedSignalIds) && marketContext.processedSignalIds.includes(fingerprint)) {
        errors.push('Этот сигнал уже был обработан ранее. Повторное исполнение одного сигнала запрещено.');
      }

      if (errors.length > 0) return { valid: false, errors, warnings, fingerprint };

      const livePrice = marketContext.livePrice;
      const openPositions = marketContext.openPositions || [];
      const openForSymbol = openPositions.filter(p => p.symbol === symbol && p.status === 'OPEN');
      const phase = marketContext.phase || CFG.PHASES.CALIBRATION;
      const cycleKey = this.computeCycleKey(symbol, cycleCloseTime);

      if (decision === 'HOLD') {
        if (cycleKey && Array.isArray(marketContext.analyzedCycles) && marketContext.analyzedCycles.includes(cycleKey)) {
          warnings.push(`30-минутный цикл по ${symbol} уже был проанализирован ранее.`);
        }
        return {
          valid: true,
          decision: 'HOLD',
          symbol,
          confidence,
          reasoning,
          invalidConditions,
          livePrice,
          fingerprint,
          cycleKey,
          warnings: [
            ...warnings,
            'Модель приняла решение HOLD (воздержаться от сделки). Запись будет зафиксирована в журнале.'
          ],
          errors: []
        };
      }

      if (decision === 'SELL') {
        if (openForSymbol.length === 0) {
          errors.push(`Решение SELL отклонено: нет открытой длинной позиции по ${symbol} (короткие позиции запрещены правилами Spot Long-Only).`);
          return { valid: false, errors, warnings, fingerprint, cycleKey };
        }
        const execExitPrice = livePrice * (1 - CFG.SLIPPAGE_RATE);
        return {
          valid: true,
          decision: 'SELL',
          symbol,
          confidence,
          reasoning,
          invalidConditions,
          livePrice,
          execExitPrice,
          positionsToClose: openForSymbol,
          fingerprint,
          cycleKey,
          warnings,
          errors: []
        };
      }

      // BUY: строгая проверка синхронизации серверного времени Binance
      if (marketContext.isServerTimeSynced === false) {
        errors.push('Серверное время Binance (/api/v3/time) временно недоступно. Открытие новых позиций BUY заблокировано для защиты дневного лимита и хронологии свечей.');
        return { valid: false, errors, warnings, fingerprint, cycleKey };
      }

      if (phase === CFG.PHASES.COMPLETED) {
        errors.push('30-дневный основной эксперимент завершён (COMPLETED). Открытие новых позиций BUY заблокировано.');
        return { valid: false, errors, warnings, fingerprint, cycleKey };
      }

      if (cycleKey && Array.isArray(marketContext.analyzedCycles) && marketContext.analyzedCycles.includes(cycleKey)) {
        errors.push(`30-минутный цикл для ${symbol} уже был исполнен ранее. Повторное открытие BUY в рамках того же 30m цикла запрещено.`);
      }

      if (openForSymbol.length > 0) {
        errors.push(`По активу ${symbol} уже открыта позиция. Дублирование позиций по одному активу запрещено.`);
      }

      if (!invalidConditions) {
        warnings.push('Поле "invalid_conditions" не заполнено; рекомендуется фиксировать условия отмены гипотезы.');
      }

      const proposedEntry = Number(signal.entry_price);
      const stopLoss = Number(signal.stop_loss);
      const takeProfit = Number(signal.take_profit);

      if (
        signal.entry_price === null || signal.entry_price === undefined || !Number.isFinite(proposedEntry) || proposedEntry <= 0 ||
        signal.stop_loss === null || signal.stop_loss === undefined || !Number.isFinite(stopLoss) || stopLoss <= 0 ||
        signal.take_profit === null || signal.take_profit === undefined || !Number.isFinite(takeProfit) || takeProfit <= 0
      ) {
        errors.push('Для решения BUY поля entry_price, stop_loss и take_profit обязательны и должны быть положительными числами.');
        return { valid: false, errors, warnings, fingerprint, cycleKey };
      }

      const execEntryPrice = livePrice * (1 + CFG.SLIPPAGE_RATE);
      const execStopPrice = stopLoss * (1 - CFG.SLIPPAGE_RATE);
      const execTpPrice = takeProfit * (1 - CFG.SLIPPAGE_RATE);

      const priceDeviationPct = Math.abs(livePrice - proposedEntry) / proposedEntry;
      if (priceDeviationPct > CFG.MAX_ENTRY_DEVIATION_PCT) {
        errors.push(`Текущая рыночная цена (${livePrice.toFixed(2)}) отклонилась от предложенной entry_price (${proposedEntry.toFixed(2)}) на ${(priceDeviationPct * 100).toFixed(2)}% (лимит ${(CFG.MAX_ENTRY_DEVIATION_PCT * 100).toFixed(1)}%).`);
      } else if (priceDeviationPct > 0.003) {
        warnings.push(`Исполнение пройдёт по консервативной текущей рыночной цене с проскальзыванием (${execEntryPrice.toFixed(2)} USDT).`);
      }

      if (stopLoss >= execEntryPrice) {
        errors.push(`Stop-Loss (${stopLoss}) должен быть строго ниже цены фактического входа (${execEntryPrice.toFixed(2)}).`);
      }
      if (takeProfit <= execEntryPrice) {
        errors.push(`Take-Profit (${takeProfit}) должен быть строго выше цены фактического входа (${execEntryPrice.toFixed(2)}).`);
      }
      if (stopLoss >= proposedEntry || takeProfit <= proposedEntry) {
        errors.push(`Нарушена логика уровней: требуется stop_loss (${stopLoss}) < entry_price (${proposedEntry}) < take_profit (${takeProfit}).`);
      }
      if (errors.length > 0) return { valid: false, errors, warnings, fingerprint, cycleKey };

      const entryCostPerUnit = execEntryPrice * (1 + CFG.FEE_RATE);
      const stopNetProceedsPerUnit = execStopPrice * (1 - CFG.FEE_RATE);
      const tpNetProceedsPerUnit = execTpPrice * (1 - CFG.FEE_RATE);

      const effectiveLossPerUnit = entryCostPerUnit - stopNetProceedsPerUnit;
      const effectiveProfitPerUnit = tpNetProceedsPerUnit - entryCostPerUnit;

      if (effectiveLossPerUnit <= 0) {
        errors.push('Невозможно рассчитать положительный риск на единицу актива.');
        return { valid: false, errors, warnings, fingerprint, cycleKey };
      }

      const rawRiskPerUnit = execEntryPrice - stopLoss;
      const rawRewardPerUnit = takeProfit - execEntryPrice;
      const rrRatio = rawRewardPerUnit / rawRiskPerUnit;
      const netRRRatio = effectiveProfitPerUnit / effectiveLossPerUnit;

      if (effectiveProfitPerUnit <= 0) {
        errors.push('Чистая потенциальная прибыль при достижении Take-Profit после комиссий (0.1%+0.1%) и проскальзывания (0.05%+0.05%) неположительна.');
      } else if (netRRRatio < CFG.MIN_RR_RATIO) {
        errors.push(
          `Чистое соотношение Прибыль/Риск после комиссий и проскальзывания составляет 1:${netRRRatio.toFixed(2)} (базовое 1:${rrRatio.toFixed(2)}), что ниже минимально допустимого 1:${CFG.MIN_RR_RATIO.toFixed(1)}.`
        );
      }

      const equity = Number(marketContext.equity);
      const availableCash = Number(marketContext.cash);
      const currentOpenRiskUSDT = Number(marketContext.openRiskUSDT || 0);
      const dailyLossPct = Number(marketContext.dailyLossPct || 0);
      const isDailyLimitHit = Boolean(marketContext.isDailyLimitHit) || dailyLossPct >= CFG.MAX_DAILY_LOSS;
      const currentDrawdownPct = Number(marketContext.currentDrawdownPct || 0);

      if (!Number.isFinite(equity) || equity <= 0 || !Number.isFinite(availableCash) || availableCash < 0) {
        errors.push('Некорректное состояние капитала портфеля.');
        return { valid: false, errors, warnings, fingerprint, cycleKey };
      }

      if (currentDrawdownPct >= CFG.MAX_DRAWDOWN) {
        errors.push(`Достигнут лимит максимальной просадки портфеля (${(currentDrawdownPct * 100).toFixed(2)}% ≥ ${(CFG.MAX_DRAWDOWN * 100).toFixed(1)}%). Открытие новых сделок заблокировано.`);
      }
      if (isDailyLimitHit) {
        errors.push(`Достигнут дневной лимит убытка (${(dailyLossPct * 100).toFixed(2)}% ≥ ${(CFG.MAX_DAILY_LOSS * 100).toFixed(1)}%). Торговля до конца UTC-суток заблокирована.`);
      }

      const maxPerTradeRiskUSDT = equity * CFG.MAX_RISK_PER_TRADE;
      const maxTotalRiskUSDT = equity * CFG.MAX_TOTAL_OPEN_RISK;
      const remainingRiskBudgetUSDT = maxTotalRiskUSDT - currentOpenRiskUSDT;

      if (remainingRiskBudgetUSDT <= 1e-6) {
        errors.push(`Исчерпан лимит совокупного открытого риска (${((currentOpenRiskUSDT / equity) * 100).toFixed(2)}% / ${(CFG.MAX_TOTAL_OPEN_RISK * 100).toFixed(1)}%).`);
      }

      const allowedRiskUSDT = Math.min(maxPerTradeRiskUSDT, Math.max(0, remainingRiskBudgetUSDT));
      if (allowedRiskUSDT < maxPerTradeRiskUSDT - 1e-6 && remainingRiskBudgetUSDT > 1e-6) {
        warnings.push(`Риск на сделку уменьшен до ${allowedRiskUSDT.toFixed(4)} USDT, чтобы не превысить лимит совокупного открытого риска 1.0%.`);
      }

      let quantity = allowedRiskUSDT / effectiveLossPerUnit;
      let notionalCost = quantity * execEntryPrice;
      let entryFee = notionalCost * CFG.FEE_RATE;
      let totalRequiredUSDT = notionalCost + entryFee;

      if (totalRequiredUSDT > availableCash) {
        const maxNotional = availableCash / (1 + CFG.FEE_RATE);
        quantity = maxNotional / execEntryPrice;
        notionalCost = quantity * execEntryPrice;
        entryFee = notionalCost * CFG.FEE_RATE;
        totalRequiredUSDT = notionalCost + entryFee;
        warnings.push(`Объём позиции ограничен свободным балансом Spot (${availableCash.toFixed(2)} USDT, без плеча).`);
      }

      let actualRiskUSDT = quantity * effectiveLossPerUnit;
      if (actualRiskUSDT > allowedRiskUSDT) {
        quantity = (allowedRiskUSDT * (1 - 1e-12)) / effectiveLossPerUnit;
        notionalCost = quantity * execEntryPrice;
        entryFee = notionalCost * CFG.FEE_RATE;
        totalRequiredUSDT = notionalCost + entryFee;
        actualRiskUSDT = quantity * effectiveLossPerUnit;
      }

      if (totalRequiredUSDT > availableCash) {
        quantity = ((availableCash * (1 - 1e-12)) / (1 + CFG.FEE_RATE)) / execEntryPrice;
        notionalCost = quantity * execEntryPrice;
        entryFee = notionalCost * CFG.FEE_RATE;
        totalRequiredUSDT = notionalCost + entryFee;
        actualRiskUSDT = quantity * effectiveLossPerUnit;
      }

      if (quantity <= 0 || totalRequiredUSDT < CFG.MIN_ORDER_NOTIONAL_USDT || availableCash < CFG.MIN_ORDER_NOTIONAL_USDT) {
        errors.push(`Недостаточно свободного баланса USDT для открытия позиции (минимум ${CFG.MIN_ORDER_NOTIONAL_USDT} USDT).`);
      }

      if (currentOpenRiskUSDT + actualRiskUSDT > maxTotalRiskUSDT + 1e-9) {
        errors.push('Превышение лимита совокупного открытого риска 1.0% капитала.');
      }

      const potentialNetProfitUSDT = quantity * effectiveProfitPerUnit;

      return {
        valid: errors.length === 0,
        decision: 'BUY',
        symbol,
        confidence,
        reasoning,
        invalidConditions,
        proposedEntry,
        livePrice,
        execEntryPrice,
        stopLoss,
        execStopPrice,
        takeProfit,
        execTpPrice,
        rrRatio,
        netRRRatio,
        quantity,
        notionalCost,
        entryFee,
        totalRequiredUSDT,
        actualRiskUSDT,
        actualRiskPct: (actualRiskUSDT / equity) * 100,
        potentialNetProfitUSDT,
        fingerprint,
        cycleKey,
        warnings,
        errors
      };
    }

    /**
     * Внутренняя проверка одной полностью пост-входной закрытой свечи (openTime >= entryTime && closeTime < nowMs).
     */
    static _evaluateFullPostEntryCandle(position, candle, slippageRate) {
      const hitSL = candle.low <= position.stopLoss;
      const hitTP = candle.high >= position.takeProfit;

      if (hitSL && hitTP) {
        const rawTrigger = Math.min(position.stopLoss, candle.open);
        return {
          triggered: true,
          triggerType: 'STOP_LOSS',
          reason: 'STOP_LOSS (Конфликт SL+TP в одной свече → консервативный приоритет SL)',
          exitTime: candle.closeTime,
          execExitPrice: rawTrigger * (1 - slippageRate),
          checkedUpToCloseTime: candle.closeTime
        };
      }

      if (hitSL) {
        const isGap = candle.open < position.stopLoss;
        const rawTrigger = isGap ? candle.open : position.stopLoss;
        return {
          triggered: true,
          triggerType: 'STOP_LOSS',
          reason: isGap
            ? 'STOP_LOSS (Гэп ниже SL → исполнение по худшей цене открытия свечи)'
            : 'STOP_LOSS (Достигнут уровень стоп-лосса)',
          exitTime: candle.closeTime,
          execExitPrice: rawTrigger * (1 - slippageRate),
          checkedUpToCloseTime: candle.closeTime
        };
      }

      if (hitTP) {
        return {
          triggered: true,
          triggerType: 'TAKE_PROFIT',
          reason: 'TAKE_PROFIT (Достигнут уровень тейк-профита)',
          exitTime: candle.closeTime,
          execExitPrice: position.takeProfit * (1 - slippageRate),
          checkedUpToCloseTime: candle.closeTime
        };
      }

      return null;
    }

    /**
     * Консервативная проверка закрытой свечи, в середине которой произошёл вход (openTime < entryTime <= closeTime):
     * - High и Low НЕ используются (могли случиться ДО входа).
     * - Close гарантированно зафиксирован ПОСЛЕ входа (в момент closeTime):
     *   если close <= SL → STOP_LOSS; если close >= TP → TAKE_PROFIT (если также low <= SL, то при отсутствии 1m данных
     *   мы не можем исключить pre-entry low, но приоритетно проверяем close <= SL перед close >= TP).
     */
    static _evaluatePartialEntryCandleClose(position, candle, slippageRate, label = 'свечи входа') {
      if (candle.close <= position.stopLoss) {
        const rawTrigger = Math.min(position.stopLoss, candle.close);
        return {
          triggered: true,
          triggerType: 'STOP_LOSS',
          reason: `STOP_LOSS (Закрытие ${label} ниже уровня SL после входа)`,
          exitTime: candle.closeTime,
          execExitPrice: rawTrigger * (1 - slippageRate),
          checkedUpToCloseTime: candle.closeTime
        };
      }
      if (candle.close >= position.takeProfit) {
        return {
          triggered: true,
          triggerType: 'TAKE_PROFIT',
          reason: `TAKE_PROFIT (Закрытие ${label} на/выше уровня TP после входа)`,
          exitTime: candle.closeTime,
          execExitPrice: position.takeProfit * (1 - slippageRate),
          checkedUpToCloseTime: candle.closeTime
        };
      }
      return null;
    }

    /**
     * Проверяет свечу входа (через 1m суб-свечи или консервативно по close), завершённые пост-входные свечи
     * и текущую живую котировку на срабатывание SL/TP.
     *
     * @param {Object} position
     * @param {Array} klines — основные свечи (например, 15m)
     * @param {number} livePrice — текущая живая котировка
     * @param {number} livePriceTime — время получения livePrice
     * @param {number} nowMs — текущее подтверждённое время
     * @param {Array} entrySubCandles — опциональные 1m суб-свечи, покрывающие участок свечи входа после entryTime
     */
    static inspectCandleTriggers(position, klines, livePrice, livePriceTime = Date.now(), nowMs = Date.now(), entrySubCandles = null) {
      const CFG = getConfig();
      if (!position || position.status !== 'OPEN') return null;

      const lastCheckedClose = Number(position.lastCheckedCandleCloseTime || 0);
      const validKlines = (klines || [])
        .filter(k => k && Number.isFinite(k.openTime) && Number.isFinite(k.closeTime) && k.closeTime < nowMs)
        .sort((a, b) => a.openTime - b.openTime);

      // Находим свечу, внутри которой произошёл вход (openTime < entryTime && closeTime >= entryTime)
      const entryCandle = validKlines.find(
        k => k.openTime < position.entryTime && k.closeTime >= position.entryTime && k.closeTime > lastCheckedClose
      );

      // 1. Обработка участка свечи входа ПОСЛЕ position.entryTime (без использования pre-entry High/Low)
      const hasSubCandles = Array.isArray(entrySubCandles) && entrySubCandles.length > 0;
      if (hasSubCandles) {
        const sortedSubs = entrySubCandles
          .filter(s => s && Number.isFinite(s.openTime) && Number.isFinite(s.closeTime) && s.closeTime < nowMs && s.closeTime > lastCheckedClose)
          .sort((a, b) => a.openTime - b.openTime);

        for (const sub of sortedSubs) {
          if (sub.openTime < position.entryTime && sub.closeTime >= position.entryTime) {
            // Частичная 1m свеча самого момента входа: проверяем только гарантированно пост-входной close
            const partialRes = this._evaluatePartialEntryCandleClose(position, sub, CFG.SLIPPAGE_RATE, '1m свечи входа');
            if (partialRes) return partialRes;
          } else if (sub.openTime >= position.entryTime) {
            // Полная пост-входная 1m суб-свеча внутри 15m свечи входа: полная проверка Low/High с приоритетом SL
            const subRes = this._evaluateFullPostEntryCandle(position, sub, CFG.SLIPPAGE_RATE);
            if (subRes) return subRes;
          }
        }
      }
      if (entryCandle) {
        // Консервативный фолбэк (при отсутствии или неполноте 1m суб-свечей):
        // pre-entry High/Low не используются, проверяется только гарантированно пост-входной close закрытой свечи входа.
        const fallbackRes = this._evaluatePartialEntryCandleClose(position, entryCandle, CFG.SLIPPAGE_RATE, 'свечи входа');
        if (fallbackRes) return fallbackRes;
      }

      // 2. Все полностью пост-входные закрытые свечи (openTime >= entryTime) в хронологическом порядке
      const closedPostEntryCandles = validKlines.filter(
        k => k.openTime >= position.entryTime && k.closeTime > lastCheckedClose
      );

      for (const candle of closedPostEntryCandles) {
        const res = this._evaluateFullPostEntryCandle(position, candle, CFG.SLIPPAGE_RATE);
        if (res) return res;
      }

      // 3. Проверка по текущей живой котировке (только если котировка получена после входа)
      if (Number.isFinite(livePrice) && livePrice > 0 && livePriceTime >= position.entryTime) {
        if (livePrice <= position.stopLoss) {
          return {
            triggered: true,
            triggerType: 'STOP_LOSS',
            reason: 'STOP_LOSS (Текущая котировка пробила уровень SL)',
            exitTime: livePriceTime,
            execExitPrice: livePrice * (1 - CFG.SLIPPAGE_RATE)
          };
        }
        if (livePrice >= position.takeProfit) {
          return {
            triggered: true,
            triggerType: 'TAKE_PROFIT',
            reason: 'TAKE_PROFIT (Текущая котировка достигла уровня TP)',
            exitTime: livePriceTime,
            execExitPrice: Math.min(position.takeProfit, livePrice) * (1 - CFG.SLIPPAGE_RATE)
          };
        }
      }

      return null;
    }

    static calculateCloseOutcome(position, execExitPrice, exitTime, closeReason) {
      const CFG = getConfig();
      if (!position || position.status !== 'OPEN') {
        throw new Error('Позиция уже закрыта или не существует. Повторное закрытие запрещено.');
      }
      if (!Number.isFinite(execExitPrice) || execExitPrice <= 0) {
        throw new Error('Некорректная цена закрытия позиции.');
      }
      const grossProceeds = position.quantity * execExitPrice;
      const exitFee = grossProceeds * CFG.FEE_RATE;
      const netProceeds = grossProceeds - exitFee;
      const totalEntryCost = position.notionalCost + position.entryFee;
      const realizedPnl = netProceeds - totalEntryCost;
      const totalFees = position.entryFee + exitFee;
      const returnPct = totalEntryCost > 0 ? (realizedPnl / totalEntryCost) * 100 : 0;

      const closedPosition = {
        ...position,
        status: 'CLOSED',
        exitPrice: execExitPrice,
        exitTime: exitTime || Date.now(),
        exitGrossProceeds: grossProceeds,
        exitFee,
        exitNetProceeds: netProceeds,
        totalFees,
        realizedPnl,
        returnPct,
        closeReason: closeReason || 'CLOSED'
      };

      return {
        closedPosition,
        netProceeds,
        exitFee,
        realizedPnl,
        totalFees
      };
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { RiskAndSimulatorEngine };
  } else {
    root.RiskAndSimulatorEngine = RiskAndSimulatorEngine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
