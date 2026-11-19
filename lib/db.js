// Хранилище данных.
// • На Vercel (есть переменная DATABASE_URL) — бесплатная база Postgres от Neon.
// • На своём компьютере без DATABASE_URL — обычный файл .data/db.json,
//   чтобы проект можно было запустить и проверить без всякой настройки.

import fs from 'node:fs/promises';
import path from 'node:path';

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';

let implPromise = null;

// Код друга: 8 символов без похожих (0/O, 1/I), например «K7QM2XPA».
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newFriendCode() {
  let c = '';
  for (let i = 0; i < 8; i++) c += CODE_ABC[Math.floor(Math.random() * CODE_ABC.length)];
  return c;
}

export function getDb() {
  if (!implPromise) {
    implPromise = (DATABASE_URL ? postgresDb() : fileDb()).catch((err) => {
      implPromise = null; // при следующем запросе попробуем снова
      throw err;
    });
  }
  return implPromise;
}

// ---------------------------------------------------------------------------
// Postgres (Neon)
// ---------------------------------------------------------------------------
async function postgresDb() {
  const { neon } = await import('@neondatabase/serverless');
  const sql = neon(DATABASE_URL);

  // Таблицы создаются автоматически при первом запуске.
  try {
    await sql`CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE,
      name TEXT NOT NULL DEFAULT '',
      pass_hash TEXT,
      tg_id TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
    await sql`CREATE TABLE IF NOT EXISTS states (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
    // Отзывы игроков разработчику.
    await sql`CREATE TABLE IF NOT EXISTS feedback (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      lang TEXT, platform TEXT, ua TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
    // Ошибки в приложении — без личных данных, одинаковые склеиваются.
    await sql`CREATE TABLE IF NOT EXISTS client_errors (
      hash TEXT PRIMARY KEY,
      message TEXT NOT NULL, source TEXT, ua TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      first_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      notified_at TIMESTAMPTZ
    )`;
    // Служебные значения (например, когда отправлялся последний отчёт).
    await sql`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`;
    // Напоминания бота: до какого времени (мс) они выключены. 0 — включены.
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS remind_off BIGINT NOT NULL DEFAULT 0`;
    // Друзья: код для добавления, заявки/дружбы (a — кто отправил) и «полить дерево».
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS friend_code TEXT UNIQUE`;
    await sql`CREATE TABLE IF NOT EXISTS friendships (
      id SERIAL PRIMARY KEY,
      a INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      b INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (a, b)
    )`;
    await sql`CREATE TABLE IF NOT EXISTS cheers (
      id SERIAL PRIMARY KEY,
      from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day TEXT NOT NULL,
      seen BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (from_id, to_id, day)
    )`;
  } catch (err) {
    // Если две функции одновременно создавали таблицы, одна может получить
    // ошибку «уже существует» — это не страшно.
    if (!/already exists|duplicate key/i.test(String(err.message))) throw err;
  }

  const one = (rows) => rows[0] || null;

  return {
    async createUser({ email = null, name = '', passHash = null, tgId = null }) {
      return one(await sql`
        INSERT INTO users (email, name, pass_hash, tg_id)
        VALUES (${email}, ${name}, ${passHash}, ${tgId})
        RETURNING id, email, name, tg_id, pass_hash, remind_off`);
    },
    async getUserByEmail(email) {
      return one(await sql`SELECT id, email, name, tg_id, pass_hash, remind_off FROM users WHERE email = ${email}`);
    },
    async getUserById(id) {
      return one(await sql`SELECT id, email, name, tg_id, pass_hash, remind_off FROM users WHERE id = ${id}`);
    },
    async getUserByTg(tgId) {
      return one(await sql`SELECT id, email, name, tg_id, pass_hash, remind_off FROM users WHERE tg_id = ${tgId}`);
    },
    async setTelegram(userId, tgId) {
      await sql`UPDATE users SET tg_id = ${tgId} WHERE id = ${userId}`;
    },
    async setLogin(userId, email, passHash) {
      await sql`UPDATE users SET email = ${email}, pass_hash = ${passHash} WHERE id = ${userId}`;
    },
    async setPassword(userId, passHash) {
      await sql`UPDATE users SET pass_hash = ${passHash} WHERE id = ${userId}`;
    },
    async setRemindOff(userId, untilMs) {
      await sql`UPDATE users SET remind_off = ${untilMs} WHERE id = ${userId}`;
    },
    // Кому слать напоминания: у кого привязан Telegram. Берём их сохранение,
    // чтобы знать язык и когда игрок заходил последний раз.
    async listRemindable() {
      const rows = await sql`SELECT u.id, u.tg_id, u.remind_off, s.data
        FROM users u LEFT JOIN states s ON s.user_id = u.id WHERE u.tg_id IS NOT NULL`;
      return rows.map(r => ({ id: r.id, tgId: r.tg_id, remindOff: Number(r.remind_off) || 0, data: r.data || {} }));
    },
    // --- для статистики, отзывов и ошибок ---
    async listUsersForStats() {
      const rows = await sql`SELECT id, (email IS NOT NULL) AS has_email, (tg_id IS NOT NULL) AS has_tg, created_at FROM users`;
      return rows.map(r => ({ id: r.id, hasEmail: r.has_email, hasTg: r.has_tg, createdAt: new Date(r.created_at).getTime() }));
    },
    async listStates() {
      const rows = await sql`SELECT user_id, data, updated_at FROM states`;
      return rows.map(r => ({ userId: r.user_id, data: r.data, updatedAt: new Date(r.updated_at).getTime() }));
    },
    async listRecentUsers(limit = 15) {
      const rows = await sql`SELECT id, name, email, tg_id, created_at FROM users ORDER BY created_at DESC NULLS LAST, id DESC LIMIT ${limit}`;
      return rows.map(r => ({ id: r.id, name: r.name, email: r.email, tgId: r.tg_id, createdAt: new Date(r.created_at).getTime() }));
    },
    async countUsers() {
      return Number(one(await sql`SELECT count(*)::int AS n FROM users`).n);
    },
    async deleteUser(id) {
      await sql`DELETE FROM users WHERE id = ${id}`;
    },

    // --- Друзья ---
    async getFriendCode(userId) {
      for (let i = 0; i < 6; i++) {
        const cur = one(await sql`SELECT friend_code FROM users WHERE id = ${userId}`);
        if (!cur) return null;
        if (cur.friend_code) return cur.friend_code;
        try {
          await sql`UPDATE users SET friend_code = ${newFriendCode()} WHERE id = ${userId} AND friend_code IS NULL`;
        } catch (err) {
          if (!/duplicate|unique/i.test(String(err.message))) throw err; // совпал код — пробуем другой
        }
      }
      throw new Error('Could not create a friend code');
    },
    async getUserByFriendCode(code) {
      return one(await sql`SELECT id, name, tg_id FROM users WHERE friend_code = ${code}`);
    },
    async listFriendships(userId) {
      const rows = await sql`SELECT f.id, f.a, f.status, f.created_at, u.id AS other_id, u.name AS other_name, u.tg_id AS other_tg
        FROM friendships f JOIN users u ON u.id = CASE WHEN f.a = ${userId} THEN f.b ELSE f.a END
        WHERE f.a = ${userId} OR f.b = ${userId} ORDER BY f.created_at`;
      return rows.map(r => ({ id: r.id, status: r.status, outgoing: r.a === Number(userId), otherId: r.other_id, otherName: r.other_name, otherTg: r.other_tg }));
    },
    async findFriendship(x, y) {
      return one(await sql`SELECT id, a, b, status FROM friendships WHERE (a = ${x} AND b = ${y}) OR (a = ${y} AND b = ${x})`);
    },
    async addFriendship(a, b) {
      return one(await sql`INSERT INTO friendships (a, b) VALUES (${a}, ${b}) ON CONFLICT (a, b) DO NOTHING RETURNING id`)?.id || null;
    },
    async acceptFriendship(id) {
      await sql`UPDATE friendships SET status = 'accepted' WHERE id = ${id}`;
    },
    async deleteFriendship(id) {
      await sql`DELETE FROM friendships WHERE id = ${id}`;
    },
    async countFriendships() {
      return Number(one(await sql`SELECT count(*)::int AS n FROM friendships WHERE status = 'accepted'`).n);
    },
    async getStatesFor(ids) {
      if (!ids.length) return new Map();
      const rows = await sql`SELECT user_id, data FROM states WHERE user_id = ANY(${ids.map(Number)})`;
      return new Map(rows.map(r => [r.user_id, r.data]));
    },
    async addCheer(from, to, day) {
      return (await sql`INSERT INTO cheers (from_id, to_id, day) VALUES (${from}, ${to}, ${day}) ON CONFLICT DO NOTHING RETURNING id`).length > 0;
    },
    async listCheersSent(from, day) {
      return (await sql`SELECT to_id FROM cheers WHERE from_id = ${from} AND day = ${day}`).map(r => r.to_id);
    },
    async countCheersReceived(to) {
      return Number(one(await sql`SELECT count(*)::int AS n FROM cheers WHERE to_id = ${to}`).n);
    },
    // Непрочитанные «полили дерево» — отдаём и сразу помечаем прочитанными.
    async takeUnseenCheers(to) {
      const rows = await sql`UPDATE cheers c SET seen = true FROM users u
        WHERE c.to_id = ${to} AND c.seen = false AND u.id = c.from_id
        RETURNING c.id, u.name AS from_name, c.created_at`;
      return rows.map(r => ({ id: r.id, fromName: r.from_name, at: new Date(r.created_at).getTime() }));
    },
    async addFeedback({ userId, text, lang, platform, ua }) {
      return one(await sql`INSERT INTO feedback (user_id, text, lang, platform, ua)
        VALUES (${userId}, ${text}, ${lang}, ${platform}, ${ua}) RETURNING id`).id;
    },
    async getFeedback(id) {
      const r = one(await sql`SELECT id, user_id, text, lang, platform, created_at FROM feedback WHERE id = ${id}`);
      return r ? { ...r, createdAt: new Date(r.created_at).getTime() } : null;
    },
    async listFeedback(limit = 5) {
      const rows = await sql`SELECT f.id, f.text, f.platform, f.created_at, u.name FROM feedback f
        LEFT JOIN users u ON u.id = f.user_id ORDER BY f.id DESC LIMIT ${limit}`;
      return rows.map(r => ({ ...r, createdAt: new Date(r.created_at).getTime() }));
    },
    async countFeedbackSince(ms) {
      return Number(one(await sql`SELECT count(*)::int AS n FROM feedback WHERE created_at > to_timestamp(${ms / 1000})`).n);
    },
    async upsertError({ hash, message, source, ua }) {
      const r = one(await sql`INSERT INTO client_errors (hash, message, source, ua) VALUES (${hash}, ${message}, ${source}, ${ua})
        ON CONFLICT (hash) DO UPDATE SET count = client_errors.count + 1, last_at = now(), ua = EXCLUDED.ua
        RETURNING count, notified_at`);
      return { count: r.count, notifiedAt: r.notified_at ? new Date(r.notified_at).getTime() : 0 };
    },
    async markErrorNotified(hash) {
      await sql`UPDATE client_errors SET notified_at = now() WHERE hash = ${hash}`;
    },
    async listErrors(sinceMs, limit = 10) {
      const rows = await sql`SELECT message, source, ua, count, last_at FROM client_errors
        WHERE last_at > to_timestamp(${sinceMs / 1000}) ORDER BY count DESC LIMIT ${limit}`;
      return rows.map(r => ({ ...r, lastAt: new Date(r.last_at).getTime() }));
    },
    async getMeta(key) {
      return one(await sql`SELECT value FROM meta WHERE key = ${key}`)?.value ?? null;
    },
    async setMeta(key, value) {
      await sql`INSERT INTO meta (key, value) VALUES (${key}, ${String(value)})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    },
    async getState(userId) {
      const row = one(await sql`SELECT data, updated_at FROM states WHERE user_id = ${userId}`);
      return row ? { data: row.data, updatedAt: new Date(row.updated_at).getTime() } : null;
    },
    async saveState(userId, data) {
      const row = one(await sql`
        INSERT INTO states (user_id, data, updated_at)
        VALUES (${userId}, ${JSON.stringify(data)}::jsonb, now())
        ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()
        RETURNING updated_at`);
      return new Date(row.updated_at).getTime();
    },
  };
}

// ---------------------------------------------------------------------------
// Файл на диске (только для локального запуска)
// ---------------------------------------------------------------------------
async function fileDb() {
  if (process.env.VERCEL) {
    throw Object.assign(new Error(
      'База данных не подключена. В Vercel откройте Storage → Create Database → Neon ' +
      'и подключите её к проекту, затем сделайте Redeploy. / Database is not connected: ' +
      'in Vercel open Storage → Create Database → Neon, connect it and redeploy.'
    ), { expose: true });
  }
  const file = path.join(process.cwd(), '.data', 'db.json');
  let db = { nextId: 1, users: [], states: {} };
  try {
    db = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch { /* файла ещё нет */ }
  db.feedback = db.feedback || [];
  db.errors = db.errors || {};
  db.meta = db.meta || {};
  db.friendships = db.friendships || [];
  db.cheers = db.cheers || [];

  let writing = Promise.resolve();
  const persist = () => {
    writing = writing.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(db, null, 2));
    });
    return writing;
  };
  const copy = (u) => (u ? { ...u } : null);

  return {
    async createUser({ email = null, name = '', passHash = null, tgId = null }) {
      if (email && db.users.some(u => u.email === email)) {
        const e = new Error('duplicate key'); e.code = '23505'; throw e;
      }
      const user = { id: db.nextId++, email, name, pass_hash: passHash, tg_id: tgId, created_at: Date.now(), remind_off: 0 };
      db.users.push(user);
      await persist();
      return copy(user);
    },
    async getUserByEmail(email) { return copy(db.users.find(u => u.email === email)); },
    async getUserById(id) { return copy(db.users.find(u => u.id === Number(id))); },
    async getUserByTg(tgId) { return copy(db.users.find(u => u.tg_id === tgId)); },
    async setTelegram(userId, tgId) {
      const u = db.users.find(x => x.id === Number(userId));
      if (u) { u.tg_id = tgId; await persist(); }
    },
    async setLogin(userId, email, passHash) {
      if (db.users.some(u => u.email === email && u.id !== Number(userId))) {
        const e = new Error('duplicate key'); e.code = '23505'; throw e;
      }
      const u = db.users.find(x => x.id === Number(userId));
      if (u) { u.email = email; u.pass_hash = passHash; await persist(); }
    },
    async setPassword(userId, passHash) {
      const u = db.users.find(x => x.id === Number(userId));
      if (u) { u.pass_hash = passHash; await persist(); }
    },
    async setRemindOff(userId, untilMs) {
      const u = db.users.find(x => x.id === Number(userId));
      if (u) { u.remind_off = untilMs; await persist(); }
    },
    async listRemindable() {
      return db.users.filter(u => u.tg_id).map(u => ({
        id: u.id, tgId: u.tg_id, remindOff: Number(u.remind_off) || 0, data: db.states[u.id]?.data || {},
      }));
    },
    async listUsersForStats() {
      return db.users.map(u => ({ id: u.id, hasEmail: Boolean(u.email), hasTg: Boolean(u.tg_id), createdAt: u.created_at || 0 }));
    },
    async listStates() {
      return Object.entries(db.states).map(([userId, s]) => ({ userId: Number(userId), data: s.data, updatedAt: s.updatedAt }));
    },
    async listRecentUsers(limit = 15) {
      return db.users.slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0) || b.id - a.id).slice(0, limit)
        .map(u => ({ id: u.id, name: u.name, email: u.email, tgId: u.tg_id, createdAt: u.created_at || 0 }));
    },
    async countUsers() { return db.users.length; },
    async deleteUser(id) {
      db.users = db.users.filter(u => u.id !== Number(id));
      delete db.states[id];
      db.feedback = db.feedback.filter(f => f.user_id !== Number(id));
      db.friendships = db.friendships.filter(f => f.a !== Number(id) && f.b !== Number(id));
      db.cheers = db.cheers.filter(c => c.from_id !== Number(id) && c.to_id !== Number(id));
      await persist();
    },

    // --- Друзья ---
    async getFriendCode(userId) {
      const u = db.users.find(x => x.id === Number(userId));
      if (!u) return null;
      while (!u.friend_code) {
        const code = newFriendCode();
        if (!db.users.some(x => x.friend_code === code)) { u.friend_code = code; await persist(); }
      }
      return u.friend_code;
    },
    async getUserByFriendCode(code) {
      const u = db.users.find(x => x.friend_code === code);
      return u ? { id: u.id, name: u.name, tg_id: u.tg_id } : null;
    },
    async listFriendships(userId) {
      const id = Number(userId);
      return db.friendships.filter(f => f.a === id || f.b === id).map(f => {
        const other = db.users.find(x => x.id === (f.a === id ? f.b : f.a));
        return { id: f.id, status: f.status, outgoing: f.a === id, otherId: other?.id, otherName: other?.name || '', otherTg: other?.tg_id || null };
      }).filter(f => f.otherId);
    },
    async findFriendship(x, y) {
      return db.friendships.find(f => (f.a === Number(x) && f.b === Number(y)) || (f.a === Number(y) && f.b === Number(x))) || null;
    },
    async addFriendship(a, b) {
      if (db.friendships.some(f => f.a === Number(a) && f.b === Number(b))) return null;
      const id = (Number(db.meta.friend_seq) || 0) + 1;
      db.meta.friend_seq = String(id);
      db.friendships.push({ id, a: Number(a), b: Number(b), status: 'pending', created_at: Date.now() });
      await persist();
      return id;
    },
    async acceptFriendship(id) {
      const f = db.friendships.find(x => x.id === Number(id));
      if (f) { f.status = 'accepted'; await persist(); }
    },
    async deleteFriendship(id) {
      db.friendships = db.friendships.filter(x => x.id !== Number(id));
      await persist();
    },
    async countFriendships() {
      return db.friendships.filter(f => f.status === 'accepted').length;
    },
    async getStatesFor(ids) {
      return new Map(ids.map(Number).filter(id => db.states[id]).map(id => [id, db.states[id].data]));
    },
    async addCheer(from, to, day) {
      if (db.cheers.some(c => c.from_id === Number(from) && c.to_id === Number(to) && c.day === day)) return false;
      const id = (Number(db.meta.cheer_seq) || 0) + 1;
      db.meta.cheer_seq = String(id);
      db.cheers.push({ id, from_id: Number(from), to_id: Number(to), day, seen: false, created_at: Date.now() });
      await persist();
      return true;
    },
    async listCheersSent(from, day) {
      return db.cheers.filter(c => c.from_id === Number(from) && c.day === day).map(c => c.to_id);
    },
    async countCheersReceived(to) {
      return db.cheers.filter(c => c.to_id === Number(to)).length;
    },
    async takeUnseenCheers(to) {
      const list = db.cheers.filter(c => c.to_id === Number(to) && !c.seen);
      list.forEach(c => { c.seen = true; });
      if (list.length) await persist();
      return list.map(c => ({ id: c.id, fromName: db.users.find(u => u.id === c.from_id)?.name || '', at: c.created_at }));
    },
    async addFeedback({ userId, text, lang, platform, ua }) {
      const id = (Number(db.meta.feedback_seq) || db.feedback.reduce((m, f) => Math.max(m, f.id), 0)) + 1;
      db.meta.feedback_seq = String(id);
      db.feedback.push({ id, user_id: userId, text, lang, platform, ua, createdAt: Date.now() });
      await persist();
      return id;
    },
    async getFeedback(id) { return db.feedback.find(f => f.id === Number(id)) || null; },
    async listFeedback(limit = 5) {
      return db.feedback.slice(-limit).reverse().map(f => ({ ...f, name: db.users.find(u => u.id === f.user_id)?.name }));
    },
    async countFeedbackSince(ms) { return db.feedback.filter(f => f.createdAt > ms).length; },
    async upsertError({ hash, message, source, ua }) {
      const e = db.errors[hash] || (db.errors[hash] = { hash, message, source, count: 0, firstAt: Date.now(), notifiedAt: 0 });
      e.count++; e.lastAt = Date.now(); e.ua = ua;
      await persist();
      return { count: e.count, notifiedAt: e.notifiedAt };
    },
    async markErrorNotified(hash) { if (db.errors[hash]) { db.errors[hash].notifiedAt = Date.now(); await persist(); } },
    async listErrors(sinceMs, limit = 10) {
      return Object.values(db.errors).filter(e => e.lastAt > sinceMs).sort((a, b) => b.count - a.count).slice(0, limit);
    },
    async getMeta(key) { return db.meta[key] ?? null; },
    async setMeta(key, value) { db.meta[key] = String(value); await persist(); },
    async getState(userId) { return db.states[userId] || null; },
    async saveState(userId, data) {
      const updatedAt = Date.now();
      db.states[userId] = { data, updatedAt };
      await persist();
      return updatedAt;
    },
  };
}
