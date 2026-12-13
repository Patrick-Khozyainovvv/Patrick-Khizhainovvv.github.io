/**
 * ARGON TRADER EXPERIMENT (ATE v1.0-final)
 * Расширенный изолированный набор автоматических тестов (31 проверка: 21 базовая + 10 аудиторских).
 * Запуск: node tests/ate.test.mjs
 *
 * Все тесты работают строго в изолированной памяти (без влияния на реальный журнал и БД).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const { ATE_CONFIG } = require('../js/config.js');
const { IndicatorEngine } = require('../js/indicators.js');
const { RiskAndSimulatorEngine } = require('../js/risk-engine.js');
const { StorageEngine } = require('../js/storage.js');
const { MarketDataService } = require('../js/market.js');

// Предоставляем глобалы для модулей браузера при тестировании ArgonTraderApp в Node.js
globalThis.ATE_CONFIG = ATE_CONFIG;
globalThis.IndicatorEngine = IndicatorEngine;
globalThis.RiskAndSimulatorEngine = RiskAndSimulatorEngine;
globalThis.StorageEngine = StorageEngine;
globalThis.MarketDataService = MarketDataService;
const { ArgonTraderApp } = require('../js/app.js');

// =============================================================================
// IN-MEMORY INDEXEDDB MOCK FOR ISOLATED PERSISTENCE & RELOAD TESTS
// =============================================================================
class MockIndexedDB {
  constructor() {
    this.databases = new Map();
  }

  open(name, version) {
    const req = {};
    setImmediate(() => {
      let dbState = this.databases.get(name);
      const isNew = !dbState;
      const oldVersion = dbState ? dbState.version : 0;
      if (!dbState) {
        dbState = { name, version, stores: new Map() };
        this.databases.set(name, dbState);
      }

      const dbApi = {
        objectStoreNames: {
          contains: (s) => dbState.stores.has(s)
        },
        createObjectStore: (s, opts) => {
          const storeObj = { keyPath: opts?.keyPath || 'id', data: new Map(), indexes: new Set() };
          dbState.stores.set(s, storeObj);
          return {
            indexNames: { contains: (idx) => storeObj.indexes.has(idx) },
            createIndex: (idx) => storeObj.indexes.add(idx)
          };
        },
        transaction: (storeNames) => {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          let aborted = false;
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            abort() {
              aborted = true;
              setImmediate(() => tx.onabort && tx.onabort());
            },
            objectStore(sName) {
              if (!names.includes(sName) || !dbState.stores.has(sName)) {
                throw new Error(`Store ${sName} not in transaction`);
              }
              const st = dbState.stores.get(sName);
              const kp = st.keyPath;
              return {
                indexNames: { contains: (idx) => st.indexes.has(idx) },
                createIndex: (idx) => st.indexes.add(idx),
                get(key) {
                  const r = {};
                  setImmediate(() => {
                    r.result = st.data.has(key) ? structuredClone(st.data.get(key)) : undefined;
                    r.onsuccess && r.onsuccess({ target: r });
                  });
                  return r;
                },
                getAll() {
                  const r = {};
                  setImmediate(() => {
                    r.result = Array.from(st.data.values()).map(v => structuredClone(v));
                    r.onsuccess && r.onsuccess({ target: r });
                  });
                  return r;
                },
                put(val) {
                  if (!aborted) st.data.set(val[kp], structuredClone(val));
                  return {};
                },
                add(val) {
                  if (st.data.has(val[kp])) {
                    tx.error = new Error('ConstraintError: duplicate key');
                    aborted = true;
                    setImmediate(() => tx.onerror && tx.onerror());
                    return {};
                  }
                  if (!aborted) st.data.set(val[kp], structuredClone(val));
                  return {};
                },
                clear() {
                  if (!aborted) st.data.clear();
                  return {};
                }
              };
            }
          };
          setTimeout(() => {
            if (!aborted && tx.oncomplete) tx.oncomplete();
          }, 2);
          return tx;
        },
        close() {}
      };

      if (isNew || oldVersion < version) {
        dbState.version = version;
        if (req.onupgradeneeded) {
          req.onupgradeneeded({
            target: { result: dbApi, transaction: dbApi.transaction(Array.from(dbState.stores.keys())) },
            oldVersion
          });
        }
      }
      req.result = dbApi;
      if (req.onsuccess) req.onsuccess({ target: req });
    });
    return req;
  }
}

function makeSyntheticCandles(count = 230, startPrice = 50000, stepMs = 1800000, endMs = Date.now() - 60000) {
  const out = [];
  const startMs = endMs - count * stepMs;
  for (let i = 0; i < count; i++) {
    const openTime = startMs + i * stepMs;
    const closeTime = openTime + stepMs - 1;
    const wave = Math.sin(i / 7) * 900 + i * 20;
    const close = startPrice + wave;
    const open = close - 40;
    const high = Math.max(open, close) + 110;
    const low = Math.min(open, close) - 110;
    const volume = 100 + (i % 15) * 10;
    out.push({ openTime, closeTime, open, high, low, close, volume });
  }
  return out;
}

const results = [];
async function runTest(num, title, fn) {
  try {
    await fn();
    results.push({ num, title, ok: true });
    console.log(`  [PASS] #${String(num).padStart(2, '0')} ${title}`);
  } catch (err) {
    results.push({ num, title, ok: false, error: err.message });
    console.error(`  [FAIL] #${String(num).padStart(2, '0')} ${title}\n         ${err.message}`);
  }
}

console.log('=== ARGON TRADER EXPERIMENT (ATE v1.0-final) — ISOLATED TEST SUITE ===');

const baseCtx = () => ({
  phase: ATE_CONFIG.PHASES.CALIBRATION,
  isConnected: true,
  livePrice: 90000,
  dataAgeMs: 2000,
  openPositions: [],
  equity: 1000,
  cash: 1000,
  openRiskUSDT: 0,
  dailyLossPct: 0,
  isDailyLimitHit: false,
  currentDrawdownPct: 0,
  processedSignalIds: [],
  analyzedCycles: [],
  contextCandleCloseTime: 1700000000000
});

// =============================================================================
// БАЗОВЫЕ 21 РЕГРЕССИОННЫЕ ПРОВЕРКИ
// =============================================================================
await runTest(1, 'Запуск с чистой базой данных (IndexedDB init & 1000 USDT)', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();
  assert.equal(await storage.getMeta('accountState'), null);
  assert.deepEqual(await storage.getAllPositions(), []);
  assert.deepEqual(await storage.getAllJournalEntries(), []);
  assert.deepEqual(await storage.getEquityHistory(), []);
  assert.equal(ATE_CONFIG.INITIAL_CAPITAL, 1000.0);
});

await runTest(2, 'Получение публичных котировок BTC и ETH (мок-ответ Binance Spot API + фолбэк)', async () => {
  const now = Date.now();
  const candles = makeSyntheticCandles(220, 90000, 1800000, now - 60000);
  const rawKlines = candles.map(c => [c.openTime, String(c.open), String(c.high), String(c.low), String(c.close), String(c.volume), c.closeTime]);
  let priceAttempts = 0;
  const mockFetch = async (url) => {
    if (url.includes('/api/v3/time')) {
      return { ok: true, json: async () => ({ serverTime: now }) };
    }
    if (url.includes('/api/v3/ticker/price')) {
      priceAttempts++;
      if (priceAttempts === 1) throw new Error('Simulated primary endpoint timeout');
      return {
        ok: true,
        json: async () => [
          { symbol: 'BTCUSDT', price: '91234.50' },
          { symbol: 'ETHUSDT', price: '3120.75' }
        ]
      };
    }
    return { ok: true, json: async () => rawKlines };
  };
  const svc = new MarketDataService(mockFetch);
  const data = await svc.fetchAllMarketData(now);
  assert.equal(data.BTCUSDT.livePrice, 91234.5);
  assert.equal(data.ETHUSDT.livePrice, 3120.75);
  assert.ok(data.BTCUSDT.snapshots['30m'].rsi14 > 0);
  assert.ok(data.ETHUSDT.snapshots['4h'].ema.ema200 > 0);
  assert.equal(priceAttempts, 2);
});

await runTest(3, 'Корректность индикаторов (только закрытые свечи, RSI/MACD/EMA/RVOL/S&R)', async () => {
  const now = Date.now();
  const closed = makeSyntheticCandles(230, 60000, 1800000, now - 5000);
  const withOpen = [...closed, {
    openTime: now - 1000, closeTime: now + 1799000,
    open: 999999, high: 999999, low: 999999, close: 999999, volume: 9999999
  }];
  const filtered = IndicatorEngine.extractClosedCandles(withOpen, now);
  assert.equal(filtered.length, 230);
  const snap = IndicatorEngine.computeFullSnapshot(filtered);
  assert.ok(snap.rsi14 >= 0 && snap.rsi14 <= 100);
  assert.ok(Math.abs((snap.macd.line - snap.macd.signal) - snap.macd.histogram) < 1e-9);
  assert.ok(Number.isFinite(snap.ema.ema20) && Number.isFinite(snap.ema.ema50) && Number.isFinite(snap.ema.ema200));
  assert.ok(snap.rvol > 0 && snap.volSma20 > 0);
  assert.ok(snap.levels.support < snap.levels.resistance);
  const rising = Array.from({ length: 20 }, (_, i) => 100 + i * 2);
  assert.equal(IndicatorEngine.calcRSISeries(rising, 14)[19], 100);
});

await runTest(4, 'Обработка устаревших данных (>5 мин) и отсутствия соединения', async () => {
  const sig = {
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500,
    reasoning: 'Тест', invalid_conditions: 'Пробой'
  };
  assert.equal(RiskAndSimulatorEngine.evaluateSignal(sig, { ...baseCtx(), dataAgeMs: ATE_CONFIG.MAX_DATA_AGE_MS + 1000 }).valid, false);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal(sig, { ...baseCtx(), isConnected: false }).valid, false);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal(sig, { ...baseCtx(), livePrice: NaN }).valid, false);
});

await runTest(5, 'Проверка корректного JSON (BUY с чистым R:R ≥ 1.5, HOLD без SL/TP, SELL)', async () => {
  const fenced = 'Ответ:\n```json\n{"symbol":"BTCUSDT","decision":"HOLD","confidence":0.65,"reasoning":"Нет сетапа"}\n```';
  const parsed = RiskAndSimulatorEngine.parseArgonJson(fenced);
  assert.equal(parsed.ok, true);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal(parsed.data, baseCtx()).valid, true);

  const buyEv = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.78,
    entry_price: 90000, stop_loss: 89000, take_profit: 92300,
    reasoning: 'Пробой вверх', invalid_conditions: 'Возврат под EMA20'
  }, baseCtx());
  assert.equal(buyEv.valid, true);
  assert.ok(buyEv.netRRRatio >= 1.5);

  const openPos = { id: 'p1', symbol: 'BTCUSDT', status: 'OPEN', quantity: 0.005, notionalCost: 450, entryFee: 0.45, entryPrice: 90000, stopLoss: 89000, takeProfit: 92300 };
  const sellEv = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'SELL', confidence: 0.7, reasoning: 'Фиксация прибыли'
  }, { ...baseCtx(), openPositions: [openPos] });
  assert.equal(sellEv.valid, true);
});

await runTest(6, 'Отклонение некорректного JSON (синтаксис, шорт SELL, низкий R:R, повтор сигнала)', async () => {
  assert.equal(RiskAndSimulatorEngine.parseArgonJson('{bad json').ok, false);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal({ symbol: 'DOGEUSDT', decision: 'HOLD', confidence: 0.5, reasoning: 'x' }, baseCtx()).valid, false);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal({ symbol: 'BTCUSDT', decision: 'SELL', confidence: 0.8, reasoning: 'Шорт' }, baseCtx()).valid, false);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 90000, stop_loss: 89000, take_profit: 91000,
    reasoning: 'Малый TP', invalid_conditions: 'Нет'
  }, baseCtx()).valid, false);
  const sig = { symbol: 'BTCUSDT', decision: 'HOLD', confidence: 0.5, reasoning: 'Дубль' };
  const fp = RiskAndSimulatorEngine.computeSignalFingerprint(sig, baseCtx().contextCandleCloseTime);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal(sig, { ...baseCtx(), processedSignalIds: [fp] }).valid, false);
});

await runTest(7, 'Открытие виртуальной позиции и блокировка дублирования по одному активу', async () => {
  const sig = {
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 90000, stop_loss: 89000, take_profit: 92300,
    reasoning: 'Сигнал', invalid_conditions: 'Пробой'
  };
  const ev = RiskAndSimulatorEngine.evaluateSignal(sig, baseCtx());
  assert.equal(ev.valid, true);
  assert.ok(ev.quantity > 0 && ev.totalRequiredUSDT <= 1000);
  const existingPos = { id: 'p1', symbol: 'BTCUSDT', status: 'OPEN', entryPrice: ev.execEntryPrice, stopLoss: ev.stopLoss, takeProfit: ev.takeProfit, quantity: ev.quantity, notionalCost: ev.notionalCost, entryFee: ev.entryFee };
  assert.equal(RiskAndSimulatorEngine.evaluateSignal(sig, { ...baseCtx(), openPositions: [existingPos] }).valid, false);
});

await runTest(8, 'Проверка лимита риска на сделку (≤ 0.5% капитала с учётом комиссий и проскальзывания)', async () => {
  const ev = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.85,
    entry_price: 90000, stop_loss: 88000, take_profit: 95000,
    reasoning: 'Тест риска', invalid_conditions: 'Слом'
  }, baseCtx());
  assert.equal(ev.valid, true);
  assert.ok(ev.actualRiskUSDT <= 5.0 + 1e-12);
  assert.ok(ev.actualRiskPct <= 0.5 + 1e-10);
});

await runTest(9, 'Проверка совокупного открытого риска (≤ 1.0%, урезание остатка и блокировка)', async () => {
  const partial = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'ETHUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 3000, stop_loss: 2940, take_profit: 3150,
    reasoning: 'Вторая позиция', invalid_conditions: 'Нет'
  }, { ...baseCtx(), livePrice: 3000, openRiskUSDT: 7.0 });
  assert.equal(partial.valid, true);
  assert.ok(partial.actualRiskUSDT <= 3.0 + 1e-12);

  const blocked = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'ETHUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 3000, stop_loss: 2940, take_profit: 3150,
    reasoning: 'Превышение', invalid_conditions: 'Нет'
  }, { ...baseCtx(), livePrice: 3000, openRiskUSDT: 10.0 });
  assert.equal(blocked.valid, false);
});

await runTest(10, 'Срабатывание Stop-Loss и защита от pre-entry экстремумов свечи входа', async () => {
  const pos = { id: 'p_sl', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 2000000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36 };
  const entryCandle = { openTime: 1800000, closeTime: 2700000, open: 90000, high: 95000, low: 85000, close: 90100 };
  assert.equal(RiskAndSimulatorEngine.inspectCandleTriggers(pos, [entryCandle], 90100, 2100000, 2800000), null);

  const nextCandle = { openTime: 2700000, closeTime: 3600000, open: 89900, high: 90100, low: 88900, close: 89200 };
  const trig = RiskAndSimulatorEngine.inspectCandleTriggers(pos, [entryCandle, nextCandle], 89200, 3700000, 3700000);
  assert.ok(trig && trig.triggered && trig.triggerType === 'STOP_LOSS');
  assert.ok(Math.abs(trig.execExitPrice - 89000 * (1 - ATE_CONFIG.SLIPPAGE_RATE)) < 1e-6);
});

await runTest(11, 'Срабатывание Take-Profit по завершённой пост-входной свече', async () => {
  const pos = { id: 'p_tp', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 2000000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36 };
  const tpCandle = { openTime: 2700000, closeTime: 3600000, open: 90500, high: 92800, low: 90100, close: 92600 };
  const trig = RiskAndSimulatorEngine.inspectCandleTriggers(pos, [tpCandle], 92600, 3700000, 3700000);
  assert.ok(trig && trig.triggered && trig.triggerType === 'TAKE_PROFIT');
  assert.ok(Math.abs(trig.execExitPrice - 92500 * (1 - ATE_CONFIG.SLIPPAGE_RATE)) < 1e-6);
});

await runTest(12, 'Конфликт SL и TP внутри одной свечи → консервативный приоритет Stop-Loss', async () => {
  const pos = { id: 'p_conf', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 2000000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36 };
  const bothCandle = { openTime: 2700000, closeTime: 3600000, open: 90000, high: 93000, low: 88000, close: 92500 };
  const trig = RiskAndSimulatorEngine.inspectCandleTriggers(pos, [bothCandle], 92500, 3700000, 3700000);
  assert.ok(trig && trig.triggered && trig.triggerType === 'STOP_LOSS');
});

await runTest(13, 'Обработка гэпов (SL гэп вниз → худшая цена; TP гэп вверх → без искусственной прибыли)', async () => {
  const pos = { id: 'p_gap', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 2000000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36 };
  const gapDown = { openTime: 2700000, closeTime: 3600000, open: 87000, high: 88000, low: 86500, close: 87500 };
  const resDown = RiskAndSimulatorEngine.inspectCandleTriggers(pos, [gapDown], 87500, 3700000, 3700000);
  assert.ok(Math.abs(resDown.execExitPrice - 87000 * (1 - ATE_CONFIG.SLIPPAGE_RATE)) < 1e-6);

  const gapUp = { openTime: 2700000, closeTime: 3600000, open: 94500, high: 95000, low: 94000, close: 94200 };
  const resUp = RiskAndSimulatorEngine.inspectCandleTriggers(pos, [gapUp], 94200, 3700000, 3700000);
  assert.ok(Math.abs(resUp.execExitPrice - 92500 * (1 - ATE_CONFIG.SLIPPAGE_RATE)) < 1e-6);
});

await runTest(14, 'Точный учёт комиссий (0.1%+0.1%) и проскальзывания (0.05%) без двойного учёта', async () => {
  const ev = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500,
    reasoning: 'Точность', invalid_conditions: 'Нет'
  }, baseCtx());
  assert.equal(ev.valid, true);
  const pos = {
    id: 'p_fee', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 1000,
    entryPrice: ev.execEntryPrice, stopLoss: ev.stopLoss, takeProfit: ev.takeProfit,
    quantity: ev.quantity, notionalCost: ev.notionalCost, entryFee: ev.entryFee
  };
  const closeAtSL = RiskAndSimulatorEngine.calculateCloseOutcome(pos, ev.execStopPrice, 2000, 'STOP_LOSS');
  const closeAtTP = RiskAndSimulatorEngine.calculateCloseOutcome(pos, ev.execTpPrice, 2000, 'TAKE_PROFIT');
  assert.ok(Math.abs(Math.abs(closeAtSL.realizedPnl) - ev.actualRiskUSDT) < 1e-9);
  assert.ok(Math.abs(closeAtTP.realizedPnl - ev.potentialNetProfitUSDT) < 1e-9);
  assert.ok(Math.abs((closeAtTP.realizedPnl / Math.abs(closeAtSL.realizedPnl)) - ev.netRRRatio) < 1e-9);
});

await runTest(15, 'Закрытие позиции, расчёт PnL и запрет повторного закрытия', async () => {
  const pos = { id: 'p_close', symbol: 'ETHUSDT', status: 'OPEN', entryTime: 1000, entryPrice: 3001.5, stopLoss: 2940, takeProfit: 3120, quantity: 0.08, notionalCost: 240.12, entryFee: 0.24012 };
  const out = RiskAndSimulatorEngine.calculateCloseOutcome(pos, 3118.44, 5000, 'TAKE_PROFIT');
  assert.equal(out.closedPosition.status, 'CLOSED');
  assert.ok(out.realizedPnl > 0);
  assert.throws(() => RiskAndSimulatorEngine.calculateCloseOutcome(out.closedPosition, 3100, 6000, 'DUP'));
});

await runTest(16, 'Дневной лимит убытка 1.5% на основе дневной базы капитала UTC', async () => {
  const now = Date.parse('2026-11-21T10:00:00Z');
  const state = { cash: 984, peakEquity: 1000, dailyBaseDate: '2026-11-21', dailyBaseEquity: 1000, maxObservedTimeMs: now };
  const m = RiskAndSimulatorEngine.computePortfolioMetrics(state, [], { BTCUSDT: 90000, ETHUSDT: 3000 }, now);
  assert.ok(Math.abs(m.dailyLossPct - 0.016) < 1e-9);
  assert.equal(m.isDailyLimitHit, true);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.9,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500,
    reasoning: 'После дневного лимита', invalid_conditions: 'Нет'
  }, { ...baseCtx(), equity: m.equity, cash: m.cash, dailyLossPct: m.dailyLossPct, isDailyLimitHit: m.isDailyLimitHit }).valid, false);
});

await runTest(17, 'Максимальная просадка 5% от исторического пика и блокировка BUY', async () => {
  const now = Date.parse('2026-11-21T10:00:00Z');
  const state = { cash: 949, peakEquity: 1000, dailyBaseDate: '2026-11-21', dailyBaseEquity: 955, maxObservedTimeMs: now };
  const m = RiskAndSimulatorEngine.computePortfolioMetrics(state, [], { BTCUSDT: 90000, ETHUSDT: 3000 }, now);
  assert.ok(m.currentDrawdownPct >= 0.05);
  assert.equal(m.isMaxDrawdownHit, true);
  assert.equal(RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.9,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500,
    reasoning: 'После макс. просадки', invalid_conditions: 'Нет'
  }, { ...baseCtx(), equity: m.equity, cash: m.cash, currentDrawdownPct: m.currentDrawdownPct }).valid, false);
});

await runTest(18, 'Восстановление состояния после перезагрузки + append-only журнал IndexedDB', async () => {
  const idb = new MockIndexedDB();
  const s1 = new StorageEngine(idb);
  await s1.init();
  await s1.commitTradeAtomically({
    accountState: { cash: 750, peakEquity: 1000, phase: 'CALIBRATION', phaseStartedAt: 1000 },
    position: { id: 'pos_1', phase: 'CALIBRATION', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 1000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.0027, notionalCost: 249.75, entryFee: 0.25 },
    journalEntry: { id: 'jrn_1', phase: 'CALIBRATION', timestamp: 1000, type: 'TRADE_OPEN', symbol: 'BTCUSDT', decision: 'BUY' },
    equityPoint: { timestamp: 1000, phase: 'CALIBRATION', equity: 999.75, cash: 750, btcVal: 999, ethVal: 999, mixVal: 999 }
  });

  const s2 = new StorageEngine(idb);
  await s2.init();
  assert.equal((await s2.getMeta('accountState')).cash, 750);
  assert.equal((await s2.getAllPositions()).length, 1);
  assert.equal((await s2.getAllJournalEntries()).length, 1);
  await assert.rejects(() => s2.appendJournalEntry({ id: 'jrn_1', timestamp: 2000, type: 'TAMPERED' }), /Запрещено изменять/);
});

await runTest(19, 'Аудит всех интерактивных кнопок и обработчиков событий в index.html', async () => {
  const html = fs.readFileSync(path.join(projectRoot, 'index.html'), 'utf8');
  const appCode = fs.readFileSync(path.join(projectRoot, 'js/app.js'), 'utf8');
  const matches = [...html.matchAll(/app\.([a-zA-Z0-9_]+)\s*\(/g)].map(m => m[1]);
  const uniqueMethods = [...new Set(matches)];
  assert.ok(uniqueMethods.length >= 17, `Expected >= 17 interactive handlers, found ${uniqueMethods.length}`);
  for (const method of uniqueMethods) {
    const defRegex = new RegExp(`(?:async\\s+)?${method}\\s*\\(`);
    assert.ok(defRegex.test(appCode), `Handler app.${method}() missing in js/app.js`);
  }
});

await runTest(20, 'Экспорт и импорт резервной копии базы данных (JSON)', async () => {
  const idb = new MockIndexedDB();
  const s = new StorageEngine(idb);
  await s.init();
  await s.setMeta('accountState', { cash: 912.34, peakEquity: 1005, phase: 'CALIBRATION' });
  await s.appendJournalEntry({ id: 'j_exp_1', timestamp: 12345, phase: 'CALIBRATION', type: 'SIGNAL_HOLD', symbol: 'ETHUSDT', decision: 'HOLD', reason: 'Тест' });
  const exported = await s.exportAllData();
  await s.clearAllStores();
  await s.importAllData(exported);
  assert.equal((await s.getMeta('accountState')).cash, 912.34);
  assert.equal((await s.getAllJournalEntries()).length, 1);
});

await runTest(21, 'Проверка целостности PWA-файлов (manifest.json, sw.js, icons)', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(projectRoot, icon.src)), `Missing icon ${icon.src}`);
  }
  const swCode = fs.readFileSync(path.join(projectRoot, 'sw.js'), 'utf8');
  assert.ok(swCode.includes('binance.'));
});

// =============================================================================
// НОВЫЕ 10 АУДИТОРСКИХ ТЕСТОВ (ЗАМЕЧАНИЯ №1–№5 + ДОП. АУДИТ)
// =============================================================================

// #22. Замечание №1: Чистый R:R (пограничные случаи)
await runTest(22, '[Аудит №1] Проверка ЧИСТОГО R:R ≥ 1:1.5 (отклонение при raw R:R ≥ 1.5, но net R:R < 1.5)', async () => {
  // livePrice=90000, SL=89000, TP=91620 -> raw R:R = 1.507 >= 1.5, но net R:R = 1.062 < 1.5 -> ОТКЛОНИТЬ
  const fakeGood = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 90000, stop_loss: 89000, take_profit: 91620,
    reasoning: 'Кажущийся R:R 1.51', invalid_conditions: 'Нет'
  }, baseCtx());
  assert.ok(fakeGood.rrRatio > 1.5, 'Raw R:R should be > 1.5');
  assert.ok(fakeGood.netRRRatio < 1.5, 'Net R:R must be < 1.5');
  assert.equal(fakeGood.valid, false, 'Signal with net R:R < 1.5 MUST be rejected');

  // Точно рассчитанная граница для livePrice=90000, SL=89000:
  // entryCost = 90045 * 1.001 = 90135.045
  // stopNet = 89000 * 0.9995 * 0.999 = 88866.5445 -> loss = 1268.5005
  // Требуется tpNet >= 90135.045 + 1.5 * 1268.5005 = 92037.79575 -> TP >= 92037.79575 / (0.9995 * 0.999) = 92176.02
  const justBelow = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 90000, stop_loss: 89000, take_profit: 92170,
    reasoning: 'Чуть ниже 1.5 net', invalid_conditions: 'Нет'
  }, baseCtx());
  assert.equal(justBelow.valid, false);
  assert.ok(justBelow.netRRRatio < 1.5 && justBelow.netRRRatio > 1.49);

  const justAbove = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.8,
    entry_price: 90000, stop_loss: 89000, take_profit: 92180,
    reasoning: 'Чуть выше 1.5 net', invalid_conditions: 'Нет'
  }, baseCtx());
  assert.equal(justAbove.valid, true);
  assert.ok(justAbove.netRRRatio >= 1.5);
});

// #23. Замечание №2: Разделение фаз CALIBRATION -> MAIN_EXPERIMENT -> COMPLETED и изоляция статистики
await runTest(23, '[Аудит №2] Разделение CALIBRATION / MAIN_EXPERIMENT / COMPLETED и изоляция статистики', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const t0 = Date.parse('2026-11-01T00:00:00Z');
  const app = new ArgonTraderApp({ storage });
  await app.loadPersistedState();
  app.isConnected = true;
  app.lastServerTimeMs = t0;
  app._localAnchorMs = Date.now();
  app.marketData.BTCUSDT.livePrice = 90000;
  app.marketData.ETHUSDT.livePrice = 3000;

  await app.ensurePhaseAndBenchmarksInitialized(t0);
  assert.equal(app.accountState.phase, 'CALIBRATION');

  // Добавляем закрытую сделку калибровки
  await storage.savePosition({
    id: 'cal_1', phase: 'CALIBRATION', symbol: 'BTCUSDT', status: 'CLOSED',
    entryTime: t0 + 1000, exitTime: t0 + 5000, entryPrice: 90000, exitPrice: 92000,
    stopLoss: 89000, takeProfit: 92000, quantity: 0.004, notionalCost: 360, entryFee: 0.36,
    exitFee: 0.368, totalFees: 0.728, realizedPnl: 7.27
  });
  app.positions = await storage.getAllPositions();
  assert.equal(app.getPhaseScopedStatistics('CALIBRATION').closed.length, 1);
  assert.equal(app.getPhaseScopedStatistics('MAIN_EXPERIMENT').closed.length, 0);

  // Переход в MAIN_EXPERIMENT на 8-й день
  const tMain = t0 + 8 * ATE_CONFIG.DAY_MS;
  app.isServerTimeSynced = true;
  app.lastServerTimeMs = tMain;
  app.lastFetchTimestamp = tMain;
  app._localAnchorMs = Date.now();
  const ok = await app.startMainExperiment(true);
  assert.equal(ok, true);
  assert.equal(app.accountState.phase, 'MAIN_EXPERIMENT');
  assert.equal(app.accountState.cash, 1000);
  // Статистика активной фазы MAIN_EXPERIMENT НЕ содержит сделку калибровки!
  assert.equal(app.getPhaseScopedStatistics('ACTIVE').closed.length, 0);
  assert.equal(app.getPhaseScopedStatistics('CALIBRATION').closed.length, 1);

  // Завершение 30-дневного основного эксперимента -> COMPLETED, новые BUY заблокированы
  const tEnd = tMain + 30 * ATE_CONFIG.DAY_MS + 1000;
  await app.checkPhaseCompletion(tEnd);
  assert.equal(app.accountState.phase, 'COMPLETED');
  const blockedBuy = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.9,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500,
    reasoning: 'Попытка после 30 дней', invalid_conditions: 'Нет'
  }, { ...baseCtx(), phase: app.accountState.phase });
  assert.equal(blockedBuy.valid, false);
});

// #24. Замечание №3: Синхронизация старта фазы и бенчмарков (без офлайн-рассинхрона и перезапуска)
await runTest(24, '[Аудит №3] Синхронная фиксация старта фазы и бенчмарков строго при первых котировках', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const app1 = new ArgonTraderApp({ storage });
  await app1.loadPersistedState();
  // Пока нет котировок — старт и бенчмарки НЕ зафиксированы!
  assert.equal(app1.accountState.phaseStartedAt, null);
  assert.equal(app1.accountState.benchmarks, null);

  // Появляются первые реальные котировки через 6 часов
  const syncT = Date.parse('2026-11-21T06:00:00Z');
  app1.marketData.BTCUSDT.livePrice = 88000;
  app1.marketData.ETHUSDT.livePrice = 3100;
  await app1.ensurePhaseAndBenchmarksInitialized(syncT);

  assert.equal(app1.accountState.phaseStartedAt, syncT);
  assert.equal(app1.accountState.benchmarks.startTime, syncT);
  assert.equal(app1.accountState.benchmarks.btcPrice0, 88000);
  assert.equal(app1.accountState.benchmarks.ethPrice0, 3100);
  assert.equal(app1.accountState.benchmarks.locked, true);

  // Перезагрузка приложения + изменение цен НЕ должно менять стартовые значения
  const app2 = new ArgonTraderApp({ storage });
  await app2.loadPersistedState();
  app2.marketData.BTCUSDT.livePrice = 95000;
  app2.marketData.ETHUSDT.livePrice = 3500;
  await app2.ensurePhaseAndBenchmarksInitialized(syncT + 3600000);
  assert.equal(app2.accountState.phaseStartedAt, syncT);
  assert.equal(app2.accountState.benchmarks.btcPrice0, 88000);
});

// #25. Замечание №4 (часть 1): Исключение незакрытой текущей свечи и защита от повторной обработки свечей
await runTest(25, '[Аудит №4a] Незакрытая свеча исключена из SL/TP; учтённые свечи не перепроверяются', async () => {
  const pos = {
    id: 'p_unclosed', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 2000000,
    lastCheckedCandleCloseTime: 3600000,
    entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36
  };
  // Уже проверенная свеча (closeTime <= lastCheckedCandleCloseTime) игнорируется
  const oldCandle = { openTime: 2700000, closeTime: 3600000, open: 90000, high: 95000, low: 85000, close: 90100 };
  // Незакрытая текущая свеча (closeTime >= nowMs) также игнорируется свечной проверкой
  const unclosedCandle = { openTime: 3600000, closeTime: 4500000, open: 90100, high: 95000, low: 85000, close: 90200 };
  const trig = RiskAndSimulatorEngine.inspectCandleTriggers(pos, [oldCandle, unclosedCandle], 90200, 4000000, 4000000);
  assert.equal(trig, null);
});

// #26. Замечание №4 (часть 2): Длительное отсутствие (>62.5 ч) и постраничная догрузка 15m свечей
await runTest(26, '[Аудит №4b] Догрузка полного исторического диапазона 15m свечей при длительном отсутствии', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const entryTime = Date.parse('2026-11-10T00:00:00Z');
  const now = Date.parse('2026-11-15T00:00:00Z'); // 5 дней отсутствия (> 250 × 15m)
  let rangeFetchCalled = false;

  const mockMarket = {
    async fetchKlinesRange(sym, tf, startMs, endMs) {
      rangeFetchCalled = true;
      assert.equal(sym, 'BTCUSDT');
      assert.equal(tf, '15m');
      assert.ok(startMs <= entryTime);
      // Свеча на 2-й день пробила Stop-Loss 89000, хотя на 5-й день цена вернулась к 91000
      return [
        { openTime: entryTime + 900000, closeTime: entryTime + 1800000 - 1, open: 90000, high: 90200, low: 88500, close: 88700, volume: 100 }
      ];
    }
  };

  const app = new ArgonTraderApp({ storage, marketService: mockMarket });
  await app.loadPersistedState();
  app.isConnected = true;
  app.lastFetchTimestamp = now;
  app.lastServerTimeMs = now;
  app._localAnchorMs = Date.now();
  app.marketData.BTCUSDT = {
    livePrice: 91000,
    // В обычном окне limit=250 самая ранняя свеча начинается лишь за 2.6 дня до now (позже entryTime)
    klines: { '15m': [{ openTime: now - 200000000, closeTime: now - 199100001, open: 91000, high: 91200, low: 90800, close: 91000, volume: 50 }] },
    snapshots: {}
  };
  app.marketData.ETHUSDT = { livePrice: 3000, klines: {}, snapshots: {} };

  await storage.savePosition({
    id: 'p_long_away', phase: 'CALIBRATION', symbol: 'BTCUSDT', status: 'OPEN',
    entryTime, lastCheckedCandleCloseTime: 0,
    entryPrice: 90045, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360.18, entryFee: 0.36
  });
  app.positions = await storage.getAllPositions();

  await app.checkOpenPositionsTriggers(now);
  assert.equal(rangeFetchCalled, true, 'fetchKlinesRange must be invoked for multi-day absence');
  assert.equal(app.positions[0].status, 'CLOSED', 'Position must be closed by historical SL candle');
  assert.ok(app.positions[0].closeReason.includes('STOP_LOSS'));
});

// #27. Замечание №5: Защита дневного лимита 1.5% от отката часов и несбрасываемость макс. просадки 5%
await runTest(27, '[Аудит №5] Защита дневного лимита от отката системных часов + независимость просадки 5%', async () => {
  const day1 = Date.parse('2026-11-21T12:00:00Z');
  const yesterday = Date.parse('2026-11-20T08:00:00Z');
  const day2 = Date.parse('2026-11-22T01:00:00Z');

  // Пользователь получил дневной убыток -1.6% и откатил системные часы на вчера
  const state = {
    cash: 984,
    peakEquity: 1040, // Просадка от пика: (1040-984)/1040 = 5.38% >= 5%
    maxDrawdownRecorded: 0.0538,
    dailyBaseDate: '2026-11-21',
    dailyBaseEquity: 1000,
    dailyLimitLockedDate: '2026-11-21',
    maxObservedTimeMs: day1
  };
  const afterRollback = RiskAndSimulatorEngine.computePortfolioMetrics(state, [], { BTCUSDT: 90000, ETHUSDT: 3000 }, yesterday);
  assert.equal(afterRollback.dailyBaseDate, '2026-11-21', 'Daily base date must NOT roll backward');
  assert.equal(afterRollback.dailyBaseEquity, 1000, 'Daily base equity must NOT reset on clock rollback');
  assert.equal(afterRollback.isDailyLimitHit, true);

  // Наступили следующие UTC-сутки: дневная база обновилась до 984 (дневной лимит снят), НО макс. просадка 5.38% НЕ сбросилась!
  const onDay2 = RiskAndSimulatorEngine.computePortfolioMetrics(state, [], { BTCUSDT: 90000, ETHUSDT: 3000 }, day2);
  assert.equal(onDay2.dailyBaseDate, '2026-11-22');
  assert.equal(onDay2.dailyBaseEquity, 984);
  assert.equal(onDay2.isDailyLimitHit, false);
  assert.equal(onDay2.isMaxDrawdownHit, true, '5% max drawdown must NEVER reset daily');
});

// #28. Серверное время Binance (/api/v3/time) и расчёт clockSkewMs
await runTest(28, '[Доп. аудит] Синхронизация серверного времени Binance и фиксация расхождения часов', async () => {
  const serverNow = Date.parse('2026-11-21T12:00:00Z');
  const skewedLocalNow = serverNow - 10 * 60 * 1000; // Локальные часы отстают на 10 минут
  const candles = makeSyntheticCandles(220, 90000, 1800000, serverNow - 60000);
  const rawKlines = candles.map(c => [c.openTime, String(c.open), String(c.high), String(c.low), String(c.close), String(c.volume), c.closeTime]);
  const svc = new MarketDataService(async (url) => {
    if (url.includes('/api/v3/time')) return { ok: true, json: async () => ({ serverTime: serverNow }) };
    if (url.includes('/api/v3/ticker/price')) return { ok: true, json: async () => [{ symbol: 'BTCUSDT', price: '90000' }, { symbol: 'ETHUSDT', price: '3000' }] };
    return { ok: true, json: async () => rawKlines };
  });
  const res = await svc.fetchAllMarketData(skewedLocalNow);
  assert.equal(res.serverTimeMs, serverNow);
  assert.equal(res.fetchedAt, serverNow);
  assert.ok(res.clockSkewMs >= 9 * 60 * 1000);
});

// #29. Защита от повторного BUY в том же 30-минутном цикле
await runTest(29, '[Доп. аудит] Защита от повторного BUY в рамках одного и того же 30-минутного цикла', async () => {
  const ctx = baseCtx();
  const cycleKey = RiskAndSimulatorEngine.computeCycleKey('BTCUSDT', ctx.contextCandleCloseTime);
  const blocked = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.85,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500,
    reasoning: 'Другой текст обоснования в том же 30m цикле', invalid_conditions: 'Нет'
  }, { ...ctx, analyzedCycles: [cycleKey] });
  assert.equal(blocked.valid, false);
});

// #30. Защита от повреждённого JSON-бэкапа при импорте
await runTest(30, '[Доп. аудит] Отклонение повреждённых данных при импорте резервной копии JSON', async () => {
  const idb = new MockIndexedDB();
  const s = new StorageEngine(idb);
  await s.init();
  await assert.rejects(() => s.importAllData({ format: 'WRONG', accountState: { cash: 1000 } }));
  await assert.rejects(() => s.importAllData({ format: 'ATE_BACKUP_V1', accountState: { cash: -50 }, positions: [], journal: [], equityHistory: [] }));
  await assert.rejects(() => s.importAllData({ format: 'ATE_BACKUP_V1', accountState: { cash: 1000 }, positions: [{ id: 'bad', symbol: 'BTCUSDT', quantity: -1 }], journal: [], equityHistory: [] }));
});

// #31. Совместимость миграции со старого состояния v1.0 без потери данных
await runTest(31, '[Доп. аудит] Безопасная миграция состояния v1.0 без потери позиций и журнала', async () => {
  const idb = new MockIndexedDB();
  const s = new StorageEngine(idb);
  await s.init();
  // Сохраняем accountState формата старой v1.0 (без phase, maxObservedTimeMs, analyzedCycles)
  await s.setMeta('accountState', {
    cash: 950, peakEquity: 1010, experimentStartTime: 1700000000000,
    benchmarks: { startTime: 1700000000000, btcPrice0: 90000, ethPrice0: 3000, btcQty: 0.0111, ethQty: 0.333, mixBtcQty: 0.00555, mixEthQty: 0.1665 }
  });
  const app = new ArgonTraderApp({ storage: s });
  await app.loadPersistedState();
  assert.equal(app.accountState.cash, 950);
  assert.equal(app.accountState.phase, 'CALIBRATION');
  assert.equal(app.accountState.phaseStartedAt, 1700000000000);
  assert.ok(Array.isArray(app.accountState.analyzedCycles));
});


// =============================================================================
// НОВЫЕ 7 ТЕСТОВ ПО 4 ЗАМЕЧАНИЯМ АДРЕСНОЙ ДОРАБОТКИ (v1.0-final2)
// =============================================================================

// #32. Доработка №1a: Свеча входа с 1m суб-свечами (pre-entry игнорируется, пост-входная 1m ловит SL/TP)
await runTest(32, '[Доработка №1a] Свеча входа + 1m суб-свечи: pre-entry игнорируется, пост-входной SL срабатывает', async () => {
  const tOpen15m = Date.parse('2026-11-21T12:00:00Z');
  const entryTime = Date.parse('2026-11-21T12:03:20Z');
  const now = Date.parse('2026-11-21T12:16:00Z');
  const pos = {
    id: 'p_sub1m', symbol: 'BTCUSDT', status: 'OPEN', entryTime,
    entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36
  };
  const candle15m = [{ openTime: tOpen15m, closeTime: tOpen15m + 15 * 60000 - 1, open: 90000, high: 91000, low: 88000, close: 90500 }];

  // Суб-свеча 12:01 (ДО входа) имела low=88000 — она НЕ должна сработать!
  // Суб-свеча 12:03 (частичная свеча входа) закрылась на 90100 — в пределах диапазона.
  // Суб-свеча 12:05 (ПОСЛЕ входа) пробила SL=89000 (low=88800) и потом цена отскочила к 90500.
  const subCandles = [
    { openTime: Date.parse('2026-11-21T12:01:00Z'), closeTime: Date.parse('2026-11-21T12:01:59Z'), open: 89500, high: 90000, low: 88000, close: 89900 },
    { openTime: Date.parse('2026-11-21T12:03:00Z'), closeTime: Date.parse('2026-11-21T12:03:59Z'), open: 89900, high: 93000, low: 88000, close: 90100 },
    { openTime: Date.parse('2026-11-21T12:05:00Z'), closeTime: Date.parse('2026-11-21T12:05:59Z'), open: 90100, high: 90200, low: 88800, close: 90300 }
  ];
  const trig = RiskAndSimulatorEngine.inspectCandleTriggers(pos, candle15m, 90500, now, now, subCandles);
  assert.ok(trig && trig.triggered && trig.triggerType === 'STOP_LOSS', 'Post-entry 1m SL must trigger');
  assert.equal(trig.exitTime, Date.parse('2026-11-21T12:05:59Z'));

  // Если убрать 12:05 — pre-entry low в 12:01 и 12:03 НЕ вызывают ложного срабатывания
  const noTrig = RiskAndSimulatorEngine.inspectCandleTriggers(pos, candle15m, 90500, now, now, subCandles.slice(0, 2));
  assert.equal(noTrig, null);
});

// #33. Доработка №1b: Консервативный фолбэк по close закрытой свечи входа без 1m данных
await runTest(33, '[Доработка №1b] Фолбэк свечи входа без 1m: High/Low игнорируются, close <= SL / >= TP срабатывает', async () => {
  const tOpen15m = Date.parse('2026-11-21T12:00:00Z');
  const entryTime = Date.parse('2026-11-21T12:04:00Z');
  const now = Date.parse('2026-11-21T12:16:00Z');
  const pos = {
    id: 'p_fb', symbol: 'BTCUSDT', status: 'OPEN', entryTime,
    entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36
  };
  // Свеча входа закрылась на 88700 (гарантированно после входа!) -> SL срабатывает по 88700 * (1 - slippage)
  const closedBelowSL = [{ openTime: tOpen15m, closeTime: tOpen15m + 15 * 60000 - 1, open: 90000, high: 90500, low: 88500, close: 88700 }];
  const resSL = RiskAndSimulatorEngine.inspectCandleTriggers(pos, closedBelowSL, 89500, now, now, null);
  assert.ok(resSL && resSL.triggered && resSL.triggerType === 'STOP_LOSS');
  assert.ok(Math.abs(resSL.execExitPrice - 88700 * (1 - ATE_CONFIG.SLIPPAGE_RATE)) < 1e-6);

  // Свеча входа закрылась на 92700 (>= TP) -> консервативно TP по 92500 * (1 - slippage)
  const closedAboveTP = [{ openTime: tOpen15m, closeTime: tOpen15m + 15 * 60000 - 1, open: 90000, high: 93000, low: 89500, close: 92700 }];
  const resTP = RiskAndSimulatorEngine.inspectCandleTriggers(pos, closedAboveTP, 92700, now, now, null);
  assert.ok(resTP && resTP.triggered && resTP.triggerType === 'TAKE_PROFIT');
  assert.ok(Math.abs(resTP.execExitPrice - 92500 * (1 - ATE_CONFIG.SLIPPAGE_RATE)) < 1e-6);
});

// #34. Доработка №1c: Интеграция checkOpenPositionsTriggers с автоматической догрузкой 1m суб-свечей
await runTest(34, '[Доработка №1c] Автодогрузка 1m суб-свечей в checkOpenPositionsTriggers для свечи входа', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const entryTime = Date.parse('2026-11-21T12:03:00Z');
  const now = Date.parse('2026-11-21T12:16:00Z');
  let fetched1m = false;

  const mockMarket = {
    async fetchKlinesRange(sym, tf) {
      if (tf === '1m') {
        fetched1m = true;
        return [
          { openTime: Date.parse('2026-11-21T12:06:00Z'), closeTime: Date.parse('2026-11-21T12:06:59Z'), open: 90000, high: 90100, low: 88900, close: 89500, volume: 10 }
        ];
      }
      return [];
    }
  };

  const app = new ArgonTraderApp({ storage, marketService: mockMarket });
  await app.loadPersistedState();
  app.isConnected = true;
  app.isServerTimeSynced = true;
  app.lastFetchTimestamp = now;
  app.lastServerTimeMs = now;
  app._localAnchorMs = Date.now();
  app.marketData.BTCUSDT = {
    livePrice: 90500,
    klines: { '15m': [{ openTime: Date.parse('2026-11-21T12:00:00Z'), closeTime: Date.parse('2026-11-21T12:14:59Z'), open: 90000, high: 90600, low: 88900, close: 90500, volume: 100 }] },
    snapshots: {}
  };
  app.marketData.ETHUSDT = { livePrice: 3000, klines: {}, snapshots: {} };

  await storage.savePosition({
    id: 'p_int_1m', phase: 'CALIBRATION', symbol: 'BTCUSDT', status: 'OPEN',
    entryTime, lastCheckedCandleCloseTime: 0,
    entryPrice: 90045, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360.18, entryFee: 0.36
  });
  app.positions = await storage.getAllPositions();

  await app.checkOpenPositionsTriggers(now);
  assert.equal(fetched1m, true, '1m sub-candles must be requested for entry candle');
  assert.equal(app.positions[0].status, 'CLOSED', 'Position must be closed by 1m SL hit inside entry 15m candle');
});

// #35. Доработка №2: Усиленная валидация бэкапов и сохранность существующей БД при ошибке
await runTest(35, '[Доработка №2] Усиленная валидация JSON-бэкапа + неизменность существующей БД при отказе', async () => {
  const idb = new MockIndexedDB();
  const s = new StorageEngine(idb);
  await s.init();

  // Создаём реальное существующее состояние БД
  await s.setMeta('accountState', { cash: 888.88, peakEquity: 1000, phase: 'CALIBRATION' });
  await s.appendJournalEntry({ id: 'keep_me', timestamp: 1700000000000, phase: 'CALIBRATION', type: 'SIGNAL_HOLD', symbol: 'BTCUSDT', decision: 'HOLD', reason: 'Оригинал' });

  const validBase = () => ({
    format: 'ATE_BACKUP_V1',
    accountState: { cash: 1000, peakEquity: 1000, maxDrawdownRecorded: 0, phase: 'CALIBRATION', dailyBaseDate: '2026-11-21', dailyBaseEquity: 1000 },
    positions: [],
    journal: [],
    equityHistory: []
  });

  const invalidCases = [
    // Недопустимая фаза
    { ...validBase(), accountState: { ...validBase().accountState, phase: 'HACKED' } },
    // Неверный формат dailyBaseDate
    { ...validBase(), accountState: { ...validBase().accountState, dailyBaseDate: '21-11-2026' } },
    // Недопустимый тикер позиции
    { ...validBase(), positions: [{ id: 'p1', symbol: 'SOLUSDT', status: 'OPEN', entryTime: 1000, entryPrice: 100, stopLoss: 90, takeProfit: 120, quantity: 1, notionalCost: 100, entryFee: 0.1 }] },
    // Нарушена логика цен (stopLoss >= entryPrice)
    { ...validBase(), positions: [{ id: 'p1', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 1000, entryPrice: 90000, stopLoss: 91000, takeProfit: 92000, quantity: 0.001, notionalCost: 90, entryFee: 0.09 }] },
    // Закрытая позиция с exitTime < entryTime
    { ...validBase(), positions: [{ id: 'p1', symbol: 'BTCUSDT', status: 'CLOSED', entryTime: 5000, exitTime: 4000, entryPrice: 90000, exitPrice: 91000, stopLoss: 89000, takeProfit: 92000, quantity: 0.001, notionalCost: 90, entryFee: 0.09, realizedPnl: 1 }] },
    // Дублирование OPEN позиций по BTCUSDT
    { ...validBase(), positions: [
      { id: 'p1', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 1000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92000, quantity: 0.001, notionalCost: 90, entryFee: 0.09 },
      { id: 'p2', symbol: 'BTCUSDT', status: 'OPEN', entryTime: 2000, entryPrice: 90000, stopLoss: 89000, takeProfit: 92000, quantity: 0.001, notionalCost: 90, entryFee: 0.09 }
    ] },
    // Повреждённая equityHistory (отрицательный капитал)
    { ...validBase(), equityHistory: [{ timestamp: 1000, equity: -10, cash: 1000, btcVal: 1000, ethVal: 1000, mixVal: 1000 }] },
    // Направление SHORT в позиции
    { ...validBase(), positions: [{ id: 'p1', symbol: 'ETHUSDT', status: 'OPEN', side: 'SHORT', entryTime: 1000, entryPrice: 3000, stopLoss: 2900, takeProfit: 3200, quantity: 0.1, notionalCost: 300, entryFee: 0.3 }] }
  ];

  for (const bad of invalidCases) {
    await assert.rejects(() => s.importAllData(bad));
  }

  // Проверяем, что существующая база осталась 100% нетронутой!
  assert.equal((await s.getMeta('accountState')).cash, 888.88);
  const jrn = await s.getAllJournalEntries();
  assert.equal(jrn.length, 1);
  assert.equal(jrn[0].id, 'keep_me');
});

// #36. Доработка №3: Свежесть котировок и синхронизация серверного времени при запуске MAIN_EXPERIMENT
await runTest(36, '[Доработка №3] Блокировка startMainExperiment() при устаревших котировках или без серверного времени', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const t0 = Date.parse('2026-11-01T00:00:00Z');
  const tNow = t0 + 8 * ATE_CONFIG.DAY_MS;
  const app = new ArgonTraderApp({ storage });
  await app.loadPersistedState();
  app.isConnected = true;
  app.marketData.BTCUSDT.livePrice = 90000;
  app.marketData.ETHUSDT.livePrice = 3000;
  await app.ensurePhaseAndBenchmarksInitialized(t0);

  // Случай 1: isConnected = true, но серверное время не синхронизировано -> ОТКАЗ
  app.isServerTimeSynced = false;
  app.lastServerTimeMs = 0;
  app.lastFetchTimestamp = tNow;
  assert.equal(await app.startMainExperiment(true), false);
  assert.equal(app.accountState.phase, 'CALIBRATION');

  // Случай 2: серверное время синхронизировано, но котировка старше 5 минут -> ОТКАЗ
  app.isServerTimeSynced = true;
  app.lastServerTimeMs = tNow;
  app._localAnchorMs = Date.now();
  app.lastFetchTimestamp = tNow - (ATE_CONFIG.MAX_DATA_AGE_MS + 10000);
  assert.equal(await app.startMainExperiment(true), false);
  assert.equal(app.accountState.phase, 'CALIBRATION');

  // Случай 3: свежие котировки (< 5 мин) + синхронизированное серверное время -> УСПЕХ
  app.lastFetchTimestamp = tNow - 30000;
  assert.equal(await app.startMainExperiment(true), true);
  assert.equal(app.accountState.phase, 'MAIN_EXPERIMENT');
});

// #37. Доработка №4a: Потеря серверного времени + перевод локальных часов вперёд НЕ сбрасывают дневной лимит
await runTest(37, '[Доработка №4a] Потеря /api/v3/time + перевод локальных часов вперёд НЕ сбрасывают дневную базу', async () => {
  const day1 = Date.parse('2026-11-21T12:00:00Z');
  const fakeTomorrow = Date.parse('2026-11-22T02:00:00Z'); // Пользователь перевёл часы вперёд!

  const state = {
    cash: 984,
    peakEquity: 1000,
    dailyBaseDate: '2026-11-21',
    dailyBaseEquity: 1000,
    dailyLimitLockedDate: '2026-11-21',
    maxObservedTimeMs: day1
  };

  // При isServerTimeSynced: false даже дата «завтра» НЕ должна сбрасывать дневную базу!
  const m = RiskAndSimulatorEngine.computePortfolioMetrics(
    state, [], { BTCUSDT: 90000, ETHUSDT: 3000 }, fakeTomorrow, { isServerTimeSynced: false }
  );
  assert.equal(m.dailyBaseDate, '2026-11-21');
  assert.equal(m.dailyBaseEquity, 1000);
  assert.equal(m.isDailyLimitHit, true);
  assert.equal(m.isServerTimeSynced, false);
});

// #38. Доработка №4b: При потере серверного времени новые BUY блокируются, а SELL/HOLD доступны
await runTest(38, '[Доработка №4b] Блокировка новых BUY при потере серверного времени (SELL и HOLD остаются доступны)', async () => {
  const buySig = {
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.85,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500,
    reasoning: 'Тест без серверного времени', invalid_conditions: 'Нет'
  };
  const blockedBuy = RiskAndSimulatorEngine.evaluateSignal(buySig, { ...baseCtx(), isServerTimeSynced: false });
  assert.equal(blockedBuy.valid, false);

  const allowedHold = RiskAndSimulatorEngine.evaluateSignal(
    { symbol: 'BTCUSDT', decision: 'HOLD', confidence: 0.6, reasoning: 'Ожидание' },
    { ...baseCtx(), isServerTimeSynced: false }
  );
  assert.equal(allowedHold.valid, true);

  const openPos = { id: 'p_open', symbol: 'BTCUSDT', status: 'OPEN', quantity: 0.004, notionalCost: 360, entryFee: 0.36, entryPrice: 90000, stopLoss: 89000, takeProfit: 92500 };
  const allowedSell = RiskAndSimulatorEngine.evaluateSignal(
    { symbol: 'BTCUSDT', decision: 'SELL', confidence: 0.8, reasoning: 'Защитный выход' },
    { ...baseCtx(), isServerTimeSynced: false, openPositions: [openPos] }
  );
  assert.equal(allowedSell.valid, true);

  // После восстановления серверного времени BUY снова разрешён
  const restoredBuy = RiskAndSimulatorEngine.evaluateSignal(buySig, { ...baseCtx(), isServerTimeSynced: true });
  assert.equal(restoredBuy.valid, true);
});


// =============================================================================
// НОВЫЕ 4 ТЕСТА ФИНАЛЬНОЙ АДРЕСНОЙ ДОРАБОТКИ (v1.0-final3)
// =============================================================================

// #39. Перевод системных часов Date.now() вперёд (+2 дня) и назад (-2 дня) при активной синхронизации Binance
await runTest(39, '[Финал №1a] Перевод системных часов Date.now() вперёд/назад не искажает _getNowMs() и фазы', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const serverT0 = Date.parse('2026-11-21T10:00:00Z');
  let monoClock = 1000.0; // имитация performance.now()
  const app = new ArgonTraderApp({ storage, monotonicNow: () => monoClock });
  await app.loadPersistedState();
  app.accountState.dailyBaseDate = '2026-11-21';
  app.accountState.dailyBaseEquity = 1000;
  app.accountState.cash = 984;
  app.accountState.dailyLimitLockedDate = '2026-11-21';
  app.accountState.maxObservedTimeMs = serverT0;
  app.accountState.phase = 'MAIN_EXPERIMENT';
  app.accountState.phaseStartedAt = serverT0;

  assert.equal(app._setServerTimeAnchor(serverT0), true);
  assert.equal(app._getNowMs(), serverT0);

  // Прошло 45 секунд по монотонному таймеру, но системные часы Date.now() переведены вперёд на +35 дней!
  const origDateNow = Date.now;
  try {
    monoClock += 45000;
    Date.now = () => serverT0 + 35 * 86400000;
    assert.equal(app._getNowMs(), serverT0 + 45000, '_getNowMs() must follow monotonic timer, not Date.now()');
    const mFwd = app.getPortfolioMetrics();
    assert.equal(mFwd.dailyBaseDate, '2026-11-21', 'Forward Date.now() tamper must not reset dailyBaseDate');
    assert.equal(mFwd.isDailyLimitHit, true);
    const psFwd = RiskAndSimulatorEngine.computePhaseStatus(app.accountState, app._getNowMs());
    assert.equal(psFwd.phase, 'MAIN_EXPERIMENT', 'Forward Date.now() tamper must not expire 30-day phase');

    // Теперь системные часы Date.now() переведены назад на -5 дней, а по монотонному таймеру прошло ещё +15 сек
    monoClock += 15000;
    Date.now = () => serverT0 - 5 * 86400000;
    assert.equal(app._getNowMs(), serverT0 + 60000, '_getNowMs() must stay strictly monotonic on backward Date.now()');
  } finally {
    Date.now = origDateNow;
  }
});

// #40. Потеря серверного времени / недоступность performance.now() и последующее восстановление синхронизации
await runTest(40, '[Финал №1b] Потеря серверного времени / монотонного таймера → безопасный режим → восстановление', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const serverT0 = Date.parse('2026-11-21T12:00:00Z');
  let monoClock = 5000;
  let monoAvailable = true;
  let serverTimeOk = true;
  let currentServerT = serverT0;

  const candles = makeSyntheticCandles(220, 90000, 1800000, serverT0 - 60000);
  const rawKlines = candles.map(c => [c.openTime, String(c.open), String(c.high), String(c.low), String(c.close), String(c.volume), c.closeTime]);

  const mockMarket = new MarketDataService(async (url) => {
    if (url.includes('/api/v3/time')) {
      if (!serverTimeOk) throw new Error('Time endpoint unavailable');
      return { ok: true, json: async () => ({ serverTime: currentServerT }) };
    }
    if (url.includes('/api/v3/ticker/price')) {
      return { ok: true, json: async () => [{ symbol: 'BTCUSDT', price: '90000' }, { symbol: 'ETHUSDT', price: '3000' }] };
    }
    return { ok: true, json: async () => rawKlines };
  });

  const app = new ArgonTraderApp({
    storage,
    marketService: mockMarket,
    monotonicNow: () => (monoAvailable ? monoClock : null)
  });
  await app.loadPersistedState();

  // 1. Успешная первичная синхронизация
  await app.refreshMarketData(false);
  assert.equal(app.isServerTimeSynced, true);
  assert.equal(app._serverAnchorMs, serverT0);
  assert.equal(app._monotonicAnchorMs, 5000);

  // 2. Потеря /api/v3/time -> безопасный режим
  serverTimeOk = false;
  await app.refreshMarketData(false);
  assert.equal(app.isServerTimeSynced, false);
  const buyBlocked = RiskAndSimulatorEngine.evaluateSignal({
    symbol: 'BTCUSDT', decision: 'BUY', confidence: 0.85,
    entry_price: 90000, stop_loss: 89000, take_profit: 92500, reasoning: 'Тест', invalid_conditions: 'Нет'
  }, { ...baseCtx(), isServerTimeSynced: app.isServerTimeSynced });
  assert.equal(buyBlocked.valid, false);

  // 3. Недоступность монотонного таймера даже при доступном /api/v3/time -> безопасный режим
  serverTimeOk = true;
  monoAvailable = false;
  await app.refreshMarketData(false);
  assert.equal(app.isServerTimeSynced, false);

  // 4. Восстановление обоих источников -> обновление обеих опорных точек
  monoAvailable = true;
  monoClock = 25000;
  currentServerT = serverT0 + 120000;
  await app.refreshMarketData(false);
  assert.equal(app.isServerTimeSynced, true);
  assert.equal(app._serverAnchorMs, serverT0 + 120000);
  assert.equal(app._monotonicAnchorMs, 25000);
  monoClock = 35000;
  assert.equal(app._getNowMs(), serverT0 + 130000);
});

// #41. Ошибка загрузки 1m свечей / неполные данные -> повторная загрузка и срабатывание SL внутри свечи входа
await runTest(41, '[Финал №2a] Ошибка и неполнота 1m свечи входа: lastChecked не сдвигается, повторный запрос ловит SL', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const t15mOpen = Date.parse('2026-11-21T12:00:00Z');
  const t15mClose = Date.parse('2026-11-21T12:14:59Z');
  const entryTime = Date.parse('2026-11-21T12:03:20Z');
  const now = Date.parse('2026-11-21T12:16:00Z');

  let callCount = 0;
  const mockMarket = {
    async fetchKlinesRange(sym, tf) {
      if (tf !== '1m') return [];
      callCount++;
      if (callCount === 1) {
        // 1-я попытка: сетевая ошибка
        throw new Error('Temporary 1m fetch network error');
      }
      if (callCount === 2) {
        // 2-я попытка: неполные данные (только минута до входа 12:02, нет пост-входного участка до 12:14)
        return [
          { openTime: Date.parse('2026-11-21T12:02:00Z'), closeTime: Date.parse('2026-11-21T12:02:59Z'), open: 89500, high: 90000, low: 88000, close: 89900, volume: 10 }
        ];
      }
      // 3-я попытка: полные 1m данные, где в 12:07 (после входа!) пробит SL 89000
      return [
        { openTime: Date.parse('2026-11-21T12:03:00Z'), closeTime: Date.parse('2026-11-21T12:03:59Z'), open: 89900, high: 93000, low: 88000, close: 90100, volume: 10 },
        { openTime: Date.parse('2026-11-21T12:04:00Z'), closeTime: Date.parse('2026-11-21T12:04:59Z'), open: 90100, high: 90200, low: 89900, close: 90000, volume: 10 },
        { openTime: Date.parse('2026-11-21T12:07:00Z'), closeTime: Date.parse('2026-11-21T12:07:59Z'), open: 90000, high: 90100, low: 88800, close: 89600, volume: 10 },
        { openTime: Date.parse('2026-11-21T12:14:00Z'), closeTime: Date.parse('2026-11-21T12:14:59Z'), open: 90400, high: 90600, low: 90300, close: 90500, volume: 10 }
      ];
    }
  };

  const app = new ArgonTraderApp({ storage, marketService: mockMarket });
  await app.loadPersistedState();
  app.isConnected = true;
  app._setServerTimeAnchor(now);
  app.lastFetchTimestamp = now;
  app.marketData.BTCUSDT = {
    livePrice: 90500,
    klines: { '15m': [{ openTime: t15mOpen, closeTime: t15mClose, open: 90000, high: 90600, low: 88000, close: 90500, volume: 100 }] },
    snapshots: {}
  };
  app.marketData.ETHUSDT = { livePrice: 3000, klines: {}, snapshots: {} };

  await storage.savePosition({
    id: 'p_retry_1m', phase: 'CALIBRATION', symbol: 'BTCUSDT', status: 'OPEN',
    entryTime, lastCheckedCandleCloseTime: 0, entryCandleVerified: false,
    entryPrice: 90045, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360.18, entryFee: 0.36
  });
  app.positions = await storage.getAllPositions();

  // Попытка 1 (ошибка): позиция открыта, lastCheckedCandleCloseTime НЕ обновлён!
  await app.checkOpenPositionsTriggers(now);
  assert.equal(app.positions[0].status, 'OPEN');
  assert.equal(app.positions[0].lastCheckedCandleCloseTime, 0);
  assert.equal(Boolean(app.positions[0].entryCandleVerified), false);

  // Попытка 2 (неполные 1m): pre-entry low в 12:02 не сработал, lastCheckedCandleCloseTime всё ещё НЕ обновлён!
  await app.checkOpenPositionsTriggers(now);
  assert.equal(app.positions[0].status, 'OPEN');
  assert.equal(app.positions[0].lastCheckedCandleCloseTime, 0);
  assert.equal(Boolean(app.positions[0].entryCandleVerified), false);

  // Попытка 3 (полные 1m): повторный запрос успешно находит пост-входной SL в 12:07 и закрывает позицию!
  await app.checkOpenPositionsTriggers(now);
  assert.equal(callCount, 3);
  assert.equal(app.positions[0].status, 'CLOSED');
  assert.ok(app.positions[0].closeReason.includes('STOP_LOSS'));
});

// #42. Защита от двойного закрытия и двойного учёта PnL при повторных проверках
await runTest(42, '[Финал №2b] Отсутствие двойного закрытия и двойного учёта PnL при повторной проверке', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const entryTime = Date.parse('2026-11-21T12:03:00Z');
  const now = Date.parse('2026-11-21T12:16:00Z');
  const mockMarket = {
    async fetchKlinesRange(sym, tf) {
      if (tf === '1m') {
        return [
          { openTime: Date.parse('2026-11-21T12:05:00Z'), closeTime: Date.parse('2026-11-21T12:05:59Z'), open: 90100, high: 92600, low: 90000, close: 92550, volume: 10 },
          { openTime: Date.parse('2026-11-21T12:14:00Z'), closeTime: Date.parse('2026-11-21T12:14:59Z'), open: 92500, high: 92600, low: 92400, close: 92500, volume: 10 }
        ];
      }
      return [];
    }
  };

  const app = new ArgonTraderApp({ storage, marketService: mockMarket });
  await app.loadPersistedState();
  app.accountState.cash = 639.46; // 1000 - 360.18 - 0.36
  app.isConnected = true;
  app._setServerTimeAnchor(now);
  app.lastFetchTimestamp = now;
  app.marketData.BTCUSDT = {
    livePrice: 92500,
    klines: { '15m': [{ openTime: Date.parse('2026-11-21T12:00:00Z'), closeTime: Date.parse('2026-11-21T12:14:59Z'), open: 90000, high: 92600, low: 89900, close: 92500, volume: 100 }] },
    snapshots: {}
  };
  app.marketData.ETHUSDT = { livePrice: 3000, klines: {}, snapshots: {} };

  const pos = {
    id: 'p_no_dup_close', phase: 'CALIBRATION', symbol: 'BTCUSDT', status: 'OPEN',
    entryTime, lastCheckedCandleCloseTime: 0, entryCandleVerified: false,
    entryPrice: 90045, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360.18, entryFee: 0.36
  };
  await storage.savePosition(pos);
  app.positions = await storage.getAllPositions();

  // Первая проверка закрывает позицию по TP
  await app.checkOpenPositionsTriggers(now);
  const cashAfterFirst = app.accountState.cash;
  const closeEntriesFirst = app.journal.filter(j => j.type === 'TRADE_CLOSE_AUTO').length;
  assert.equal(app.positions[0].status, 'CLOSED');
  assert.equal(closeEntriesFirst, 1);

  // Повторная проверка и прямая попытка повторно закрыть уже закрытую позицию не меняют баланс и журнал
  await app.checkOpenPositionsTriggers(now);
  const dupAttempt = await app._executeClosePosition(pos, 92500, now, 'DUP_CLOSE');
  assert.equal(dupAttempt, null);
  assert.equal(app.accountState.cash, cashAfterFirst);
  assert.equal(app.journal.filter(j => j.type === 'TRADE_CLOSE_AUTO').length, 1);
});


// =============================================================================
// НОВЫЕ 2 ТЕСТА: НЕПРЕРЫВНОСТЬ 1m ПОКРЫТИЯ СВЕЧИ ВХОДА (v1.0-final4)
// =============================================================================

// #43. Пропуск промежуточной 1m свечи (при наличии начала и конца) -> неполные данные -> повторная догрузка ловит SL
await runTest(43, '[Финал4 №1] Пропуск промежуточной 1m свечи не помечает участок проверенным; догрузка ловит SL', async () => {
  const idb = new MockIndexedDB();
  const storage = new StorageEngine(idb);
  await storage.init();

  const t15mOpen = Date.parse('2026-11-21T12:00:00Z');
  const t15mClose = Date.parse('2026-11-21T12:14:59Z');
  const entryTime = Date.parse('2026-11-21T12:03:20Z');
  const now = Date.parse('2026-11-21T12:16:00Z');

  // Строим все 12 минутных свечей 12:03..12:14 (в 12:08 пробит SL=89000, остальные нейтральные)
  const full1m = [];
  for (let m = 3; m <= 14; m++) {
    const o = Date.parse(`2026-11-21T12:${String(m).padStart(2, '0')}:00Z`);
    const isGapSlMinute = (m === 8);
    full1m.push({
      openTime: o,
      closeTime: o + 59999,
      open: 90100,
      high: m === 3 ? 93000 : 90300,   // pre-entry High/Low в минуте входа 12:03 должны игнорироваться
      low: m === 3 ? 88000 : (isGapSlMinute ? 88700 : 89900),
      close: 90150,
      volume: 10
    });
  }
  // В 1-й попытке начало (12:03) и конец (12:14) присутствуют, но отсутствует промежуточная минута 12:08!
  const withGap1m = full1m.filter(c => c.openTime !== Date.parse('2026-11-21T12:08:00Z'));

  let attempt = 0;
  const mockMarket = {
    async fetchKlinesRange(sym, tf) {
      if (tf !== '1m') return [];
      attempt++;
      return attempt === 1 ? withGap1m : full1m;
    }
  };

  const app = new ArgonTraderApp({ storage, marketService: mockMarket });
  await app.loadPersistedState();
  app.isConnected = true;
  app._setServerTimeAnchor(now);
  app.lastFetchTimestamp = now;
  app.marketData.BTCUSDT = {
    livePrice: 90200,
    klines: { '15m': [{ openTime: t15mOpen, closeTime: t15mClose, open: 90000, high: 93000, low: 88000, close: 90200, volume: 100 }] },
    snapshots: {}
  };
  app.marketData.ETHUSDT = { livePrice: 3000, klines: {}, snapshots: {} };

  await storage.savePosition({
    id: 'p_mid_gap', phase: 'CALIBRATION', symbol: 'BTCUSDT', status: 'OPEN',
    entryTime, lastCheckedCandleCloseTime: 0, entryCandleVerified: false,
    entryPrice: 90045, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360.18, entryFee: 0.36
  });
  app.positions = await storage.getAllPositions();

  // Попытка 1: пропущена 12:08 -> участок НЕ считается проверенным, lastCheckedCandleCloseTime остаётся 0
  await app.checkOpenPositionsTriggers(now);
  assert.equal(app.positions[0].status, 'OPEN');
  assert.equal(Boolean(app.positions[0].entryCandleVerified), false, 'Gap in middle 1m candle must NOT verify entry candle');
  assert.equal(app.positions[0].lastCheckedCandleCloseTime, 0, 'lastCheckedCandleCloseTime must NOT advance on gap');

  // Попытка 2: догрузились все непрерывные 1m свечи (включая 12:08) -> SL обнаружен и позиция закрыта ровно 1 раз
  await app.checkOpenPositionsTriggers(now);
  assert.equal(attempt, 2);
  assert.equal(app.positions[0].status, 'CLOSED');
  assert.ok(app.positions[0].closeReason.includes('STOP_LOSS'));
  assert.equal(app.journal.filter(j => j.type === 'TRADE_CLOSE_AUTO').length, 1);

  // Повторный вызов не создаёт двойного закрытия
  const cashAfterClose = app.accountState.cash;
  await app.checkOpenPositionsTriggers(now);
  assert.equal(app.accountState.cash, cashAfterClose);
  assert.equal(app.journal.filter(j => j.type === 'TRADE_CLOSE_AUTO').length, 1);
});

// #44. Граничные случаи непрерывности: минута самого входа и последняя минута 15m интервала
await runTest(44, '[Финал4 №2] Граничные случаи: минута входа (12:03) и последняя минута 15m (12:14)', async () => {
  const entry15mEnd = Date.parse('2026-11-21T12:15:00Z');
  const now = Date.parse('2026-11-21T12:16:00Z');

  // 1) Вход в 12:03:20 — если отсутствует сама минута входа 12:03 (есть только 12:04..12:14) -> неполные данные!
  const only1204to1214 = [];
  for (let m = 4; m <= 14; m++) {
    const o = Date.parse(`2026-11-21T12:${String(m).padStart(2, '0')}:00Z`);
    only1204to1214.push({ openTime: o, closeTime: o + 59999, open: 90000, high: 90100, low: 89900, close: 90050, volume: 5 });
  }
  assert.equal(ArgonTraderApp.hasContinuous1mCoverage(only1204to1214, Date.parse('2026-11-21T12:03:20Z'), entry15mEnd, now), false);

  // Добавляем минуту входа 12:03 -> непрерывное покрытие 12:03..12:14 -> true!
  const full1203to1214 = [
    { openTime: Date.parse('2026-11-21T12:03:00Z'), closeTime: Date.parse('2026-11-21T12:03:59Z'), open: 90000, high: 95000, low: 85000, close: 90050, volume: 5 },
    ...only1204to1214
  ];
  assert.equal(ArgonTraderApp.hasContinuous1mCoverage(full1203to1214, Date.parse('2026-11-21T12:03:20Z'), entry15mEnd, now), true);

  // 2) Вход в последнюю минуту 15m интервала (12:14:25):
  const lastMinEntry = Date.parse('2026-11-21T12:14:25Z');
  const only1213 = [{ openTime: Date.parse('2026-11-21T12:13:00Z'), closeTime: Date.parse('2026-11-21T12:13:59Z'), open: 90000, high: 90100, low: 89900, close: 90000, volume: 5 }];
  const with1214 = [{ openTime: Date.parse('2026-11-21T12:14:00Z'), closeTime: Date.parse('2026-11-21T12:14:59Z'), open: 90000, high: 95000, low: 85000, close: 90050, volume: 5 }];
  assert.equal(ArgonTraderApp.hasContinuous1mCoverage(only1213, lastMinEntry, entry15mEnd, now), false);
  assert.equal(ArgonTraderApp.hasContinuous1mCoverage(with1214, lastMinEntry, entry15mEnd, now), true);
  // До закрытия 15m свечи (12:14:50 < 12:15:00) участок ещё не завершён -> false
  assert.equal(ArgonTraderApp.hasContinuous1mCoverage(with1214, lastMinEntry, entry15mEnd, Date.parse('2026-11-21T12:14:50Z')), false);

  // В последней минуте 12:14 pre-entry High/Low игнорируются, а close <= SL срабатывает консервативно
  const posLastMin = { id: 'p_last', symbol: 'BTCUSDT', status: 'OPEN', entryTime: lastMinEntry, entryPrice: 90000, stopLoss: 89000, takeProfit: 92500, quantity: 0.004, notionalCost: 360, entryFee: 0.36 };
  assert.equal(RiskAndSimulatorEngine.inspectCandleTriggers(posLastMin, [], 90050, now, now, with1214), null);
  const with1214SlClose = [{ openTime: Date.parse('2026-11-21T12:14:00Z'), closeTime: Date.parse('2026-11-21T12:14:59Z'), open: 90000, high: 90200, low: 88500, close: 88800, volume: 5 }];
  const slTrig = RiskAndSimulatorEngine.inspectCandleTriggers(posLastMin, [], 89500, now, now, with1214SlClose);
  assert.ok(slTrig && slTrig.triggered && slTrig.triggerType === 'STOP_LOSS');
});

const passed = results.filter(r => r.ok).length;
console.log(`\n=== SUMMARY: ${passed} / ${results.length} PASSED ===`);
if (passed !== results.length) {
  process.exit(1);
}
