/* ============================================================
   storage.js — нормализация данных, миграция старого localStorage
   и локальный кэш. Источник истины для общей игры — Firebase.
   Сессионная подсказка хранится в sessionStorage; Firebase Auth
   остаётся главным источником идентичности.

   Статусы раунда:
     draft    — черновик, игрокам не виден;
     active   — опубликован, идёт торговля;
     finished — завершён, изменения цен сохранены.
   ============================================================ */

const DB_KEY = 'birzha_state_v1';
const SESSION_KEY = 'birzha_session_v1';
const SEED_CLEANUP_VERSION = 1;

/** Генератор уникального ID. */
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Новая игра начинается с пустым рынком и без раундов. */
function defaultState() {
  return {
    stocks: [],
    rounds: [],
    currentRoundId: null,
    players: [],
    startingBalance: 10000,
    seedCleanupVersion: SEED_CLEANUP_VERSION
  };
}

const LEGACY_DEMO_STOCKS = [
  { name: 'ТехноПром', price: 120 },
  { name: 'Нефтянка', price: 85 },
  { name: 'ФинБанк', price: 200 },
  { name: 'АгроХолдинг', price: 45 },
  { name: 'ЭнергоСеть', price: 150 }
];

// Заготовленные названия из предыдущего демо-релиза. Удаляются только
// старые черновики с этими именами; пользовательские раунды сохраняются.
const LEGACY_DEMO_ROUND_TITLES = new Set([
  'Крупный контракт и цифровой сервис',
  'Нефтяное месторождение и неурожай',
  'Сбой в банке и новый энергоконтракт',
  'Проверка качества и рост экспорта',
  'Ремонт добычи и высокий спрос на энергию',
  'Поставки сырья и новая программа банка',
  'Новый процессор и аварийные работы',
  'Удачный сезон и большой урожай',
  'Проверка регулятора и отзыв устройства',
  'Расширение электросети и снижение добычи'
]);

const LEGACY_STARTER_NEWS = new Set([
  'ТехноПром выиграл крупный контракт на поставку оборудования. Аналитики ждут роста выручки.',
  'Нефтянка сообщила о временном снижении добычи из-за ремонта на месторождении.'
]);

/**
 * Удаляет только демонстрационные акции/черновики, созданные прежней версией.
 * Если у игрока остались эти акции, их стоимость возвращается деньгами по
 * последней цене. Пользовательские акции, сделки и другие раунды сохраняются.
 */
function removeLegacyDemoContent(state) {
  if (Number(state.seedCleanupVersion) >= SEED_CLEANUP_VERSION) return state;

  const demoByName = new Map(LEGACY_DEMO_STOCKS.map(stock => [stock.name, stock]));
  const demoStockIds = new Set(state.stocks.filter(stock => {
    const demo = demoByName.get(stock.name);
    const firstPoint = Array.isArray(stock.history) ? stock.history[0] : null;
    return Boolean(demo && firstPoint &&
      Number(firstPoint.round) === 0 && Number(firstPoint.price) === demo.price);
  }).map(stock => stock.id));

  // Опознаём старый автоматически созданный активный раунд №1 до очистки новостей.
  const oldStarterRound = state.rounds.find(round =>
    round.status === 'active' && Number(round.number) === 1 &&
    round.news.length === 2 &&
    round.news.every(news => LEGACY_STARTER_NEWS.has(news.text) && demoStockIds.has(news.stockId))
  );

  const active = state.rounds.find(round => round.id === state.currentRoundId && round.status === 'active');
  const latestFinishedNumber = state.rounds
    .filter(round => round.status === 'finished')
    .reduce((max, round) => Math.max(max, Number(round.number) || 0), 0);
  const liquidationRound = active?.number || latestFinishedNumber;

  // Выкупаем остатки демонстрационных акций по текущей цене, чтобы портфель не обесценился.
  state.players.forEach(player => {
    demoStockIds.forEach(stockId => {
      const holding = player.portfolio?.[stockId];
      const stock = state.stocks.find(item => item.id === stockId);
      if (!holding || !stock || !(Number(holding.shares) > 0)) return;
      const shares = Number(holding.shares);
      const total = Math.round(Number(stock.price) * shares * 100) / 100;
      player.balance = Math.round((Number(player.balance) + total) * 100) / 100;
      delete player.portfolio[stockId];
      player.deals.push({
        id: uid(), round: liquidationRound, stockId,
        type: 'liquidation', shares, price: Number(stock.price), total,
        date: new Date().toISOString(), note: 'Удаление стартовой демонстрационной акции'
      });
    });
  });

  state.stocks = state.stocks.filter(stock => !demoStockIds.has(stock.id));

  // Удаляем предварительно созданные демонстрационные черновики и старый
  // стартовый раунд, но сохраняем опубликованную историю других раундов.
  state.rounds = state.rounds.filter(round => {
    if (oldStarterRound && round.id === oldStarterRound.id) return false;
    return !(round.status === 'draft' && LEGACY_DEMO_ROUND_TITLES.has(round.title));
  });

  // У оставшихся пользовательских черновиков/активного раунда удаляем только
  // новости, которые ссылались на демо-акции; опубликованную историю не трогаем.
  state.rounds.forEach(round => {
    if (round.status === 'draft' || round.status === 'active') {
      round.news = round.news.filter(news => !demoStockIds.has(news.stockId));
    }
  });

  if (oldStarterRound && state.currentRoundId === oldStarterRound.id) state.currentRoundId = null;
  state.seedCleanupVersion = SEED_CLEANUP_VERSION;
  return state;
}

/** Нормализует структуру состояния и мягко мигрирует новости старой версии. */
function normalizeState(state) {
  if (!state || typeof state !== 'object') return defaultState();
  state.stocks = Array.isArray(state.stocks) ? state.stocks : [];
  state.rounds = Array.isArray(state.rounds) ? state.rounds : [];
  state.players = Array.isArray(state.players) ? state.players : [];
  state.startingBalance = Number(state.startingBalance) > 0 ? Number(state.startingBalance) : 10000;
  // Remove the old plaintext demo password from any local cache that is loaded.
  delete state.adminPassword;

  state.stocks.forEach(stock => {
    if (!Array.isArray(stock.history)) stock.history = [];
    if (!Number.isFinite(Number(stock.price))) stock.price = 1;
  });

  state.players.forEach(player => {
    if (!player.portfolio || typeof player.portfolio !== 'object') player.portfolio = {};
    if (!Array.isArray(player.deals)) player.deals = [];
  });

  state.rounds.forEach(round => {
    round.number = Number(round.number) || 1;
    round.title = String(round.title || `Раунд ${round.number}`);
    round.durationMinutes = Number(round.durationMinutes) || 0;
    round.news = Array.isArray(round.news) ? round.news : [];

    if (!['draft', 'active', 'finished'].includes(round.status)) {
      round.status = round.finishedAt ? 'finished' : (round.id === state.currentRoundId ? 'active' : 'draft');
    }

    round.news.forEach(news => {
      const hasTargetPrice = news.changeMode === 'target' &&
        Number.isFinite(Number(news.targetPrice)) && Number(news.targetPrice) > 0;
      if (hasTargetPrice) {
        news.changeMode = 'target';
        news.targetPrice = Number(news.targetPrice);
        news.changePct = 0;
        news.direction = 'target';
        return;
      }

      news.changeMode = 'percent';
      // В старой версии влияние было случайным: мигрируем в постоянные значения.
      if (!Number.isFinite(Number(news.changePct))) {
        const magnitude = news.strength === 'strong' ? 15 : 5;
        news.changePct = news.direction === 'up' ? magnitude : news.direction === 'down' ? -magnitude : 0;
      } else {
        news.changePct = Number(news.changePct);
      }
      news.direction = news.changePct > 0 ? 'up' : news.changePct < 0 ? 'down' : 'neutral';
    });
  });

  removeLegacyDemoContent(state);

  // Старое поле тикера больше не используется: удаляем его из сохранённых данных.
  state.stocks.forEach(stock => { delete stock.ticker; });
  state.rounds.forEach(round => {
    if (Array.isArray(round.priceChanges)) round.priceChanges.forEach(change => { delete change.ticker; });
  });

  // В игре может быть только один активный раунд.
  let activeRound = state.rounds.find(round => round.id === state.currentRoundId && round.status === 'active');
  if (!activeRound) activeRound = state.rounds.find(round => round.status === 'active') || null;
  state.rounds.forEach(round => {
    if (round.status === 'active' && round !== activeRound) round.status = 'draft';
  });
  state.currentRoundId = activeRound ? activeRound.id : null;
  if (Number(state.seedCleanupVersion) < SEED_CLEANUP_VERSION) state.seedCleanupVersion = SEED_CLEANUP_VERSION;
  return state;
}

/** Чтение локального кэша и миграция старой схемы; общая игра использует Firebase. */
function loadState() {
  try {
    const raw = localStorage.getItem(DB_KEY);
    if (!raw) {
      const fresh = defaultState();
      saveState(fresh);
      return fresh;
    }
    const normalized = normalizeState(JSON.parse(raw));
    saveState(normalized);
    return normalized;
  } catch (error) {
    console.error('Ошибка загрузки состояния:', error);
    const fresh = defaultState();
    saveState(fresh);
    return fresh;
  }
}

/** Сохранение состояния в localStorage. */
function saveState(state) {
  localStorage.setItem(DB_KEY, JSON.stringify(state));
}

/** Полный сброс игры к пустому рынку без акций и раундов. */
function resetState() {
  const fresh = defaultState();
  saveState(fresh);
  return fresh;
}

/** Сессия живёт только в текущей вкладке браузера. */
function getSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function setSession(session) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}
function clearSession() {
  sessionStorage.removeItem(SESSION_KEY);
}
