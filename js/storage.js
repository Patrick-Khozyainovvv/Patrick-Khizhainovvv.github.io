/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0-final2
 * Модуль локального хранения состояния в IndexedDB.
 *
 * Доработка v1.0-final2:
 * - Усиленная строгая валидация JSON-бэкапов в StorageEngine.validateBackupPayload()
 *   с проверкой типов, допустимых значений и взаимной согласованности всех сущностей
 *   ДО начала любой транзакции записи (нулевое изменение существующей БД при ошибке).
 */
(function (root) {
  'use strict';

  const getConfig = () => {
    if (typeof module !== 'undefined' && module.exports) {
      return require('./config.js').ATE_CONFIG;
    }
    return root.ATE_CONFIG;
  };

  class StorageEngine {
    constructor(indexedDBImpl = null) {
      this.db = null;
      this.idb = indexedDBImpl || (typeof indexedDB !== 'undefined' ? indexedDB : null);
    }

    async init() {
      const CFG = getConfig();
      if (!this.idb) {
        throw new Error('IndexedDB недоступен в текущем браузере.');
      }
      return new Promise((resolve, reject) => {
        const req = this.idb.open(CFG.DB_NAME, CFG.DB_VERSION);

        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          const oldVersion = e.oldVersion || 0;

          if (!db.objectStoreNames.contains('meta')) {
            db.createObjectStore('meta', { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains('positions')) {
            const posStore = db.createObjectStore('positions', { keyPath: 'id' });
            posStore.createIndex('status', 'status', { unique: false });
            posStore.createIndex('symbol', 'symbol', { unique: false });
          }
          if (!db.objectStoreNames.contains('journal')) {
            const jStore = db.createObjectStore('journal', { keyPath: 'id' });
            jStore.createIndex('timestamp', 'timestamp', { unique: false });
            jStore.createIndex('fingerprint', 'fingerprint', { unique: false });
          } else if (oldVersion < 2) {
            const jStore = e.target.transaction.objectStore('journal');
            if (!jStore.indexNames.contains('fingerprint')) {
              jStore.createIndex('fingerprint', 'fingerprint', { unique: false });
            }
          }
          if (!db.objectStoreNames.contains('equity_history')) {
            db.createObjectStore('equity_history', { keyPath: 'timestamp' });
          }
        };

        req.onsuccess = (e) => {
          this.db = e.target.result;
          this.db.onversionchange = () => {
            this.db.close();
          };
          resolve();
        };
        req.onerror = (e) => reject(e.target.error || new Error('Ошибка открытия IndexedDB'));
        req.onblocked = () => reject(new Error('Доступ к IndexedDB заблокирован другой вкладкой.'));
      });
    }

    _ensureDb() {
      if (!this.db) {
        throw new Error('Хранилище IndexedDB не инициализировано.');
      }
    }

    async getMeta(key) {
      this._ensureDb();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('meta', 'readonly');
        const req = tx.objectStore('meta').get(key);
        req.onsuccess = () => resolve(req.result ? req.result.value : null);
        req.onerror = () => reject(req.error);
      });
    }

    async setMeta(key, value) {
      this._ensureDb();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('meta', 'readwrite');
        tx.objectStore('meta').put({ key, value });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Транзакция записи meta прервана'));
      });
    }

    async getAllPositions() {
      this._ensureDb();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('positions', 'readonly');
        const req = tx.objectStore('positions').getAll();
        req.onsuccess = () => {
          const list = req.result || [];
          list.sort((a, b) => b.entryTime - a.entryTime);
          resolve(list);
        };
        req.onerror = () => reject(req.error);
      });
    }

    async savePosition(pos) {
      this._ensureDb();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('positions', 'readwrite');
        const store = tx.objectStore('positions');
        const getReq = store.get(pos.id);
        getReq.onsuccess = () => {
          const existing = getReq.result;
          if (existing && existing.status === 'CLOSED') {
            tx.abort();
            reject(new Error(`Запрещено изменять уже закрытую позицию ${pos.id}.`));
            return;
          }
          const toSave = existing
            ? {
                ...pos,
                initialParams: existing.initialParams || pos.initialParams,
                phase: existing.phase || pos.phase,
                entryPrice: existing.entryPrice,
                entryTime: existing.entryTime,
                quantity: existing.quantity,
                notionalCost: existing.notionalCost,
                entryFee: existing.entryFee,
                stopLoss: existing.stopLoss,
                takeProfit: existing.takeProfit
              }
            : pos;
          store.put(toSave);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Транзакция записи позиции прервана'));
      });
    }

    async appendJournalEntry(entry) {
      this._ensureDb();
      if (!entry || !entry.id) {
        throw new Error('Запись журнала должна иметь уникальный id.');
      }
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('journal', 'readwrite');
        const store = tx.objectStore('journal');
        const checkReq = store.get(entry.id);
        checkReq.onsuccess = () => {
          if (checkReq.result) {
            tx.abort();
            reject(new Error('Запрещено изменять или дублировать существующие записи Журнала эксперимента!'));
            return;
          }
          const immutableEntry = Object.freeze({ ...entry });
          store.add(immutableEntry);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async getAllJournalEntries() {
      this._ensureDb();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('journal', 'readonly');
        const req = tx.objectStore('journal').getAll();
        req.onsuccess = () => {
          const list = req.result || [];
          list.sort((a, b) => b.timestamp - a.timestamp);
          resolve(list);
        };
        req.onerror = () => reject(req.error);
      });
    }

    async recordEquityPoint(point) {
      this._ensureDb();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('equity_history', 'readwrite');
        tx.objectStore('equity_history').put(point);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async getEquityHistory() {
      this._ensureDb();
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction('equity_history', 'readonly');
        const req = tx.objectStore('equity_history').getAll();
        req.onsuccess = () => {
          const list = req.result || [];
          list.sort((a, b) => a.timestamp - b.timestamp);
          resolve(list);
        };
        req.onerror = () => reject(req.error);
      });
    }

    async commitTradeAtomically({ accountState, position, journalEntry, equityPoint }) {
      this._ensureDb();
      const stores = ['meta', 'positions', 'journal', 'equity_history'];
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(stores, 'readwrite');
        const metaStore = tx.objectStore('meta');
        const posStore = tx.objectStore('positions');
        const jStore = tx.objectStore('journal');
        const eqStore = tx.objectStore('equity_history');

        if (journalEntry) {
          const checkJ = jStore.get(journalEntry.id);
          checkJ.onsuccess = () => {
            if (checkJ.result) {
              tx.abort();
              reject(new Error('Дублирование записи журнала запрещено.'));
              return;
            }
            jStore.add(Object.freeze({ ...journalEntry }));
          };
        }

        if (position) {
          const checkP = posStore.get(position.id);
          checkP.onsuccess = () => {
            const existing = checkP.result;
            if (existing && existing.status === 'CLOSED') {
              tx.abort();
              reject(new Error(`Позиция ${position.id} уже закрыта.`));
              return;
            }
            posStore.put(position);
          };
        }

        if (accountState) {
          metaStore.put({ key: 'accountState', value: accountState });
        }

        if (equityPoint) {
          eqStore.put(equityPoint);
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Ошибка атомарной записи в IndexedDB'));
        tx.onabort = () => reject(tx.error || new Error('Атомарная транзакция отменена'));
      });
    }

    /**
     * Полная строгая проверка структуры, типов, диапазонов и взаимной согласованности JSON-бэкапа.
     * Вызывается ДО начала любой транзакции модификации IndexedDB.
     */
    static validateBackupPayload(payload) {
      const CFG = getConfig();
      const VALID_PHASES = Object.values(CFG.PHASES);
      const VALID_SYMBOLS = CFG.SYMBOLS;
      const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

      const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
      const isPosNum = (v) => isFiniteNum(v) && v > 0;
      const isNonNegNum = (v) => isFiniteNum(v) && v >= 0;
      const isOptionalTs = (v) => v === null || v === undefined || isNonNegNum(v);

      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Файл бэкапа не является JSON-объектом.');
      }
      if (payload.format !== 'ATE_BACKUP_V1') {
        throw new Error('Неподдерживаемый формат файла резервной копии (требуется ATE_BACKUP_V1).');
      }

      // 1. Валидация accountState
      const st = payload.accountState;
      if (!st || typeof st !== 'object' || Array.isArray(st)) {
        throw new Error('Отсутствует или повреждён объект accountState.');
      }
      if (!isNonNegNum(st.cash)) {
        throw new Error('Некорректное значение accountState.cash (должно быть числом ≥ 0).');
      }
      if (st.peakEquity !== undefined && !isNonNegNum(st.peakEquity)) {
        throw new Error('Некорректное значение accountState.peakEquity.');
      }
      if (st.maxDrawdownRecorded !== undefined && (!isFiniteNum(st.maxDrawdownRecorded) || st.maxDrawdownRecorded < 0 || st.maxDrawdownRecorded > 1)) {
        throw new Error('Некорректное значение accountState.maxDrawdownRecorded (должно быть в [0, 1]).');
      }
      if (st.phase !== undefined && !VALID_PHASES.includes(st.phase)) {
        throw new Error(`Недопустимая фаза эксперимента accountState.phase: "${st.phase}".`);
      }
      if (st.dailyBaseEquity !== undefined && st.dailyBaseEquity !== null && !isPosNum(st.dailyBaseEquity)) {
        throw new Error('Некорректное значение accountState.dailyBaseEquity (должно быть > 0).');
      }
      if (st.dailyBaseDate !== undefined && st.dailyBaseDate !== null && (typeof st.dailyBaseDate !== 'string' || !ISO_DATE_RE.test(st.dailyBaseDate))) {
        throw new Error('Некорректный формат accountState.dailyBaseDate (требуется YYYY-MM-DD).');
      }
      if (st.dailyLimitLockedDate !== undefined && st.dailyLimitLockedDate !== null && (typeof st.dailyLimitLockedDate !== 'string' || !ISO_DATE_RE.test(st.dailyLimitLockedDate))) {
        throw new Error('Некорректный формат accountState.dailyLimitLockedDate (требуется YYYY-MM-DD).');
      }
      if (!isOptionalTs(st.phaseStartedAt) || !isOptionalTs(st.experimentStartTime) || !isOptionalTs(st.completedAt) || !isOptionalTs(st.maxObservedTimeMs)) {
        throw new Error('Некорректные временные метки в accountState.');
      }
      if (st.processedSignalIds !== undefined && (!Array.isArray(st.processedSignalIds) || !st.processedSignalIds.every(x => typeof x === 'string'))) {
        throw new Error('Поле accountState.processedSignalIds должно быть массивом строк.');
      }
      if (st.analyzedCycles !== undefined && (!Array.isArray(st.analyzedCycles) || !st.analyzedCycles.every(x => typeof x === 'string'))) {
        throw new Error('Поле accountState.analyzedCycles должно быть массивом строк.');
      }
      if (st.benchmarks !== undefined && st.benchmarks !== null) {
        const b = st.benchmarks;
        if (typeof b !== 'object' || Array.isArray(b)) {
          throw new Error('Некорректный объект accountState.benchmarks.');
        }
        if (!isPosNum(b.startTime) || !isPosNum(b.btcPrice0) || !isPosNum(b.ethPrice0) ||
            !isPosNum(b.btcQty) || !isPosNum(b.ethQty) || !isPosNum(b.mixBtcQty) || !isPosNum(b.mixEthQty)) {
          throw new Error('Повреждены числовые параметры accountState.benchmarks.');
        }
        if (b.phase !== undefined && !VALID_PHASES.includes(b.phase)) {
          throw new Error(`Недопустимая фаза в benchmarks.phase: "${b.phase}".`);
        }
      }

      if (payload.apiBaseUrl !== undefined && payload.apiBaseUrl !== null && typeof payload.apiBaseUrl !== 'string') {
        throw new Error('Некорректное значение apiBaseUrl.');
      }

      // 2. Валидация массивов
      if (!Array.isArray(payload.positions) || !Array.isArray(payload.journal) || !Array.isArray(payload.equityHistory)) {
        throw new Error('Повреждена структура массивов positions / journal / equityHistory.');
      }

      // 3. Строгая валидация positions (типы, диапазоны, логика цен, уникальность ID и открытых тикеров)
      const seenPosIds = new Set();
      const openSymbols = new Set();
      for (const p of payload.positions) {
        if (!p || typeof p !== 'object' || Array.isArray(p)) {
          throw new Error('Обнаружена повреждённая запись позиции (не объект).');
        }
        if (typeof p.id !== 'string' || !p.id.trim() || seenPosIds.has(p.id)) {
          throw new Error(`Некорректный или дублирующийся id позиции: "${p.id}".`);
        }
        seenPosIds.add(p.id);

        if (typeof p.symbol !== 'string' || !VALID_SYMBOLS.includes(p.symbol)) {
          throw new Error(`Недопустимый тикер позиции "${p.symbol}" (разрешены только ${VALID_SYMBOLS.join(', ')}).`);
        }
        if (p.status !== 'OPEN' && p.status !== 'CLOSED') {
          throw new Error(`Недопустимый статус позиции "${p.status}".`);
        }
        if (p.side !== undefined && p.side !== 'LONG') {
          throw new Error(`Недопустимое направление позиции "${p.side}" (разрешён только LONG).`);
        }
        if (p.phase !== undefined && !VALID_PHASES.includes(p.phase)) {
          throw new Error(`Недопустимая фаза позиции "${p.phase}".`);
        }
        if (!isPosNum(p.entryTime) || !isPosNum(p.entryPrice) || !isPosNum(p.stopLoss) ||
            !isPosNum(p.takeProfit) || !isPosNum(p.quantity) || !isPosNum(p.notionalCost) || !isNonNegNum(p.entryFee)) {
          throw new Error(`Некорректные числовые параметры входа позиции "${p.id}".`);
        }
        if (!(p.stopLoss < p.entryPrice && p.entryPrice < p.takeProfit)) {
          throw new Error(`Нарушена логика цен позиции "${p.id}": требуется stopLoss < entryPrice < takeProfit.`);
        }

        if (p.status === 'OPEN') {
          if (openSymbols.has(p.symbol)) {
            throw new Error(`Обнаружено дублирование открытых позиций по активу "${p.symbol}".`);
          }
          openSymbols.add(p.symbol);
        } else {
          // CLOSED
          if (!isPosNum(p.exitPrice) || !isPosNum(p.exitTime) || p.exitTime < p.entryTime) {
            throw new Error(`Некорректные exitPrice / exitTime в закрытой позиции "${p.id}".`);
          }
          if (!isFiniteNum(p.realizedPnl)) {
            throw new Error(`Некорректное значение realizedPnl в закрытой позиции "${p.id}".`);
          }
          if (p.exitFee !== undefined && !isNonNegNum(p.exitFee)) {
            throw new Error(`Некорректное значение exitFee в закрытой позиции "${p.id}".`);
          }
          if (p.totalFees !== undefined && !isNonNegNum(p.totalFees)) {
            throw new Error(`Некорректное значение totalFees в закрытой позиции "${p.id}".`);
          }
        }
      }

      // 4. Строгая валидация journal
      const seenJournalIds = new Set();
      for (const j of payload.journal) {
        if (!j || typeof j !== 'object' || Array.isArray(j)) {
          throw new Error('Обнаружена повреждённая запись журнала.');
        }
        if (typeof j.id !== 'string' || !j.id.trim() || seenJournalIds.has(j.id)) {
          throw new Error(`Некорректный или дублирующийся id записи журнала: "${j.id}".`);
        }
        seenJournalIds.add(j.id);
        if (!isPosNum(j.timestamp)) {
          throw new Error(`Некорректный timestamp в записи журнала "${j.id}".`);
        }
        if (typeof j.type !== 'string' || !j.type.trim()) {
          throw new Error(`Отсутствует тип записи журнала "${j.id}".`);
        }
        if (typeof j.symbol !== 'string' || !j.symbol.trim()) {
          throw new Error(`Отсутствует symbol в записи журнала "${j.id}".`);
        }
        if (typeof j.decision !== 'string' || !j.decision.trim()) {
          throw new Error(`Отсутствует decision в записи журнала "${j.id}".`);
        }
        if (j.phase !== undefined && !VALID_PHASES.includes(j.phase)) {
          throw new Error(`Недопустимая фаза в записи журнала "${j.id}": "${j.phase}".`);
        }
        if (j.fee !== undefined && j.fee !== null && !isNonNegNum(j.fee)) {
          throw new Error(`Некорректная комиссия в записи журнала "${j.id}".`);
        }
      }

      // 5. Строгая валидация equityHistory
      const seenEqTs = new Set();
      for (const eq of payload.equityHistory) {
        if (!eq || typeof eq !== 'object' || Array.isArray(eq)) {
          throw new Error('Обнаружена повреждённая точка equityHistory.');
        }
        if (!isPosNum(eq.timestamp) || seenEqTs.has(eq.timestamp)) {
          throw new Error(`Некорректный или дублирующийся timestamp в equityHistory: "${eq.timestamp}".`);
        }
        seenEqTs.add(eq.timestamp);
        if (!isNonNegNum(eq.equity) || !isNonNegNum(eq.cash) ||
            !isNonNegNum(eq.btcVal) || !isNonNegNum(eq.ethVal) || !isNonNegNum(eq.mixVal)) {
          throw new Error(`Некорректные числовые значения в точке equityHistory (${eq.timestamp}).`);
        }
        if (eq.phase !== undefined && !VALID_PHASES.includes(eq.phase)) {
          throw new Error(`Недопустимая фаза в equityHistory: "${eq.phase}".`);
        }
      }

      return true;
    }

    async exportAllData() {
      this._ensureDb();
      const [accountState, apiBaseUrl, positions, journal, equityHistory] = await Promise.all([
        this.getMeta('accountState'),
        this.getMeta('apiBaseUrl'),
        this.getAllPositions(),
        this.getAllJournalEntries(),
        this.getEquityHistory()
      ]);
      return {
        format: 'ATE_BACKUP_V1',
        exportedAt: new Date().toISOString(),
        accountState,
        apiBaseUrl,
        positions,
        journal,
        equityHistory
      };
    }

    async importAllData(payload) {
      this._ensureDb();
      // Валидация выполняется ДО открытия транзакции: при любой ошибке текущая БД остаётся нетронутой
      StorageEngine.validateBackupPayload(payload);
      const stores = ['meta', 'positions', 'journal', 'equity_history'];
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(stores, 'readwrite');
        stores.forEach(s => tx.objectStore(s).clear());
        tx.objectStore('meta').put({ key: 'accountState', value: payload.accountState });
        if (payload.apiBaseUrl) {
          tx.objectStore('meta').put({ key: 'apiBaseUrl', value: payload.apiBaseUrl });
        }
        payload.positions.forEach(p => tx.objectStore('positions').put(p));
        payload.journal.forEach(j => tx.objectStore('journal').put(j));
        payload.equityHistory.forEach(eq => tx.objectStore('equity_history').put(eq));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Импорт данных прерван'));
      });
    }

    async clearAllStores() {
      this._ensureDb();
      const stores = ['meta', 'positions', 'journal', 'equity_history'];
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(stores, 'readwrite');
        stores.forEach(s => tx.objectStore(s).clear());
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { StorageEngine };
  } else {
    root.StorageEngine = StorageEngine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
