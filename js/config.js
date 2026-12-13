/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0
 * Неизменяемые параметры исследовательского эксперимента.
 * Ни ИИ-модель, ни пользовательский интерфейс не могут переопределить эти ограничения.
 */
(function (root) {
  'use strict';

  const ATE_CONFIG = Object.freeze({
    VERSION: '1.0.0-final4',
    INITIAL_CAPITAL: 1000.0,               // 1000 USDT
    SYMBOLS: Object.freeze(['BTCUSDT', 'ETHUSDT']),
    MARKET_TYPE: 'SPOT',
    DIRECTION: 'LONG_ONLY',
    LEVERAGE_ALLOWED: false,
    ANALYSIS_INTERVAL_MS: 30 * 60 * 1000,  // 30 минут
    MAX_RISK_PER_TRADE: 0.005,             // 0.5% капитала
    MAX_TOTAL_OPEN_RISK: 0.01,             // 1.0% совокупный открытый риск
    MAX_DAILY_LOSS: 0.015,                 // 1.5% дневной лимит убытка (от базы UTC-суток)
    MAX_DRAWDOWN: 0.05,                    // 5.0% максимальная просадка (от исторического пика)
    MIN_RR_RATIO: 1.5,                     // Минимальное ЧИСТОЕ R:R = 1:1.5 (после комиссий и проскальзывания)
    FEE_RATE: 0.001,                       // 0.1% комиссия Binance Spot
    SLIPPAGE_RATE: 0.0005,                 // 0.05% консервативное проскальзывание
    CALIBRATION_DAYS: 7,                   // 7 дней калибровки
    MAIN_EXPERIMENT_DAYS: 30,              // 30 дней основного эксперимента
    DAY_MS: 24 * 60 * 60 * 1000,
    PHASES: Object.freeze({
      CALIBRATION: 'CALIBRATION',
      MAIN_EXPERIMENT: 'MAIN_EXPERIMENT',
      COMPLETED: 'COMPLETED'
    }),
    MAX_DATA_AGE_MS: 5 * 60 * 1000,        // 5 минут — порог устаревания котировки
    MAX_CLOCK_SKEW_MS: 2 * 60 * 1000,      // 2 минуты — порог предупреждения о расхождении часов
    MAX_ENTRY_DEVIATION_PCT: 0.015,        // 1.5% макс. отклонение от текущей цены
    MIN_ORDER_NOTIONAL_USDT: 5.0,          // Минимальный виртуальный ордер
    TIMEFRAMES: Object.freeze(['15m', '30m', '1h', '4h']),
    ANALYSIS_TIMEFRAMES: Object.freeze(['30m', '1h', '4h']),
    DB_NAME: 'ArgonTraderExperimentDB_v1',
    DB_VERSION: 2,
    API_ENDPOINTS: Object.freeze([
      'https://data-api.binance.vision',
      'https://api.binance.com',
      'https://api1.binance.com',
      'https://api3.binance.com'
    ])
  });

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ATE_CONFIG };
  } else {
    root.ATE_CONFIG = ATE_CONFIG;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
