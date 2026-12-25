/* ============================================================
   cloud.js — Firebase Spark client.
   Uses only Firebase Authentication and Realtime Database, both
   available without Cloud Functions. Security Rules limit who can
   read/write paths; player trade enforcement runs in the browser.
   ============================================================ */
(function () {
  const config = window.BIRZHA_FIREBASE_CONFIG || {};
  const adminUid = String(config.adminUid || '').trim();
  const firebaseOptions = { ...config };
  delete firebaseOptions.adminUid;
  const placeholders = [
    'PASTE_API_KEY_HERE', 'PASTE_PROJECT_ID', 'PASTE_DATABASE_URL_HERE',
    'PASTE_MESSAGING_SENDER_ID', 'PASTE_APP_ID', 'PASTE_ADMIN_UID_HERE'
  ];
  const hasPlaceholder = placeholders.some(value =>
    Object.values(config).some(item => String(item).includes(value))
  );
  const configured = Boolean(window.firebase && config.apiKey && adminUid && !hasPlaceholder);

  let auth = null;
  let database = null;
  let initError = null;

  if (configured) {
    try {
      const app = firebase.apps.length ? firebase.app() : firebase.initializeApp(firebaseOptions);
      auth = app.auth();
      database = app.database();
    } catch (error) {
      initError = error;
      console.error('Firebase initialization failed:', error);
    }
  }

  function makeError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function ensureReady() {
    if (!configured || initError || !auth || !database) {
      throw new Error('Firebase Spark не настроен. Заполните js/firebase-config.js и опубликуйте database.rules.json.');
    }
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function round2(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  function toArray(value) {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== 'object') return [];
    // Для Firebase-словарей ключ узла — канонический ID.
    return Object.entries(value).map(([key, item]) => ({ ...item, id: key }));
  }

  function findDraftEntry(draftRounds, requestedId) {
    const id = String(requestedId || '');
    const entries = Object.entries(draftRounds || {});
    return entries.find(([key]) => key === id)
      || entries.find(([, round]) => String(round?.id || '') === id)
      || null;
  }

  function normalizeNickname(value) {
    const nickname = String(value || '').trim().replace(/\s+/g, ' ');
    if (nickname.length < 2 || nickname.length > 20) {
      throw makeError('invalid-argument', 'Никнейм должен содержать от 2 до 20 символов.');
    }
    const bytes = new TextEncoder().encode(nickname.toLocaleLowerCase('ru-RU'));
    const binary = Array.from(bytes, byte => String.fromCharCode(byte)).join('');
    const key = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    return { nickname, key };
  }

  function newGame() {
    return {
      meta: { startingBalance: 10000, currentRoundId: null },
      stocks: {},
      draftRounds: {},
      publicRounds: {},
      adminData: { rounds: {} },
      players: {},
      nicknames: {}
    };
  }

  function ensureGameShape(game) {
    game.meta ||= { startingBalance: 10000, currentRoundId: null };
    if (!(Number(game.meta.startingBalance) > 0)) game.meta.startingBalance = 10000;
    if (!('currentRoundId' in game.meta)) game.meta.currentRoundId = null;
    game.stocks ||= {};
    game.draftRounds ||= {};
    game.publicRounds ||= {};
    game.adminData ||= { rounds: {} };
    game.adminData.rounds ||= {};
    // Migrate legacy public records into the closed admin branch before scrubbing IDs.
    Object.entries(game.publicRounds).forEach(([roundId, round]) => {
      if (!round || !round.news) return;
      const legacyNews = toArray(round.news);
      if (!game.adminData.rounds[roundId] && legacyNews.some(item => item?.stockId)) {
        game.adminData.rounds[roundId] = clone(round);
      }
      // Player-readable rounds contain only non-empty news text, never company IDs.
      round.news = publicNews(round.news);
    });
    game.players ||= {};
    game.nicknames ||= {};
    return game;
  }

  function requireAdmin() {
    ensureReady();
    if (!auth.currentUser || auth.currentUser.uid !== adminUid) {
      throw makeError('permission-denied', 'Это действие доступно только назначенному администратору.');
    }
    return auth.currentUser.uid;
  }

  function requirePlayer() {
    ensureReady();
    if (!auth.currentUser || !auth.currentUser.isAnonymous) {
      throw makeError('permission-denied', 'Войдите как игрок по нику.');
    }
    return auth.currentUser.uid;
  }

  function makePushId(path) {
    return database.ref(path).push().key;
  }

  async function transactAdminGame(mutator, allowCreate = true) {
    requireAdmin();
    const gameRef = database.ref('game');
    // A transaction updater can initially receive a cold local null even when
    // the server already has /game. Seed its first pass from a fresh snapshot;
    // if the server changed meanwhile, RTDB retries with its current value.
    const initialSnapshot = await gameRef.get();
    const initialGame = initialSnapshot.val();
    let firstUpdate = true;
    let domainError = null;
    let resultValue;
    const transaction = await gameRef.transaction(current => {
      domainError = null;
      resultValue = undefined;
      const transactionCurrent = firstUpdate ? initialGame : current;
      firstUpdate = false;
      const base = transactionCurrent || (allowCreate ? newGame() : null);
      if (!base) {
        domainError = makeError('failed-precondition', 'Игра ещё не создана. Сначала войдите как администратор.');
        return;
      }
      const next = clone(base);
      try {
        resultValue = mutator(next);
        return next;
      } catch (error) {
        domainError = error;
        return;
      }
    }, undefined, false);

    if (!transaction.committed) {
      if (domainError) throw domainError;
      throw makeError('aborted', 'Данные изменились одновременно. Повторите действие.');
    }
    return resultValue;
  }

  async function transactPlayer(uid, mutator) {
    let domainError = null;
    let resultValue;
    const transaction = await database.ref(`game/players/${uid}`).transaction(current => {
      domainError = null;
      resultValue = undefined;
      if (!current) {
        domainError = makeError('failed-precondition', 'Профиль игрока не найден. Зарегистрируйтесь по нику.');
        return;
      }
      const next = clone(current);
      try {
        resultValue = mutator(next);
        return next;
      } catch (error) {
        domainError = error;
        return;
      }
    }, undefined, false);

    if (!transaction.committed) {
      if (domainError) throw domainError;
      throw makeError('aborted', 'Профиль изменился одновременно. Повторите сделку.');
    }
    return resultValue;
  }

  function publicNews(news) {
    return toArray(news)
      .filter(item => String(item?.text || '').trim().length > 0)
      .map(item => ({
        id: item.id,
        text: String(item.text).trim(),
        createdAt: item.createdAt || null
      }));
  }

  function publicRoundFrom(round) {
    const result = clone(round);
    result.news = publicNews(round.news);
    if (Array.isArray(round.priceChanges)) {
      result.priceChanges = round.priceChanges.map(change => ({
        stockId: change.stockId,
        name: change.name,
        oldPrice: change.oldPrice,
        newPrice: change.newPrice,
        changePct: change.changePct
      }));
    }
    return result;
  }

  function getCurrentRoundNumber(game) {
    const currentId = game.meta?.currentRoundId;
    const active = currentId ? game.publicRounds?.[currentId] : null;
    if (active) return Number(active.number) || 0;
    return Object.values(game.publicRounds || {})
      .filter(round => round.status === 'finished')
      .reduce((max, round) => Math.max(max, Number(round.number) || 0), 0);
  }

  function finishActiveRound(game) {
    const roundId = game.meta?.currentRoundId;
    const publicRound = roundId ? game.publicRounds?.[roundId] : null;
    const round = roundId ? (game.adminData?.rounds?.[roundId] || publicRound) : null;
    if (!round || round.status !== 'active') {
      throw makeError('failed-precondition', 'Нет активного раунда.');
    }

    const news = toArray(round.news);
    Object.values(game.stocks || {}).forEach(stock => {
      const stockNews = news.filter(item => item.stockId === stock.id);
      const targetNews = stockNews.filter(item =>
        item.changeMode === 'target' && Number.isFinite(Number(item.targetPrice)) && Number(item.targetPrice) > 0
      );
      const oldPrice = Number(stock.price);
      let newPrice;
      let plannedChangePct;
      let changeMode = 'percent';
      let targetPrice = null;

      if (targetNews.length) {
        changeMode = 'target';
        targetPrice = round2(Number(targetNews[targetNews.length - 1].targetPrice));
        newPrice = Math.max(0.01, targetPrice);
        plannedChangePct = oldPrice ? round2((newPrice / oldPrice - 1) * 100) : 0;
      } else {
        plannedChangePct = stockNews.reduce((sum, item) => sum + Number(item.changePct || 0), 0);
        newPrice = Math.max(0.01, round2(oldPrice * (1 + plannedChangePct / 100)));
      }

      const actualChangePct = oldPrice ? round2((newPrice / oldPrice - 1) * 100) : 0;
      stock.price = newPrice;
      stock.history = toArray(stock.history);
      stock.history.push({ round: Number(round.number), price: newPrice, date: new Date().toISOString() });
      round.priceChanges ||= [];
      round.priceChanges.push({
        stockId: stock.id,
        name: stock.name,
        oldPrice,
        newPrice,
        changeMode,
        targetPrice,
        plannedChangePct: round2(plannedChangePct),
        changePct: actualChangePct
      });
    });

    round.status = 'finished';
    round.finishedAt = new Date().toISOString();
    game.adminData ||= { rounds: {} };
    game.adminData.rounds ||= {};
    game.adminData.rounds[roundId] = clone(round);
    game.publicRounds[roundId] = publicRoundFrom(round);
    game.meta.currentRoundId = null;
    return { ok: true, roundNumber: round.number };
  }

  async function registerPlayer(data) {
    const uid = requirePlayer();
    const existing = await getPlayer(uid);
    if (existing) return existing;

    const { nickname, key: nicknameKey } = normalizeNickname(data?.nickname);
    const metaSnapshot = await database.ref('game/meta').once('value');
    const meta = metaSnapshot.val();
    if (!meta) throw makeError('failed-precondition', 'Администратор должен сначала создать общую игру.');

    const nicknameRef = database.ref(`game/nicknames/${nicknameKey}`);
    const claim = await nicknameRef.transaction(current => {
      if (current == null || current === uid) return uid;
      return;
    }, undefined, false);
    if (claim.snapshot.val() !== uid) throw makeError('already-exists', 'Этот ник уже занят. Придумайте другой.');

    const player = {
      id: uid,
      nickname,
      nicknameKey,
      balance: Number(meta.startingBalance) || 10000,
      portfolio: {},
      deals: [],
      createdAt: new Date().toISOString()
    };
    await database.ref(`game/players/${uid}`).set(player);
    return player;
  }

  async function createStock(data) {
    requireAdmin();
    const name = String(data?.name || '').trim();
    const price = Number(data?.price);
    if (name.length < 2 || name.length > 40) throw makeError('invalid-argument', 'Название акции должно содержать 2–40 символов.');
    if (!Number.isFinite(price) || price <= 0 || price > 1000000000) throw makeError('invalid-argument', 'Укажите корректную стартовую цену.');
    const stockId = makePushId('game/stocks');

    await transactAdminGame(game => {
      ensureGameShape(game);
      if (Object.values(game.stocks).some(stock => String(stock.name).toLocaleLowerCase('ru-RU') === name.toLocaleLowerCase('ru-RU'))) {
        throw makeError('already-exists', 'Акция с таким названием уже существует.');
      }
      const lastFinished = Object.values(game.publicRounds)
        .filter(round => round.status === 'finished')
        .sort((a, b) => (Date.parse(b.finishedAt || '') || Number(b.number)) - (Date.parse(a.finishedAt || '') || Number(a.number)))[0];
      const initialPrice = round2(price);
      game.stocks[stockId] = {
        id: stockId,
        name,
        price: initialPrice,
        history: [{ round: lastFinished ? Number(lastFinished.number) : 0, price: initialPrice, date: new Date().toISOString() }]
      };
    });
    return { ok: true, stockId };
  }

  async function createScenario(data) {
    requireAdmin();
    const number = Number.parseInt(data?.number, 10);
    const durationMinutes = Number(data?.durationMinutes) || 0;
    const title = String(data?.title || '').trim();
    if (!Number.isInteger(number) || number < 1) throw makeError('invalid-argument', 'Укажите корректный номер раунда.');
    if (!Number.isFinite(durationMinutes) || durationMinutes < 0 || durationMinutes > 1440) throw makeError('invalid-argument', 'Таймер должен быть от 0 до 1440 минут.');
    if (title.length < 2 || title.length > 80) throw makeError('invalid-argument', 'Название сценария должно содержать 2–80 символов.');
    const roundId = makePushId('game/draftRounds');

    await transactAdminGame(game => {
      ensureGameShape(game);
      const allRounds = [...Object.values(game.draftRounds), ...Object.values(game.publicRounds)];
      if (allRounds.some(round => Number(round.number) === number)) throw makeError('already-exists', `Раунд #${number} уже существует.`);
      game.draftRounds[roundId] = {
        id: roundId, number, title, status: 'draft', createdAt: new Date().toISOString(),
        startedAt: null, finishedAt: null, durationMinutes, endsAt: null, news: []
      };
    });
    return { ok: true, roundId };
  }

  async function createRoundsOneToTen() {
    requireAdmin();
    await transactAdminGame(game => {
      ensureGameShape(game);
      const existing = new Set([...Object.values(game.draftRounds), ...Object.values(game.publicRounds)].map(round => Number(round.number)));
      const now = new Date().toISOString();
      for (let number = 1; number <= 10; number += 1) {
        if (existing.has(number)) continue;
        const id = makePushId(`game/draftRounds/${number}`);
        game.draftRounds[id] = {
          id, number, title: `Сценарий раунда #${number}`, status: 'draft', createdAt: now,
          startedAt: null, finishedAt: null, durationMinutes: 0, endsAt: null, news: []
        };
      }
    });
    return { ok: true };
  }

  async function addNews(data) {
    requireAdmin();
    const roundId = String(data?.roundId || '');
    const newsType = data?.newsType === 'general' ? 'general' : 'stock';
    const stockId = String(data?.stockId || '');
    const text = String(data?.text || '').trim();
    const changeMode = data?.changeMode === 'target' ? 'target' : 'percent';
    if (text.length > 500 || (text.length > 0 && text.length < 5)) {
      throw makeError('invalid-argument', 'Заполненный текст новости должен содержать 5–500 символов; поле можно оставить пустым только для корректировки цены акции.');
    }
    if (newsType === 'general' && !text) {
      throw makeError('invalid-argument', 'У общей новости должен быть текст длиной 5–500 символов.');
    }
    const newsId = makePushId(`game/draftRounds/${roundId}/news`);

    await transactAdminGame(game => {
      const draftEntry = findDraftEntry(game.draftRounds, roundId);
      if (!draftEntry) throw makeError('not-found', 'Черновик раунда не найден.');
      const [storedRoundId, round] = draftEntry;
      round.id = storedRoundId;
      let news;
      if (newsType === 'general') {
        news = { id: newsId, newsType: 'general', text, createdAt: new Date().toISOString() };
      } else {
        if (!game.stocks?.[stockId]) throw makeError('not-found', 'Акция не найдена.');
        if (changeMode === 'target') {
          const targetPrice = Number(data?.targetPrice);
          if (!Number.isFinite(targetPrice) || targetPrice < 0.01 || targetPrice > 1000000000) {
            throw makeError('invalid-argument', 'Точная цена должна быть от 0,01 до 1 000 000 000.');
          }
          news = { id: newsId, stockId, direction: 'target', changeMode: 'target', targetPrice: round2(targetPrice), changePct: 0, text, createdAt: new Date().toISOString() };
        } else {
          const direction = data?.direction;
          const percent = Number(data?.percent);
          if (!['up', 'down', 'neutral'].includes(direction)) throw makeError('invalid-argument', 'Выберите направление изменения цены.');
          if (!Number.isFinite(percent) || percent < 0 || percent > 100 || (direction !== 'neutral' && percent <= 0)) {
            throw makeError('invalid-argument', 'Процент должен быть от 0 до 100; для роста/падения — больше 0.');
          }
          const magnitude = direction === 'neutral' ? 0 : round2(percent);
          news = {
            id: newsId, stockId, direction, changeMode: 'percent',
            changePct: direction === 'up' ? magnitude : direction === 'down' ? -magnitude : 0,
            text, createdAt: new Date().toISOString()
          };
        }
      }
      round.news = toArray(round.news);
      round.news.push(news);
    });
    return { ok: true, newsId };
  }

  async function deleteNews(data) {
    requireAdmin();
    const roundId = String(data?.roundId || '');
    const newsId = String(data?.newsId || '');
    await transactAdminGame(game => {
      const draftEntry = findDraftEntry(game.draftRounds, roundId);
      if (!draftEntry) throw makeError('not-found', 'Черновик раунда не найден.');
      const [storedRoundId, round] = draftEntry;
      round.id = storedRoundId;
      round.news = toArray(round.news).filter(news => news.id !== newsId);
    });
    return { ok: true };
  }

  async function deleteDraftRound(data) {
    requireAdmin();
    const roundId = String(data?.roundId || '');
    await transactAdminGame(game => {
      const draftEntry = findDraftEntry(game.draftRounds, roundId);
      if (!draftEntry) throw makeError('not-found', 'Черновик не найден.');
      delete game.draftRounds[draftEntry[0]];
    });
    return { ok: true };
  }

  async function publishRound(data) {
    requireAdmin();
    const roundId = String(data?.roundId || '');
    await transactAdminGame(game => {
      ensureGameShape(game);
      const activeId = game.meta.currentRoundId;
      if (activeId && game.publicRounds[activeId]?.status === 'active') throw makeError('failed-precondition', 'Сначала завершите активный раунд.');
      const draftEntry = findDraftEntry(game.draftRounds, roundId);
      if (!draftEntry) throw makeError('not-found', 'Черновик раунда не найден.');
      const [storedRoundId, round] = draftEntry;
      round.id = storedRoundId;
      if (!toArray(round.news).length) throw makeError('failed-precondition', 'Добавьте хотя бы одну новость перед публикацией.');
      if (!Object.keys(game.stocks || {}).length) throw makeError('failed-precondition', 'Сначала создайте хотя бы одну акцию.');
      if (toArray(round.news).some(news => news.newsType !== 'general' && !game.stocks[news.stockId])) throw makeError('failed-precondition', 'В сценарии есть новость для удалённой акции.');

      const now = new Date();
      round.status = 'active';
      round.startedAt = now.toISOString();
      round.publishedAt = now.toISOString();
      round.finishedAt = null;
      round.endsAt = Number(round.durationMinutes) > 0
        ? new Date(now.getTime() + Number(round.durationMinutes) * 60 * 1000).toISOString()
        : null;
      game.adminData.rounds[storedRoundId] = clone(round);
      game.publicRounds[storedRoundId] = publicRoundFrom(round);
      delete game.draftRounds[storedRoundId];
      game.meta.currentRoundId = storedRoundId;
    });
    return { ok: true };
  }

  async function finishRound() {
    requireAdmin();
    return transactAdminGame(game => finishActiveRound(game));
  }

  async function trade(data) {
    const uid = requirePlayer();
    const stockId = String(data?.stockId || '');
    const type = String(data?.type || '');
    const shares = Number(data?.shares);
    if (!['buy', 'sell'].includes(type)) throw makeError('invalid-argument', 'Неизвестная операция.');
    if (!Number.isInteger(shares) || shares < 1 || shares > 1000000) throw makeError('invalid-argument', 'Количество акций должно быть целым числом от 1 до 1 000 000.');

    const metaSnapshot = await database.ref('game/meta').once('value');
    const meta = metaSnapshot.val();
    const roundId = meta?.currentRoundId;
    const roundSnapshot = roundId ? await database.ref(`game/publicRounds/${roundId}`).once('value') : null;
    const round = roundSnapshot?.val();
    if (!round || round.status !== 'active') throw makeError('failed-precondition', 'Торговля доступна только в опубликованном раунде.');
    if (round.endsAt && Date.now() >= Date.parse(round.endsAt)) throw makeError('failed-precondition', 'Время раунда истекло; дождитесь его завершения администратором.');

    const stockSnapshot = await database.ref(`game/stocks/${stockId}`).once('value');
    const stock = stockSnapshot.val();
    if (!stock) throw makeError('not-found', 'Акция не найдена.');
    const price = Number(stock.price);
    const total = round2(price * shares);
    const dealId = makePushId(`game/players/${uid}/deals`);
    let dealMessage = '';

    await transactPlayer(uid, player => {
      player.portfolio ||= {};
      player.deals = toArray(player.deals);
      if (type === 'buy') {
        if (total > Number(player.balance)) throw makeError('failed-precondition', `Не хватает средств: нужно ${total}, доступно ${player.balance}.`);
        player.balance = round2(Number(player.balance) - total);
        const holding = player.portfolio[stockId] || { shares: 0, avgPrice: 0 };
        const nextShares = Number(holding.shares) + shares;
        holding.avgPrice = round2((Number(holding.shares) * Number(holding.avgPrice) + shares * price) / nextShares);
        holding.shares = nextShares;
        player.portfolio[stockId] = holding;
        dealMessage = `Куплено ${shares} × ${stock.name} за ${total} монет.`;
      } else {
        const holding = player.portfolio[stockId];
        if (!holding || Number(holding.shares) < shares) throw makeError('failed-precondition', `Недостаточно акций «${stock.name}» для продажи.`);
        player.balance = round2(Number(player.balance) + total);
        holding.shares = Number(holding.shares) - shares;
        if (holding.shares === 0) delete player.portfolio[stockId];
        dealMessage = `Продано ${shares} × ${stock.name} за ${total} монет.`;
      }
      player.deals.push({ id: dealId, round: Number(round.number), stockId, type, shares, price, total, date: new Date().toISOString() });
      return player;
    });
    return { ok: true, message: dealMessage };
  }

  async function deleteStock(data) {
    requireAdmin();
    const stockId = String(data?.stockId || '');
    const result = await transactAdminGame(game => {
      const stock = game.stocks?.[stockId];
      if (!stock) throw makeError('not-found', 'Акция не найдена.');
      const activeId = game.meta?.currentRoundId;
      const active = activeId ? game.publicRounds?.[activeId] : null;
      const activePrivate = activeId ? game.adminData?.rounds?.[activeId] : null;
      const roundNumber = active?.number || getCurrentRoundNumber(game);
      let refundTotal = 0;

      Object.values(game.players || {}).forEach(player => {
        const holding = player.portfolio?.[stockId];
        if (!holding || Number(holding.shares) <= 0) return;
        const owned = Number(holding.shares);
        const refund = round2(Number(stock.price) * owned);
        player.balance = round2(Number(player.balance) + refund);
        delete player.portfolio[stockId];
        player.deals = toArray(player.deals);
        player.deals.push({
          id: makePushId(`game/players/${player.id}/deals`), round: roundNumber, stockId,
          type: 'liquidation', shares: owned, price: Number(stock.price), total: refund,
          date: new Date().toISOString(), note: 'Акция удалена администратором'
        });
        refundTotal += refund;
      });
      Object.values(game.draftRounds || {}).forEach(round => {
        round.news = toArray(round.news).filter(news => news.stockId !== stockId);
      });
      if (activePrivate) {
        const removedNewsIds = new Set(toArray(activePrivate.news).filter(news => news.stockId === stockId).map(news => news.id));
        activePrivate.news = toArray(activePrivate.news).filter(news => news.stockId !== stockId);
        if (active) active.news = toArray(active.news).filter(news => !removedNewsIds.has(news.id) && news.stockId !== stockId);
      } else if (active) {
        // Legacy public records may still contain stockId; new ones do not.
        active.news = toArray(active.news).filter(news => news.stockId !== stockId);
      }
      delete game.stocks[stockId];
      return { name: stock.name, refund: round2(refundTotal) };
    });
    return { ok: true, ...result };
  }

  async function resetGame() {
    requireAdmin();
    await database.ref('game').set(newGame());
    return { ok: true };
  }

  async function call(name, data = {}) {
    ensureReady();
    switch (name) {
      case 'checkAdmin': return { isAdmin: Boolean(auth.currentUser && auth.currentUser.uid === adminUid) };
      case 'bootstrapGame':
        await transactAdminGame(game => ensureGameShape(game), true);
        return { ok: true };
      case 'registerPlayer': return registerPlayer(data);
      case 'createStock': return createStock(data);
      case 'createScenario': return createScenario(data);
      case 'createRoundsOneToTen': return createRoundsOneToTen();
      case 'addNews': return addNews(data);
      case 'deleteNews': return deleteNews(data);
      case 'deleteDraftRound': return deleteDraftRound(data);
      case 'publishRound': return publishRound(data);
      case 'finishRound': return finishRound();
      case 'trade': return trade(data);
      case 'deleteStock': return deleteStock(data);
      case 'resetGame': return resetGame();
      default: throw makeError('not-found', `Неизвестное действие игры: ${name}`);
    }
  }

  function errorText(error) {
    const code = String(error?.code || '').toLowerCase();
    const message = String(error?.message || 'Не удалось связаться с Firebase.');
    const lowerMessage = message.toLowerCase();
    if (code.includes('auth/invalid-credential') || code.includes('auth/wrong-password') || code.includes('auth/user-not-found')) {
      return 'Неверный email или пароль администратора.';
    }
    if (code.includes('auth/operation-not-allowed')) return 'В Firebase Console включите Anonymous и Email/Password sign-in.';
    if (lowerMessage.includes('uid этого аккаунта')) {
      return 'Этот email-вход имеет другой UID. Сверьте UID в Authentication → Users с adminUid в js/firebase-config.js и database.rules.json.';
    }
    if (code.includes('permission-denied') || code.includes('permission_denied') || lowerMessage.includes('permission denied')) {
      return 'Firebase Rules запретили операцию. Проверьте UID администратора, опубликованы ли database.rules.json в правильном проекте и совпадает ли databaseURL.';
    }
    if (code.includes('already-exists')) return 'Этот ник уже занят. Придумайте другой.';
    if (code.includes('network-request-failed') || lowerMessage.includes('network')) {
      return 'Нет соединения с Firebase. Проверьте интернет и конфигурацию проекта.';
    }
    return message.replace(/^Firebase:\s*/, '');
  }

  function watchState(session, onState, onError = console.error) {
    ensureReady();
    if (!session?.playerId) throw new Error('Нет идентификатора пользователя Firebase.');

    const cache = { meta: null, stocks: null, publicRounds: null, drafts: null, adminRounds: null, players: null };
    const refs = [];
    let stopped = false;

    const emit = () => {
      if (stopped || cache.meta === null || cache.stocks === null || cache.publicRounds === null || cache.players === null) return;
      if (session.role === 'admin' && (cache.drafts === null || cache.adminRounds === null)) return;

      const rounds = toArray(cache.publicRounds).map(round => {
        const privateRound = session.role === 'admin' ? cache.adminRounds?.[round.id] : null;
        return privateRound ? { ...round, ...privateRound, id: round.id } : round;
      });
      if (session.role === 'admin') rounds.push(...toArray(cache.drafts));
      const ownPlayer = cache.players && typeof cache.players === 'object' && cache.players.nickname
        ? [{ ...cache.players, id: cache.players.id || session.playerId }]
        : [];
      onState({
        stocks: toArray(cache.stocks),
        rounds,
        currentRoundId: cache.meta.currentRoundId || null,
        players: session.role === 'admin' ? toArray(cache.players) : ownPlayer,
        startingBalance: Number(cache.meta.startingBalance) || 10000,
        adminPassword: ''
      });
    };

    function listen(path, key) {
      const ref = database.ref(path);
      const callback = snapshot => {
        const value = snapshot.val();
        cache[key] = key === 'meta'
          ? (value || { startingBalance: 10000, currentRoundId: null })
          : (value || {});
        emit();
      };
      ref.on('value', callback, onError);
      refs.push({ ref, callback });
    }

    listen('game/meta', 'meta');
    listen('game/stocks', 'stocks');
    listen('game/publicRounds', 'publicRounds');
    if (session.role === 'admin') {
      listen('game/draftRounds', 'drafts');
      listen('game/adminData/rounds', 'adminRounds');
      listen('game/players', 'players');
    } else {
      listen(`game/players/${session.playerId}`, 'players');
    }

    return () => {
      stopped = true;
      refs.forEach(({ ref, callback }) => ref.off('value', callback));
    };
  }

  async function signInPlayer() {
    ensureReady();
    await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
    if (auth.currentUser && !auth.currentUser.isAnonymous) await auth.signOut();
    if (!auth.currentUser) await auth.signInAnonymously();
    return auth.currentUser;
  }

  async function signInAdmin(email, password) {
    ensureReady();
    await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
    const credential = await auth.signInWithEmailAndPassword(email, password);
    if (credential.user.uid !== adminUid) {
      await auth.signOut();
      throw makeError('permission-denied', 'UID этого аккаунта не назначен администратором в js/firebase-config.js и database.rules.json.');
    }
    await call('bootstrapGame');
    return credential.user;
  }

  async function getPlayer(uid) {
    ensureReady();
    if (!auth.currentUser || auth.currentUser.uid !== uid) return null;
    const snapshot = await database.ref(`game/players/${uid}`).once('value');
    const value = snapshot.val();
    return value ? { ...value, id: uid } : null;
  }

  function onAuthStateChanged(callback, onError) {
    ensureReady();
    return auth.onAuthStateChanged(callback, onError);
  }

  async function changePassword(currentPassword, newPassword) {
    ensureReady();
    const user = auth.currentUser;
    if (!user || !user.email) throw new Error('Сначала войдите в аккаунт администратора по email.');
    const credential = firebase.auth.EmailAuthProvider.credential(user.email, currentPassword);
    await user.reauthenticateWithCredential(credential);
    await user.updatePassword(newPassword);
  }

  window.CloudGame = {
    isConfigured: configured && !initError,
    initError,
    currentUser: () => auth?.currentUser || null,
    errorText,
    call,
    watchState,
    signInPlayer,
    signInAdmin,
    getPlayer,
    onAuthStateChanged,
    signOut: async () => { ensureReady(); return auth.signOut(); },
    changePassword
  };
})();
