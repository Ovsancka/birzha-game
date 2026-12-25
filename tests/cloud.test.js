const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

let root = {};
let pushCounter = 0;
const listeners = new Map();
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));

function pathParts(path) { return String(path || '').split('/').filter(Boolean); }
function readPath(path) {
  return pathParts(path).reduce((value, key) => value?.[key], root);
}
function writePath(path, value) {
  const parts = pathParts(path);
  if (!parts.length) { root = copy(value) || {}; return; }
  let parent = root;
  for (const key of parts.slice(0, -1)) {
    if (!parent[key] || typeof parent[key] !== 'object') parent[key] = {};
    parent = parent[key];
  }
  const last = parts.at(-1);
  if (value == null) delete parent[last];
  else parent[last] = copy(value);
  notify(path);
}
function notify(changedPath) {
  const changed = pathParts(changedPath);
  for (const [watchedPath, callbacks] of listeners) {
    const watched = pathParts(watchedPath);
    const shared = Math.min(changed.length, watched.length);
    if (!changed.slice(0, shared).every((part, i) => part === watched[i])) continue;
    for (const callback of callbacks) callback({ val: () => copy(readPath(watchedPath)) });
  }
}

const fakeDatabase = {
  ref(path = '') {
    return {
      push() { pushCounter += 1; return { key: `push_${pushCounter}` }; },
      on(event, callback) {
        const callbacks = listeners.get(path) || [];
        callbacks.push(callback);
        listeners.set(path, callbacks);
        callback({ val: () => copy(readPath(path)) });
      },
      off(event, callback) {
        listeners.set(path, (listeners.get(path) || []).filter(item => item !== callback));
      },
      async once() { return { val: () => copy(readPath(path)) }; },
      async get() { return { val: () => copy(readPath(path)) }; },
      async set(value) { writePath(path, value); },
      async update(values) {
        for (const [childPath, value] of Object.entries(values)) writePath(childPath, value);
      },
      async transaction(updater) {
        // Simulate RTDB's cold-cache root transaction. Admin transactions must
        // keep a complete /game value listener active before entering update().
        const coldRoot = path === 'game' && !(listeners.get(path) || []).length;
        const proposed = updater(copy(coldRoot ? null : readPath(path)));
        if (proposed === undefined) return { committed: false, snapshot: { val: () => copy(readPath(path)) } };
        writePath(path, proposed);
        return { committed: true, snapshot: { val: () => copy(readPath(path)) } };
      }
    };
  }
};

const fakeAuth = {
  currentUser: null,
  setPersistence: async () => {},
  onAuthStateChanged: () => () => {},
  signOut: async function () { this.currentUser = null; },
  signInAnonymously: async function () { this.currentUser = { uid: 'player-1', isAnonymous: true }; },
  signInWithEmailAndPassword: async function () {
    this.currentUser = { uid: 'admin-uid', email: 'admin@example.com', isAnonymous: false };
    return { user: this.currentUser };
  }
};
const fakeFirebase = {
  apps: [],
  initializeApp() {
    const app = { auth: () => fakeAuth, database: () => fakeDatabase };
    this.apps.push(app);
    return app;
  },
  app() { return this.apps[0]; },
  auth: {
    Persistence: { LOCAL: 'local' },
    EmailAuthProvider: { credential: (email, password) => ({ email, password }) }
  }
};
const window = {
  firebase: fakeFirebase,
  BIRZHA_FIREBASE_CONFIG: {
    apiKey: 'test-api-key', authDomain: 'test.firebaseapp.com', databaseURL: 'https://test-default-rtdb.firebaseio.com',
    projectId: 'test', storageBucket: 'test.appspot.com', messagingSenderId: '1', appId: '1:1:web:test',
    adminUid: 'admin-uid'
  }
};
const context = { window, firebase: fakeFirebase, console, TextEncoder, btoa, Buffer, Date, Promise, Object, String, Boolean, Error };
vm.runInNewContext(fs.readFileSync(require.resolve('../js/cloud.js'), 'utf8'), context);
const cloud = window.CloudGame;
assert.equal(cloud.isConfigured, true);
assert.equal(cloud.errorText({ code: 'already-exists' }), 'Этот ник уже занят. Придумайте другой.');

async function run() {
  fakeAuth.currentUser = { uid: 'admin-uid', email: 'admin@example.com', isAnonymous: false };
  assert.equal((await cloud.call('checkAdmin')).isAdmin, true);
  await cloud.call('createStock', { name: 'Автоинициализация', price: 10 });
  assert.equal(root.game.meta.startingBalance, 10000, 'admin action initializes an empty RTDB root');
  await cloud.call('resetGame');
  await cloud.call('bootstrapGame');
  assert.equal(root.game.meta.startingBalance, 10000);

  await cloud.call('createStock', { name: 'СеверТех', price: 100 });
  const stockId = Object.keys(root.game.stocks)[0];
  await cloud.call('createScenario', { number: 1, title: 'Точный результат', durationMinutes: 0 });
  const round1 = Object.keys(root.game.draftRounds)[0];
  // Simulate a legacy record where the saved `id` differs from the RTDB child key.
  root.game.draftRounds[round1].id = 'legacy-round-id';
  let legacyRoundState;
  const stopLegacyRoundWatch = cloud.watchState({ role: 'admin', playerId: 'admin-uid' }, state => { legacyRoundState = state; });
  assert.equal(legacyRoundState.rounds.find(round => round.number === 1).id, round1, 'RTDB child key is canonical round ID');
  stopLegacyRoundWatch();
  await cloud.call('addNews', { roundId: 'legacy-round-id', stockId, changeMode: 'percent', direction: 'down', percent: 40, text: 'Производство временно сокращено.' });
  assert.equal(root.game.draftRounds[round1].id, round1, 'legacy round IDs are normalized after editing');
  await cloud.call('addNews', { roundId: round1, stockId, changeMode: 'target', targetPrice: 150, text: 'Компания получила новый заказ.' });
  await cloud.call('addNews', { roundId: round1, stockId, changeMode: 'target', targetPrice: 155, text: 'Руководство пересмотрело прогноз.' });
  await cloud.call('publishRound', { roundId: round1 });

  const publicNews = root.game.publicRounds[round1].news;
  assert.deepEqual(Object.keys(publicNews[0]).sort(), ['createdAt', 'id', 'stockId', 'text']);
  assert.equal('targetPrice' in publicNews[2], false);
  assert.equal(root.game.adminData.rounds[round1].news[2].targetPrice, 155);

  let adminState;
  const stopAdmin = cloud.watchState({ role: 'admin', playerId: 'admin-uid' }, state => { adminState = state; });
  assert.equal(adminState.rounds.find(round => round.id === round1).news[2].targetPrice, 155);

  fakeAuth.currentUser = { uid: 'player-1', isAnonymous: true };
  await assert.rejects(cloud.call('createStock', { name: 'Чужая акция', price: 1 }), error => error.code === 'permission-denied');
  const player = await cloud.call('registerPlayer', { nickname: 'Игрок' });
  assert.equal(player.balance, 10000);
  fakeAuth.currentUser = { uid: 'player-2', isAnonymous: true };
  await assert.rejects(cloud.call('registerPlayer', { nickname: 'игрок' }), error => error.code === 'already-exists');
  fakeAuth.currentUser = { uid: 'player-1', isAnonymous: true };

  let playerState;
  const stopPlayer = cloud.watchState({ role: 'player', playerId: 'player-1' }, state => { playerState = state; });
  const playerNews = playerState.rounds[0].news[0];
  assert.deepEqual(Object.keys(playerNews).sort(), ['createdAt', 'id', 'stockId', 'text']);
  assert.equal('targetPrice' in playerNews, false);
  assert.equal('changePct' in playerNews, false);

  await cloud.call('trade', { stockId, type: 'buy', shares: 3 });
  assert.equal(root.game.players['player-1'].balance, 9700);
  assert.equal(root.game.players['player-1'].portfolio[stockId].shares, 3);

  fakeAuth.currentUser = { uid: 'admin-uid', isAnonymous: false };
  await cloud.call('finishRound');
  assert.equal(root.game.stocks[stockId].price, 155, 'last exact target overrides percent news');
  assert.equal(root.game.publicRounds[round1].priceChanges[0].targetPrice, undefined, 'public history omits target control fields');

  await cloud.call('createScenario', { number: 2, title: 'Сумма процентов', durationMinutes: 0 });
  const round2 = Object.keys(root.game.draftRounds)[0];
  await cloud.call('addNews', { roundId: round2, stockId, direction: 'up', percent: 10, text: 'Экспорт компании вырос за квартал.' });
  await cloud.call('addNews', { roundId: round2, stockId, direction: 'down', percent: 5, text: 'Логистические расходы временно выросли.' });
  await cloud.call('publishRound', { roundId: round2 });
  await cloud.call('finishRound');
  assert.equal(root.game.stocks[stockId].price, 162.75, 'percentage changes sum before applying');

  const deletion = await cloud.call('deleteStock', { stockId });
  assert.equal(deletion.refund, 488.25);
  assert.equal(root.game.players['player-1'].balance, 10188.25);
  assert.equal(root.game.players['player-1'].portfolio[stockId], undefined);

  await cloud.call('resetGame');
  assert.deepEqual(Object.keys(root.game.stocks), []);
  assert.deepEqual(Object.keys(root.game.players), []);

  stopPlayer();
  stopAdmin();
  console.log('Spark client tests passed: admin UID, registration, realtime privacy, trades, target/percent math, liquidation, reset.');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
