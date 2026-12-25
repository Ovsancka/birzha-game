/* ============================================================
   game.js — игровая логика (без UI)
   - Точное, детерминированное изменение цен по новостям
   - Покупка / продажа акций
   - Расчёт портфеля и P&L
   ============================================================ */

/** Округление денежных сумм до сотых. */
function round2(number) {
  return Math.round((Number(number) + Number.EPSILON) * 100) / 100;
}

/* ------------------------------------------------------------
   ФОРМУЛА ИЗМЕНЕНИЯ ЦЕНЫ
   ------------------------------------------------------------
   Обычные новости содержат точное изменение changePct. Проценты
   нескольких новостей по акции суммируются: +12% и −5% дают +7%.

   Дополнительно новость может задавать targetPrice — итоговую цену
   напрямую. Если для акции есть такие новости, последняя точная цена
   имеет приоритет над процентными новостями по этой акции.

   Процентный режим:
     newPrice = max(0.01, round2(oldPrice × (1 + sum(changePct) / 100)))
   Точный режим:
     newPrice = max(0.01, round2(targetPrice))

   Случайной волатильности нет. Нижний предел 0.01 защищает цену
   от нуля и отрицательных значений.
   ------------------------------------------------------------ */

/** Точное процентное влияние одной новости, поддерживает старые данные. */
function newsImpactPercent(newsItem) {
  if (newsItem?.changeMode === 'target') return 0;
  if (Number.isFinite(Number(newsItem?.changePct))) return Number(newsItem.changePct);
  const magnitude = newsItem?.strength === 'strong' ? 15 : 5;
  if (newsItem?.direction === 'up') return magnitude;
  if (newsItem?.direction === 'down') return -magnitude;
  return 0;
}

/**
 * Завершает активный раунд и применяет проценты или точные целевые цены.
 * Возвращает снимок движения цен для истории.
 */
function applyRoundEnd(state) {
  const round = state.rounds.find(item => item.id === state.currentRoundId && item.status === 'active');
  if (!round) return null;

  const changes = [];
  state.stocks.forEach(stock => {
    const stockNews = round.news.filter(news => news.stockId === stock.id);
    const targetNews = stockNews.filter(news =>
      news.changeMode === 'target' && Number.isFinite(Number(news.targetPrice)) && Number(news.targetPrice) > 0
    );
    const oldPrice = Number(stock.price);
    let newPrice;
    let plannedChange;
    let changeMode = 'percent';
    let targetPrice = null;

    if (targetNews.length) {
      // Если админ добавил несколько точных цен, последняя новость в списке решает.
      changeMode = 'target';
      targetPrice = round2(Number(targetNews[targetNews.length - 1].targetPrice));
      newPrice = Math.max(0.01, targetPrice);
      plannedChange = oldPrice ? round2((newPrice / oldPrice - 1) * 100) : 0;
    } else {
      plannedChange = stockNews.reduce((sum, news) => sum + newsImpactPercent(news), 0);
      newPrice = Math.max(0.01, round2(oldPrice * (1 + plannedChange / 100)));
    }

    const actualChange = oldPrice ? round2((newPrice / oldPrice - 1) * 100) : 0;
    stock.price = newPrice;
    if (!Array.isArray(stock.history)) stock.history = [];
    stock.history.push({ round: round.number, price: newPrice, date: new Date().toISOString() });

    changes.push({
      stockId: stock.id,
      name: stock.name,
      oldPrice,
      newPrice,
      changeMode,
      targetPrice,
      plannedChangePct: round2(plannedChange),
      changePct: actualChange
    });
  });

  round.status = 'finished';
  round.finishedAt = new Date().toISOString();
  round.priceChanges = changes;
  state.currentRoundId = null;
  return changes;
}

/* ------------------------------------------------------------
   ТОРГОВЛЯ
   ------------------------------------------------------------ */

/** Покупка акций. Возвращает { ok, message }. */
function buyStock(state, player, stockId, shares) {
  const stock = state.stocks.find(item => item.id === stockId);
  if (!stock) return { ok: false, message: 'Акция не найдена.' };
  if (!Number.isInteger(shares) || shares <= 0) return { ok: false, message: 'Укажите целое количество акций больше нуля.' };

  const cost = round2(stock.price * shares);
  if (cost > player.balance) return { ok: false, message: `Не хватает средств. Нужно ${fmtMoney(cost)} монет, у вас ${fmtMoney(player.balance)}.` };
  player.balance = round2(player.balance - cost);

  const holding = player.portfolio[stockId] || { shares: 0, avgPrice: 0 };
  const newShares = holding.shares + shares;
  holding.avgPrice = round2((holding.shares * holding.avgPrice + shares * stock.price) / newShares);
  holding.shares = newShares;
  player.portfolio[stockId] = holding;
  player.deals.push({
    id: uid(), round: getCurrentRoundNumber(state), stockId,
    type: 'buy', shares, price: stock.price, total: cost, date: new Date().toISOString()
  });
  return { ok: true, message: `Куплено ${shares} × ${stock.name} за ${fmtMoney(cost)} монет.` };
}

/** Продажа акций. Возвращает { ok, message }. */
function sellStock(state, player, stockId, shares) {
  const stock = state.stocks.find(item => item.id === stockId);
  if (!stock) return { ok: false, message: 'Акция не найдена.' };
  if (!Number.isInteger(shares) || shares <= 0) return { ok: false, message: 'Укажите целое количество акций больше нуля.' };

  const holding = player.portfolio[stockId];
  if (!holding || holding.shares < shares) return { ok: false, message: `У вас только ${holding ? holding.shares : 0} шт. «${stock.name}».` };

  const revenue = round2(stock.price * shares);
  player.balance = round2(player.balance + revenue);
  holding.shares -= shares;
  if (holding.shares === 0) delete player.portfolio[stockId];
  player.deals.push({
    id: uid(), round: getCurrentRoundNumber(state), stockId,
    type: 'sell', shares, price: stock.price, total: revenue, date: new Date().toISOString()
  });
  return { ok: true, message: `Продано ${shares} × ${stock.name} за ${fmtMoney(revenue)} монет.` };
}

/** Номер текущего раунда; сделки проводятся только во время active. */
function getCurrentRoundNumber(state) {
  const active = getActiveRound(state);
  if (active) return active.number;
  return state.rounds
    .filter(round => round.status === 'finished')
    .reduce((max, round) => Math.max(max, Number(round.number) || 0), 0);
}

/** Текущий опубликованный раунд либо null. */
function getActiveRound(state) {
  return state.rounds.find(round => round.id === state.currentRoundId && round.status === 'active') || null;
}

/* ------------------------------------------------------------
   ПОРТФЕЛЬ И P&L
   ------------------------------------------------------------ */
function calcPortfolio(state, player) {
  let marketValue = 0;
  let invested = 0;
  const rows = [];

  Object.entries(player.portfolio || {}).forEach(([stockId, holding]) => {
    const stock = state.stocks.find(item => item.id === stockId);
    if (!stock) return;
    const value = round2(stock.price * holding.shares);
    const cost = round2(holding.avgPrice * holding.shares);
    const pnl = round2(value - cost);
    marketValue += value;
    invested += cost;
    rows.push({ stock, shares: holding.shares, avgPrice: holding.avgPrice, value, pnl });
  });

  const totalValue = round2(player.balance + marketValue);
  const pnl = round2(totalValue - state.startingBalance);
  return { marketValue: round2(marketValue), totalValue, pnl, rows, invested: round2(invested) };
}

/** Форматирование денег: 10 000,00. */
function fmtMoney(value) {
  return Number(value).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Экранирование HTML при вставке пользовательского текста в UI. */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}
