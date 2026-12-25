/* ============================================================
   app.js — интерфейс и обработчики событий
   Весь UI строится на чистом JavaScript без библиотек.
   ============================================================ */

let appState = defaultState(); // Remote Firebase data replaces this empty view after sign-in.
let session = null;
let currentView = 'market';
let toastTimeout = null;
let cloudUnsubscribe = null;
let cloudStateReady = false;
let authActivationUid = null;
const CLOUD_LOGOUT_KEY = 'birzha_cloud_logged_out';

/* ---------- Общие помощники ---------- */
function playerForSession() {
  if (!session || session.role !== 'player') return null;
  return appState.players.find(player => player.id === session.playerId) || null;
}

function signedMoney(value) {
  const number = Number(value) || 0;
  const sign = number > 0 ? '+' : number < 0 ? '−' : '';
  return `${sign}${fmtMoney(Math.abs(number))}`;
}

function signedPercent(value) {
  const number = Number(value) || 0;
  const magnitude = Math.abs(number).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  const sign = number > 0 ? '+' : number < 0 ? '−' : '';
  return `${sign}${magnitude}%`;
}

function pnlClass(value) {
  return value > 0 ? 'positive' : value < 0 ? 'negative' : '';
}

function dateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
}

function showToast(message, type = 'success') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast ${type}`;
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toast.classList.add('hidden'), 3600);
}

function setCloudStatus(message, type = 'info') {
  const element = document.getElementById('cloudStatus');
  if (!element) return;
  element.textContent = message || '';
  element.className = `cloud-status ${type}${message ? '' : ' hidden'}`;
}

function saveAndRender() {
  // Сохраняет лишь локальный снимок; общие изменения синхронизируются через Realtime Database.
  try {
    saveState(appState);
    renderAll();
  } catch (error) {
    console.error(error);
    showToast('Не удалось сохранить локальный кэш.', 'error');
  }
}

function setLoggedIn(nextSession) {
  const sameIdentity = session && session.role === nextSession.role && session.playerId === nextSession.playerId;
  session = nextSession;
  setSession(nextSession);
  sessionStorage.removeItem(CLOUD_LOGOUT_KEY);
  currentView = 'market';
  document.getElementById('authScreen').classList.add('hidden');
  document.getElementById('appScreen').classList.remove('hidden');

  if (!sameIdentity) {
    if (cloudUnsubscribe) cloudUnsubscribe();
    cloudStateReady = false;
    appState = defaultState();
    setCloudStatus('Подключение к общей игре…', 'info');
    try {
      cloudUnsubscribe = CloudGame.watchState(session, remoteState => {
        appState = normalizeState({ ...remoteState, seedCleanupVersion: 1 });
        cloudStateReady = true;
        saveState(appState);
        setCloudStatus('● Общая игра синхронизируется в реальном времени', 'success');
        renderAll();
      }, error => {
        console.error('Firebase realtime listener:', error);
        setCloudStatus(CloudGame.errorText(error), 'error');
        showToast(CloudGame.errorText(error), 'error');
      });
    } catch (error) {
      setCloudStatus(CloudGame.errorText(error), 'error');
      showToast(CloudGame.errorText(error), 'error');
    }
  }
  renderAll();
}

function showSignedOutScreen() {
  cloudStateReady = false;
  if (cloudUnsubscribe) {
    cloudUnsubscribe();
    cloudUnsubscribe = null;
  }
  session = null;
  clearSession();
  currentView = 'market';
  document.getElementById('headerInfo').innerHTML = '';
  document.getElementById('appScreen').classList.add('hidden');
  document.getElementById('authScreen').classList.remove('hidden');
}

function logout() {
  const wasAdmin = session?.role === 'admin';
  sessionStorage.setItem(CLOUD_LOGOUT_KEY, '1');
  showSignedOutScreen();
  setCloudStatus('Вы вышли. Войдите снова, чтобы вернуться к игре на этом устройстве.', 'info');
  // Анонимный игрок остаётся привязан к этому браузеру, чтобы вернуться в тот же портфель.
  if (wasAdmin) CloudGame.signOut().catch(error => console.error('Firebase sign out:', error));
}

async function activateFirebaseUser(user) {
  if (!user || !CloudGame.isConfigured) return;
  if (sessionStorage.getItem(CLOUD_LOGOUT_KEY) === '1') return;
  if (authActivationUid === user.uid && session) return;
  authActivationUid = user.uid;

  try {
    if (user.isAnonymous) {
      const player = await CloudGame.getPlayer(user.uid);
      if (!player) {
        authActivationUid = null;
        showSignedOutScreen();
        setCloudStatus('Введите ник, чтобы присоединиться к общей игре.', 'info');
        return;
      }
      setLoggedIn({ role: 'player', playerId: user.uid });
      return;
    }

    const role = await CloudGame.call('checkAdmin');
    if (!role?.isAdmin) {
      authActivationUid = null;
      setCloudStatus('Этот Firebase аккаунт не назначен администратором.', 'error');
      await CloudGame.signOut();
      return;
    }
    await CloudGame.call('bootstrapGame');
    setLoggedIn({ role: 'admin', playerId: user.uid });
  } catch (error) {
    authActivationUid = null;
    setCloudStatus(CloudGame.errorText(error), 'error');
    showToast(CloudGame.errorText(error), 'error');
  }
}

/* ---------- Вход игрока и администратора через Firebase ---------- */
async function loginPlayer() {
  if (!CloudGame.isConfigured) {
    setCloudStatus('Сначала настройте Firebase Spark: заполните js/firebase-config.js и опубликуйте database.rules.json. Инструкция есть в README.md.', 'error');
    return;
  }
  const input = document.getElementById('nicknameInput');
  const nickname = input.value.trim().replace(/\s+/g, ' ');
  if (nickname.length < 2 || nickname.length > 20) {
    showToast('Никнейм должен содержать от 2 до 20 символов.', 'error');
    input.focus();
    return;
  }

  try {
    setCloudStatus('Подключаемся к общей игре…', 'info');
    sessionStorage.removeItem(CLOUD_LOGOUT_KEY);
    const user = await CloudGame.signInPlayer();
    const existing = await CloudGame.getPlayer(user.uid);
    if (existing) {
      setLoggedIn({ role: 'player', playerId: user.uid });
      showToast(`С возвращением, ${existing.nickname}!`);
      return;
    }
    const result = await CloudGame.call('registerPlayer', { nickname });
    setLoggedIn({ role: 'player', playerId: user.uid });
    showToast(`Добро пожаловать, ${result.nickname}! Баланс ${fmtMoney(result.balance)} монет.`);
  } catch (error) {
    setCloudStatus(CloudGame.errorText(error), 'error');
    showToast(CloudGame.errorText(error), 'error');
  }
}

async function loginAdmin() {
  if (!CloudGame.isConfigured) {
    setCloudStatus('Сначала настройте Firebase. См. README.md: «Подключение общей игры».', 'error');
    return;
  }
  const email = document.getElementById('adminEmailInput').value.trim();
  const input = document.getElementById('adminPassInput');
  if (!email || !input.value) {
    showToast('Введите email и пароль администратора Firebase.', 'error');
    return;
  }

  try {
    setCloudStatus('Выполняется вход администратора…', 'info');
    sessionStorage.removeItem(CLOUD_LOGOUT_KEY);
    const user = await CloudGame.signInAdmin(email, input.value);
    input.value = '';
    setLoggedIn({ role: 'admin', playerId: user.uid });
    showToast('Вы вошли в общую игру как администратор.');
  } catch (error) {
    setCloudStatus(CloudGame.errorText(error), 'error');
    showToast(CloudGame.errorText(error), 'error');
  }
}

/* ---------- Переключение вкладок ---------- */
function setView(viewName) {
  if (viewName === 'admin' && session?.role !== 'admin') return;
  currentView = viewName;
  document.querySelectorAll('.tab').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach(view => view.classList.add('hidden'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.remove('hidden');
  renderView(viewName);
}

/* ---------- Статус пользователя / опубликованного раунда ---------- */
function roundClock(round) {
  if (!round?.endsAt) return '';
  const remaining = Math.max(0, Math.ceil((Date.parse(round.endsAt) - Date.now()) / 1000));
  const minutes = Math.floor(remaining / 60);
  const seconds = String(remaining % 60).padStart(2, '0');
  return ` · осталось ${minutes}:${seconds}`;
}

function latestFinishedRound() {
  return appState.rounds
    .filter(round => round.status === 'finished')
    .slice()
    .sort((a, b) => {
      const aDate = Date.parse(a.finishedAt || a.startedAt || '') || 0;
      const bDate = Date.parse(b.finishedAt || b.startedAt || '') || 0;
      return bDate - aDate || Number(b.number) - Number(a.number);
    })[0] || null;
}

function renderHeader() {
  const headerInfo = document.getElementById('headerInfo');
  const adminTab = document.getElementById('adminTab');
  if (!session) {
    headerInfo.innerHTML = '';
    adminTab.classList.add('hidden');
    return;
  }

  if (session.role === 'admin') {
    headerInfo.innerHTML = '<span class="badge">🛠 Режим администратора</span><button class="btn btn-outline btn-sm" data-action="logout">Выйти</button>';
    adminTab.classList.remove('hidden');
  } else {
    const player = playerForSession();
    if (!player) {
      logout();
      return;
    }
    headerInfo.innerHTML = `<span class="badge">👤 ${esc(player.nickname)}</span><button class="btn btn-outline btn-sm" data-action="logout">Выйти</button>`;
    adminTab.classList.add('hidden');
  }
}

function renderStatus() {
  const status = document.getElementById('statusBar');
  const activeRound = getActiveRound(appState);
  const latestRound = latestFinishedRound();
  const draftCount = appState.rounds.filter(round => round.status === 'draft').length;
  const roundLabel = activeRound
    ? `Раунд #${activeRound.number} · ${activeRound.title}${roundClock(activeRound)}`
    : latestRound ? `Последний завершён: раунд #${latestRound.number}` : 'Раунд не опубликован';

  if (session?.role === 'admin') {
    status.innerHTML = `
      <div class="status-item">🛠 <b>Администратор</b><div class="muted">${activeRound ? 'Идёт опубликованный раунд' : 'Можно опубликовать подготовленный сценарий'}</div></div>
      <div class="status-item">⏱ <b>${esc(roundLabel)}</b><div class="muted">${activeRound ? `${activeRound.news.length} новостей` : `${draftCount} сценариев-черновиков`}</div></div>
      <div class="status-item">👥 <b>${appState.players.length}</b><div class="muted">игроков в общей игре</div></div>`;
    return;
  }

  const player = playerForSession();
  if (!player) return;
  const portfolio = calcPortfolio(appState, player);
  status.innerHTML = `
    <div class="status-item">👤 <b>${esc(player.nickname)}</b><div class="muted">Ваш профиль</div></div>
    <div class="status-item">💰 <b>${fmtMoney(player.balance)}</b><div class="muted">свободный баланс</div></div>
    <div class="status-item">📦 <b>${fmtMoney(portfolio.totalValue)}</b><div class="muted">общая стоимость активов</div></div>
    <div class="status-item ${pnlClass(portfolio.pnl)}">${portfolio.pnl >= 0 ? '↗' : '↘'} <b>${signedMoney(portfolio.pnl)}</b><div class="muted">P&amp;L с начала игры</div></div>
    <div class="status-item">⏱ <b>${esc(roundLabel)}</b><div class="muted">${activeRound ? 'торговля открыта' : 'ожидается публикация раунда'}</div></div>`;
}

/* ---------- Единая диаграмма всех акций ---------- */
function roundCountLabel(count) {
  const lastTwo = Math.abs(count) % 100;
  const lastOne = Math.abs(count) % 10;
  const word = lastTwo >= 11 && lastTwo <= 14 ? 'раундов'
    : lastOne === 1 ? 'раунд'
      : lastOne >= 2 && lastOne <= 4 ? 'раунда' : 'раундов';
  return `${count} ${word}`;
}

/** История акции; если записи ещё нет — показываем точку текущей цены. */
function chartHistory(stock) {
  const history = (Array.isArray(stock.history) ? stock.history : [])
    .map((entry, index) => ({
      round: Number.isFinite(Number(entry.round)) ? Number(entry.round) : index,
      price: Number(entry.price),
      date: entry.date
    }))
    .filter(entry => Number.isFinite(entry.price) && entry.price > 0);
  return history.length ? history : [{ round: 0, price: Number(stock.price), date: null }];
}

/** Общее хронологическое основание X для всех линий. */
function chartTimeline(histories) {
  const timeline = [];
  const known = new Set();
  const addRound = (round, label) => {
    const number = Number(round);
    if (!Number.isFinite(number) || known.has(number)) return;
    known.add(number);
    timeline.push({ round: number, label });
  };

  if (histories.some(history => history.some(entry => entry.round <= 0))) addRound(0, 'Старт');

  const completed = appState.rounds
    .filter(round => round.status === 'finished')
    .slice()
    .sort((a, b) => {
      const aDate = Date.parse(a.finishedAt || a.startedAt || '') || 0;
      const bDate = Date.parse(b.finishedAt || b.startedAt || '') || 0;
      return aDate - bDate || Number(a.number) - Number(b.number);
    });
  completed.forEach(round => addRound(round.number, `Раунд ${round.number}`));

  // Оставляем в графике и историю, у которой соответствующая запись раунда уже удалена.
  const extra = new Map();
  histories.flat().forEach(entry => {
    if (entry.round <= 0 || known.has(entry.round)) return;
    const previous = extra.get(entry.round);
    const date = Date.parse(entry.date || '') || 0;
    if (!previous || (date && (!previous.date || date < previous.date))) {
      extra.set(entry.round, { round: entry.round, label: `Раунд ${entry.round}`, date });
    }
  });
  [...extra.values()].sort((a, b) => a.date - b.date || a.round - b.round)
    .forEach(entry => addRound(entry.round, entry.label));

  if (!timeline.length) addRound(0, 'Старт');
  return timeline;
}

/** Цвета распределяются по кругу, чтобы каждая акция была различима. */
function chartColor(index, total) {
  const hue = total ? Math.round(index * 360 / total) : 0;
  return `hsl(${hue}, 72%, 40%)`;
}

/** Округляет границы Y-шкалы и шаг делений до удобных целых чисел. */
function integerPriceAxis(minValue, maxValue, targetTicks = 5) {
  const rawSpan = Math.max(0, maxValue - minValue);
  const padding = rawSpan > 0 ? rawSpan * 0.1 : Math.max(maxValue * 0.08, 1);
  const paddedMin = Math.max(0, minValue - padding);
  const paddedMax = Math.max(paddedMin + 1, maxValue + padding);
  const rawStep = (paddedMax - paddedMin) / Math.max(1, targetTicks - 1);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const fraction = rawStep / magnitude;
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  // Для делений оси используем только целые значения, даже если цены меньше 1.
  const step = Math.max(1, niceFraction * magnitude);
  const min = Math.max(0, Math.floor(paddedMin / step) * step);
  const max = Math.max(min + step, Math.ceil(paddedMax / step) * step);
  const ticks = [];
  for (let value = min, guard = 0; value <= max + step * 1e-9 && guard < 20; value += step, guard += 1) {
    ticks.push(Math.round(value));
  }
  return { min, max, ticks };
}

/** Подпись цены на оси: группировка разрядов, без десятичной части. */
function formatIntegerPrice(value) {
  return Math.round(value).toLocaleString('ru-RU', { maximumFractionDigits: 0 });
}

/** Рендерит общий SVG-график с серией и легендой для каждой акции. */
function renderCharts() {
  const container = document.getElementById('stockChartContent');
  const summary = document.getElementById('chartSummary');
  const stocks = appState.stocks;
  if (!stocks.length) {
    summary.textContent = '';
    container.innerHTML = '<div class="card muted">Акций пока нет. Когда администратор добавит акции, их цветные линии появятся здесь.</div>';
    return;
  }

  const histories = stocks.map(chartHistory);
  const timeline = chartTimeline(histories);
  const allPrices = histories.flat().map(entry => entry.price);
  const minRaw = Math.min(...allPrices);
  const maxRaw = Math.max(...allPrices);
  const priceAxis = integerPriceAxis(minRaw, maxRaw, 5);
  const minPrice = priceAxis.min;
  const maxPrice = priceAxis.max;
  const priceRange = maxPrice - minPrice || 1;

  const width = 960;
  const height = 500;
  const left = 88;
  const right = 30;
  const top = 30;
  const bottom = 62;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const xAt = index => timeline.length === 1
    ? left + plotWidth / 2
    : left + index * plotWidth / (timeline.length - 1);
  const yAt = price => top + (maxPrice - price) / priceRange * plotHeight;

  const grid = priceAxis.ticks.map(value => {
    const y = yAt(value);
    return `<g class="chart-y-tick">
      <line x1="${left}" y1="${y.toFixed(1)}" x2="${width - right}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="4 5"/>
      <text x="${left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end">${formatIntegerPrice(value)}</text>
    </g>`;
  }).join('');

  const labelCount = Math.min(timeline.length, 8);
  const labelIndexes = new Set(Array.from({ length: labelCount }, (_, index) =>
    labelCount === 1 ? 0 : Math.round(index * (timeline.length - 1) / (labelCount - 1))
  ));
  const xTicks = [...labelIndexes].map(index => {
    const anchor = timeline.length === 1 ? 'middle'
      : index === 0 ? 'start'
        : index === timeline.length - 1 ? 'end' : 'middle';
    return `<g class="chart-x-tick">
      <line x1="${xAt(index).toFixed(1)}" y1="${top + plotHeight}" x2="${xAt(index).toFixed(1)}" y2="${top + plotHeight + 6}" stroke="#94a3b8"/>
      <text x="${xAt(index).toFixed(1)}" y="${height - 18}" text-anchor="${anchor}">${esc(timeline[index].label)}</text>
    </g>`;
  }).join('');

  const series = stocks.map((stock, stockIndex) => {
    const color = chartColor(stockIndex, stocks.length);
    const byRound = new Map();
    histories[stockIndex].forEach(entry => byRound.set(entry.round, entry));
    const points = timeline.map((slot, index) => {
      const entry = byRound.get(slot.round);
      return entry ? { entry, index, x: xAt(index), y: yAt(entry.price) } : null;
    });

    // Не соединяем линию через раунды, в которых акция ещё не существовала.
    let path = '';
    let previousExists = false;
    points.forEach(point => {
      if (!point) {
        previousExists = false;
        return;
      }
      path += `${previousExists ? ' L' : ' M'} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`;
      previousExists = true;
    });

    const dots = points.filter(Boolean).map(point => {
      const title = `${stock.name} · ${timeline[point.index].label}: ${fmtMoney(point.entry.price)} монет${point.entry.date ? ` · ${dateTime(point.entry.date)}` : ''}`;
      const radius = point.index === timeline.length - 1 ? 5 : 4;
      return `<circle cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="${radius}" fill="${color}" stroke="#fff" stroke-width="2"><title>${esc(title)}</title></circle>`;
    }).join('');

    return `<g class="chart-series" aria-label="${esc(stock.name)}"><path d="${path.trim()}" fill="none" stroke="${color}" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>${dots}</g>`;
  }).join('');

  const legend = stocks.map((stock, index) => {
    const color = chartColor(index, stocks.length);
    return `<div class="chart-legend-item"><span class="chart-legend-dot" style="--series-color:${color}"></span><span class="chart-legend-name">${esc(stock.name)}</span></div>`;
  }).join('');

  const completedCount = appState.rounds.filter(round => round.status === 'finished').length;
  summary.textContent = `${stocks.length} акций · ${roundCountLabel(completedCount)} завершено`;
  container.innerHTML = `
    <div class="card combined-chart-card">
      <div class="combined-chart-title"><b>Динамика цен всех акций</b><span class="muted">Цены по завершённым раундам</span></div>
      <div class="combined-chart-scroll">
        <svg class="combined-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Общий график цен всех акций по раундам" preserveAspectRatio="xMidYMid meet">
          ${grid}
          <line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotHeight}" stroke="#94a3b8"/>
          <line x1="${left}" y1="${top + plotHeight}" x2="${width - right}" y2="${top + plotHeight}" stroke="#94a3b8"/>
          ${series}
          ${xTicks}
        </svg>
      </div>
      <div class="chart-legend">${legend}</div>
    </div>`;
}

/* ---------- Рынок ---------- */
function renderMarket() {
  const container = document.getElementById('stocksList');
  const player = playerForSession();
  const activeRound = getActiveRound(appState);
  document.getElementById('marketHint').textContent = activeRound
    ? 'Покупать и продавать можно по текущим ценам до завершения раунда. График всех акций — во вкладке «Графики».'
    : 'Торговля откроется после публикации раунда. История цен всех акций — во вкладке «Графики».';

  if (!appState.stocks.length) {
    container.innerHTML = '<div class="card">Акций пока нет. Администратор может добавить их в панели управления.</div>';
    return;
  }

  container.innerHTML = appState.stocks.map(stock => {
    const history = stock.history || [];
    const previous = history.length > 1 ? Number(history[history.length - 2].price) : Number(stock.price);
    const changePct = previous ? ((stock.price - previous) / previous) * 100 : 0;
    const holding = player?.portfolio?.[stock.id];
    const tradeControls = player ? `
      <div class="owned">У вас: <b>${holding ? holding.shares : 0}</b> шт.</div>
      <div class="trade-row">
        <input class="input shares-input" id="shares-${esc(stock.id)}" type="number" min="1" step="1" value="1" aria-label="Количество акций ${esc(stock.name)}">
        <button class="btn btn-primary btn-sm" data-action="buy" data-stock="${esc(stock.id)}" ${activeRound ? '' : 'disabled'}>Купить</button>
        <button class="btn btn-danger btn-sm" data-action="sell" data-stock="${esc(stock.id)}" ${activeRound && holding?.shares ? '' : 'disabled'}>Продать</button>
      </div>` : '<div class="muted">Войдите как игрок, чтобы торговать.</div>';

    return `
      <article class="card stock-card">
        <div class="stock-top">
          <div class="stock-name stock-title">${esc(stock.name)}</div>
          <div class="text-right"><div class="price">${fmtMoney(stock.price)} <small>мон.</small></div>
            <div class="price-change ${pnlClass(changePct)}">${signedPercent(changePct)} за последний раунд</div></div>
        </div>
        ${tradeControls}
      </article>`;
  }).join('');
}

/* ---------- Карточки новостей ---------- */
function directionInfo(direction) {
  if (direction === 'up') return { icon: '📈', text: 'Рост', css: 'up' };
  if (direction === 'down') return { icon: '📉', text: 'Падение', css: 'down' };
  return { icon: '➖', text: 'Без изменения', css: 'neutral' };
}

function renderNewsItems(round, allowRemove = false, showImpact = false) {
  const allNews = Array.isArray(round.news) ? round.news : [];
  // Players receive only text-bearing public items, never the associated stock ID/name.
  const visibleNews = showImpact
    ? allNews
    : allNews.filter(item => String(item?.text || '').trim().length > 0);
  if (!visibleNews.length) return '<p class="muted">В сценарии пока нет новостей.</p>';

  return visibleNews.slice().reverse().map(item => {
    const text = String(item?.text || '').trim();
    const isGeneral = item?.newsType === 'general';
    const stock = showImpact && !isGeneral ? appState.stocks.find(asset => asset.id === item.stockId) : null;
    const isTarget = item.changeMode === 'target' && Number(item.targetPrice) > 0;
    const info = isTarget
      ? { icon: '🎯', text: 'Точная цена', css: 'neutral' }
      : directionInfo(item.direction);
    const effectLabel = isTarget
      ? `${fmtMoney(item.targetPrice)} мон. после раунда`
      : signedPercent(Number(item.changePct) || 0);
    const stockLabel = stock ? esc(stock.name) : 'Акция удалена';
    const newsMeta = showImpact
      ? isGeneral
        ? '<span class="tag">Общая новость · без влияния на акции</span>'
        : `<span class="tag ${info.css}">${info.icon} ${info.text}</span>
           <span class="tag impact-tag ${info.css}">${esc(effectLabel)}</span>
           <span class="tag">${stockLabel}</span>`
      : '';
    const removeButton = allowRemove
      ? `<button class="btn btn-outline btn-sm btn-delete-news" data-action="delete-news" data-round="${esc(round.id)}" data-news="${esc(item.id)}" aria-label="Удалить запись">Удалить</button>`
      : '';
    const textMarkup = text
      ? `<p class="news-text">${esc(text)}</p>`
      : (showImpact ? '<p class="news-text muted">Скрытая корректировка цены — без текста для игроков.</p>' : '');

    return `
      <article class="scenario-news-item news-card ${showImpact && !isGeneral ? info.css : ''}">
        <div class="scenario-news-copy">
          ${newsMeta ? `<div class="news-head">${newsMeta}</div>` : ''}
          ${textMarkup}
        </div>
        ${removeButton}
      </article>`;
  }).join('');
}

/* ---------- Новости текущего раунда ---------- */
function renderNews() {
  const container = document.getElementById('newsList');
  const activeRound = getActiveRound(appState);
  const round = activeRound || latestFinishedRound();
  document.getElementById('newsRoundLabel').textContent = round
    ? `Раунд #${round.number} · ${round.status === 'active' ? 'идёт торговля' : 'завершён'} · ${round.title}`
    : 'Опубликованных раундов пока нет';

  if (!round) {
    container.innerHTML = '<div class="card muted">Новости появятся здесь после публикации первого раунда. Подготовленные сценарии до публикации игрокам не показываются.</div>';
    return;
  }
  const showImpact = session?.role === 'admin';
  const visibleNews = (round.news || []).filter(item => showImpact || String(item?.text || '').trim().length > 0);
  if (!visibleNews.length) {
    container.innerHTML = '<div class="card muted">В этом раунде новостей нет.</div>';
    return;
  }
  container.innerHTML = `<div class="card"><p class="muted">Раунд опубликован: ${dateTime(round.startedAt)}</p><div class="news-list">${renderNewsItems({ ...round, news: visibleNews }, false, showImpact)}</div></div>`;
}

/* ---------- Портфель игрока ---------- */
function dealTypeLabel(type) {
  if (type === 'buy') return 'Покупка';
  if (type === 'sell') return 'Продажа';
  if (type === 'liquidation') return 'Выкуп администратором';
  return 'Операция';
}

function renderPortfolio() {
  const container = document.getElementById('portfolioContent');
  const player = playerForSession();
  if (!player) {
    container.innerHTML = '<div class="card">Портфель игрока доступен после входа под никнеймом.</div>';
    return;
  }

  const portfolio = calcPortfolio(appState, player);
  const rows = portfolio.rows.length ? `
    <div class="card table-wrap">
      <h3>Открытые позиции</h3>
      <table><thead><tr><th>Акция</th><th>Кол-во</th><th>Средняя цена</th><th>Текущая цена</th><th>Стоимость</th><th>P&amp;L позиции</th></tr></thead>
      <tbody>${portfolio.rows.map(row => `
        <tr><td>${esc(row.stock.name)}</td><td>${row.shares}</td>
        <td>${fmtMoney(row.avgPrice)}</td><td>${fmtMoney(row.stock.price)}</td><td>${fmtMoney(row.value)}</td>
        <td class="${pnlClass(row.pnl)}"><b>${signedMoney(row.pnl)}</b></td></tr>`).join('')}</tbody></table>
    </div>` : '<div class="card muted">Пока нет акций в портфеле. Перейдите на вкладку «Рынок», чтобы совершить первую сделку.</div>';

  const deals = player.deals.slice().reverse();
  const dealsTable = deals.length ? `
    <div class="card table-wrap">
      <h3>Последние сделки</h3>
      <table><thead><tr><th>Дата</th><th>Раунд</th><th>Операция</th><th>Акция</th><th>Кол-во</th><th>Цена</th><th>Сумма</th></tr></thead>
      <tbody>${deals.slice(0, 20).map(deal => {
        const stock = appState.stocks.find(asset => asset.id === deal.stockId);
        return `<tr><td>${dateTime(deal.date)}</td><td>#${deal.round}</td><td class="${deal.type === 'buy' ? 'negative' : 'positive'}"><b>${dealTypeLabel(deal.type)}</b></td><td>${stock ? esc(stock.name) : 'Акция удалена'}</td><td>${deal.shares}</td><td>${fmtMoney(deal.price)}</td><td>${fmtMoney(deal.total)}</td></tr>`;
      }).join('')}</tbody></table>
    </div>` : '';

  container.innerHTML = `
    <div class="stocks-grid portfolio-summary">
      <div class="card"><div class="muted">Свободный баланс</div><div class="price">${fmtMoney(player.balance)}</div></div>
      <div class="card"><div class="muted">Акции по текущим ценам</div><div class="price">${fmtMoney(portfolio.marketValue)}</div></div>
      <div class="card"><div class="muted">Общая стоимость портфеля</div><div class="price">${fmtMoney(portfolio.totalValue)}</div></div>
      <div class="card"><div class="muted">Прибыль / убыток с начала игры</div><div class="price ${pnlClass(portfolio.pnl)}">${signedMoney(portfolio.pnl)}</div></div>
    </div>
    <div class="stack-gap">${rows}${dealsTable}</div>`;
}

/* ---------- История опубликованных раундов и сделок ---------- */
function renderHistory() {
  const container = document.getElementById('historyContent');
  // Черновики скрыты от игроков и не попадают в публичную историю.
  const rounds = appState.rounds
    .filter(round => round.status !== 'draft')
    .slice()
    .sort((a, b) => b.number - a.number);

  const roundsHtml = rounds.length ? rounds.map((round, index) => {
    const finished = round.status === 'finished';
    const changes = Array.isArray(round.priceChanges) && round.priceChanges.length
      ? `<div class="table-wrap"><table><thead><tr><th>Акция</th><th>До</th><th>После</th><th>Изменение</th></tr></thead><tbody>${round.priceChanges.map(change => `
          <tr><td>${esc(change.name)}</td><td>${fmtMoney(change.oldPrice)}</td><td>${fmtMoney(change.newPrice)}</td>
          <td class="${pnlClass(change.changePct)}"><b>${signedPercent(change.changePct)}</b></td></tr>`).join('')}</tbody></table></div>`
      : finished ? '<p class="muted">Движение цен не сохранено.</p>' : '<p class="muted">Цены применятся после завершения раунда.</p>';
    const newsSummary = round.news?.length ? `<p class="muted">Новостей: ${round.news.length}</p>` : '<p class="muted">Новостей не было.</p>';
    return `<details class="card round-card" ${index === 0 ? 'open' : ''}>
      <summary><b>Раунд #${round.number} · ${esc(round.title)}</b> <span class="tag ${finished ? 'up' : 'strong'}">${finished ? 'Завершён' : 'Идёт'}</span></summary>
      <p class="muted">Начало: ${dateTime(round.startedAt)}${round.finishedAt ? ` · завершение: ${dateTime(round.finishedAt)}` : ''}</p>
      ${newsSummary}<h4>Движение цен</h4>${changes}
    </details>`;
  }).join('') : '<div class="card muted">Опубликованных раундов пока нет. Будущие черновики видны только администратору.</div>';

  let dealsHtml = '';
  const player = playerForSession();
  if (player) {
    const deals = player.deals.slice().reverse();
    dealsHtml = `<h3>Мои сделки</h3>${deals.length ? `<div class="card table-wrap"><table><thead><tr><th>Дата</th><th>Раунд</th><th>Тип</th><th>Акция</th><th>Кол-во</th><th>Цена</th><th>Итого</th></tr></thead><tbody>${deals.map(deal => {
      const stock = appState.stocks.find(asset => asset.id === deal.stockId);
      return `<tr><td>${dateTime(deal.date)}</td><td>#${deal.round}</td><td>${dealTypeLabel(deal.type)}</td><td>${stock ? esc(stock.name) : 'Акция удалена'}</td><td>${deal.shares}</td><td>${fmtMoney(deal.price)}</td><td>${fmtMoney(deal.total)}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<p class="muted">Сделок пока нет.</p>'}`;
  }
  container.innerHTML = `<div class="stack-gap">${roundsHtml}</div>${dealsHtml}`;
}

/* ---------- Управление сценариями в админке ---------- */
function renderScenarioNewsEditor(round) {
  const stockOptions = appState.stocks.map(stock =>
    `<option value="${esc(stock.id)}">${esc(stock.name)}</option>`
  ).join('');
  const newsForm = `
    <form class="create-news-form" data-form="create-news" data-round="${esc(round.id)}">
      <div class="form-full">
        <label class="label" for="news-type-${esc(round.id)}">Тип записи</label>
        <select class="select" id="news-type-${esc(round.id)}" name="newsType" data-news-type>
          <option value="stock">Новость или корректировка цены акции</option>
          <option value="general">Общая новость без привязки к акции</option>
        </select>
      </div>
      <div data-stock-fields>
        <div class="form-row">
          <div><label class="label" for="news-stock-${esc(round.id)}">Акция</label>
            <select class="select" id="news-stock-${esc(round.id)}" name="stockId" required>${stockOptions || '<option value="">Сначала создайте акцию</option>'}</select></div>
          <div><label class="label" for="news-mode-${esc(round.id)}">Способ изменения цены</label>
            <select class="select" id="news-mode-${esc(round.id)}" name="changeMode" data-change-mode>
              <option value="percent">Изменить на процент</option>
              <option value="target">Установить точную цену</option>
            </select></div>
        </div>
        <div class="form-row" data-percent-fields>
          <div><label class="label" for="news-direction-${esc(round.id)}">Направление</label>
            <select class="select" id="news-direction-${esc(round.id)}" name="direction" data-direction-select>
              <option value="up">📈 Рост</option>
              <option value="down">📉 Падение</option>
              <option value="neutral">➖ Без изменения</option>
            </select></div>
          <div><label class="label" for="news-percent-${esc(round.id)}">Изменение, %</label>
            <input class="input" id="news-percent-${esc(round.id)}" name="percent" type="number" min="0" max="100" step="0.1" value="10" data-impact-input required>
            <p class="hint">Например, рост на 12,5%.</p></div>
        </div>
        <div class="form-row hidden" data-target-fields>
          <div><label class="label" for="news-target-${esc(round.id)}">Цена после завершения раунда</label>
            <input class="input" id="news-target-${esc(round.id)}" name="targetPrice" type="number" min="0.01" max="1000000000" step="0.01" placeholder="382" data-target-price disabled required>
            <p class="hint">Например: текущая цена 100, укажите здесь 382.</p></div>
        </div>
      </div>
      <div class="form-full">
        <label class="label" for="news-text-${esc(round.id)}">Текст для игроков</label>
        <textarea class="textarea" id="news-text-${esc(round.id)}" name="text" maxlength="500" placeholder="Введите текст общей новости или оставьте пустым для скрытой корректировки цены"></textarea>
      </div>
      <p class="hint" data-stock-news-help>Для записи по акции текст необязателен: пустая корректировка останется скрытой от игроков. Если добавить текст, игроки увидят его без названия акции.</p>
      <p class="hint hidden" data-general-news-help>Общая новость видна игрокам, не привязана к акции и не меняет цены. Укажите текст длиной 5–500 символов.</p>
      <button class="btn btn-primary btn-sm" type="submit" ${appState.stocks.length ? '' : 'disabled'}>Добавить запись в сценарий</button>
    </form>`;
  return `
    <details class="scenario-editor">
      <summary>Состав сценария · ${round.news.length} записей</summary>
      <div class="scenario-editor-body">
        <div class="scenario-news-list">${renderNewsItems(round, true, true)}</div>
        ${newsForm}
      </div>
    </details>`;
}

function renderDraftRound(round, activeRound) {
  const locked = Boolean(activeRound);
  return `
    <article class="card scenario-card">
      <div class="round-admin-head">
        <div class="round-title-block">
          <h3>Раунд #${round.number} <span class="tag draft-tag">Черновик</span></h3>
          <p class="scenario-title">${esc(round.title)}</p>
          <p class="muted">${round.news.length} записей · ${round.durationMinutes ? `таймер ${round.durationMinutes} мин.` : 'завершение вручную'}</p>
        </div>
        <div class="scenario-actions">
          <button class="btn btn-primary btn-sm" data-action="publish-round" data-round="${esc(round.id)}" ${locked || !appState.stocks.length ? 'disabled' : ''}>Опубликовать раунд #${round.number}</button>
          <button class="btn btn-outline btn-sm btn-delete" data-action="delete-round" data-round="${esc(round.id)}">Удалить черновик</button>
        </div>
      </div>
      ${renderScenarioNewsEditor(round)}
    </article>`;
}

function renderActiveRound(round) {
  return `
    <div class="card active-round-panel">
      <div class="round-admin-head">
        <div class="round-title-block">
          <h3>Опубликован раунд #${round.number} <span class="tag active-tag">Торговля открыта</span></h3>
          <p class="scenario-title">${esc(round.title)}</p>
          <p class="muted">Старт: ${dateTime(round.startedAt)}${round.endsAt ? ` · завершение по таймеру: ${dateTime(round.endsAt)}${roundClock(round)}` : ' · завершение вручную'}</p>
        </div>
        <button class="btn btn-danger" data-action="finish-round">Завершить раунд и применить изменения цен</button>
      </div>
      <h4>Опубликованные новости и корректировки цены</h4>
      <div class="scenario-news-list">${renderNewsItems(round, false, true)}</div>
    </div>`;
}

function renderAdmin() {
  const container = document.getElementById('adminContent');
  if (session?.role !== 'admin') {
    container.innerHTML = '<div class="card">Панель доступна только администратору.</div>';
    return;
  }

  const activeRound = getActiveRound(appState);
  const nextNumber = appState.rounds.reduce((max, round) => Math.max(max, Number(round.number) || 0), 0) + 1;
  const draftRounds = appState.rounds.filter(round => round.status === 'draft').slice().sort((a, b) => a.number - b.number);
  const finishedRounds = appState.rounds.filter(round => round.status === 'finished').slice().sort((a, b) => b.number - a.number);
  const stockOptions = appState.stocks.length ? appState.stocks.map(stock => `<option value="${esc(stock.id)}">${esc(stock.name)}</option>`).join('') : '<option value="">Акций пока нет</option>';

  const stockRows = appState.stocks.length ? appState.stocks.map(stock => `
    <tr><td>${esc(stock.name)}</td><td>${fmtMoney(stock.price)}</td>
      <td>${(stock.history || []).length}</td><td><button class="btn btn-outline btn-sm btn-delete" data-action="delete-stock" data-stock="${esc(stock.id)}">Удалить</button></td></tr>`).join('')
    : '<tr><td colspan="4">Акций пока нет</td></tr>';

  const playerRows = appState.players.length ? appState.players.map(player => {
    const portfolio = calcPortfolio(appState, player);
    const positions = portfolio.rows.length
      ? portfolio.rows.map(row => `${esc(row.stock.name)} — ${row.shares} шт.`).join('<br>')
      : '<span class="muted">Нет открытых позиций</span>';
    return `<tr>
      <td><b>${esc(player.nickname)}</b><div class="muted">В игре с ${dateTime(player.createdAt)}</div></td>
      <td>${fmtMoney(player.balance)}</td>
      <td>${positions}</td>
      <td><b>${fmtMoney(portfolio.totalValue)}</b></td>
      <td class="${pnlClass(portfolio.pnl)}"><b>${signedMoney(portfolio.pnl)}</b></td>
      <td>${player.deals.length}</td>
    </tr>`;
  }).join('') : '';

  const draftMarkup = draftRounds.length
    ? draftRounds.map(round => renderDraftRound(round, activeRound)).join('')
    : '<div class="card muted">Черновиков нет. Создайте новый сценарий или добавьте недостающие раунды 1–10.</div>';

  const finishedMarkup = finishedRounds.length ? `
    <details class="card archive-card">
      <summary>Завершённые сценарии · ${finishedRounds.length}</summary>
      <div class="archive-list">${finishedRounds.map(round => `<div class="archive-row"><b>Раунд #${round.number} · ${esc(round.title)}</b><span class="muted">Завершён ${dateTime(round.finishedAt)}</span></div>`).join('')}</div>
    </details>` : '';

  container.innerHTML = `
    <div class="admin-intro card">
      <b>Планируйте игру заранее.</b> Подготовьте акции и новости в черновиках — игроки их не увидят. Когда будете готовы, нажмите <b>«Опубликовать раунд»</b>. В каждый момент активен только один раунд; завершите его, чтобы открыть следующий.
      <div class="admin-quick-actions"><button class="btn btn-outline btn-sm" data-action="create-ten-rounds">Добавить недостающие черновики 1–10</button></div>
    </div>

    <div class="admin-grid">
      <div class="card">
        <h3>➕ Создать акцию</h3>
        <form id="createStockForm" data-form="create-stock">
          <div class="form-row">
            <div><label class="label" for="stockName">Название</label><input class="input" id="stockName" name="name" maxlength="40" placeholder="Например, СеверТех" required></div>
            <div><label class="label" for="stockPrice">Стартовая цена</label><input class="input" id="stockPrice" name="price" type="number" min="0.01" step="0.01" placeholder="100" required></div>
          </div>
          <button class="btn btn-primary btn-full" type="submit">Добавить акцию</button>
        </form>
      </div>

      <div class="card">
        <h3>🗓 Создать черновик раунда</h3>
        <p class="muted">Черновик не запускает торги. Заполните его новостями, затем опубликуйте в нужный момент.</p>
        <form id="createScenarioForm" data-form="create-scenario">
          <div class="form-row">
            <div><label class="label" for="roundNumber">Номер</label><input class="input" id="roundNumber" name="roundNumber" type="number" min="1" placeholder="${nextNumber}"></div>
            <div><label class="label" for="roundDuration">Таймер, минут</label><input class="input" id="roundDuration" name="duration" type="number" min="0" max="1440" value="0"></div>
          </div>
          <label class="label" for="roundTitle">Название сценария</label><input class="input" id="roundTitle" name="title" maxlength="80" placeholder="Например, отчётность и запуск нового продукта" required>
          <p class="hint">Таймер 0 означает ручное завершение. Если задано время, отсчёт начнётся при публикации.</p>
          <button class="btn btn-primary btn-full" type="submit">Создать черновик</button>
        </form>
      </div>

      <div class="card">
        <h3>🔐 Сменить пароль администратора</h3>
        <form id="changePasswordForm" data-form="change-password">
          <label class="label" for="oldPassword">Текущий пароль</label><input class="input" id="oldPassword" name="oldPassword" type="password" required>
          <label class="label" for="newPassword">Новый пароль (не менее 6 символов)</label><input class="input" id="newPassword" name="newPassword" type="password" minlength="6" required>
          <button class="btn btn-dark btn-full" type="submit">Сменить пароль</button>
        </form>
        <p class="hint">Используется пароль Firebase Authentication; изменение потребует повторного входа с новым паролем.</p>
      </div>
    </div>

    <section class="admin-section">
      <div class="section-head"><h2>Сценарии раундов</h2><span class="muted">${draftRounds.length} подготовлено</span></div>
      ${activeRound ? renderActiveRound(activeRound) : '<div class="card muted active-empty">Сейчас нет активного раунда. Можно опубликовать любой подготовленный сценарий ниже.</div>'}
      <div class="scenario-list">${draftMarkup}</div>
      ${finishedMarkup}
    </section>

    <section class="admin-section">
      <div class="section-head"><h2>Акции на рынке</h2></div>
      <div class="card table-wrap">
        <table><thead><tr><th>Название</th><th>Текущая цена</th><th>Точек истории</th><th>Действие</th></tr></thead><tbody>${stockRows}</tbody></table>
      </div>
    </section>

    <section class="admin-section">
      <div class="section-head">
        <h2>Список игроков</h2>
        <span class="muted">${appState.players.length} зарегистрировано в общей игре</span>
      </div>
      ${appState.players.length ? `<div class="card table-wrap"><table>
        <thead><tr><th>Игрок</th><th>Баланс</th><th>Открытые позиции</th><th>Стоимость активов</th><th>P&amp;L</th><th>Сделок</th></tr></thead>
        <tbody>${playerRows}</tbody>
      </table></div>` : '<div class="card muted">Пока нет игроков. Список появится здесь после регистрации по нику.</div>'}
    </section>

    <div class="card danger-zone admin-section">
      <h3>⚠️ Сброс игры</h3>
      <p class="muted">Удалит игроков, сделки, акции, сценарии и настройки. После сброса можно создать свою игру с пустого рынка.</p>
      <button class="btn btn-danger" data-action="reset-game">Сбросить игру</button>
    </div>`;
}

/* ---------- Рендер ---------- */
function renderView(viewName) {
  switch (viewName) {
    case 'market': renderMarket(); break;
    case 'charts': renderCharts(); break;
    case 'news': renderNews(); break;
    case 'portfolio': renderPortfolio(); break;
    case 'history': renderHistory(); break;
    case 'admin': renderAdmin(); break;
  }
}

function renderAll() {
  if (!session) return;
  if (!cloudStateReady) {
    document.getElementById('statusBar').innerHTML = '<div class="muted">Подключаемся к общей игре и загружаем данные…</div>';
    setCloudStatus('Подключение к общей игре…', 'info');
    return;
  }
  if (session.role === 'player' && !playerForSession()) {
    showSignedOutScreen();
    setCloudStatus('Профиль игрока не найден. Войдите ещё раз или зарегистрируйтесь по новому нику.', 'error');
    return;
  }
  renderHeader();
  renderStatus();
  renderView(currentView);
  document.querySelectorAll('.tab').forEach(tab => {
    if (tab.dataset.view === 'admin') tab.classList.toggle('hidden', session.role !== 'admin');
    tab.classList.toggle('active', tab.dataset.view === currentView);
  });
  document.querySelectorAll('.view').forEach(view => view.classList.toggle('hidden', view.id !== `view-${currentView}`));
}

/* ---------- Торговые операции ---------- */
async function handleTrade(action, stockId) {
  const player = playerForSession();
  if (!player || session?.role !== 'player') return showToast('Сначала войдите как игрок.', 'error');
  if (!getActiveRound(appState)) return showToast('Торговля доступна только в опубликованном раунде.', 'error');
  const input = document.getElementById(`shares-${stockId}`);
  const shares = Number(input?.value);
  if (!Number.isInteger(shares) || shares < 1) return showToast('Количество акций должно быть целым числом от 1.', 'error');

  try {
    const result = await CloudGame.call('trade', { type: action, stockId, shares });
    showToast(result.message || 'Сделка проведена.');
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

/* ---------- Публикация и завершение раундов ---------- */
async function publishRound(roundId) {
  if (session?.role !== 'admin') return showToast('Требуются права администратора.', 'error');
  const round = appState.rounds.find(item => item.id === roundId);
  if (!round || round.status !== 'draft') return showToast('Черновик раунда не найден.', 'error');
  if (!round.news.length) return showToast('Добавьте в сценарий хотя бы одну новость или корректировку цены перед публикацией.', 'error');
  try {
    await CloudGame.call('publishRound', { roundId });
    showToast(`Раунд #${round.number} «${round.title}» опубликован для всех игроков.`);
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

let roundFinishInProgress = false;

async function finishRound(automatic = false) {
  if (session?.role !== 'admin' || roundFinishInProgress) return;
  const active = getActiveRound(appState);
  if (!active) {
    if (!automatic) showToast('Нет активного раунда.', 'error');
    return;
  }
  if (!automatic && !window.confirm(`Завершить раунд #${active.number} «${active.title}» и применить заданные изменения цен?`)) return;

  roundFinishInProgress = true;
  try {
    await CloudGame.call('finishRound');
    showToast(`Раунд #${active.number} завершён. Новые цены и история уже видны всем игрокам.`);
  } catch (error) {
    if (!automatic) showToast(CloudGame.errorText(error), 'error');
  } finally {
    roundFinishInProgress = false;
  }
}

/* ---------- Акции и сценарии ---------- */
async function handleCreateStock(form) {
  const name = form.elements.name.value.trim();
  const price = Number(form.elements.price.value);
  if (name.length < 2 || name.length > 40) return showToast('Название акции должно содержать 2–40 символов.', 'error');
  if (!Number.isFinite(price) || price <= 0 || price > 1000000000) return showToast('Укажите корректную стартовую цену.', 'error');
  if (appState.stocks.some(stock => stock.name.toLocaleLowerCase('ru-RU') === name.toLocaleLowerCase('ru-RU'))) {
    return showToast('Акция с таким названием уже существует.', 'error');
  }
  try {
    await CloudGame.call('createStock', { name, price });
    showToast(`Акция «${name}» добавлена и синхронизирована для всех игроков.`);
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

async function handleCreateScenario(form) {
  const proposedNumber = Number.parseInt(form.elements.roundNumber.value, 10);
  const nextNumber = appState.rounds.reduce((max, round) => Math.max(max, Number(round.number) || 0), 0) + 1;
  const number = form.elements.roundNumber.value.trim() ? proposedNumber : nextNumber;
  const durationMinutes = Number(form.elements.duration.value);
  const title = form.elements.title.value.trim();

  if (!Number.isInteger(number) || number < 1) return showToast('Укажите корректный номер раунда.', 'error');
  if (appState.rounds.some(round => Number(round.number) === number)) return showToast(`Раунд #${number} уже существует.`, 'error');
  if (!Number.isFinite(durationMinutes) || durationMinutes < 0 || durationMinutes > 1440) return showToast('Таймер должен быть от 0 до 1440 минут.', 'error');
  if (title.length < 2 || title.length > 80) return showToast('Название сценария должно содержать 2–80 символов.', 'error');

  try {
    await CloudGame.call('createScenario', { number, durationMinutes, title });
    showToast(`Черновик раунда #${number} создан в общей игре.`);
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

async function handleCreateNews(form) {
  const roundId = form.dataset.round;
  const round = appState.rounds.find(item => item.id === roundId && item.status === 'draft');
  if (!round) return showToast('Редактировать можно только черновик.', 'error');
  const newsType = form.elements.newsType.value === 'general' ? 'general' : 'stock';
  const text = form.elements.text.value.trim();
  if (text.length > 500 || (text.length > 0 && text.length < 5)) {
    return showToast('Заполненный текст новости должен содержать 5–500 символов.', 'error');
  }

  const payload = { roundId, newsType, text };
  if (newsType === 'general') {
    if (!text) return showToast('Для общей новости укажите текст длиной 5–500 символов.', 'error');
  } else {
    const stockId = form.elements.stockId.value;
    if (!appState.stocks.some(stock => stock.id === stockId)) return showToast('Выберите существующую акцию.', 'error');
    payload.stockId = stockId;
    const changeMode = form.elements.changeMode.value;
    payload.changeMode = changeMode;
    if (changeMode === 'target') {
      const targetPrice = Number(form.elements.targetPrice.value);
      if (!Number.isFinite(targetPrice) || targetPrice < 0.01 || targetPrice > 1000000000) {
        return showToast('Точная цена должна быть от 0,01 до 1 000 000 000.', 'error');
      }
      payload.targetPrice = round2(targetPrice);
    } else {
      const direction = form.elements.direction.value;
      const percent = Number(form.elements.percent.value);
      if (!['up', 'down', 'neutral'].includes(direction)) return showToast('Выберите направление влияния.', 'error');
      if (!Number.isFinite(percent) || percent < 0 || percent > 100 || (direction !== 'neutral' && percent <= 0)) {
        return showToast('Процент должен быть от 0 до 100; для роста/падения — больше 0.', 'error');
      }
      payload.direction = direction;
      payload.percent = direction === 'neutral' ? 0 : round2(percent);
    }
  }

  try {
    await CloudGame.call('addNews', payload);
    showToast(newsType === 'general'
      ? `Общая новость добавлена в черновик #${round.number}.`
      : `Запись добавлена в черновик #${round.number}.`);
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

async function createMissingRoundsOneToTen() {
  try {
    await CloudGame.call('createRoundsOneToTen');
    showToast('Пустые черновики раундов 1–10 созданы (существующие сохранены).');
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

async function deleteDraftRound(roundId) {
  const round = appState.rounds.find(item => item.id === roundId);
  if (!round || round.status !== 'draft') return showToast('Удалять можно только черновик.', 'error');
  if (!window.confirm(`Удалить черновик раунда #${round.number} «${round.title}» и подготовленные новости?`)) return;
  try {
    await CloudGame.call('deleteDraftRound', { roundId });
    showToast(`Черновик раунда #${round.number} удалён.`);
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

async function deleteDraftNews(roundId, newsId) {
  const round = appState.rounds.find(item => item.id === roundId && item.status === 'draft');
  if (!round) return showToast('Новость можно удалить только из черновика.', 'error');
  try {
    await CloudGame.call('deleteNews', { roundId, newsId });
    showToast('Новость удалена из сценария.');
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

/** Удаляет акцию; открытые позиции игроков выкупаются по текущей цене. */
async function deleteStock(stockId) {
  const stock = appState.stocks.find(item => item.id === stockId);
  if (!stock) return showToast('Акция не найдена.', 'error');
  const owners = appState.players.filter(player => player.portfolio?.[stockId]?.shares > 0);
  const heldShares = owners.reduce((sum, player) => sum + player.portfolio[stockId].shares, 0);
  const refund = round2(stock.price * heldShares);
  const warning = heldShares
    ? ` У ${owners.length} игроков есть ${heldShares} акций; они будут автоматически выкуплены по текущей цене ${fmtMoney(stock.price)} за штуку (всего ${fmtMoney(refund)} монет).`
    : '';
  if (!window.confirm(`Удалить акцию «${stock.name}»? Она исчезнет с общего рынка, связанные новости из активного/черновиков будут удалены.${warning}`)) return;

  try {
    const result = await CloudGame.call('deleteStock', { stockId });
    showToast(`Акция «${result.name || stock.name}» удалена для всех.${result.refund ? ` Возвращено ${fmtMoney(result.refund)} монет.` : ''}`);
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

/* ---------- Пароль администратора ---------- */
async function handleChangePassword(form) {
  const currentPassword = form.elements.oldPassword.value;
  const newPassword = form.elements.newPassword.value;
  if (newPassword.length < 6) return showToast('Новый пароль должен содержать не менее 6 символов.', 'error');
  try {
    await CloudGame.changePassword(currentPassword, newPassword);
    form.reset();
    showToast('Пароль Firebase администратора обновлён.');
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

/* ---------- Делегирование кликов и форм ---------- */
document.addEventListener('click', event => {
  const tab = event.target.closest('.tab');
  if (tab) {
    setView(tab.dataset.view);
    return;
  }

  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  if (action === 'logout') logout();
  else if (action === 'buy' || action === 'sell') handleTrade(action, button.dataset.stock);
  else if (action === 'finish-round') finishRound(false);
  else if (action === 'publish-round') publishRound(button.dataset.round);
  else if (action === 'delete-round') deleteDraftRound(button.dataset.round);
  else if (action === 'delete-news') deleteDraftNews(button.dataset.round, button.dataset.news);
  else if (action === 'delete-stock') deleteStock(button.dataset.stock);
  else if (action === 'create-ten-rounds') createMissingRoundsOneToTen();
  else if (action === 'reset-game') resetCloudGame();
});

function syncNewsModeFields(form) {
  const general = form.elements.newsType?.value === 'general';
  const targetMode = form.elements.changeMode?.value === 'target';
  const percentFields = form.querySelector('[data-percent-fields]');
  const targetFields = form.querySelector('[data-target-fields]');
  if (!percentFields || !targetFields) return;
  percentFields.classList.toggle('hidden', targetMode);
  targetFields.classList.toggle('hidden', !targetMode);
  percentFields.querySelectorAll('input, select').forEach(control => { control.disabled = general || targetMode; });
  targetFields.querySelectorAll('input, select').forEach(control => { control.disabled = general || !targetMode; });
}

function syncNewsDirectionField(form) {
  const percentInput = form.querySelector('[data-impact-input]');
  if (!percentInput) return;
  const general = form.elements.newsType?.value === 'general';
  const targetMode = form.elements.changeMode?.value === 'target';
  const neutral = form.elements.direction?.value === 'neutral';
  percentInput.disabled = general || targetMode || neutral;
  if (neutral) percentInput.value = '0';
  else if (!general && !targetMode && Number(percentInput.value) <= 0) percentInput.value = '10';
}

function syncNewsTypeFields(form) {
  const general = form.elements.newsType?.value === 'general';
  const stockFields = form.querySelector('[data-stock-fields]');
  if (!stockFields) return;
  stockFields.classList.toggle('hidden', general);
  stockFields.querySelectorAll('input, select').forEach(control => { control.disabled = general; });
  if (form.elements.text) form.elements.text.required = general;
  form.querySelector('[data-stock-news-help]')?.classList.toggle('hidden', general);
  form.querySelector('[data-general-news-help]')?.classList.toggle('hidden', !general);
  if (!general) {
    syncNewsModeFields(form);
    syncNewsDirectionField(form);
  }
}

document.addEventListener('change', event => {
  const form = event.target.closest('form');
  if (event.target.matches('[data-news-type]')) {
    if (form) syncNewsTypeFields(form);
    return;
  }
  if (event.target.matches('[data-change-mode]')) {
    if (form) {
      syncNewsModeFields(form);
      syncNewsDirectionField(form);
    }
    return;
  }
  if (event.target.matches('[data-direction-select]') && form) syncNewsDirectionField(form);
});

document.addEventListener('submit', event => {
  const form = event.target;
  const formType = form.dataset.form;
  if (!formType) return;
  event.preventDefault();
  if (session?.role !== 'admin') return showToast('Требуются права администратора.', 'error');

  if (formType === 'create-stock') handleCreateStock(form);
  else if (formType === 'create-scenario') handleCreateScenario(form);
  else if (formType === 'create-news') handleCreateNews(form);
  else if (formType === 'change-password') handleChangePassword(form);
});

/* ---------- Сброс общей игры ---------- */
async function resetCloudGame() {
  if (session?.role !== 'admin') return showToast('Сброс доступен только администратору.', 'error');
  if (!window.confirm('Сбросить ОБЩУЮ игру для всех? Будут удалены игроки, сделки, акции и сценарии. Это действие нельзя отменить.')) return;
  try {
    await CloudGame.call('resetGame');
    currentView = 'admin';
    showToast('Общая игра сброшена. Все подключённые устройства получат пустой рынок.');
  } catch (error) {
    showToast(CloudGame.errorText(error), 'error');
  }
}

/* ---------- Первичная инициализация ---------- */
document.getElementById('playerLoginBtn').addEventListener('click', loginPlayer);
document.getElementById('adminLoginBtn').addEventListener('click', loginAdmin);
document.getElementById('nicknameInput').addEventListener('keydown', event => { if (event.key === 'Enter') loginPlayer(); });
document.getElementById('adminEmailInput').addEventListener('keydown', event => { if (event.key === 'Enter') loginAdmin(); });
document.getElementById('adminPassInput').addEventListener('keydown', event => { if (event.key === 'Enter') loginAdmin(); });

if (!CloudGame.isConfigured) {
  setCloudStatus('Общая игра ещё не настроена. Создайте Firebase-проект и выполните шаги из README.md → «Подключение общей игры».', 'info');
} else {
  setCloudStatus('Подключаемся к Firebase…', 'info');
  try {
    CloudGame.onAuthStateChanged(user => {
      if (user) {
        if (sessionStorage.getItem(CLOUD_LOGOUT_KEY) === '1') {
          setCloudStatus('Вы вышли. Нажмите «Войти», чтобы продолжить.', 'info');
          return;
        }
        activateFirebaseUser(user);
        return;
      }
      authActivationUid = null;
      if (session) showSignedOutScreen();
      if (sessionStorage.getItem(CLOUD_LOGOUT_KEY) !== '1') {
        setCloudStatus('Firebase подключён. Войдите или зарегистрируйтесь, чтобы открыть общую игру.', 'info');
      }
    }, error => {
      setCloudStatus(CloudGame.errorText(error), 'error');
    });
  } catch (error) {
    setCloudStatus(CloudGame.errorText(error), 'error');
  }
}

// Таймер начинает отсчёт публикации; если вкладка закрывалась, просроченный
// раунд завершится при следующем открытии сайта пользователем.
setInterval(() => {
  if (!session) return;
  const activeRound = getActiveRound(appState);
  if (session.role === 'admin' && activeRound?.endsAt && Date.now() >= Date.parse(activeRound.endsAt)) {
    finishRound(true);
  } else {
    renderStatus();
  }
}, 1000);

