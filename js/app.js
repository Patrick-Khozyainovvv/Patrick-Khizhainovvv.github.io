/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0-final
 * Главный контроллер приложения.
 *
 * Исправления финального аудита:
 * - Явные состояния фаз: CALIBRATION, MAIN_EXPERIMENT, COMPLETED (без смешивания статистики и без автопродления).
 * - Синхронная фиксация старта фазы и всех 3 бенчмарков только после получения реальных котировок BTC/ETH.
 * - Догрузка полного диапазона 15m свечей при длительном отсутствии (>62 ч) и строго закрытые свечи для SL/TP.
 * - Монотонное время по серверу Binance (/api/v3/time) и защита дневного лимита от отката часов устройства.
 * - Защита от повторного BUY в рамках одного и того же 30-минутного цикла.
 */
(function (root) {
  'use strict';

  class ArgonTraderApp {
    constructor(opts = {}) {
      this.storage = opts.storage || new root.StorageEngine();
      this.marketService = opts.marketService || new root.MarketDataService();

      this.isConnected = false;
      this.isServerTimeSynced = false;
      this.lastFetchTimestamp = 0;
      this.lastServerTimeMs = 0;
      this._serverAnchorMs = 0;
      this._monotonicAnchorMs = null;
      this._monotonicNow = typeof opts.monotonicNow === 'function'
        ? opts.monotonicNow
        : () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : null);
      this.clockSkewMs = 0;
      this.activeTab = 'dashboard';
      this.selectedSymbol = 'BTCUSDT';
      this.selectedInterval = '30m';
      this.statsPhaseFilter = 'ACTIVE'; // 'ACTIVE' | 'CALIBRATION' | 'MAIN_EXPERIMENT'

      this.marketData = {
        BTCUSDT: { livePrice: null, klines: {}, snapshots: {} },
        ETHUSDT: { livePrice: null, klines: {}, snapshots: {} }
      };

      this.accountState = this._createFreshAccountState(root.ATE_CONFIG.PHASES.CALIBRATION);

      this.positions = [];
      this.journal = [];
      this.equityHistory = [];

      this.currentPreparedAnalysis = null;
      this.currentVerifiedEvaluation = null;
      this.currentParsedSignal = null;
      this.deferredPwaPrompt = null;

      this._opLock = false;
      this._refreshTimer = null;
      this._countdownTimer = null;
      this.reminderSettings = {
        enabled: false,
        sound: true,
        vibrate: true
      };
      this._lastNotifiedCycleKey = null;
    }

    _createFreshAccountState(phase) {
      return {
        phase,
        phaseStartedAt: null,          // Фиксируется ТОЛЬКО при получении первых реальных котировок BTC и ETH
        experimentStartTime: null,
        completedAt: null,
        cash: root.ATE_CONFIG.INITIAL_CAPITAL,
        peakEquity: root.ATE_CONFIG.INITIAL_CAPITAL,
        maxDrawdownRecorded: 0,
        dailyBaseDate: null,
        dailyBaseEquity: root.ATE_CONFIG.INITIAL_CAPITAL,
        dailyLimitLockedDate: null,
        maxObservedTimeMs: 0,
        lastAnalysisTime: null,
        lastSeenTimestamp: null,
        missedIntervalsCount: 0,
        processedSignalIds: [],
        analyzedCycles: [],
        benchmarks: null,              // Фиксируется синхронно с phaseStartedAt (locked: true)
        calibrationArchive: null       // Замороженный итог калибровки при переходе к основному этапу
      };
    }

    _setServerTimeAnchor(serverTimeMs) {
      const mono = this._monotonicNow();
      if (Number.isFinite(serverTimeMs) && serverTimeMs > 0 && Number.isFinite(mono)) {
        this.isServerTimeSynced = true;
        this.lastServerTimeMs = serverTimeMs;
        this._serverAnchorMs = serverTimeMs;
        this._monotonicAnchorMs = mono;
        return true;
      }
      this.isServerTimeSynced = false;
      this.lastServerTimeMs = 0;
      this._serverAnchorMs = 0;
      this._monotonicAnchorMs = null;
      return false;
    }

    _getNowMs() {
      // Если есть активная серверная синхронизация, считаем время строго через монотонный таймер performance.now(),
      // полностью независимо от системных часов устройства (Date.now()).
      if (this.isServerTimeSynced && this.lastServerTimeMs > 0) {
        const curMono = this._monotonicNow();
        if (Number.isFinite(curMono)) {
          if (this._serverAnchorMs !== this.lastServerTimeMs || !Number.isFinite(this._monotonicAnchorMs)) {
            this._serverAnchorMs = this.lastServerTimeMs;
            this._monotonicAnchorMs = curMono;
          }
          const elapsedMono = Math.max(0, curMono - this._monotonicAnchorMs);
          return root.RiskAndSimulatorEngine.getMonotonicNow(this.accountState, this._serverAnchorMs + elapsedMono);
        }
        // Монотонный таймер стал недоступен — переходим в безопасный режим
        this.isServerTimeSynced = false;
      }
      // Безопасный режим без серверного/монотонного времени: возвращаем последнее подтверждённое время,
      // не позволяя Date.now() сдвигать maxObservedTimeMs, dailyBaseDate или завершение фаз.
      const safeAnchored = Number(this.accountState.maxObservedTimeMs || 0) || this.lastFetchTimestamp || 0;
      return safeAnchored > 0 ? safeAnchored : Date.now();
    }

    async _withLock(fn) {
      if (this._opLock) {
        this.showToast('Операция уже выполняется, подождите секунду...', 'warn');
        return;
      }
      this._opLock = true;
      try {
        return await fn();
      } finally {
        this._opLock = false;
      }
    }

    async init() {
      try {
        await this.storage.init();
        await this.loadPersistedState();
        this.setupPWA();
        this.setupVisibilityAndTimers();
        this.renderAll();
        await this.refreshMarketData(false);
        this.checkMissedIntervalsOnReturn();
        this.renderAll();
      } catch (err) {
        this.showGlobalAlert(`Ошибка инициализации локального хранилища IndexedDB: ${err.message}`);
      }
    }

    async loadPersistedState() {
      const savedState = await this.storage.getMeta('accountState');
      const savedApi = await this.storage.getMeta('apiBaseUrl');
      if (savedApi) {
        this.marketService.setApiBaseUrl(savedApi);
        const sel = typeof document !== 'undefined' ? document.getElementById('apiEndpointSelect') : null;
        if (sel) sel.value = this.marketService.apiBaseUrl;
      }
      const savedReminder = await this.storage.getMeta('cycleReminderSettings');
      if (savedReminder && typeof savedReminder === 'object') {
        this.reminderSettings = {
          enabled: Boolean(savedReminder.enabled),
          sound: savedReminder.sound !== false,
          vibrate: savedReminder.vibrate !== false
        };
      }
      if (savedState) {
        // Безопасная миграция со старого состояния v1.0 без потери данных и без перезапуска эксперимента
        const base = this._createFreshAccountState(savedState.phase || root.ATE_CONFIG.PHASES.CALIBRATION);
        this.accountState = {
          ...base,
          ...savedState,
          phase: savedState.phase || root.ATE_CONFIG.PHASES.CALIBRATION,
          phaseStartedAt: savedState.phaseStartedAt ?? savedState.benchmarks?.startTime ?? null,
          processedSignalIds: Array.isArray(savedState.processedSignalIds) ? savedState.processedSignalIds : [],
          analyzedCycles: Array.isArray(savedState.analyzedCycles) ? savedState.analyzedCycles : [],
          maxObservedTimeMs: Number(savedState.maxObservedTimeMs || savedState.lastSeenTimestamp || 0)
        };
      } else {
        // Чистая база: НЕ фиксируем experimentStartTime/phaseStartedAt до получения первых котировок Binance!
        this.accountState = this._createFreshAccountState(root.ATE_CONFIG.PHASES.CALIBRATION);
        await this.persistAccountState();
      }
      this.positions = await this.storage.getAllPositions();
      this.journal = await this.storage.getAllJournalEntries();
      this.equityHistory = await this.storage.getEquityHistory();
    }

    async persistAccountState() {
      await this.storage.setMeta('accountState', this.accountState);
    }

    // -------------------------------------------------------------------------
    // MARKET DATA, SERVER TIME, SYNCHRONIZED START & BENCHMARKS
    // -------------------------------------------------------------------------
    async refreshMarketData(manual = false) {
      const btn = typeof document !== 'undefined' ? document.getElementById('btnRefreshNow') : null;
      const connText = typeof document !== 'undefined' ? document.getElementById('connText') : null;
      if (connText) connText.textContent = 'Обновление...';
      if (btn) btn.classList.add('opacity-60');

      try {
        const localNow = Date.now();
        const fetched = await this.marketService.fetchAllMarketData(localNow);
        this.marketData.BTCUSDT = fetched.BTCUSDT;
        this.marketData.ETHUSDT = fetched.ETHUSDT;
        this.isConnected = true;

        // Надёжная синхронизация серверного времени Binance (/api/v3/time) + монотонного таймера performance.now()
        const serverSynced = fetched.isServerTimeSynced
          ? this._setServerTimeAnchor(fetched.serverTimeMs)
          : this._setServerTimeAnchor(null);
        const effectiveNow = serverSynced
          ? root.RiskAndSimulatorEngine.getMonotonicNow(this.accountState, fetched.serverTimeMs)
          : (Number(this.accountState.maxObservedTimeMs || 0) || this.lastFetchTimestamp || fetched.fetchedAt);
        this.lastFetchTimestamp = effectiveNow;
        this.clockSkewMs = serverSynced ? (fetched.clockSkewMs || 0) : 0;
        if (serverSynced) {
          this.accountState.maxObservedTimeMs = effectiveNow;
          this.accountState.lastSeenTimestamp = effectiveNow;
        }

        const sel = typeof document !== 'undefined' ? document.getElementById('apiEndpointSelect') : null;
        if (sel && sel.value !== fetched.endpointUsed) {
          sel.value = fetched.endpointUsed;
          await this.storage.setMeta('apiBaseUrl', fetched.endpointUsed);
        }

        if (!this.isServerTimeSynced) {
          this.showGlobalAlert(
            'Временная потеря синхронизации серверного времени Binance (/api/v3/time). Сброс дневной базы и открытие новых сделок BUY приостановлены до восстановления синхронизации.'
          );
        } else if (this.clockSkewMs > root.ATE_CONFIG.MAX_CLOCK_SKEW_MS) {
          this.showGlobalAlert(
            `Обнаружено расхождение системных часов устройства с сервером Binance (${Math.round(this.clockSkewMs / 1000)} сек). Для контроля UTC-суток и свежести свечей используется серверное время Binance.`
          );
        } else {
          const banner = typeof document !== 'undefined' ? document.getElementById('globalAlertBanner') : null;
          if (banner) banner.classList.add('hidden');
        }

        // 1. Синхронная фиксация старта фазы и бенчмарков при первых реальных котировках
        await this.ensurePhaseAndBenchmarksInitialized(effectiveNow);
        // 2. Проверка завершения 30-дневного основного эксперимента
        await this.checkPhaseCompletion(effectiveNow);
        // 3. Проверка SL/TP по закрытым свечам (включая догрузку при длительном отсутствии)
        await this.checkOpenPositionsTriggers(effectiveNow);
        // 4. Синхронизация дневной базы UTC, пика капитала и блокировки дневного лимита
        await this.syncDailyBaseAndPeak(effectiveNow);
        // 5. Запись точки истории капитала
        await this.recordCurrentEquitySnapshot(effectiveNow);

        this.updateHeaderStatus();
        this.renderAll();
        if (manual) {
          this.showToast('Котировки Binance Spot и индикаторы обновлены', 'ok');
        }
      } catch (err) {
        this.isConnected = false;
        this.updateHeaderStatus();
        this.showGlobalAlert(
          `Ошибка связи с публичным Binance Spot API (${err.message}). Фиктивные котировки НЕ подставляются; открытие новых сделок заблокировано до восстановления соединения.`
        );
      } finally {
        if (btn) btn.classList.remove('opacity-60');
      }
    }

    /**
     * Синхронно фиксирует момент старта текущей фазы и стартовые цены всех 3 бенчмарков
     * строго в момент получения первых валидных котировок BTC и ETH.
     * После фиксации (locked: true) стартовые значения не изменяются самопроизвольно.
     */
    async ensurePhaseAndBenchmarksInitialized(syncTimeMs) {
      const btcP = this.marketData.BTCUSDT.livePrice;
      const ethP = this.marketData.ETHUSDT.livePrice;
      if (!Number.isFinite(btcP) || btcP <= 0 || !Number.isFinite(ethP) || ethP <= 0) return;

      if (this.accountState.benchmarks && this.accountState.benchmarks.locked && this.accountState.phaseStartedAt) {
        return;
      }

      const cap = root.ATE_CONFIG.INITIAL_CAPITAL;
      const fee = root.ATE_CONFIG.FEE_RATE;
      const netCap = cap * (1 - fee);
      const netHalf = (cap / 2) * (1 - fee);
      const utcDate = new Date(syncTimeMs).toISOString().slice(0, 10);

      this.accountState.phaseStartedAt = syncTimeMs;
      if (!this.accountState.experimentStartTime) {
        this.accountState.experimentStartTime = syncTimeMs;
      }
      if (!this.accountState.lastAnalysisTime) {
        this.accountState.lastAnalysisTime = syncTimeMs;
      }
      if (!this.accountState.dailyBaseDate) {
        this.accountState.dailyBaseDate = utcDate;
        this.accountState.dailyBaseEquity = this.accountState.cash;
      }

      this.accountState.benchmarks = {
        locked: true,
        phase: this.accountState.phase,
        startTime: syncTimeMs,
        btcPrice0: btcP,
        ethPrice0: ethP,
        btcQty: netCap / btcP,
        ethQty: netCap / ethP,
        mixBtcQty: netHalf / btcP,
        mixEthQty: netHalf / ethP,
        initialFeePaid: cap * fee
      };

      await this.persistAccountState();
    }

    /**
     * Переход из CALIBRATION в MAIN_EXPERIMENT (только по явному решению пользователя).
     * Архив калибровки сохраняется в IndexedDB; статистика этапов строго разделена.
     */
    async startMainExperiment(forceSkipPrompt = false) {
      return await this._withLock(async () => {
        const CFG = root.ATE_CONFIG;
        if (this.accountState.phase !== CFG.PHASES.CALIBRATION) {
          this.showToast('Переход доступен только из фазы калибровки (CALIBRATION).', 'warn');
          return false;
        }
        const openCalib = this.positions.filter(p => p.status === 'OPEN');
        if (openCalib.length > 0) {
          this.showToast('Закройте все открытые позиции калибровки перед стартом основного 30-дневного эксперимента.', 'err');
          return false;
        }
        if (!this.isConnected || !this.marketData.BTCUSDT.livePrice || !this.marketData.ETHUSDT.livePrice) {
          this.showToast('Нет соединения с Binance Spot API. Для синхронной фиксации старта основного этапа нужны актуальные котировки BTC и ETH.', 'err');
          return false;
        }
        if (!this.isServerTimeSynced || !Number.isFinite(this.lastServerTimeMs) || this.lastServerTimeMs <= 0) {
          this.showToast('Серверное время Binance не синхронизировано. Обновите котировки перед запуском основного эксперимента.', 'err');
          return false;
        }

        const now = this._getNowMs();
        const quoteAgeMs = this.lastFetchTimestamp > 0 ? (now - this.lastFetchTimestamp) : Infinity;
        if (!Number.isFinite(quoteAgeMs) || quoteAgeMs < 0 || quoteAgeMs > CFG.MAX_DATA_AGE_MS) {
          this.showToast('Котировки BTC/ETH устарели (> 5 мин относительно серверного времени Binance). Обновите рыночные данные перед стартом основного этапа.', 'err');
          return false;
        }
        const phaseStatus = root.RiskAndSimulatorEngine.computePhaseStatus(this.accountState, now);

        if (!forceSkipPrompt && typeof confirm === 'function') {
          const msg = phaseStatus.isCalibrationReadyToGraduate
            ? '7-дневная калибровка завершена. Начать основной 30-дневный эксперимент со стартовым капиталом 1000 USDT? История калибровки сохранится в архиве.'
            : `Прошло только ${phaseStatus.elapsedDays} из ${CFG.CALIBRATION_DAYS} дней калибровки. Вы уверены, что хотите завершить калибровку досрочно и начать основной 30-дневный эксперимент (1000 USDT)?`;
          if (!confirm(msg)) return false;
        }

        const calibMetrics = this.getPortfolioMetrics(now);
        const calibBench = this.computeBenchmarksCurrent();
        const calibArchive = {
          startedAt: this.accountState.phaseStartedAt,
          endedAt: now,
          finalEquity: calibMetrics.equity,
          totalReturnPct: calibMetrics.totalReturnPct,
          maxDrawdownPct: calibMetrics.maxDrawdownRecorded * 100,
          benchmarks: calibBench
        };

        const btcP = this.marketData.BTCUSDT.livePrice;
        const ethP = this.marketData.ETHUSDT.livePrice;
        const cap = CFG.INITIAL_CAPITAL;
        const fee = CFG.FEE_RATE;
        const netCap = cap * (1 - fee);
        const netHalf = (cap / 2) * (1 - fee);
        const utcDate = new Date(now).toISOString().slice(0, 10);

        const nextState = {
          ...this.accountState,
          phase: CFG.PHASES.MAIN_EXPERIMENT,
          phaseStartedAt: now,
          completedAt: null,
          cash: cap,
          peakEquity: cap,
          maxDrawdownRecorded: 0,
          dailyBaseDate: utcDate,
          dailyBaseEquity: cap,
          dailyLimitLockedDate: null,
          maxObservedTimeMs: now,
          lastAnalysisTime: now,
          lastSeenTimestamp: now,
          analyzedCycles: [],
          calibrationArchive: calibArchive,
          benchmarks: {
            locked: true,
            phase: CFG.PHASES.MAIN_EXPERIMENT,
            startTime: now,
            btcPrice0: btcP,
            ethPrice0: ethP,
            btcQty: netCap / btcP,
            ethQty: netCap / ethP,
            mixBtcQty: netHalf / btcP,
            mixEthQty: netHalf / ethP,
            initialFeePaid: cap * fee
          }
        };

        const journalEntry = {
          id: `jrn_${now}_${Math.random().toString(36).slice(2, 8)}`,
          timestamp: now,
          phase: CFG.PHASES.MAIN_EXPERIMENT,
          type: 'PHASE_TRANSITION',
          symbol: 'SYSTEM',
          decision: 'MAIN_EXPERIMENT_START',
          reason: `Переход к основному 30-дневному эксперименту (1000 USDT). Итог калибровки: $${calibMetrics.equity.toFixed(2)} (${calibMetrics.totalReturnPct >= 0 ? '+' : ''}${calibMetrics.totalReturnPct.toFixed(2)}%).`
        };

        const equityPoint = {
          timestamp: now,
          phase: CFG.PHASES.MAIN_EXPERIMENT,
          equity: cap,
          cash: cap,
          btcVal: netCap,
          ethVal: netCap,
          mixVal: netCap
        };

        await this.storage.commitTradeAtomically({
          accountState: nextState,
          journalEntry,
          equityPoint
        });

        this.accountState = nextState;
        this.statsPhaseFilter = 'ACTIVE';
        this.journal = await this.storage.getAllJournalEntries();
        this.equityHistory = await this.storage.getEquityHistory();
        this.renderAll();
        this.showToast('Основной 30-дневный эксперимент запущен (1000 USDT, бенчмарки синхронизированы)', 'ok');
        return true;
      });
    }

    /**
     * Автоматически фиксирует завершение 30-дневного основного эксперимента (COMPLETED).
     * Автопродление отсутствует; новые BUY блокируются.
     */
    async checkPhaseCompletion(nowMs) {
      const CFG = root.ATE_CONFIG;
      if (this.accountState.phase !== CFG.PHASES.MAIN_EXPERIMENT) return;
      const status = root.RiskAndSimulatorEngine.computePhaseStatus(this.accountState, nowMs);
      if (!status.isMainExperimentExpired) return;

      const updatedState = {
        ...this.accountState,
        phase: CFG.PHASES.COMPLETED,
        completedAt: nowMs
      };
      const journalEntry = {
        id: `jrn_${nowMs}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: nowMs,
        phase: CFG.PHASES.COMPLETED,
        type: 'PHASE_COMPLETED',
        symbol: 'SYSTEM',
        decision: 'COMPLETED',
        reason: `30-дневный основной эксперимент ATE v1.0 завершён. Новые сделки BUY заблокированы.`
      };
      await this.storage.commitTradeAtomically({ accountState: updatedState, journalEntry });
      this.accountState = updatedState;
      this.journal = await this.storage.getAllJournalEntries();
    }

    updateHeaderStatus() {
      if (typeof document === 'undefined') return;
      const connInd = document.getElementById('connIndicator');
      const lastUpd = document.getElementById('lastUpdateText');
      if (connInd) {
        if (this.isConnected) {
          connInd.className = 'inline-flex items-center gap-1 text-emerald-400';
          connInd.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-400 pulse-dot"></span><span id="connText">Binance: Онлайн</span>`;
        } else {
          connInd.className = 'inline-flex items-center gap-1 text-rose-400';
          connInd.innerHTML = `<span class="w-2 h-2 rounded-full bg-rose-500"></span><span id="connText">Офлайн (API)</span>`;
        }
      }
      if (lastUpd) {
        lastUpd.textContent = this.lastFetchTimestamp > 0
          ? `Обн: ${new Date(this.lastFetchTimestamp).toLocaleTimeString('ru-RU')}`
          : 'Обн: --:--:--';
      }
      const btcP = this.marketData.BTCUSDT.livePrice;
      const ethP = this.marketData.ETHUSDT.livePrice;
      const elBtc = document.getElementById('topTickerBTC');
      const elEth = document.getElementById('topTickerETH');
      if (elBtc) elBtc.textContent = btcP ? `$${btcP.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '--';
      if (elEth) elEth.textContent = ethP ? `$${ethP.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '--';
    }

    computeBenchmarksCurrent() {
      const b = this.accountState.benchmarks;
      const btcP = this.marketData.BTCUSDT.livePrice;
      const ethP = this.marketData.ETHUSDT.livePrice;
      if (!b || !b.locked || !btcP || !ethP) return null;
      const btcVal = b.btcQty * btcP;
      const ethVal = b.ethQty * ethP;
      const mixVal = b.mixBtcQty * btcP + b.mixEthQty * ethP;
      const init = root.ATE_CONFIG.INITIAL_CAPITAL;
      return {
        startTime: b.startTime,
        phase: b.phase,
        btcPrice0: b.btcPrice0,
        ethPrice0: b.ethPrice0,
        btcQty: b.btcQty,
        ethQty: b.ethQty,
        mixBtcQty: b.mixBtcQty,
        mixEthQty: b.mixEthQty,
        btcVal,
        btcRetPct: ((btcVal - init) / init) * 100,
        ethVal,
        ethRetPct: ((ethVal - init) / init) * 100,
        mixVal,
        mixRetPct: ((mixVal - init) / init) * 100
      };
    }

    getLivePricesMap() {
      return {
        BTCUSDT: this.marketData.BTCUSDT.livePrice,
        ETHUSDT: this.marketData.ETHUSDT.livePrice
      };
    }

    getPortfolioMetrics(nowMs = null) {
      return root.RiskAndSimulatorEngine.computePortfolioMetrics(
        this.accountState,
        this.positions,
        this.getLivePricesMap(),
        nowMs || this._getNowMs(),
        { isServerTimeSynced: this.isServerTimeSynced }
      );
    }

    async syncDailyBaseAndPeak(nowMs) {
      const m = this.getPortfolioMetrics(nowMs);
      let changed = false;
      if (m.peakEquity > this.accountState.peakEquity) {
        this.accountState.peakEquity = m.peakEquity;
        changed = true;
      }
      if (m.maxDrawdownRecorded > (this.accountState.maxDrawdownRecorded || 0)) {
        this.accountState.maxDrawdownRecorded = m.maxDrawdownRecorded;
        changed = true;
      }
      if (this.isServerTimeSynced && (!this.accountState.dailyBaseDate || m.dailyBaseDate > this.accountState.dailyBaseDate)) {
        this.accountState.dailyBaseDate = m.dailyBaseDate;
        this.accountState.dailyBaseEquity = m.dailyBaseEquity;
        this.accountState.dailyLimitLockedDate = null;
        changed = true;
      }
      if (m.dailyLossPct >= root.ATE_CONFIG.MAX_DAILY_LOSS && this.accountState.dailyLimitLockedDate !== m.dailyBaseDate) {
        this.accountState.dailyLimitLockedDate = m.dailyBaseDate;
        changed = true;
      }
      if (changed) {
        await this.persistAccountState();
      }
    }

    async recordCurrentEquitySnapshot(nowMs) {
      if (!this.isConnected || !this.accountState.phaseStartedAt) return;
      const m = this.getPortfolioMetrics(nowMs);
      const b = this.computeBenchmarksCurrent();
      const phaseTag = this.accountState.phase === root.ATE_CONFIG.PHASES.COMPLETED
        ? root.ATE_CONFIG.PHASES.MAIN_EXPERIMENT
        : this.accountState.phase;
      const samePhaseHist = this.equityHistory.filter(pt => (pt.phase || root.ATE_CONFIG.PHASES.CALIBRATION) === phaseTag);
      const last = samePhaseHist[samePhaseHist.length - 1];
      if (last && (nowMs - last.timestamp < 5 * 60 * 1000) && Math.abs(last.equity - m.equity) < 0.01) {
        return;
      }
      const point = {
        timestamp: nowMs,
        phase: phaseTag,
        equity: m.equity,
        cash: m.cash,
        btcVal: b ? b.btcVal : root.ATE_CONFIG.INITIAL_CAPITAL,
        ethVal: b ? b.ethVal : root.ATE_CONFIG.INITIAL_CAPITAL,
        mixVal: b ? b.mixVal : root.ATE_CONFIG.INITIAL_CAPITAL
      };
      await this.storage.recordEquityPoint(point);
      this.equityHistory = await this.storage.getEquityHistory();
    }

    // -------------------------------------------------------------------------
    // SL / TP CHECKING (WITH LONG-ABSENCE RANGE BACKFILL) & ATOMIC CLOSE
    // -------------------------------------------------------------------------
    /**
     * Проверяет непрерывное покрытие закрытыми 1m свечами всего пост-входного участка
     * 15m свечи входа: от минуты входа (включительно) до последней минуты 15m интервала (включительно).
     * Любой пропуск промежуточной минутной свечи означает неполные данные (false).
     */
    static hasContinuous1mCoverage(closed1mCandles, entryTime, entry15mEnd, effectiveNow) {
      if (!Number.isFinite(entryTime) || !Number.isFinite(entry15mEnd) || !Number.isFinite(effectiveNow)) {
        return false;
      }
      if (effectiveNow < entry15mEnd) return false;
      if (!Array.isArray(closed1mCandles) || closed1mCandles.length === 0) return false;

      const oneMinMs = 60 * 1000;
      const entryMinOpen = Math.floor(entryTime / oneMinMs) * oneMinMs;
      if (entryMinOpen >= entry15mEnd) return false;

      const closedOpens = new Set();
      for (const c of closed1mCandles) {
        if (c && Number.isFinite(c.openTime) && Number.isFinite(c.closeTime) && c.closeTime < effectiveNow) {
          closedOpens.add(c.openTime);
        }
      }

      for (let t = entryMinOpen; t < entry15mEnd; t += oneMinMs) {
        if (!closedOpens.has(t)) {
          return false;
        }
      }
      return true;
    }

    async checkOpenPositionsTriggers(nowMs = null) {
      if (!this.isConnected) return;
      const effectiveNow = nowMs || this._getNowMs();
      const openPositions = this.positions.filter(p => p.status === 'OPEN');
      if (openPositions.length === 0) return;

      for (const pos of openPositions) {
        const mkt = this.marketData[pos.symbol];
        if (!mkt) continue;

        let klines = mkt.klines['15m'] || mkt.klines['30m'] || [];
        const checkStartFrom = Math.max(pos.entryTime, Number(pos.lastCheckedCandleCloseTime || 0));

        // Если пользователь отсутствовал дольше окна 250 × 15m (~62.5 ч), догружаем полный исторический диапазон
        if (klines.length > 0 && klines[0].openTime > checkStartFrom && typeof this.marketService.fetchKlinesRange === 'function') {
          try {
            const backfilled = await this.marketService.fetchKlinesRange(pos.symbol, '15m', checkStartFrom, effectiveNow);
            if (backfilled.length > 0) {
              klines = backfilled;
            }
          } catch (_) {
            // Фолбэк на 1h/4h если догрузка 15m недоступна
            klines = mkt.klines['1h'] || mkt.klines['4h'] || klines;
          }
        }

        // Догружаем 1m суб-свечи для участка свечи входа ПОСЛЕ pos.entryTime, чтобы не пропустить SL/TP внутри свечи входа.
        // Если загрузка 1m завершилась ошибкой или вернула неполные данные — НЕ помечаем свечу входа проверенной,
        // чтобы при следующем обновлении выполнить повторную загрузку.
        let entrySubCandles = null;
        const tfMs = 15 * 60 * 1000;
        const entry15mEnd = Math.floor(pos.entryTime / tfMs) * tfMs + tfMs;
        const needsEntry1mCheck = !pos.entryCandleVerified && Number(pos.lastCheckedCandleCloseTime || 0) < (entry15mEnd - 1);
        let entry1mComplete = !needsEntry1mCheck;

        if (needsEntry1mCheck && typeof this.marketService.fetchKlinesRange === 'function') {
          try {
            const subEnd = Math.min(effectiveNow, entry15mEnd + 1000);
            const subStart = Math.max(0, pos.entryTime - 60000);
            if (subEnd > subStart) {
              const fetched1m = await this.marketService.fetchKlinesRange(pos.symbol, '1m', subStart, subEnd, 2);
              const closed1m = root.IndicatorEngine.extractClosedCandles(fetched1m || [], effectiveNow);
              entrySubCandles = closed1m;
              // Проверяем непрерывное покрытие КАЖДОЙ минуты от минуты входа (включительно)
              // до последней минуты 15m свечи входа (включительно), без пропусков промежуточных 1m свечей.
              entry1mComplete = ArgonTraderApp.hasContinuous1mCoverage(closed1m, pos.entryTime, entry15mEnd, effectiveNow);
            }
          } catch (_) {
            entrySubCandles = null;
            entry1mComplete = false;
          }
        }

        const trigger = root.RiskAndSimulatorEngine.inspectCandleTriggers(
          pos,
          klines,
          mkt.livePrice,
          this.lastFetchTimestamp,
          effectiveNow,
          entrySubCandles
        );

        if (trigger && trigger.triggered) {
          await this._executeClosePosition(pos, trigger.execExitPrice, trigger.exitTime, trigger.reason, 'AUTO_TRIGGER');
        } else if (entry1mComplete) {
          // Обновляем lastCheckedCandleCloseTime ТОЛЬКО если участок свечи входа полностью проверен по 1m данным
          const closedKlines = root.IndicatorEngine.extractClosedCandles(klines, effectiveNow);
          const latestClosedTime = closedKlines.length > 0 ? closedKlines[closedKlines.length - 1].closeTime : 0;
          if (latestClosedTime > Number(pos.lastCheckedCandleCloseTime || 0) || !pos.entryCandleVerified) {
            const updatedPos = {
              ...pos,
              entryCandleVerified: true,
              lastCheckedCandleCloseTime: Math.max(Number(pos.lastCheckedCandleCloseTime || 0), latestClosedTime)
            };
            await this.storage.savePosition(updatedPos);
            this.positions = await this.storage.getAllPositions();
          }
        }
      }
    }

    async _executeClosePosition(pos, execExitPrice, exitTime, closeReason, eventType = 'AUTO_TRIGGER', signalObj = null) {
      const currentPos = this.positions.find(p => p.id === pos.id);
      if (!currentPos || currentPos.status !== 'OPEN') return null;

      const effectiveNow = this._getNowMs();
      const outcome = root.RiskAndSimulatorEngine.calculateCloseOutcome(
        currentPos,
        execExitPrice,
        exitTime || effectiveNow,
        closeReason
      );

      const updatedCash = this.accountState.cash + outcome.netProceeds;
      const updatedState = {
        ...this.accountState,
        cash: updatedCash
      };

      const phaseTag = currentPos.phase || this.accountState.phase;
      const journalEntry = {
        id: `jrn_${effectiveNow}_${Math.random().toString(36).slice(2, 8)}`,
        timestamp: exitTime || effectiveNow,
        phase: phaseTag,
        type: eventType === 'ARGON_SELL' ? 'TRADE_CLOSE_SIGNAL' : 'TRADE_CLOSE_AUTO',
        symbol: currentPos.symbol,
        decision: 'SELL',
        positionId: currentPos.id,
        execPrice: execExitPrice,
        quantity: currentPos.quantity,
        fee: outcome.exitFee,
        realizedPnl: outcome.realizedPnl,
        reason: closeReason,
        signal: signalObj,
        indicatorSnapshot: this._compactIndicatorSnapshot(currentPos.symbol)
      };

      const tempPositions = this.positions.map(p => (p.id === currentPos.id ? outcome.closedPosition : p));
      const metricsAfter = root.RiskAndSimulatorEngine.computePortfolioMetrics(
        updatedState,
        tempPositions,
        this.getLivePricesMap(),
        effectiveNow
      );
      updatedState.peakEquity = metricsAfter.peakEquity;
      updatedState.maxDrawdownRecorded = metricsAfter.maxDrawdownRecorded;
      if (metricsAfter.dailyLossPct >= root.ATE_CONFIG.MAX_DAILY_LOSS) {
        updatedState.dailyLimitLockedDate = metricsAfter.dailyBaseDate;
      }

      const b = this.computeBenchmarksCurrent();
      const equityPoint = {
        timestamp: effectiveNow,
        phase: phaseTag === root.ATE_CONFIG.PHASES.COMPLETED ? root.ATE_CONFIG.PHASES.MAIN_EXPERIMENT : phaseTag,
        equity: metricsAfter.equity,
        cash: updatedState.cash,
        btcVal: b ? b.btcVal : root.ATE_CONFIG.INITIAL_CAPITAL,
        ethVal: b ? b.ethVal : root.ATE_CONFIG.INITIAL_CAPITAL,
        mixVal: b ? b.mixVal : root.ATE_CONFIG.INITIAL_CAPITAL
      };

      await this.storage.commitTradeAtomically({
        accountState: updatedState,
        position: outcome.closedPosition,
        journalEntry,
        equityPoint
      });

      this.accountState = updatedState;
      this.positions = await this.storage.getAllPositions();
      this.journal = await this.storage.getAllJournalEntries();
      this.equityHistory = await this.storage.getEquityHistory();

      this.showToast(
        `Позиция ${currentPos.symbol} закрыта (${outcome.realizedPnl >= 0 ? '+' : ''}${outcome.realizedPnl.toFixed(2)} USDT): ${closeReason}`,
        outcome.realizedPnl >= 0 ? 'ok' : 'warn'
      );
      return outcome;
    }

    _compactIndicatorSnapshot(symbol) {
      const snaps = this.marketData[symbol]?.snapshots || {};
      const out = {};
      for (const tf of root.ATE_CONFIG.ANALYSIS_TIMEFRAMES) {
        const s = snaps[tf];
        if (!s) continue;
        out[tf] = {
          close: s.close,
          closeTime: s.lastCloseTime,
          rsi14: s.rsi14,
          macdLine: s.macd.line,
          macdSignal: s.macd.signal,
          macdHist: s.macd.histogram,
          ema20: s.ema.ema20,
          ema50: s.ema.ema50,
          ema200: s.ema.ema200,
          volume: s.volume,
          volSma20: s.volSma20,
          rvol: s.rvol,
          support: s.levels.support,
          resistance: s.levels.resistance
        };
      }
      return out;
    }

    // -------------------------------------------------------------------------
    // SEMI-AUTOMATIC GEMINI ARGON PIPELINE (6 STEPS)
    // -------------------------------------------------------------------------
    onArgonSymbolChange(symbol) {
      if (root.ATE_CONFIG.SYMBOLS.includes(symbol)) {
        this.selectedSymbol = symbol;
        this.currentPreparedAnalysis = null;
        this.currentVerifiedEvaluation = null;
        this.currentParsedSignal = null;
        this._resetSignalVerificationUI();
      }
    }

    async prepareArgonAnalysis() {
      await this._withLock(async () => {
        const symSelect = document.getElementById('argonTargetSymbol');
        const symbol = symSelect ? symSelect.value : this.selectedSymbol;

        await this.refreshMarketData(false);
        if (!this.isConnected || !this.marketData[symbol]?.livePrice) {
          this.showToast('Невозможно подготовить анализ: нет актуального соединения с Binance Spot API.', 'err');
          return;
        }

        const snaps = this._compactIndicatorSnapshot(symbol);
        if (!snaps['30m'] || !snaps['1h'] || !snaps['4h']) {
          this.showToast('Недостаточно завершённых свечей (30m/1h/4h) для формирования снимка.', 'err');
          return;
        }

        const now = this._getNowMs();
        const metrics = this.getPortfolioMetrics(now);
        const openPos = this.positions.find(p => p.status === 'OPEN' && p.symbol === symbol) || null;
        const fmt = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

        const contextObj = {
          experiment: 'ARGON TRADER EXPERIMENT (ATE v1.0)',
          phase: this.accountState.phase,
          timestamp_utc: new Date(now).toISOString(),
          symbol,
          market: 'SPOT_LONG_ONLY_NO_LEVERAGE',
          live_price_usdt: fmt(this.marketData[symbol].livePrice, 4),
          closed_candle_indicators: {
            '30m': {
              close: fmt(snaps['30m'].close, 2),
              rsi14: fmt(snaps['30m'].rsi14, 2),
              macd: { line: fmt(snaps['30m'].macdLine, 4), signal: fmt(snaps['30m'].macdSignal, 4), hist: fmt(snaps['30m'].macdHist, 4) },
              ema: { ema20: fmt(snaps['30m'].ema20, 2), ema50: fmt(snaps['30m'].ema50, 2), ema200: fmt(snaps['30m'].ema200, 2) },
              rvol: fmt(snaps['30m'].rvol, 2),
              support: fmt(snaps['30m'].support, 2),
              resistance: fmt(snaps['30m'].resistance, 2)
            },
            '1h': {
              close: fmt(snaps['1h'].close, 2),
              rsi14: fmt(snaps['1h'].rsi14, 2),
              macd: { line: fmt(snaps['1h'].macdLine, 4), signal: fmt(snaps['1h'].macdSignal, 4), hist: fmt(snaps['1h'].macdHist, 4) },
              ema: { ema20: fmt(snaps['1h'].ema20, 2), ema50: fmt(snaps['1h'].ema50, 2), ema200: fmt(snaps['1h'].ema200, 2) },
              rvol: fmt(snaps['1h'].rvol, 2),
              support: fmt(snaps['1h'].support, 2),
              resistance: fmt(snaps['1h'].resistance, 2)
            },
            '4h': {
              close: fmt(snaps['4h'].close, 2),
              rsi14: fmt(snaps['4h'].rsi14, 2),
              macd: { line: fmt(snaps['4h'].macdLine, 4), signal: fmt(snaps['4h'].macdSignal, 4), hist: fmt(snaps['4h'].macdHist, 4) },
              ema: { ema20: fmt(snaps['4h'].ema20, 2), ema50: fmt(snaps['4h'].ema50, 2), ema200: fmt(snaps['4h'].ema200, 2) },
              rvol: fmt(snaps['4h'].rvol, 2),
              support: fmt(snaps['4h'].support, 2),
              resistance: fmt(snaps['4h'].resistance, 2)
            }
          },
          portfolio_state: {
            equity_usdt: fmt(metrics.equity, 2),
            free_cash_usdt: fmt(metrics.cash, 2),
            open_risk_pct: fmt(metrics.openRiskPct, 2),
            daily_pnl_pct: fmt(metrics.dailyReturnPct, 2),
            drawdown_pct: fmt(metrics.currentDrawdownPct * 100, 2),
            open_position_for_symbol: openPos
              ? {
                  entry_price: fmt(openPos.entryPrice, 2),
                  stop_loss: fmt(openPos.stopLoss, 2),
                  take_profit: fmt(openPos.takeProfit, 2),
                  quantity: fmt(openPos.quantity, 6)
                }
              : null
          },
          hard_constraints: {
            direction: 'LONG_ONLY (SELL разрешён только для закрытия уже открытой позиции)',
            min_net_rr_ratio: '1.5 (после комиссий 0.1%+0.1% и проскальзывания 0.05%+0.05%)',
            max_risk_per_trade_pct: 0.5,
            max_total_open_risk_pct: 1.0,
            fee_pct: 0.1,
            slippage_pct: 0.05
          }
        };

        const promptText = [
          'Ты — аналитический модуль Gemini Argon в рамках исследовательского paper-trading эксперимента ATE v1.0.',
          'Проанализируй рыночный снимок (все индикаторы рассчитаны строго по завершённым свечам Binance Spot).',
          'Правила: рынок Spot, только Long (без шортов и плеча), минимальный ЧИСТЫЙ R:R >= 1:1.5 (с учётом комиссий 0.1% и проскальзывания 0.05%). Если качественного сетапа нет — выбирай HOLD.',
          '',
          'РЫНОЧНЫЙ КОНТЕКСТ (JSON):',
          JSON.stringify(contextObj, null, 2),
          '',
          'ОТВЕТЬ СТРОГО В ФОРМАТЕ JSON БЕЗ ЛИШНЕГО ТЕКСТА:',
          '{',
          `  "symbol": "${symbol}",`,
          '  "decision": "BUY | SELL | HOLD",',
          '  "confidence": 0.0,',
          '  "entry_price": null,',
          '  "stop_loss": null,',
          '  "take_profit": null,',
          '  "reasoning": "Краткое техническое обоснование по 30m/1h/4h",',
          '  "invalid_conditions": "Условия отмены сценария"',
          '}',
          'Примечание: для BUY поля entry_price, stop_loss и take_profit обязательны (stop_loss < entry_price < take_profit, чистый R:R >= 1.5). Для HOLD и SELL их можно оставить null.'
        ].join('\n');

        this.currentPreparedAnalysis = {
          symbol,
          preparedAt: now,
          candleCloseTime30m: snaps['30m'].closeTime,
          snapshot: snaps,
          promptText
        };

        const ta = document.getElementById('argonPromptTextarea');
        const badge = document.getElementById('promptStatusBadge');
        if (ta) ta.value = promptText;
        if (badge) {
          badge.textContent = `Готов (${symbol}, ${new Date(now).toLocaleTimeString('ru-RU')})`;
          badge.className = 'font-mono text-emerald-400';
        }
        this.showToast(`Аналитический запрос по ${symbol} сформирован`, 'ok');
      });
    }

    async copyArgonPrompt() {
      const ta = document.getElementById('argonPromptTextarea');
      const text = ta ? ta.value.trim() : '';
      if (!text) {
        this.showToast('Сначала нажмите «1. Подготовить анализ».', 'warn');
        return;
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          ta.select();
          document.execCommand('copy');
        }
        this.showToast('Запрос скопирован в буфер обмена', 'ok');
      } catch (err) {
        this.showToast('Не удалось скопировать автоматически — выделите текст вручную.', 'warn');
      }
    }

    async pasteArgonResponse() {
      const ta = document.getElementById('argonResponseTextarea');
      if (!ta) return;
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          const clip = await navigator.clipboard.readText();
          if (!clip) {
            this.showToast('Буфер обмена пуст.', 'warn');
            return;
          }
          ta.value = clip;
          this.showToast('Ответ Argon вставлен из буфера обмена', 'ok');
        } else {
          ta.focus();
          this.showToast('Браузер не разрешил чтение буфера — вставьте JSON вручную.', 'warn');
        }
      } catch (err) {
        ta.focus();
        this.showToast('Нет доступа к буферу обмена — вставьте JSON в поле вручную.', 'warn');
      }
    }

    fillSampleArgonResponse() {
      const symSelect = document.getElementById('argonTargetSymbol');
      const symbol = symSelect ? symSelect.value : this.selectedSymbol;
      const liveP = this.marketData[symbol]?.livePrice;
      const ta = document.getElementById('argonResponseTextarea');
      if (!ta) return;

      if (!liveP) {
        this.showToast('Нет актуальной котировки Binance — шаблон HOLD без фиктивных цен.', 'warn');
        ta.value = JSON.stringify({
          symbol,
          decision: 'HOLD',
          confidence: 0.6,
          entry_price: null,
          stop_loss: null,
          take_profit: null,
          reasoning: 'Ожидание подключения к публичному Binance Spot API.',
          invalid_conditions: 'Появление актуальных данных и пробой уровня.'
        }, null, 2);
        return;
      }

      const entry = Number(liveP.toFixed(2));
      const sl = Number((liveP * 0.988).toFixed(2));
      const tp = Number((liveP * 1.032).toFixed(2)); // Чистый R:R > 1.8 с запасом на комиссии/проскальзывание
      ta.value = JSON.stringify({
        symbol,
        decision: 'BUY',
        confidence: 0.72,
        entry_price: entry,
        stop_loss: sl,
        take_profit: tp,
        reasoning: 'Демонстрационный шаблон для проверки валидатора и расчёта чистого R:R ATE v1.0.',
        invalid_conditions: 'Закрытие 30m свечи ниже уровня поддержки.'
      }, null, 2);
      this.showToast('Вставлен шаблон JSON на базе текущей котировки Binance', 'ok');
    }

    verifyArgonSignal() {
      const ta = document.getElementById('argonResponseTextarea');
      const raw = ta ? ta.value : '';
      const parsedRes = root.RiskAndSimulatorEngine.parseArgonJson(raw);

      if (!parsedRes.ok) {
        this.currentParsedSignal = null;
        this.currentVerifiedEvaluation = { valid: false, errors: [parsedRes.error], warnings: [] };
        this._renderValidationResult(this.currentVerifiedEvaluation, null);
        return;
      }

      const signal = parsedRes.data;
      const sym = String(signal.symbol || '').toUpperCase().trim();
      const now = this._getNowMs();
      const metrics = this.getPortfolioMetrics(now);
      const mkt = this.marketData[sym];
      const snap30m = mkt?.snapshots?.['30m'];

      const marketContext = {
        phase: this.accountState.phase,
        isConnected: this.isConnected,
        isServerTimeSynced: this.isServerTimeSynced,
        livePrice: mkt ? mkt.livePrice : null,
        dataAgeMs: this.lastFetchTimestamp > 0 ? Math.max(0, now - this.lastFetchTimestamp) : Infinity,
        openPositions: this.positions.filter(p => p.status === 'OPEN'),
        equity: metrics.equity,
        cash: metrics.cash,
        openRiskUSDT: metrics.openRiskUSDT,
        dailyLossPct: metrics.dailyLossPct,
        isDailyLimitHit: metrics.isDailyLimitHit,
        currentDrawdownPct: metrics.currentDrawdownPct,
        processedSignalIds: this.accountState.processedSignalIds || [],
        analyzedCycles: this.accountState.analyzedCycles || [],
        contextCandleCloseTime: snap30m ? snap30m.lastCloseTime : 0
      };

      const evaluation = root.RiskAndSimulatorEngine.evaluateSignal(signal, marketContext);
      this.currentParsedSignal = signal;
      this.currentVerifiedEvaluation = evaluation;
      this._renderValidationResult(evaluation, signal);
    }

    _resetSignalVerificationUI() {
      if (typeof document === 'undefined') return;
      const card = document.getElementById('signalValidationCard');
      const rejBox = document.getElementById('rejectionReasonBox');
      const btnConf = document.getElementById('btnConfirmTrade');
      const btnRej = document.getElementById('btnRejectSignal');
      if (card) { card.classList.add('hidden'); card.innerHTML = ''; }
      if (rejBox) rejBox.classList.add('hidden');
      this._setActionBtnState(btnConf, false, 'emerald');
      this._setActionBtnState(btnRej, false, 'rose');
    }

    _setActionBtnState(btn, enabled, color) {
      if (!btn) return;
      btn.disabled = !enabled;
      if (enabled) {
        btn.className = color === 'emerald'
          ? 'py-3 px-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-98 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 transition cursor-pointer shadow-lg shadow-emerald-500/20'
          : 'py-3 px-3 rounded-xl bg-rose-600 hover:bg-rose-500 active:scale-98 text-white font-bold text-xs flex items-center justify-center gap-1.5 transition cursor-pointer';
      } else {
        btn.className = color === 'emerald'
          ? 'py-3 px-3 rounded-xl bg-emerald-600/20 text-emerald-300/40 border border-emerald-500/20 font-bold text-xs flex items-center justify-center gap-1.5 transition cursor-not-allowed'
          : 'py-3 px-3 rounded-xl bg-rose-600/20 text-rose-300/40 border border-rose-500/20 font-bold text-xs flex items-center justify-center gap-1.5 transition cursor-not-allowed';
      }
    }

    _renderValidationResult(ev, signal) {
      const card = document.getElementById('signalValidationCard');
      const rejBox = document.getElementById('rejectionReasonBox');
      const btnConf = document.getElementById('btnConfirmTrade');
      const btnRej = document.getElementById('btnRejectSignal');
      if (!card) return;

      card.classList.remove('hidden');
      if (rejBox) rejBox.classList.remove('hidden');
      this._setActionBtnState(btnRej, Boolean(signal), 'rose');

      if (!ev.valid) {
        card.className = 'rounded-xl p-3 border border-rose-500/50 bg-rose-950/60 text-rose-200 space-y-2 text-xs';
        card.innerHTML = `
          <div class="font-bold text-rose-300">❌ Сигнал НЕ прошёл проверку риск-менеджера / схемы JSON</div>
          <ul class="list-disc list-inside space-y-1">
            ${ev.errors.map(e => `<li>${this._escapeHtml(e)}</li>`).join('')}
          </ul>
          ${ev.warnings && ev.warnings.length ? `<div class="text-amber-300 pt-1">${ev.warnings.map(w => `• ${this._escapeHtml(w)}`).join('<br/>')}</div>` : ''}
        `;
        this._setActionBtnState(btnConf, false, 'emerald');
        return;
      }

      this._setActionBtnState(btnConf, true, 'emerald');

      if (ev.decision === 'HOLD') {
        card.className = 'rounded-xl p-3 border border-cyan-500/40 bg-cyan-950/40 text-cyan-100 space-y-1.5 text-xs';
        card.innerHTML = `
          <div class="font-bold text-cyan-300">✅ Решение HOLD проверено (${this._escapeHtml(ev.symbol)}, уверенность ${(ev.confidence * 100).toFixed(0)}%)</div>
          <p class="text-slate-300">${this._escapeHtml(ev.reasoning)}</p>
          <div class="text-[11px] text-slate-400">Нажмите «5. Подтвердить сделку», чтобы зафиксировать решение HOLD в журнале и обновить таймер 30м цикла.</div>
        `;
        return;
      }

      if (ev.decision === 'SELL') {
        const pos = ev.positionsToClose[0];
        const estOutcome = root.RiskAndSimulatorEngine.calculateCloseOutcome(pos, ev.execExitPrice, this._getNowMs(), 'ARGON_SELL');
        card.className = 'rounded-xl p-3 border border-amber-500/50 bg-amber-950/40 text-amber-100 space-y-1.5 text-xs';
        card.innerHTML = `
          <div class="font-bold text-amber-300">✅ Сигнал SELL (закрытие Long ${this._escapeHtml(ev.symbol)}) проверен</div>
          <div class="grid grid-cols-2 gap-1.5 font-mono text-[11px] pt-1">
            <div>Цена выхода (с проск.): <b>$${ev.execExitPrice.toFixed(2)}</b></div>
            <div>Объём: <b>${pos.quantity.toFixed(6)}</b></div>
            <div>Ожид. комиссия: <b>$${estOutcome.exitFee.toFixed(4)}</b></div>
            <div>Ожид. чистый PnL: <b class="${estOutcome.realizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${estOutcome.realizedPnl >= 0 ? '+' : ''}${estOutcome.realizedPnl.toFixed(2)} USDT</b></div>
          </div>
          <p class="text-slate-300 pt-1">${this._escapeHtml(ev.reasoning)}</p>
        `;
        return;
      }

      card.className = 'rounded-xl p-3 border border-emerald-500/50 bg-emerald-950/40 text-emerald-100 space-y-2 text-xs';
      card.innerHTML = `
        <div class="font-bold text-emerald-300">✅ Сигнал BUY (${this._escapeHtml(ev.symbol)}) допущен риск-менеджером</div>
        <div class="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
          <div>Факт. вход (+0.05%): <b>$${ev.execEntryPrice.toFixed(2)}</b></div>
          <div>Stop-Loss / TP: <b>$${ev.stopLoss.toFixed(2)} / $${ev.takeProfit.toFixed(2)}</b></div>
          <div>Объём актива: <b>${ev.quantity.toFixed(6)}</b></div>
          <div>Сумма с комиссией: <b>$${ev.totalRequiredUSDT.toFixed(2)}</b></div>
          <div>Риск на сделку: <b class="text-amber-300">$${ev.actualRiskUSDT.toFixed(2)} (${ev.actualRiskPct.toFixed(2)}%)</b></div>
          <div>Чистый R:R (порог 1:1.5): <b class="text-cyan-300">1:${ev.netRRRatio.toFixed(2)}</b> <span class="text-slate-400">(баз. 1:${ev.rrRatio.toFixed(2)})</span></div>
          <div>Комиссия входа: <b>$${ev.entryFee.toFixed(4)}</b></div>
          <div>Потенц. чист. прибыль: <b class="text-emerald-400">+$${ev.potentialNetProfitUSDT.toFixed(2)}</b></div>
        </div>
        ${ev.warnings.length ? `<div class="text-amber-300 text-[11px]">${ev.warnings.map(w => `⚠️ ${this._escapeHtml(w)}`).join('<br/>')}</div>` : ''}
        <p class="text-slate-300">${this._escapeHtml(ev.reasoning)}</p>
      `;
    }

    async confirmValidatedSignal() {
      await this._withLock(async () => {
        if (!this.currentVerifiedEvaluation || !this.currentVerifiedEvaluation.valid || !this.currentParsedSignal) {
          this.showToast('Нет проверенного валидного сигнала для подтверждения.', 'err');
          return;
        }

        const now = this._getNowMs();
        const ageMs = this.lastFetchTimestamp > 0 ? Math.max(0, now - this.lastFetchTimestamp) : Infinity;
        if (!this.isConnected || ageMs > root.ATE_CONFIG.MAX_DATA_AGE_MS) {
          this.showToast('Котировки устарели — обновите рыночные данные и проверьте сигнал повторно.', 'err');
          return;
        }

        const ev = this.currentVerifiedEvaluation;
        const sig = this.currentParsedSignal;

        if ((this.accountState.processedSignalIds || []).includes(ev.fingerprint)) {
          this.showToast('Этот сигнал уже был исполнен ранее.', 'err');
          return;
        }

        const nextProcessedIds = [...(this.accountState.processedSignalIds || []), ev.fingerprint].slice(-500);
        const nextAnalyzedCycles = ev.cycleKey && !(this.accountState.analyzedCycles || []).includes(ev.cycleKey)
          ? [...(this.accountState.analyzedCycles || []), ev.cycleKey].slice(-500)
          : (this.accountState.analyzedCycles || []);

        if (ev.decision === 'HOLD') {
          const updatedState = {
            ...this.accountState,
            lastAnalysisTime: now,
            processedSignalIds: nextProcessedIds,
            analyzedCycles: nextAnalyzedCycles
          };
          const journalEntry = {
            id: `jrn_${now}_${Math.random().toString(36).slice(2, 8)}`,
            timestamp: now,
            phase: this.accountState.phase,
            type: 'SIGNAL_HOLD',
            symbol: ev.symbol,
            decision: 'HOLD',
            fingerprint: ev.fingerprint,
            cycleKey: ev.cycleKey,
            confidence: ev.confidence,
            reason: ev.reasoning,
            signal: sig,
            indicatorSnapshot: this._compactIndicatorSnapshot(ev.symbol)
          };
          await this.storage.commitTradeAtomically({ accountState: updatedState, journalEntry });
          this.accountState = updatedState;
          this.journal = await this.storage.getAllJournalEntries();
          this._clearAfterSignalAction('Решение HOLD сохранено в журнал эксперимента');
          return;
        }

        if (ev.decision === 'SELL') {
          const pos = ev.positionsToClose[0];
          this.accountState.lastAnalysisTime = now;
          this.accountState.processedSignalIds = nextProcessedIds;
          await this._executeClosePosition(
            pos,
            ev.execExitPrice,
            now,
            `ARGON SELL: ${ev.reasoning}`,
            'ARGON_SELL',
            sig
          );
          this._clearAfterSignalAction(`Позиция ${ev.symbol} закрыта по сигналу Argon SELL`);
          return;
        }

        // BUY: финальная перепроверка серверного времени, фазы, цикла, дубликата и свободного баланса
        if (!this.isServerTimeSynced) {
          this.showToast('Серверное время Binance не синхронизировано. Открытие новых позиций BUY заблокировано.', 'err');
          return;
        }
        if (this.accountState.phase === root.ATE_CONFIG.PHASES.COMPLETED) {
          this.showToast('Эксперимент завершён (COMPLETED). Новые покупки заблокированы.', 'err');
          return;
        }
        if (ev.cycleKey && (this.accountState.analyzedCycles || []).includes(ev.cycleKey)) {
          this.showToast(`30-минутный цикл для ${ev.symbol} уже исполнен.`, 'err');
          return;
        }
        const dup = this.positions.find(p => p.status === 'OPEN' && p.symbol === ev.symbol);
        if (dup) {
          this.showToast(`По ${ev.symbol} уже есть открытая позиция.`, 'err');
          return;
        }
        if (ev.totalRequiredUSDT > this.accountState.cash + 1e-9) {
          this.showToast('Недостаточно свободного баланса USDT для открытия позиции.', 'err');
          return;
        }

        const posId = `pos_${now}_${Math.random().toString(36).slice(2, 7)}`;
        const newPos = {
          id: posId,
          phase: this.accountState.phase,
          symbol: ev.symbol,
          status: 'OPEN',
          side: 'LONG',
          entryTime: now,
          lastCheckedCandleCloseTime: 0,
          entryPrice: ev.execEntryPrice,
          proposedEntryPrice: ev.proposedEntry,
          stopLoss: ev.stopLoss,
          takeProfit: ev.takeProfit,
          quantity: ev.quantity,
          notionalCost: ev.notionalCost,
          entryFee: ev.entryFee,
          plannedRiskUSDT: ev.actualRiskUSDT,
          plannedRR: ev.rrRatio,
          plannedNetRR: ev.netRRRatio,
          confidence: ev.confidence,
          openReason: ev.reasoning,
          invalidConditions: ev.invalidConditions,
          signalFingerprint: ev.fingerprint,
          cycleKey: ev.cycleKey,
          initialParams: Object.freeze({
            phase: this.accountState.phase,
            entryPrice: ev.execEntryPrice,
            stopLoss: ev.stopLoss,
            takeProfit: ev.takeProfit,
            quantity: ev.quantity,
            notionalCost: ev.notionalCost,
            entryFee: ev.entryFee
          })
        };

        const updatedState = {
          ...this.accountState,
          cash: this.accountState.cash - ev.totalRequiredUSDT,
          lastAnalysisTime: now,
          processedSignalIds: nextProcessedIds,
          analyzedCycles: nextAnalyzedCycles
        };

        const tempPositions = [newPos, ...this.positions];
        const metricsAfter = root.RiskAndSimulatorEngine.computePortfolioMetrics(
          updatedState,
          tempPositions,
          this.getLivePricesMap(),
          now
        );
        updatedState.peakEquity = metricsAfter.peakEquity;
        updatedState.maxDrawdownRecorded = metricsAfter.maxDrawdownRecorded;

        const b = this.computeBenchmarksCurrent();
        const equityPoint = {
          timestamp: now,
          phase: this.accountState.phase,
          equity: metricsAfter.equity,
          cash: updatedState.cash,
          btcVal: b ? b.btcVal : root.ATE_CONFIG.INITIAL_CAPITAL,
          ethVal: b ? b.ethVal : root.ATE_CONFIG.INITIAL_CAPITAL,
          mixVal: b ? b.mixVal : root.ATE_CONFIG.INITIAL_CAPITAL
        };

        const journalEntry = {
          id: `jrn_${now}_${Math.random().toString(36).slice(2, 8)}`,
          timestamp: now,
          phase: this.accountState.phase,
          type: 'TRADE_OPEN',
          symbol: ev.symbol,
          decision: 'BUY',
          positionId: posId,
          fingerprint: ev.fingerprint,
          cycleKey: ev.cycleKey,
          confidence: ev.confidence,
          execPrice: ev.execEntryPrice,
          quantity: ev.quantity,
          fee: ev.entryFee,
          stopLoss: ev.stopLoss,
          takeProfit: ev.takeProfit,
          plannedRiskUSDT: ev.actualRiskUSDT,
          plannedNetRR: ev.netRRRatio,
          reason: ev.reasoning,
          signal: sig,
          indicatorSnapshot: this._compactIndicatorSnapshot(ev.symbol)
        };

        await this.storage.commitTradeAtomically({
          accountState: updatedState,
          position: newPos,
          journalEntry,
          equityPoint
        });

        this.accountState = updatedState;
        this.positions = await this.storage.getAllPositions();
        this.journal = await this.storage.getAllJournalEntries();
        this.equityHistory = await this.storage.getEquityHistory();

        this._clearAfterSignalAction(`Открыта виртуальная Long-позиция ${ev.symbol} по $${ev.execEntryPrice.toFixed(2)}`);
      });
    }

    async rejectCurrentSignal() {
      await this._withLock(async () => {
        if (!this.currentParsedSignal) {
          this.showToast('Нет сигнала для отклонения.', 'warn');
          return;
        }
        const now = this._getNowMs();
        const reasonInput = document.getElementById('rejectionReasonInput');
        const userReason = reasonInput ? reasonInput.value.trim() : '';
        const autoErrors = (this.currentVerifiedEvaluation?.errors || []).join('; ');
        const finalReason = userReason || autoErrors || 'Отклонён пользователем вручную';

        const sym = String(this.currentParsedSignal.symbol || this.selectedSymbol).toUpperCase().trim();
        const fp = this.currentVerifiedEvaluation?.fingerprint ||
          root.RiskAndSimulatorEngine.computeSignalFingerprint(this.currentParsedSignal, now);

        const journalEntry = {
          id: `jrn_${now}_${Math.random().toString(36).slice(2, 8)}`,
          timestamp: now,
          phase: this.accountState.phase,
          type: 'SIGNAL_REJECTED',
          symbol: sym,
          decision: String(this.currentParsedSignal.decision || 'UNKNOWN').toUpperCase(),
          fingerprint: fp,
          confidence: Number(this.currentParsedSignal.confidence) || 0,
          reason: finalReason,
          signal: this.currentParsedSignal,
          indicatorSnapshot: root.ATE_CONFIG.SYMBOLS.includes(sym) ? this._compactIndicatorSnapshot(sym) : null
        };

        await this.storage.appendJournalEntry(journalEntry);
        this.journal = await this.storage.getAllJournalEntries();
        if (reasonInput) reasonInput.value = '';
        this._clearAfterSignalAction('Сигнал отклонён и зафиксирован в журнале');
      });
    }

    _clearAfterSignalAction(toastMsg) {
      this.currentVerifiedEvaluation = null;
      this.currentParsedSignal = null;
      const ta = typeof document !== 'undefined' ? document.getElementById('argonResponseTextarea') : null;
      if (ta) ta.value = '';
      this._resetSignalVerificationUI();
      this.renderAll();
      this.showToast(toastMsg, 'ok');
    }

    // -------------------------------------------------------------------------
    // NAVIGATION, FILTERS, TIMERS, MISSED CYCLES & PWA
    // -------------------------------------------------------------------------
    switchTab(tabName) {
      this.activeTab = tabName;
      document.querySelectorAll('.tab-section').forEach(el => {
        el.classList.toggle('hidden', el.id !== `tab-${tabName}`);
      });
      document.querySelectorAll('.nav-btn').forEach(btn => {
        const active = btn.dataset.tab === tabName;
        btn.className = active
          ? 'nav-btn flex flex-col items-center justify-center py-1 rounded-lg text-cyan-400 bg-cyan-500/10 font-medium'
          : 'nav-btn flex flex-col items-center justify-center py-1 rounded-lg text-slate-400 hover:text-slate-200';
      });
      this.renderAll();
    }

    setStatsPhaseFilter(filterVal) {
      this.statsPhaseFilter = filterVal || 'ACTIVE';
      this.renderStats();
    }

    setMarketSymbol(sym) {
      if (!root.ATE_CONFIG.SYMBOLS.includes(sym)) return;
      this.selectedSymbol = sym;
      const btnBTC = document.getElementById('btnPairBTC');
      const btnETH = document.getElementById('btnPairETH');
      if (btnBTC) {
        btnBTC.className = sym === 'BTCUSDT'
          ? 'px-3 py-1.5 rounded-lg font-mono font-bold text-xs transition bg-cyan-500 text-slate-950'
          : 'px-3 py-1.5 rounded-lg font-mono font-bold text-xs transition bg-slate-800 text-slate-300 hover:bg-slate-700';
      }
      if (btnETH) {
        btnETH.className = sym === 'ETHUSDT'
          ? 'px-3 py-1.5 rounded-lg font-mono font-bold text-xs transition bg-cyan-500 text-slate-950'
          : 'px-3 py-1.5 rounded-lg font-mono font-bold text-xs transition bg-slate-800 text-slate-300 hover:bg-slate-700';
      }
      this.renderMarket();
    }

    setMarketInterval(tf) {
      if (!root.ATE_CONFIG.TIMEFRAMES.includes(tf)) return;
      this.selectedInterval = tf;
      document.querySelectorAll('.tf-btn').forEach(btn => {
        const active = btn.dataset.tf === tf;
        btn.className = active
          ? 'tf-btn px-2.5 py-1 rounded text-xs font-mono bg-cyan-500/20 text-cyan-300 font-bold'
          : 'tf-btn px-2.5 py-1 rounded text-xs font-mono text-slate-300 hover:text-white';
      });
      this.renderMarket();
    }

    openModal(id) {
      const m = document.getElementById(id);
      if (m) m.classList.remove('hidden');
      if (id === 'systemModal') this._updateReminderUI();
    }

    closeModal(id) {
      const m = document.getElementById(id);
      if (m) m.classList.add('hidden');
    }

    async changeApiEndpoint(url) {
      this.marketService.setApiBaseUrl(url);
      await this.storage.setMeta('apiBaseUrl', url);
      this.showToast(`Выбран узел API: ${url}`, 'ok');
      await this.refreshMarketData(true);
    }

    setupVisibilityAndTimers() {
      if (this._countdownTimer) clearInterval(this._countdownTimer);
      this._countdownTimer = setInterval(() => this._updateCycleTimerUI(), 1000);
      this._updateCycleTimerUI();

      if (this._refreshTimer) clearInterval(this._refreshTimer);
      this._refreshTimer = setInterval(() => {
        if (document.visibilityState === 'visible') {
          this.refreshMarketData(false);
        }
      }, 60 * 1000);

      document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState === 'visible') {
          this.checkMissedIntervalsOnReturn();
          await this.refreshMarketData(false);
        }
      });

      window.addEventListener('resize', () => {
        if (this.activeTab === 'market') this.renderMarket();
        if (this.activeTab === 'stats') this.renderStats();
      });
    }

    _updateCycleTimerUI() {
      const el = typeof document !== 'undefined' ? document.getElementById('topCycleTimer') : null;
      if (!this.accountState.phaseStartedAt) {
        if (el) el.textContent = '--:--';
        return;
      }
      const interval = root.ATE_CONFIG.ANALYSIS_INTERVAL_MS;
      const last = this.accountState.lastAnalysisTime || this.accountState.phaseStartedAt;
      const elapsed = Math.max(0, this._getNowMs() - last);
      const rem = Math.max(0, interval - (elapsed % interval));
      const mins = Math.floor(rem / 60000);
      const secs = Math.floor((rem % 60000) / 1000);
      if (elapsed >= interval) {
        if (el) {
          el.textContent = 'ПОРА!';
          el.className = 'font-mono font-semibold text-amber-400 animate-pulse';
        }
        this._checkCycleReminder(elapsed, interval, last);
      } else {
        this._lastNotifiedCycleKey = null;
        if (el) {
          el.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
          el.className = 'font-mono font-semibold text-cyan-400';
        }
      }
    }

    _checkCycleReminder(elapsed, interval, last) {
      if (!this.reminderSettings || !this.reminderSettings.enabled) return false;
      if (!this.accountState.phaseStartedAt) return false;
      if (this.accountState.phase === root.ATE_CONFIG.PHASES.COMPLETED) return false;
      if (elapsed < interval) return false;

      const cycleIndex = Math.floor(elapsed / interval);
      const cycleKey = `${last}:${cycleIndex}`;
      if (this._lastNotifiedCycleKey === cycleKey) return false;

      this._lastNotifiedCycleKey = cycleKey;
      this.triggerCycleReminder(false);
      return true;
    }

    async toggleCycleReminder(explicitState) {
      const nextEnabled = typeof explicitState === 'boolean'
        ? explicitState
        : !this.reminderSettings.enabled;

      if (nextEnabled && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        try {
          await Notification.requestPermission();
        } catch (e) {
          // Игнорируем отказ или ограничение среды
        }
      }

      this.reminderSettings.enabled = nextEnabled;
      await this.storage.setMeta('cycleReminderSettings', this.reminderSettings);
      this._updateReminderUI();

      if (nextEnabled) {
        const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
        if (perm === 'denied') {
          this.showToast('Напоминания включены (звук/вибрация), но системные уведомления запрещены в настройках браузера.', 'warn');
        } else {
          this.showToast('Напоминание о 30-минутном цикле включено.', 'ok');
        }
      } else {
        this.showToast('Напоминание о 30-минутном цикле отключено.', 'info');
      }
    }

    async updateReminderOption(key, value) {
      if (key !== 'sound' && key !== 'vibrate') return;
      this.reminderSettings[key] = Boolean(value);
      await this.storage.setMeta('cycleReminderSettings', this.reminderSettings);
      this._updateReminderUI();
    }

    testCycleReminder() {
      this.triggerCycleReminder(true);
    }

    _playReminderChime() {
      try {
        const AudioCtx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        const freqs = [880, 1174.66];
        freqs.forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, now + idx * 0.16);
          gain.gain.setValueAtTime(0.001, now + idx * 0.16);
          gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.16 + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.16 + 0.22);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + idx * 0.16);
          osc.stop(now + idx * 0.16 + 0.24);
        });
        setTimeout(() => { try { ctx.close(); } catch (_) {} }, 700);
      } catch (e) {
        // Автовоспроизведение может быть заблокировано браузером до взаимодействия пользователя
      }
    }

    triggerCycleReminder(isTest = false) {
      const title = isTest
        ? 'ATE v1.0 — Проверка напоминания'
        : 'ATE v1.0 — Пора провести 30-минутный анализ';
      const body = isTest
        ? 'Уведомления, звук и вибрация работают. Напоминание будет срабатывать каждые 30 минут.'
        : 'Прошло 30 минут с прошлого цикла. Откройте вкладку «Аналитика» и подготовьте промпт для Gemini Argon.';

      if (this.reminderSettings.sound) {
        this._playReminderChime();
      }
      if (this.reminderSettings.vibrate && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try { navigator.vibrate([200, 100, 200]); } catch (_) {}
      }

      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const options = {
          body,
          icon: './icons/icon-192.png',
          badge: './icons/icon-192.png',
          tag: isTest ? 'ate-cycle-test' : 'ate-cycle-30m',
          renotify: true
        };
        if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.ready) {
          navigator.serviceWorker.ready
            .then(reg => reg && typeof reg.showNotification === 'function' ? reg.showNotification(title, options) : new Notification(title, options))
            .catch(() => { try { new Notification(title, options); } catch (_) {} });
        } else {
          try { new Notification(title, options); } catch (_) {}
        }
      }

      this.showToast(isTest ? '🔔 Тестовое напоминание отправлено.' : '⏰ Пора провести 30-минутный анализ Gemini Argon!', 'warn');
    }

    _updateReminderUI() {
      if (typeof document === 'undefined') return;
      const btn = document.getElementById('btnCycleReminder');
      if (btn) {
        if (this.reminderSettings.enabled) {
          btn.className = 'p-2 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 active:scale-95 text-cyan-300 border border-cyan-500/50 transition';
          btn.title = 'Напоминания 30м: ВКЛ (нажмите, чтобы выключить)';
        } else {
          btn.className = 'p-2 rounded-lg bg-slate-800/90 hover:bg-slate-700 active:scale-95 text-slate-400 border border-slate-700 transition';
          btn.title = 'Напоминания 30м: ВЫКЛ (нажмите, чтобы включить)';
        }
      }
      const chkEnabled = document.getElementById('chkReminderEnabled');
      const chkSound = document.getElementById('chkReminderSound');
      const chkVibrate = document.getElementById('chkReminderVibrate');
      const badge = document.getElementById('reminderPermBadge');
      if (chkEnabled) chkEnabled.checked = Boolean(this.reminderSettings.enabled);
      if (chkSound) chkSound.checked = Boolean(this.reminderSettings.sound);
      if (chkVibrate) chkVibrate.checked = Boolean(this.reminderSettings.vibrate);
      if (badge) {
        if (!this.reminderSettings.enabled) {
          badge.textContent = 'Выкл';
          badge.className = 'text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700';
        } else {
          const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
          if (perm === 'granted') {
            badge.textContent = 'ВКЛ • Уведомления разрешены';
            badge.className = 'text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30';
          } else if (perm === 'denied') {
            badge.textContent = 'ВКЛ • Только звук/вибро';
            badge.className = 'text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30';
          } else {
            badge.textContent = 'ВКЛ';
            badge.className = 'text-[10px] font-mono px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30';
          }
        }
      }
    }

    checkMissedIntervalsOnReturn() {
      const lastSeen = this.accountState.lastSeenTimestamp || this.accountState.lastAnalysisTime;
      if (!lastSeen) return;
      const gapMs = this._getNowMs() - lastSeen;
      const missed = Math.floor(gapMs / root.ATE_CONFIG.ANALYSIS_INTERVAL_MS);
      if (missed >= 1) {
        this.accountState.missedIntervalsCount = missed;
        const banner = typeof document !== 'undefined' ? document.getElementById('missedIntervalsBanner') : null;
        const txt = typeof document !== 'undefined' ? document.getElementById('missedIntervalsText') : null;
        if (txt) {
          txt.textContent = `Пропущено 30-мин циклов за время отсутствия: ${missed}. Закрытые свечи проверены на SL/TP; фиктивные сигналы задним числом не создавались.`;
        }
        if (banner) banner.classList.remove('hidden');
      }
    }

    acknowledgeMissedIntervals() {
      this.accountState.missedIntervalsCount = 0;
      this.accountState.lastSeenTimestamp = this._getNowMs();
      this.persistAccountState();
      const banner = document.getElementById('missedIntervalsBanner');
      if (banner) banner.classList.add('hidden');
    }

    setupPWA() {
      if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        this.deferredPwaPrompt = e;
        const btn = document.getElementById('btnInstallPwa');
        if (btn) btn.textContent = 'Установить PWA на устройство';
      });
    }

    async installPWA() {
      if (this.deferredPwaPrompt) {
        this.deferredPwaPrompt.prompt();
        const choice = await this.deferredPwaPrompt.userChoice;
        this.deferredPwaPrompt = null;
        if (choice.outcome === 'accepted') {
          this.showToast('Приложение ATE v1.0 установлено!', 'ok');
        }
      } else {
        this.showToast(
          'Автоматический запрос установки сейчас недоступен (нужен HTTPS или localhost в Chrome). В Chrome на Android откройте меню «⋮» → «Добавить на главный экран».',
          'warn'
        );
      }
    }

    // -------------------------------------------------------------------------
    // EXPORT / IMPORT / SAFE RESET
    // -------------------------------------------------------------------------
    async exportFullDatabaseJSON() {
      try {
        const data = await this.storage.exportAllData();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
        this._triggerDownload(blob, `ate_v1_backup_${new Date().toISOString().slice(0, 10)}.json`);
        this.showToast('Полный JSON-бэкап экспортирован', 'ok');
      } catch (err) {
        this.showToast(`Ошибка экспорта JSON: ${err.message}`, 'err');
      }
    }

    exportJournalCSV() {
      const headers = ['timestamp_iso', 'phase', 'type', 'symbol', 'decision', 'execPrice', 'quantity', 'fee', 'realizedPnl', 'confidence', 'reason'];
      const escapeCsv = (v) => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
      const rows = [headers.join(',')];
      for (const j of this.journal) {
        rows.push([
          new Date(j.timestamp).toISOString(),
          j.phase || 'CALIBRATION',
          j.type,
          j.symbol,
          j.decision,
          j.execPrice ?? '',
          j.quantity ?? '',
          j.fee ?? '',
          j.realizedPnl ?? '',
          j.confidence ?? '',
          j.reason ?? ''
        ].map(escapeCsv).join(','));
      }
      const bom = '\uFEFF';
      const blob = new Blob([bom + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
      this._triggerDownload(blob, `ate_v1_journal_${new Date().toISOString().slice(0, 10)}.csv`);
      this.showToast('Журнал экспортирован в CSV', 'ok');
    }

    async importDatabaseJSON(event) {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        await this.storage.importAllData(parsed);
        await this.loadPersistedState();
        this.renderAll();
        this.showToast('Резервная копия успешно восстановлена', 'ok');
      } catch (err) {
        this.showToast(`Ошибка импорта: ${err.message}`, 'err');
      } finally {
        event.target.value = '';
      }
    }

    async safeResetExperiment() {
      const confirmWord = prompt('ВНИМАНИЕ: все сделки, журнал и статистика будут удалены. Введите слово «СБРОС» для подтверждения:');
      if (confirmWord !== 'СБРОС') {
        this.showToast('Сброс отменён.', 'warn');
        return;
      }
      await this.storage.clearAllStores();
      this.accountState = this._createFreshAccountState(root.ATE_CONFIG.PHASES.CALIBRATION);
      this.positions = [];
      this.journal = [];
      this.equityHistory = [];
      await this.persistAccountState();
      if (this.isConnected) {
        await this.ensurePhaseAndBenchmarksInitialized(this._getNowMs());
      }
      this.renderAll();
      this.closeModal('systemModal');
      this.showToast('Эксперимент сброшен к начальному капиталу 1000 USDT', 'ok');
    }

    _triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // -------------------------------------------------------------------------
    // BUILT-IN BROWSER SELF-TESTS (ISOLATED IN-MEMORY, NO EFFECT ON REAL DB)
    // -------------------------------------------------------------------------
    runSelfTests() {
      const box = document.getElementById('selfTestResultsBox');
      if (!box) return;
      const results = [];
      const assert = (name, cond) => results.push({ name, ok: Boolean(cond) });

      const IE = root.IndicatorEngine;
      const RE = root.RiskAndSimulatorEngine;
      const CFG = root.ATE_CONFIG;

      // 1. Закрытые свечи и индикаторы
      const synthCandles = [];
      const baseT = Date.now() - 250 * 1800000;
      for (let i = 0; i < 220; i++) {
        const p = 50000 + Math.sin(i / 8) * 1200 + i * 25;
        synthCandles.push({
          openTime: baseT + i * 1800000,
          closeTime: baseT + (i + 1) * 1800000 - 1,
          open: p - 50, high: p + 120, low: p - 120, close: p, volume: 100 + (i % 20) * 5
        });
      }
      synthCandles.push({ openTime: Date.now() - 10000, closeTime: Date.now() + 1790000, open: 99999, high: 99999, low: 99999, close: 99999, volume: 99999 });
      const closed = IE.extractClosedCandles(synthCandles, Date.now());
      const snap = IE.computeFullSnapshot(closed);
      assert('1. Отсечение незакрытой свечи + расчёт RSI/MACD/EMA/RVOL', closed.length === 220 && snap && snap.rsi14 > 0 && snap.ema.ema200 !== null);

      const ctxBase = {
        phase: CFG.PHASES.CALIBRATION, isConnected: true, livePrice: 90000, dataAgeMs: 1000, openPositions: [],
        equity: 1000, cash: 1000, openRiskUSDT: 0, dailyLossPct: 0, isDailyLimitHit: false, currentDrawdownPct: 0,
        processedSignalIds: [], analyzedCycles: []
      };

      // 2. Чистый R:R < 1.5 при базовом R:R > 1.5 должен ОТКЛОНЯТЬСЯ
      const badNetRR = RE.evaluateSignal({
        symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
        entry_price: 90000, stop_loss: 89000, take_profit: 91620, reasoning: 'Граничный R:R', invalid_conditions: 'Нет'
      }, ctxBase);
      assert('2. Отклонение BUY при базовом R:R ≥ 1.5, но чистом R:R < 1.5', !badNetRR.valid && badNetRR.netRRRatio < 1.5);

      // 3. Корректный BUY с чистым R:R >= 1.5 и риском <= $5.00
      const goodBuy = RE.evaluateSignal({
        symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
        entry_price: 90000, stop_loss: 89000, take_profit: 92200, reasoning: 'Хороший R:R', invalid_conditions: 'Пробой'
      }, ctxBase);
      assert('3. Допуск BUY: чистый R:R ≥ 1.5 и риск ≤ 0.5% ($5.00)', goodBuy.valid && goodBuy.netRRRatio >= 1.5 && goodBuy.actualRiskUSDT <= 5.0 + 1e-9);

      // 4. Блокировка BUY в фазе COMPLETED
      const compBuy = RE.evaluateSignal({
        symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.9,
        entry_price: 90000, stop_loss: 89000, take_profit: 92500, reasoning: 'После финиша', invalid_conditions: 'Нет'
      }, { ...ctxBase, phase: CFG.PHASES.COMPLETED });
      assert('4. Блокировка новых BUY в фазе COMPLETED', !compBuy.valid);

      // 5. Игнорирование незакрытой свечи и свечи входа в inspectCandleTriggers
      const testPos = { id: 't1', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 1000000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92000, quantity: 0.005, notionalCost: 450, entryFee: 0.45 };
      const unclosedCandle = [{ openTime: 1050000, closeTime: 1250000, open: 90000, high: 95000, low: 85000, close: 90100 }];
      assert('5. Игнорирование незакрытой свечи в SL/TP проверке', RE.inspectCandleTriggers(testPos, unclosedCandle, 90100, 1100000, 1150000) === null);

      // 6. Конфликт SL + TP в одной закрытой свече → приоритет SL
      const conflictCandle = [{ openTime: 1100000, closeTime: 1200000, open: 90000, high: 93000, low: 88000, close: 91000 }];
      const conflictRes = RE.inspectCandleTriggers(testPos, conflictCandle, 91000, 1250000, 1250000);
      assert('6. Конфликт SL и TP в одной свече → консервативно SL', conflictRes && conflictRes.triggerType === 'STOP_LOSS');

      // 7. Гэп ниже Stop-Loss → исполнение по худшей цене открытия
      const gapCandle = [{ openTime: 1100000, closeTime: 1200000, open: 87000, high: 88000, low: 86500, close: 87500 }];
      const gapRes = RE.inspectCandleTriggers(testPos, gapCandle, 87500, 1250000, 1250000);
      assert('7. Гэп вниз ниже SL (худшая цена + проскальзывание)', gapRes && Math.abs(gapRes.execExitPrice - 87000 * (1 - CFG.SLIPPAGE_RATE)) < 1e-6);

      // 8. Защита дневного лимита от отката часов устройства назад
      const rollbackMetrics = RE.computePortfolioMetrics(
        { cash: 984, peakEquity: 1000, dailyBaseDate: '2026-11-21', dailyBaseEquity: 1000, maxObservedTimeMs: Date.parse('2026-11-21T12:00:00Z') },
        [],
        { BTCUSDT: 90000, ETHUSDT: 3000 },
        Date.parse('2026-11-20T08:00:00Z') // Откат часов на вчера
      );
      assert('8. Защита дневного лимита 1.5% от отката системных часов', rollbackMetrics.isDailyLimitHit && rollbackMetrics.dailyBaseDate === '2026-11-21');

      const passed = results.filter(r => r.ok).length;
      box.innerHTML = `
        <div class="font-bold ${passed === results.length ? 'text-emerald-400' : 'text-rose-400'} mb-1">
          Результат: ${passed} / ${results.length} проверок пройдено (изолировано, реальный баланс не затронут)
        </div>
        ${results.map(r => `
          <div class="flex items-start gap-1.5 ${r.ok ? 'text-emerald-300' : 'text-rose-300'}">
            <span>${r.ok ? '✔' : '✘'}</span>
            <span>${this._escapeHtml(r.name)}</span>
          </div>
        `).join('')}
      `;
    }

    // -------------------------------------------------------------------------
    // UI RENDERING
    // -------------------------------------------------------------------------
    renderAll() {
      if (typeof document === 'undefined') return;
      this.updateHeaderStatus();
      this._updateReminderUI();
      this.renderDashboard();
      if (this.activeTab === 'market') this.renderMarket();
      if (this.activeTab === 'analytics') this.renderAnalytics();
      if (this.activeTab === 'history') this.renderHistory();
      if (this.activeTab === 'stats') this.renderStats();
    }

    renderDashboard() {
      const now = this._getNowMs();
      const m = this.getPortfolioMetrics(now);
      const ps = root.RiskAndSimulatorEngine.computePhaseStatus(this.accountState, now);

      const stageTitle = document.getElementById('expStageTitle');
      const stageSub = document.getElementById('expStageSubtitle');
      const guardBadge = document.getElementById('riskGuardBadge');
      const btnStartMain = document.getElementById('btnStartMainExp');

      if (stageTitle) {
        if (ps.phase === root.ATE_CONFIG.PHASES.CALIBRATION) {
          stageTitle.textContent = ps.isWaitingForFirstQuotes
            ? 'Этап 1: Калибровка (Ожидание стартовых котировок Binance)'
            : `Этап 1: Калибровка (День ${Math.min(ps.elapsedDays + 1, root.ATE_CONFIG.CALIBRATION_DAYS)} из ${root.ATE_CONFIG.CALIBRATION_DAYS})`;
        } else if (ps.phase === root.ATE_CONFIG.PHASES.MAIN_EXPERIMENT) {
          stageTitle.textContent = `Этап 2: Основной эксперимент (День ${Math.min(ps.elapsedDays + 1, root.ATE_CONFIG.MAIN_EXPERIMENT_DAYS)} из ${root.ATE_CONFIG.MAIN_EXPERIMENT_DAYS})`;
        } else {
          stageTitle.textContent = 'Эксперимент завершён (COMPLETED • 30 дней пройдено)';
        }
      }
      if (stageSub) {
        stageSub.textContent = ps.startedAt
          ? `Старт фазы: ${new Date(ps.startedAt).toLocaleString('ru-RU')} • Прошло: ${ps.elapsedDays} дн.`
          : 'Старт будет зафиксирован синхронно с первыми реальными котировками BTC и ETH';
      }
      if (btnStartMain) {
        btnStartMain.classList.toggle('hidden', ps.phase !== root.ATE_CONFIG.PHASES.CALIBRATION || ps.isWaitingForFirstQuotes);
      }

      if (guardBadge) {
        if (ps.phase === root.ATE_CONFIG.PHASES.COMPLETED) {
          guardBadge.textContent = 'ЗАВЕРШЁН: BUY закрыт';
          guardBadge.className = 'risk-guard-pill px-2.5 py-1 rounded-md text-[11px] font-mono bg-indigo-500/20 text-indigo-300 border border-indigo-500/40';
        } else if (m.isMaxDrawdownHit) {
          guardBadge.textContent = 'СТОП: Просадка ≥ 5%';
          guardBadge.className = 'risk-guard-pill px-2.5 py-1 rounded-md text-[11px] font-mono bg-rose-500/20 text-rose-300 border border-rose-500/40';
        } else if (m.isDailyLimitHit) {
          guardBadge.textContent = 'СТОП: Дневной лимит ≥ 1.5%';
          guardBadge.className = 'risk-guard-pill px-2.5 py-1 rounded-md text-[11px] font-mono bg-rose-500/20 text-rose-300 border border-rose-500/40';
        } else if (m.isOpenRiskLimitHit) {
          guardBadge.textContent = 'Лимит откр. риска 1%';
          guardBadge.className = 'risk-guard-pill px-2.5 py-1 rounded-md text-[11px] font-mono bg-amber-500/20 text-amber-300 border border-amber-500/40';
        } else {
          guardBadge.textContent = 'Риск-лимиты в норме';
          guardBadge.className = 'risk-guard-pill px-2.5 py-1 rounded-md text-[11px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30';
        }
      }

      const setTxt = (id, val, cls = null) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = val;
        if (cls) el.className = cls;
      };

      setTxt('dashEquity', `${m.equity.toFixed(2)} USDT`);
      setTxt('dashCash', m.cash.toFixed(2));
      setTxt(
        'dashTotalPnl',
        `${m.totalPnl >= 0 ? '+' : ''}${m.totalPnl.toFixed(2)} USDT`,
        `text-base sm:text-lg font-mono font-bold mt-1 truncate ${m.totalPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`
      );
      setTxt(
        'dashReturnPct',
        `${m.totalReturnPct >= 0 ? '+' : ''}${m.totalReturnPct.toFixed(2)}% к старту`,
        `text-[11px] font-mono mt-0.5 truncate ${m.totalReturnPct >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'}`
      );

      const openRiskEl = document.getElementById('dashOpenRisk');
      if (openRiskEl) {
        openRiskEl.innerHTML = `${m.openRiskPct.toFixed(2)}% <span class="text-xs text-slate-500">/ 1.0%</span>`;
      }
      setTxt(
        'dashDailyPnl',
        `${m.dailyReturnPct >= 0 ? '+' : ''}${m.dailyReturnPct.toFixed(2)}%`,
        m.dailyReturnPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
      );
      setTxt('dashMaxDD', `${(m.maxDrawdownRecorded * 100).toFixed(2)}%`);
      setTxt('dashPeakEquity', m.peakEquity.toFixed(2));

      const openPositions = this.positions.filter(p => p.status === 'OPEN');
      setTxt('openPosCountBadge', String(openPositions.length));
      const posList = document.getElementById('dashOpenPositionsList');
      if (posList) {
        if (openPositions.length === 0) {
          posList.innerHTML = `<div class="text-xs text-slate-400 py-2 text-center bg-slate-900/60 rounded-lg border border-slate-800/80">Нет открытых виртуальных позиций</div>`;
        } else {
          posList.innerHTML = openPositions.map(p => {
            const liveP = this.marketData[p.symbol]?.livePrice || p.entryPrice;
            const estExit = liveP * (1 - root.ATE_CONFIG.SLIPPAGE_RATE);
            const netVal = p.quantity * estExit * (1 - root.ATE_CONFIG.FEE_RATE);
            const uPnl = netVal - (p.notionalCost + p.entryFee);
            const uPct = (uPnl / (p.notionalCost + p.entryFee)) * 100;
            return `
              <div class="p-3 rounded-lg bg-slate-900/90 border border-slate-800 space-y-1.5 text-xs font-mono">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <span class="font-bold text-white">${this._escapeHtml(p.symbol)}</span>
                    <span class="px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/15 text-emerald-300">LONG</span>
                    <span class="px-1.5 py-0.5 rounded text-[10px] bg-slate-800 text-slate-300">${this._escapeHtml(p.phase || 'CALIBRATION')}</span>
                  </div>
                  <span class="font-bold ${uPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}">
                    ${uPnl >= 0 ? '+' : ''}${uPnl.toFixed(2)} USDT (${uPct >= 0 ? '+' : ''}${uPct.toFixed(2)}%)
                  </span>
                </div>
                <div class="grid grid-cols-2 sm:grid-cols-4 gap-1 text-[11px] text-slate-400">
                  <div>Вход: <b class="text-slate-200">$${p.entryPrice.toFixed(2)}</b></div>
                  <div>Тек.: <b class="text-white">$${liveP.toFixed(2)}</b></div>
                  <div>SL: <b class="text-rose-400">$${p.stopLoss.toFixed(2)}</b></div>
                  <div>TP: <b class="text-emerald-400">$${p.takeProfit.toFixed(2)}</b></div>
                </div>
                <div class="text-[10px] text-slate-500">Объём: ${p.quantity.toFixed(6)} • Риск: $${(p.plannedRiskUSDT || 0).toFixed(2)} • Открыта: ${new Date(p.entryTime).toLocaleString('ru-RU')}</div>
              </div>
            `;
          }).join('');
        }
      }

      const lastCard = document.getElementById('dashLastAnalysisCard');
      if (lastCard) {
        const lastSig = this.journal.find(j => ['TRADE_OPEN', 'SIGNAL_HOLD', 'SIGNAL_REJECTED', 'TRADE_CLOSE_SIGNAL'].includes(j.type));
        if (!lastSig) {
          lastCard.innerHTML = `<div class="text-slate-400">Аналитические циклы Argon ещё не выполнялись. Перейдите во вкладку «Аналитика» для запуска первого цикла.</div>`;
        } else {
          lastCard.innerHTML = `
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono font-bold text-cyan-300">${this._escapeHtml(lastSig.symbol)} • ${this._escapeHtml(lastSig.decision)} (${this._escapeHtml(lastSig.phase || 'CALIBRATION')})</span>
              <span class="font-mono text-[10px] text-slate-400">${new Date(lastSig.timestamp).toLocaleString('ru-RU')}</span>
            </div>
            <p class="mt-1 text-slate-300">${this._escapeHtml(lastSig.reason || '')}</p>
          `;
        }
      }

      const benchGrid = document.getElementById('dashBenchmarksGrid');
      if (benchGrid) {
        const b = this.computeBenchmarksCurrent();
        if (!b) {
          benchGrid.innerHTML = `<div class="col-span-2 sm:col-span-4 text-slate-400">Ожидание стартовых котировок Binance для фиксации бенчмарков...</div>`;
        } else {
          const cards = [
            { title: 'ATE (Argon)', val: m.equity, ret: m.totalReturnPct, accent: 'text-cyan-300' },
            { title: 'BTC B&H', val: b.btcVal, ret: b.btcRetPct, accent: 'text-amber-300' },
            { title: 'ETH B&H', val: b.ethVal, ret: b.ethRetPct, accent: 'text-purple-300' },
            { title: '50/50 B&H', val: b.mixVal, ret: b.mixRetPct, accent: 'text-emerald-300' }
          ];
          benchGrid.innerHTML = cards.map(c => `
            <div class="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800">
              <div class="text-[10px] text-slate-400">${c.title}</div>
              <div class="font-bold ${c.accent} mt-0.5">$${c.val.toFixed(2)}</div>
              <div class="text-[11px] ${c.ret >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${c.ret >= 0 ? '+' : ''}${c.ret.toFixed(2)}%</div>
            </div>
          `).join('');
        }
      }
    }

    renderMarket() {
      const sym = this.selectedSymbol;
      const tf = this.selectedInterval;
      const mkt = this.marketData[sym];
      const snap = mkt?.snapshots?.[tf];
      const rawKlines = mkt?.klines?.[tf] || [];
      const closedCandles = root.IndicatorEngine.extractClosedCandles(rawKlines, this._getNowMs());

      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setTxt('mktPairTitle', sym.replace('USDT', '/USDT'));
      setTxt('mktTableSymbol', sym);
      setTxt('mktCurrentPrice', mkt?.livePrice ? `$${mkt.livePrice.toFixed(2)}` : '--');
      setTxt('mktClosedPrice', snap ? `Close (закр.): $${snap.close.toFixed(2)}` : 'Close (закр.): --');
      setTxt('mktLastClosedTime', snap ? `Последняя закрытая свеча (${tf}): ${new Date(snap.lastCloseTime).toLocaleString('ru-RU')}` : 'Нет закрытых свечей');

      const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '--');
      setTxt('lblEma20', snap ? fmt(snap.ema.ema20) : '--');
      setTxt('lblEma50', snap ? fmt(snap.ema.ema50) : '--');
      setTxt('lblEma200', snap ? fmt(snap.ema.ema200) : '--');
      setTxt('lblRsi14', snap ? fmt(snap.rsi14, 1) : '--');
      setTxt('lblMacdLine', snap ? fmt(snap.macd.line, 3) : '--');
      setTxt('lblMacdSignal', snap ? fmt(snap.macd.signal, 3) : '--');
      setTxt('lblMacdHist', snap ? fmt(snap.macd.histogram, 3) : '--');

      const openPos = this.positions.find(p => p.status === 'OPEN' && p.symbol === sym) || null;
      root.ChartRenderer.renderPriceChart(document.getElementById('priceChartCanvas'), closedCandles, snap, openPos);
      root.ChartRenderer.renderOscChart(document.getElementById('oscChartCanvas'), closedCandles, snap);

      const tbody = document.getElementById('mktMultiTfTableBody');
      if (tbody) {
        tbody.innerHTML = root.ATE_CONFIG.ANALYSIS_TIMEFRAMES.map(t => {
          const s = mkt?.snapshots?.[t];
          if (!s) {
            return `<tr><td class="py-2 pr-2 font-bold text-cyan-300">${t}</td><td colspan="6" class="py-2 text-slate-500">Нет данных</td></tr>`;
          }
          return `
            <tr>
              <td class="py-2 pr-2 font-bold text-cyan-300">${t}</td>
              <td class="py-2 px-2 text-white">$${fmt(s.close)}</td>
              <td class="py-2 px-2 ${s.rsi14 > 70 ? 'text-rose-400' : s.rsi14 < 30 ? 'text-emerald-400' : 'text-indigo-300'}">${fmt(s.rsi14, 1)}</td>
              <td class="py-2 px-2 text-slate-300">${fmt(s.macd.line, 2)} / ${fmt(s.macd.signal, 2)} / <span class="${s.macd.histogram >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${fmt(s.macd.histogram, 2)}</span></td>
              <td class="py-2 px-2 text-slate-300">${fmt(s.ema.ema20, 0)} / ${fmt(s.ema.ema50, 0)} / ${fmt(s.ema.ema200, 0)}</td>
              <td class="py-2 px-2 text-slate-300">${fmt(s.volume, 1)} (<span class="${s.rvol >= 1.5 ? 'text-amber-300' : 'text-slate-400'}">${fmt(s.rvol, 2)}x</span>)</td>
              <td class="py-2 pl-2"><span class="text-emerald-400">${fmt(s.levels.support, 0)}</span> / <span class="text-rose-400">${fmt(s.levels.resistance, 0)}</span></td>
            </tr>
          `;
        }).join('');
      }
    }

    renderAnalytics() {
      const list = document.getElementById('analyticsSignalsList');
      const count = document.getElementById('analyticsSignalsCount');
      const signals = this.journal.filter(j =>
        ['TRADE_OPEN', 'SIGNAL_HOLD', 'SIGNAL_REJECTED', 'TRADE_CLOSE_SIGNAL'].includes(j.type)
      );
      if (count) count.textContent = `${signals.length} записей`;
      if (!list) return;
      if (signals.length === 0) {
        list.innerHTML = `<div class="text-xs text-slate-400 text-center py-3">История сигналов Argon пока пуста.</div>`;
        return;
      }
      list.innerHTML = signals.slice(0, 25).map(s => {
        const badgeCls = s.type === 'TRADE_OPEN'
          ? 'bg-emerald-500/20 text-emerald-300'
          : s.type === 'SIGNAL_REJECTED'
            ? 'bg-rose-500/20 text-rose-300'
            : 'bg-cyan-500/20 text-cyan-300';
        return `
          <div class="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 text-xs space-y-1">
            <div class="flex flex-wrap items-center justify-between gap-1">
              <div class="flex items-center gap-1.5 font-mono">
                <span class="font-bold text-white">${this._escapeHtml(s.symbol)}</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] ${badgeCls}">${this._escapeHtml(s.decision)} • ${this._escapeHtml(s.type)}</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] bg-slate-800 text-slate-400">${this._escapeHtml(s.phase || 'CALIBRATION')}</span>
              </div>
              <span class="text-[10px] font-mono text-slate-400">${new Date(s.timestamp).toLocaleString('ru-RU')}</span>
            </div>
            <div class="text-slate-300">${this._escapeHtml(s.reason || '')}</div>
          </div>
        `;
      }).join('');
    }

    renderHistory() {
      const tbody = document.getElementById('tradesHistoryTableBody');
      if (tbody) {
        if (this.positions.length === 0) {
          tbody.innerHTML = `<tr><td colspan="7" class="py-4 text-center text-slate-400">Виртуальные сделки ещё не совершались.</td></tr>`;
        } else {
          tbody.innerHTML = this.positions.map(p => {
            const isClosed = p.status === 'CLOSED';
            const pnl = isClosed ? p.realizedPnl : null;
            const fee = isClosed ? p.totalFees : p.entryFee;
            return `
              <tr>
                <td class="py-2 pr-2 font-bold text-white">${this._escapeHtml(p.symbol)}<br/><span class="text-[10px] ${isClosed ? 'text-slate-400' : 'text-emerald-400'}">${p.status} • ${this._escapeHtml(p.phase || 'CALIBRATION')}</span></td>
                <td class="py-2 px-2 text-[11px] text-slate-300">${new Date(p.entryTime).toLocaleString('ru-RU')}<br/>${isClosed ? new Date(p.exitTime).toLocaleString('ru-RU') : '—'}</td>
                <td class="py-2 px-2 text-slate-200">$${p.entryPrice.toFixed(2)}<br/>${isClosed ? `$${p.exitPrice.toFixed(2)}` : '—'}</td>
                <td class="py-2 px-2 text-slate-300">${p.quantity.toFixed(6)}</td>
                <td class="py-2 px-2 font-bold ${pnl === null ? 'text-slate-400' : pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${pnl === null ? 'Открыта' : `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`}</td>
                <td class="py-2 px-2 text-slate-400">$${(fee || 0).toFixed(4)}</td>
                <td class="py-2 pl-2 text-[11px] text-slate-300 max-w-[200px]">
                  <div>Вх: ${this._escapeHtml((p.openReason || '').slice(0, 70))}</div>
                  ${isClosed ? `<div class="text-slate-400">Вых: ${this._escapeHtml((p.closeReason || '').slice(0, 70))}</div>` : ''}
                </td>
              </tr>
            `;
          }).join('');
        }
      }

      const jCount = document.getElementById('journalCountBadge');
      const jList = document.getElementById('experimentJournalList');
      if (jCount) jCount.textContent = `${this.journal.length} записей`;
      if (jList) {
        if (this.journal.length === 0) {
          jList.innerHTML = `<div class="text-xs text-slate-400 text-center py-3">Журнал эксперимента пока пуст.</div>`;
        } else {
          jList.innerHTML = this.journal.map(j => `
            <div class="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 text-xs space-y-1">
              <div class="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px]">
                <span class="text-cyan-300 font-bold">${this._escapeHtml(j.type)} • ${this._escapeHtml(j.symbol)} (${this._escapeHtml(j.decision)}) [${this._escapeHtml(j.phase || 'CALIBRATION')}]</span>
                <span class="text-slate-400">${new Date(j.timestamp).toLocaleString('ru-RU')}</span>
              </div>
              <div class="text-slate-300">${this._escapeHtml(j.reason || '')}</div>
              ${j.indicatorSnapshot && j.indicatorSnapshot['30m'] ? `<div class="text-[10px] font-mono text-slate-500">Снимок 30m: Close $${j.indicatorSnapshot['30m'].close?.toFixed(2)} | RSI ${j.indicatorSnapshot['30m'].rsi14?.toFixed(1)} | RVOL ${j.indicatorSnapshot['30m'].rvol?.toFixed(2)}x</div>` : ''}
            </div>
          `).join('');
        }
      }
    }

    /**
     * Строгое разделение статистики по фазам (CALIBRATION отдельно от MAIN_EXPERIMENT).
     */
    getPhaseScopedStatistics(phaseFilter = 'ACTIVE') {
      const CFG = root.ATE_CONFIG;
      const targetPhase = phaseFilter === 'ACTIVE'
        ? (this.accountState.phase === CFG.PHASES.CALIBRATION ? CFG.PHASES.CALIBRATION : CFG.PHASES.MAIN_EXPERIMENT)
        : phaseFilter;

      const phasePositions = this.positions.filter(p => (p.phase || CFG.PHASES.CALIBRATION) === targetPhase);
      const closed = phasePositions.filter(p => p.status === 'CLOSED');
      const wins = closed.filter(p => (p.realizedPnl || 0) > 0);
      const losses = closed.filter(p => (p.realizedPnl || 0) <= 0);
      const grossProfit = wins.reduce((s, p) => s + p.realizedPnl, 0);
      const grossLoss = Math.abs(losses.reduce((s, p) => s + p.realizedPnl, 0));
      const winRate = closed.length > 0 ? (wins.length / closed.length) * 100 : 0;
      const pf = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : 0);
      const avgWin = wins.length > 0 ? grossProfit / wins.length : 0;
      const avgLoss = losses.length > 0 ? grossLoss / losses.length : 0;
      const totalFees = phasePositions.reduce((s, p) => s + (p.status === 'CLOSED' ? (p.totalFees || 0) : (p.entryFee || 0)), 0);
      const phaseEquityHistory = this.equityHistory.filter(pt => (pt.phase || CFG.PHASES.CALIBRATION) === targetPhase);

      return {
        targetPhase,
        phasePositions,
        closed,
        wins,
        losses,
        winRate,
        pf,
        avgWin,
        avgLoss,
        totalFees,
        phaseEquityHistory
      };
    }

    renderStats() {
      const CFG = root.ATE_CONFIG;
      const m = this.getPortfolioMetrics();
      const sc = this.getPhaseScopedStatistics(this.statsPhaseFilter);
      const isViewingArchivedCalib = sc.targetPhase === CFG.PHASES.CALIBRATION && this.accountState.phase !== CFG.PHASES.CALIBRATION;

      const displayReturnPct = isViewingArchivedCalib && this.accountState.calibrationArchive
        ? this.accountState.calibrationArchive.totalReturnPct
        : m.totalReturnPct;
      const displayPnl = isViewingArchivedCalib && this.accountState.calibrationArchive
        ? (this.accountState.calibrationArchive.finalEquity - CFG.INITIAL_CAPITAL)
        : m.totalPnl;
      const displayMaxDD = isViewingArchivedCalib && this.accountState.calibrationArchive
        ? this.accountState.calibrationArchive.maxDrawdownPct
        : m.maxDrawdownRecorded * 100;

      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setTxt('statTotalReturn', `${displayReturnPct >= 0 ? '+' : ''}${displayReturnPct.toFixed(2)}% (${displayPnl >= 0 ? '+' : ''}${displayPnl.toFixed(2)} $)`);
      setTxt('statTradeCount', String(sc.closed.length));
      setTxt('statWinRate', `${sc.winRate.toFixed(1)}%`);
      setTxt('statProfitFactor', Number.isFinite(sc.pf) ? sc.pf.toFixed(2) : '∞');
      setTxt('statWinsLosses', `${sc.wins.length}W / ${sc.losses.length}L`);
      setTxt('statAvgWin', `+${sc.avgWin.toFixed(2)}`);
      setTxt('statAvgLoss', `-${sc.avgLoss.toFixed(2)}`);
      setTxt('statMaxDD', `${displayMaxDD.toFixed(2)}%`);
      setTxt('statTotalFees', `${sc.totalFees.toFixed(2)} $`);

      root.ChartRenderer.renderEquityChart(document.getElementById('equityChartCanvas'), sc.phaseEquityHistory);

      const b = isViewingArchivedCalib && this.accountState.calibrationArchive
        ? this.accountState.calibrationArchive.benchmarks
        : this.computeBenchmarksCurrent();
      const bStart = document.getElementById('benchmarkStartInfo');
      const bBody = document.getElementById('benchmarkTableBody');
      if (bStart) {
        bStart.textContent = b ? `Фаза: ${sc.targetPhase} • Старт: ${new Date(b.startTime).toLocaleDateString('ru-RU')}` : `Фаза: ${sc.targetPhase} • Ожидание котировок`;
      }
      if (bBody) {
        if (!b) {
          bBody.innerHTML = `<tr><td colspan="5" class="py-3 text-slate-400 text-center">Ожидание котировок Binance...</td></tr>`;
        } else {
          const ateVal = isViewingArchivedCalib && this.accountState.calibrationArchive
            ? this.accountState.calibrationArchive.finalEquity
            : m.equity;
          const rows = [
            { name: `ATE (${sc.targetPhase})`, comp: 'Активная стратегия', val: ateVal, ret: displayReturnPct, alpha: 0 },
            { name: 'BTC Buy & Hold', comp: `${b.btcQty.toFixed(6)} BTC`, val: b.btcVal, ret: b.btcRetPct, alpha: displayReturnPct - b.btcRetPct },
            { name: 'ETH Buy & Hold', comp: `${b.ethQty.toFixed(5)} ETH`, val: b.ethVal, ret: b.ethRetPct, alpha: displayReturnPct - b.ethRetPct },
            { name: 'Портфель 50/50', comp: `${b.mixBtcQty.toFixed(6)} BTC + ${b.mixEthQty.toFixed(5)} ETH`, val: b.mixVal, ret: b.mixRetPct, alpha: displayReturnPct - b.mixRetPct }
          ];
          bBody.innerHTML = rows.map(r => `
            <tr>
              <td class="py-2 pr-2 font-bold text-white">${r.name}</td>
              <td class="py-2 px-2 text-slate-400">${r.comp}</td>
              <td class="py-2 px-2 text-slate-200">$${r.val.toFixed(2)}</td>
              <td class="py-2 px-2 ${r.ret >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${r.ret >= 0 ? '+' : ''}${r.ret.toFixed(2)}%</td>
              <td class="py-2 pl-2 ${r.alpha >= 0 ? 'text-cyan-300' : 'text-amber-400'}">${r.name.startsWith('ATE') ? 'База' : `${r.alpha >= 0 ? '+' : ''}${r.alpha.toFixed(2)}%`}</td>
            </tr>
          `).join('');
        }
      }

      const renderSymStats = (sym, elId) => {
        const el = document.getElementById(elId);
        if (!el) return;
        const list = sc.closed.filter(p => p.symbol === sym);
        const w = list.filter(p => p.realizedPnl > 0).length;
        const pnl = list.reduce((s, p) => s + (p.realizedPnl || 0), 0);
        const fees = list.reduce((s, p) => s + (p.totalFees || 0), 0);
        const wr = list.length > 0 ? (w / list.length) * 100 : 0;
        el.innerHTML = `
          <div>Закрытых сделок (${sc.targetPhase}): <b class="text-white">${list.length}</b> (Win Rate: <b>${wr.toFixed(1)}%</b>)</div>
          <div>Чистый PnL: <b class="${pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT</b></div>
          <div>Уплачено комиссий: <b class="text-slate-200">$${fees.toFixed(4)}</b></div>
        `;
      };
      renderSymStats('BTCUSDT', 'statsCardBTC');
      renderSymStats('ETHUSDT', 'statsCardETH');
    }

    // -------------------------------------------------------------------------
    // ALERTS & TOASTS
    // -------------------------------------------------------------------------
    showGlobalAlert(msg) {
      if (typeof document === 'undefined') return;
      const banner = document.getElementById('globalAlertBanner');
      const txt = document.getElementById('globalAlertMessage');
      if (txt) txt.textContent = msg;
      if (banner) banner.classList.remove('hidden');
    }

    showToast(msg, level = 'ok') {
      if (typeof document === 'undefined') return;
      let el = document.getElementById('ateToast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'ateToast';
        document.body.appendChild(el);
      }
      const colors = {
        ok: 'bg-emerald-950/95 border-emerald-500/60 text-emerald-200',
        warn: 'bg-amber-950/95 border-amber-500/60 text-amber-200',
        err: 'bg-rose-950/95 border-rose-500/60 text-rose-200'
      };
      el.className = `fixed bottom-20 left-1/2 -translate-x-1/2 z-50 max-w-md w-[92vw] px-3.5 py-2.5 rounded-xl border text-xs shadow-xl transition ${colors[level] || colors.ok}`;
      el.textContent = msg;
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => {
        if (el) el.classList.add('hidden');
      }, 3600);
    }

    _escapeHtml(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ArgonTraderApp };
  } else {
    root.ArgonTraderApp = ArgonTraderApp;
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.addEventListener('DOMContentLoaded', () => {
      window.app = new ArgonTraderApp();
      window.app.init();
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
