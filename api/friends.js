// Друзья.
//   GET  /api/friends              — мой код, друзья с прогрессом, заявки.
//   GET  /api/friends?id=<id>      — подробный профиль друга (с деревом).
//   GET  /api/friends?inbox=1      — непрочитанные «полили дерево» и число новых заявок.
//   POST { action: 'preview', code }        — чей это код (имя), перед добавлением.
//   POST { action: 'add', code }            — отправить заявку (или принять встречную).
//   POST { action: 'accept' | 'decline' | 'remove', id }  — по id дружбы/заявки.
//   POST { action: 'cheer', id }            — «полить дерево» друга (раз в день).
//
// Приватность: друзьям уходят только итоги — уровни, сила ветвей, огоньки,
// бейджи и дерево. Заметки, дневник, история отметок, почта, названия своих
// дел, подветвей и целей не передаются никогда.

import { getDb } from '../lib/db.js';
import { send, readBody, handle, currentUser, tr } from '../lib/http.js';
import { tgApi, appUrl } from '../lib/admin.js';
import { blockedFor, hit } from '../lib/limit.js';
import { compute, normalizeSave, earnedBadges } from '../public/js/game.js';
import { SPHERES, ACTIONS } from '../public/js/data.js';

const DAY = 24 * 60 * 60 * 1000;
const MAX_FRIENDS = 50;
const STANDARD_ACTS = new Set(ACTIONS.map(a => a.id));

// Код из ввода игрока: «k7qm-2xpa», ссылка с ?friend=… или t.me/…?start=F…
export function parseCode(input) {
  const s = String(input || '');
  const m = s.match(/(?:friend=|start=F)([A-Za-z0-9-]+)/);
  return (m ? m[1] : s).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

// Обезличенный профиль: только итоги, без личных записей.
export function buildProfile(user, raw, { now = Date.now(), tzo = 0, full = false } = {}) {
  const base = { id: user.id, name: user.name || '—' };
  const save = raw && Array.isArray(raw.events) ? normalizeSave(raw, user.name) : null;
  if (!save) {
    return { ...base, level: 0, stage: null, totalXp: 0, weekXp: 0, today: 0, lastActive: 0, streak: 0, lit: 0, theme: 'spring', spheres: [] };
  }
  const st = compute(save, now);
  // «Сегодня» — по часовому поясу того, кто смотрит (tzo — getTimezoneOffset в минутах).
  const local = now - tzo * 60000;
  const todayFrom = Math.floor(local / DAY) * DAY + tzo * 60000;
  let weekXp = 0; let today = 0; let lastActive = 0;
  for (const e of save.events) {
    const eff = st.effects[e.id];
    if (!eff?.valid || e.k === 'bad') continue;
    const gained = Object.values(eff.gains || {}).reduce((a, v) => a + Math.max(0, v), 0);
    if (e.t > now - 7 * DAY && e.t <= now) weekXp += gained;
    if (e.t <= now) lastActive = Math.max(lastActive, e.t);
    if (e.t >= todayFrom && e.t <= now) today++;
  }
  const live = Object.entries(st.streaks).filter(([, k]) => k.status !== 'out');
  const summary = {
    ...base,
    level: st.player.level,
    stage: { name: st.stage.name, en: st.stage.en },
    totalXp: st.totalXp, weekXp, today, lastActive,
    streak: Math.max(0, ...live.map(([, k]) => k.days)),
    lit: live.filter(([, k]) => k.status === 'lit').length,
    theme: save.theme || 'spring',
    spheres: SPHERES.map(s => ({ id: s.id, level: st.spheres[s.id].level, health: Math.round(st.spheres[s.id].health), started: st.spheres[s.id].started })),
  };
  if (!full) return summary;
  return {
    ...summary,
    badges: earnedBadges(st).filter(b => b.earned).map(b => b.id),
    goalsDone: st.goalsDone || 0,
    // Огоньки — только стандартных дел: названия своих дел личные.
    topStreaks: live.filter(([id]) => STANDARD_ACTS.has(id)).sort((a, b) => b[1].days - a[1].days).slice(0, 3)
      .map(([act, k]) => ({ act, days: k.days, status: k.status })),
    // Минимум данных, чтобы нарисовать дерево. Подветви — без названий.
    tree: {
      player: { level: st.player.level },
      stage: { name: st.stage.name, en: st.stage.en },
      perks: { growth: st.perks.growth, decor: [...st.perks.decor] },
      spheres: Object.fromEntries(Object.entries(st.spheres).map(([id, s]) => [id, {
        level: s.level, unlocked: s.unlocked, health: s.health, started: s.started, progress: s.progress,
        subList: (s.subList || []).map(x => ({ xp: x.xp })),
      }])),
    },
  };
}

// Сообщение другу в Telegram (если привязан) — на его языке, с кнопкой «Открыть».
async function notify(db, other, ru, en) {
  if (!other?.tg_id || !process.env.TELEGRAM_BOT_TOKEN) return;
  const state = await db.getState(other.id).catch(() => null);
  const isEn = String(state?.data?.lang || '').startsWith('en');
  await tgApi('sendMessage', {
    chat_id: other.tg_id,
    text: isEn ? en : ru,
    reply_markup: { inline_keyboard: [[{ text: isEn ? '🌳 Open friends' : '🌳 Открыть друзей', web_app: { url: `${appUrl()}/?tab=friends` } }]] },
  });
}

export default handle(async (req, res) => {
  const me = await currentUser(req);
  if (!me) return send(res, 401, { error: tr(req, 'Нужно войти в аккаунт', 'Please log in') });
  const db = await getDb();
  const url = new URL(req.url, 'http://x');
  const now = Date.now();
  const tzo = Math.max(-840, Math.min(840, Number(url.searchParams.get('tzo')) || 0));

  if (req.method === 'GET') {
    if (url.searchParams.get('inbox')) {
      const list = await db.listFriendships(me.id);
      return send(res, 200, {
        cheers: await db.takeUnseenCheers(me.id),
        incoming: list.filter(f => f.status === 'pending' && !f.outgoing).length,
      });
    }
    const list = await db.listFriendships(me.id);
    const friendId = Number(url.searchParams.get('id'));
    if (friendId) {
      const f = list.find(x => x.otherId === friendId && x.status === 'accepted');
      if (!f) return send(res, 404, { error: tr(req, 'Этого игрока нет среди друзей', 'This player isn’t your friend') });
      const states = await db.getStatesFor([friendId]);
      const profile = buildProfile({ id: friendId, name: f.otherName }, states.get(friendId), { now, tzo, full: true });
      profile.cheers = await db.countCheersReceived(friendId);
      profile.cheeredToday = (await db.listCheersSent(me.id, new Date(now).toISOString().slice(0, 10))).includes(friendId);
      return send(res, 200, { friend: profile });
    }
    const accepted = list.filter(f => f.status === 'accepted');
    const states = await db.getStatesFor([me.id, ...accepted.map(f => f.otherId)]);
    const friends = accepted.map(f => ({ ...buildProfile({ id: f.otherId, name: f.otherName }, states.get(f.otherId), { now, tzo }), since: f.id }));
    return send(res, 200, {
      code: await db.getFriendCode(me.id),
      me: buildProfile(me, states.get(me.id), { now, tzo }),
      friends,
      incoming: list.filter(f => f.status === 'pending' && !f.outgoing).map(f => ({ id: f.id, name: f.otherName })),
      outgoing: list.filter(f => f.status === 'pending' && f.outgoing).map(f => ({ id: f.id, name: f.otherName })),
      cheered: await db.listCheersSent(me.id, new Date(now).toISOString().slice(0, 10)),
      max: MAX_FRIENDS,
    });
  }

  if (req.method !== 'POST') return send(res, 405, { error: tr(req, 'Нужен POST-запрос', 'POST request required') });
  const body = await readBody(req);
  const action = body.action;

  if (action === 'preview' || action === 'add') {
    // Подбирать чужие коды перебором нельзя: не больше 30 попыток в час.
    if (await blockedFor(db, 'friend-code', me.id, 30)) {
      return send(res, 429, { error: tr(req, 'Слишком много попыток. Попробуй через час.', 'Too many attempts. Try again in an hour.') });
    }
    await hit(db, 'friend-code', me.id, 60 * 60 * 1000);
    const code = parseCode(body.code);
    const other = code.length === 8 ? await db.getUserByFriendCode(code) : null;
    if (!other) return send(res, 404, { error: tr(req, 'Такого кода нет. Проверь, что он введён без ошибок.', 'No such code. Check it was entered correctly.') });
    if (other.id === me.id) return send(res, 400, { error: tr(req, 'Это твой собственный код 🙂', 'That’s your own code 🙂') });
    const existing = await db.findFriendship(me.id, other.id);
    const status = !existing ? 'none' : existing.status === 'accepted' ? 'friends' : existing.a === me.id ? 'sent' : 'incoming';
    if (action === 'preview') return send(res, 200, { name: other.name, status });

    if (status === 'friends') return send(res, 200, { status, message: tr(req, `Вы уже друзья с «${other.name}»`, `You’re already friends with “${other.name}”`) });
    if (status === 'sent') return send(res, 200, { status, message: tr(req, 'Заявка уже отправлена — ждём ответа', 'Request already sent — waiting for a reply') });
    const count = (await db.listFriendships(me.id)).filter(f => f.status === 'accepted').length;
    if (count >= MAX_FRIENDS) return send(res, 400, { error: tr(req, `Можно дружить максимум с ${MAX_FRIENDS} игроками`, `You can have up to ${MAX_FRIENDS} friends`) });
    if (status === 'incoming') {
      // Друг уже звал нас — просто принимаем его заявку.
      await db.acceptFriendship(existing.id);
      await notify(db, other, `🤝 ${me.name} теперь твой друг в «Древе жизни» — видно деревья друг друга.`, `🤝 ${me.name} is now your friend in Tree of Life — you can see each other’s trees.`);
      return send(res, 200, { status: 'friends', message: tr(req, `Теперь вы друзья с «${other.name}» 🤝`, `You and “${other.name}” are now friends 🤝`) });
    }
    await db.addFriendship(me.id, other.id);
    await notify(db, other,
      `👋 ${me.name} хочет добавить тебя в друзья в «Древе жизни». Открой вкладку «Друзья», чтобы принять заявку.`,
      `👋 ${me.name} wants to be your friend in Tree of Life. Open the Friends tab to accept.`);
    return send(res, 200, { status: 'sent', message: tr(req, `Заявка отправлена «${other.name}»`, `Request sent to “${other.name}”`) });
  }

  if (action === 'accept' || action === 'decline' || action === 'remove') {
    const list = await db.listFriendships(me.id);
    const f = list.find(x => x.id === Number(body.id));
    if (!f) return send(res, 404, { error: tr(req, 'Заявка не найдена — возможно, её уже отменили', 'Request not found — it may have been cancelled') });
    if (action === 'accept') {
      if (f.status !== 'pending' || f.outgoing) return send(res, 400, { error: tr(req, 'Эту заявку принять нельзя', 'This request can’t be accepted') });
      if (list.filter(x => x.status === 'accepted').length >= MAX_FRIENDS) {
        return send(res, 400, { error: tr(req, `Можно дружить максимум с ${MAX_FRIENDS} игроками`, `You can have up to ${MAX_FRIENDS} friends`) });
      }
      await db.acceptFriendship(f.id);
      await notify(db, { id: f.otherId, tg_id: f.otherTg },
        `🤝 ${me.name} принял(а) твою заявку — теперь вы друзья и видите деревья друг друга.`,
        `🤝 ${me.name} accepted your request — you’re friends now and can see each other’s trees.`);
      return send(res, 200, { ok: true });
    }
    await db.deleteFriendship(f.id);
    return send(res, 200, { ok: true });
  }

  if (action === 'cheer') {
    const friendId = Number(body.id);
    const f = (await db.listFriendships(me.id)).find(x => x.otherId === friendId && x.status === 'accepted');
    if (!f) return send(res, 404, { error: tr(req, 'Этого игрока нет среди друзей', 'This player isn’t your friend') });
    const fresh = await db.addCheer(me.id, friendId, new Date(now).toISOString().slice(0, 10));
    if (fresh) {
      await notify(db, { id: friendId, tg_id: f.otherTg },
        `💧 ${me.name} полил(а) твоё дерево в «Древе жизни» — болеет за тебя!`,
        `💧 ${me.name} watered your tree in Tree of Life — they’re rooting for you!`);
    }
    return send(res, 200, { ok: true, already: !fresh });
  }

  return send(res, 400, { error: tr(req, 'Неизвестное действие', 'Unknown action') });
});
