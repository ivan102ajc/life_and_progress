// Интерфейс игры: экраны, кнопки, сохранение.

import { SPHERES, SPHERE_BY_ID, SKILLS, SKILL_BY_ID, MATERIALS, RULES, ACTIONS } from './data.js';
import {
  newSave, normalizeSave, compute, uid, allActions, allBadHabits, findAction, findBad,
  findMaterial, countOnDay, skillStatus, dependentSkills, dayKey,
  findSub, subsOf, SUB_RULES, linkedAction, guessAction,
  STREAK_MILESTONES, nextMilestone,
  PATH, pathTier, pathPerks, earnedBadges,
  findGoal, goalProgress, goalPeriod, GOAL_RULES, BADGES,
} from './game.js';
import { THEMES, THEME_BY_ID, applyTheme } from './themes.js';
import { renderTree, renderBranch, subColor } from './tree.js';
import { T, name as nm, plural, locale, setLang, getLang, detectLang, formatMinutes, LANGS } from './i18n.js';
import { api, auth } from './api.js';
import { mergeSaves, sameSave } from './sync.js';
import { planTour, runTour, tourActive, tourBack } from './tour.js';
import { installErrorReporting, reportError } from './report.js';

installErrorReporting();

const DAY = 24 * 60 * 60 * 1000;
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const ui = {
  user: null,
  save: null,
  state: null,
  tab: 'tree',
  selected: null,
  logDay: 0,            // 0 — сегодня, 1 — вчера
  histLimit: 40,        // сколько отметок показано в «Истории»
  filter: 'all',
  skillSphere: 'health',
  matSphere: 'all',
  sync: 'saved',
  authMode: 'register',
  zoom: null,           // id ветви, к которой приблизились
  subPeriod: 'week',    // период сравнения подветвей: week | month | all
  histMode: 'all',      // История: all — все отметки, diary — только заметки
  diaryQuery: '',
  diarySphere: 'all',
};

const MOODS = ['😞', '😕', '😐', '🙂', '😄'];

// ---------------------------------------------------------------------------
// Запуск
// ---------------------------------------------------------------------------

async function start() {
  window.__appStarted = true; // загрузчик в index.html больше не покажет экран ошибки
  applyTheme(THEME_BY_ID.spring);
  bindEvents();

  const tg = await initTelegram();
  setLang(detectLang(tg?.initDataUnsafe?.user?.language_code));
  applyStaticTexts();

  // Переход по ссылке сброса пароля из Telegram — показываем экран нового пароля.
  // ?friend=КОД — приглашение в друзья, ?tab=friends — открыть вкладку (из уведомлений бота).
  const params = new URLSearchParams(location.search);
  if (params.get('friend')) { try { sessionStorage.setItem('tol_friend', params.get('friend')); } catch { /* нет хранилища */ } }
  if (params.get('tab') === 'friends') ui.tab = 'friends';
  if (params.get('friend') || params.get('tab')) { try { history.replaceState(null, '', location.pathname); } catch { /* не важно */ } }
  const pwreset = new URLSearchParams(location.search).get('pwreset');
  if (pwreset) { showResetPassword(pwreset); return; }

  if (tg?.initData) {
    try {
      const res = await api.telegram(tg.initData);
      auth.token = res.token;
      if (res.notice) setTimeout(() => toast(res.notice, 'info'), 800);
    } catch (err) {
      if (err.status !== 501) console.warn('Telegram:', err.message);
    }
  }

  if (auth.token) {
    await loadGame();
  } else {
    showAuth();
  }
}

async function initTelegram() {
  // Telegram передаёт данные запуска в адресе страницы (#tgWebAppData=...).
  if (!location.hash.includes('tgWebAppData')) return null;
  await new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-web-app.js';
    s.onload = resolve;
    s.onerror = resolve;
    document.head.appendChild(s);
  });
  const wa = window.Telegram?.WebApp;
  if (!wa) return null;
  wa.ready();
  wa.expand();
  try { wa.disableVerticalSwipes?.(); } catch { /* старая версия Telegram */ }
  wa.BackButton?.onClick(onTelegramBack);
  document.documentElement.classList.add('in-telegram');
  TG.wa = wa;
  return wa;
}

// --- Telegram: цвета шапки, кнопка «Назад», вибрация ---
const TG = { wa: null };

function haptic(kind) {
  const h = TG.wa?.HapticFeedback;
  if (!h) return;
  try {
    if (kind === 'success' || kind === 'warning' || kind === 'error') h.notificationOccurred(kind);
    else h.impactOccurred(kind || 'light');
  } catch { /* не поддерживается */ }
}

function syncTelegram() {
  const wa = TG.wa;
  if (!wa) return;
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  try { wa.setHeaderColor?.(bg); wa.setBackgroundColor?.(bg); wa.setBottomBarColor?.(bg); } catch { /* старая версия */ }
  const needBack = tourActive() || !$('#sheet').hidden || (ui.save && (ui.tab !== 'tree' || ui.zoom));
  try { needBack ? wa.BackButton?.show() : wa.BackButton?.hide(); } catch { /* старая версия */ }
}

function onTelegramBack() {
  if (tourActive()) { tourBack(); syncTelegram(); return; }
  if (!$('#sheet').hidden) {
    closeSheet();
    if (ui.selected) { ui.selected = null; render(); }
  } else if (ui.zoom) {
    zoomOut();
  } else if (ui.tab !== 'tree') {
    ui.tab = 'tree';
    render();
  }
  syncTelegram();
}

async function loadGame() {
  showScreen('loading');
  try {
    const res = await api.load();
    if (res.token) auth.token = res.token;
    ui.user = res.user;
    try { localStorage.setItem('tol_user', JSON.stringify(res.user)); } catch { /* приватный режим */ }
    const cached = readLocal(res.user.id);
    // Складываем версию с сервера и несохранённую версию с этого устройства.
    const server = res.data ? normalizeSave(res.data, res.user.name) : null;
    const local = cached?.save ? normalizeSave(cached.save, res.user.name) : null;
    ui.save = normalizeSave(mergeSaves(server, local), res.user.name);
    // Язык хранится в аккаунте: выбранный на одном устройстве — и на другом.
    if (ui.save.lang && ui.save.lang !== getLang()) { setLang(ui.save.lang); applyStaticTexts(); }
    if (!ui.save.lang) ui.save.lang = getLang();
    if (!server || !sameSave(server, ui.save)) queueSync();
    showScreen('game');
    render();
    maybeStartTour();
    checkFriendInbox();
    offerFriendFromLink();
  } catch (err) {
    if (err.status === 401) {
      auth.token = null;
      showAuth();
      return;
    }
    // Нет связи или сервер недоступен: открываем игру из сохранения на этом
    // устройстве. Отметки не пропадут — уйдут на сервер, когда связь вернётся.
    let lastUser = null;
    try { lastUser = JSON.parse(localStorage.getItem('tol_user') || 'null'); } catch { /* нет данных */ }
    const cached = lastUser ? readLocal(lastUser.id) : null;
    if (cached?.save && (err.offline || err.status >= 500)) {
      ui.user = lastUser;
      ui.save = normalizeSave(cached.save, lastUser.name);
      if (ui.save.lang && ui.save.lang !== getLang()) { setLang(ui.save.lang); applyStaticTexts(); }
      showScreen('game');
      render();
      setSync('offline', err.message);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(syncNow, 15000);
      toast(T('Нет связи — играешь офлайн. Отметки сохранятся и отправятся позже.', 'No connection — playing offline. Entries are kept and will sync later.'), 'info');
      return;
    }
    // Ошибка не из-за связи — значит, сломалось что-то в самой игре: сообщаем разработчику.
    if (!err.offline && !err.status) reportError(err.message, 'loadGame', err.stack);
    showScreen('error', err.offline || err.status ? err.message : T('Не получилось открыть игру. Мы уже получили отчёт об ошибке — попробуй ещё раз чуть позже.', 'Couldn’t open the game. We’ve received an error report — please try again a bit later.'));
  }
}

function showScreen(name, message) {
  // Плашка «Добавить заметку» и уведомления относятся к игре — убираем их с других экранов.
  if (name !== 'game') { hideSnack(); $('#toasts').innerHTML = ''; }
  $('#auth').hidden = name !== 'auth';
  if (name !== 'auth') $('#auth').innerHTML = '';
  $('#game').hidden = name !== 'game';
  $('#loading').hidden = name !== 'loading' && name !== 'error';
  if (name === 'loading') $('#loading').innerHTML = `<div class="loader-seed"></div><p>${T('Поливаем дерево…', 'Watering the tree…')}</p>`;
  if (name === 'error') {
    $('#loading').innerHTML = `<p class="error-text">${esc(message)}</p><button class="btn" data-action="retry">${T('Попробовать снова', 'Try again')}</button>`;
  }
}

// ---------------------------------------------------------------------------
// Язык
// ---------------------------------------------------------------------------

function langSwitch(cls = '') {
  return `<div class="segmented small lang-switch ${cls}" role="group" aria-label="${T('Язык', 'Language')}">
    ${LANGS.map(l => `<button aria-selected="${getLang() === l.id}" data-action="set-lang" data-lang="${l.id}">${l.name}</button>`).join('')}
  </div>`;
}

// Тексты, которые лежат прямо в index.html (вкладки, заголовок страницы).
function applyStaticTexts() {
  document.title = T('Древо жизни', 'Tree of Life');
  const desc = document.querySelector('meta[name="description"]');
  if (desc) desc.setAttribute('content', T('Игра для саморазвития: реальные полезные дела растят твоё дерево, а вредные привычки заставляют листья желтеть.', 'A self-improvement game: real useful activities grow your tree, bad habits turn its leaves yellow.'));
  const tabs = { tree: T('Дерево', 'Tree'), log: T('Отметить', 'Log'), goals: T('Цели', 'Goals'), skills: T('Развитие', 'Growth'), friends: T('Друзья', 'Friends'), history: T('История', 'History') };
  for (const [tab, label] of Object.entries(tabs)) {
    const span = document.querySelector(`#tabs [data-tab="${tab}"] span`);
    if (span) span.textContent = label;
  }
  $('#tabs')?.setAttribute('aria-label', T('Разделы', 'Sections'));
  document.querySelector('.scene-wrap')?.setAttribute('aria-label', T('Дерево', 'Tree'));
}

// ---------------------------------------------------------------------------
// Вход и регистрация
// ---------------------------------------------------------------------------

function showAuth() {
  showScreen('auth');
  renderAuth();
}

function renderAuth(error = '') {
  const reg = ui.authMode === 'register';
  const demo = { player: { level: 6 }, stage: { name: '' }, spheres: {} };
  for (const s of SPHERES) {
    const lv = { health: 5, mind: 6, career: 3, finance: 2, social: 4, creative: 3, soul: 4, home: 0 }[s.id];
    demo.spheres[s.id] = {
      started: lv > 0, level: lv, progress: .5, health: s.id === 'soul' ? 35 : 100,
      unlocked: (SKILLS[s.id] || []).slice(0, Math.min(3, Math.floor(lv / 2))).map(k => k.id),
    };
  }
  $('#auth').innerHTML = `
    <div class="auth-art">${renderTree(demo, THEME_BY_ID.spring, { reduceMotion })}</div>
    <div class="auth-card">
      <div class="auth-top">
        <h1 class="logo">${T('Древо жизни', 'Tree of Life')}</h1>
        ${langSwitch('lang-auth')}
      </div>
      <p class="auth-lead">${T('Каждое полезное дело в жизни растит ветвь твоего дерева. Вредные привычки заставляют листья желтеть. Прогресс, который видно.', 'Every useful thing you do in real life grows a branch of your tree. Bad habits turn the leaves yellow. Progress you can actually see.')}</p>
      <div class="segmented" role="tablist">
        <button role="tab" aria-selected="${reg}" data-action="auth-mode" data-mode="register">${T('Новый игрок', 'New player')}</button>
        <button role="tab" aria-selected="${!reg}" data-action="auth-mode" data-mode="login">${T('Уже играю', 'I have an account')}</button>
      </div>
      <form id="auth-form" novalidate>
        ${reg ? `<label class="field"><span>${T('Как тебя зовут', 'Your name')}</span><input name="name" autocomplete="nickname" maxlength="40" placeholder="${T('Иван', 'Alex')}"></label>` : ''}
        <label class="field"><span>${T('Почта', 'Email')}</span><input name="email" type="email" autocomplete="email" required placeholder="${T('you@mail.ru', 'you@example.com')}"></label>
        <label class="field"><span>${T('Пароль', 'Password')}</span><input name="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required minlength="6" placeholder="${T('Не короче 6 символов', 'At least 6 characters')}"></label>
        ${reg ? `<p class="field-hint">⚠️ ${T('Запомни пароль. Восстановить его можно через Telegram — привяжи его после входа в настройках. Без Telegram сбросить пароль получится только через поддержку.', 'Remember your password. It can be reset via Telegram — link it in settings after you sign in. Without Telegram, a reset is only possible through support.')}</p>` : ''}
        <p class="form-error" role="alert">${esc(error)}</p>
        <button class="btn btn-primary btn-wide" type="submit">${reg ? T('Посадить своё дерево', 'Plant my tree') : T('Войти', 'Log in')}</button>
        ${!reg ? `<button type="button" class="linklike" data-action="forgot-pass">${T('Забыли пароль?', 'Forgot your password?')}</button>` : ''}
        ${reg ? `<p class="small muted consent">${T('Регистрируясь, ты соглашаешься с', 'By signing up you agree to the')} <a href="/privacy.html${T('', '?lang=en')}" target="_blank" rel="noopener">${T('политикой конфиденциальности', 'privacy policy')}</a>.</p>` : ''}
      </form>
    </div>`;
}

// --- Путь дерева: карта достижений ---
const tierName = (t) => T(t.name[0], t.name[1]);
function grantChip(g) {
  if (g.grow) return `🌿 ${T('Дерево пышнее', 'Fuller tree')}`;
  if (g.boost) return `⚡ ${T('+' + Math.round(g.boost * 100) + '% опыта', '+' + Math.round(g.boost * 100) + '% XP')}`;
  if (g.style) { const th = THEME_BY_ID[g.style]; return `🎨 ${T('Стиль', 'Style')} «${th ? nm(th) : g.style}»`; }
  const d = {
    blossom: ['🌸', ['Цветение', 'Blossom']], fireflies: ['✨', ['Светлячки', 'Fireflies']],
    butterflies: ['🦋', ['Бабочки', 'Butterflies']], birds: ['🐦', ['Птицы', 'Birds']], aura: ['🌟', ['Сияние кроны', 'Radiant glow']],
  }[g.decor];
  return d ? `${d[0]} ${T(d[1][0], d[1][1])}` : '';
}

function openPath() {
  const st = ui.state || compute(ui.save);
  const level = st.player.level;
  const cur = pathTier(level);
  const p = st.player;
  const rows = PATH.map((tier, i) => {
    const reached = level >= tier.level;
    const isCurrent = cur.index === i;
    const chips = tier.grants.map(grantChip).filter(Boolean).map(c => `<span class="rw">${c}</span>`).join('');
    return `<li class="ptier${reached ? ' is-done' : ''}${isCurrent ? ' is-current' : ''}">
      <div class="pnode">${reached ? (isCurrent ? '★' : '✓') : tier.level}</div>
      <div class="pbody">
        <div class="pname">${esc(tierName(tier))} <span class="plvl">${T('ур.', 'lv')} ${tier.level}</span></div>
        <div class="rewards">${chips || `<span class="rw muted">${T('Звание', 'Title')}</span>`}</div>
      </div>
    </li>`;
  }).join('');
  const badgeHtml = earnedBadges(st).map(b => `
    <div class="badge${b.earned ? ' is-on' : ''}">
      <span class="bi">${b.icon}</span>
      <span class="bt"><strong>${esc(T(b.name[0], b.name[1]))}</strong><small>${b.earned ? '✓ ' + T('получено', 'earned') : esc(T(b.desc[0], b.desc[1]))}</small></span>
    </div>`).join('');
  const toNext = cur.next ? T(`До «${tierName(cur.next)}» — ещё ${p.need - p.into} опыта`, `${p.need - p.into} XP to “${tierName(cur.next)}”`) : T('Вершина пути достигнута 🌳', 'You’ve reached the summit 🌳');
  openSheet(`
    <h2>${T('Путь дерева', 'Tree Path')}</h2>
    <p class="path-now">${T('Сейчас', 'Now')}: <strong>${esc(nm(st.stage))}</strong> · ${T('уровень', 'level')} ${level}</p>
    <div class="path-bar"><i style="width:${Math.round(p.progress * 100)}%"></i></div>
    <p class="small muted">${toNext}. ${T('Общий опыт растит дерево и открывает награды.', 'Total XP grows your tree and unlocks rewards.')}</p>
    <ol class="path-map">${rows}</ol>
    <h3>${T('Достижения', 'Achievements')}</h3>
    <div class="badges">${badgeHtml}</div>
    <div class="sheet-actions"><button class="btn btn-primary" data-action="close-sheet">${T('Готово', 'Done')}</button></div>
  `);
}

// --- Поддержка и предупреждение про восстановление пароля ---
// Ссылка на бота игры: ему можно написать, даже если не получается войти.
let botName = null; let botNameLoading = false;
const botLink = () => botName
  ? `<a href="https://t.me/${esc(botName)}?start=support" target="_blank" rel="noopener">@${esc(botName)}</a>`
  : T('боту игры в Telegram', 'the game bot in Telegram');
function supportLink() {
  if (!botName && !botNameLoading) {
    botNameLoading = true;
    api.botInfo().then((r) => {
      botName = r.bot || null;
      if (botName) document.querySelectorAll('.support-bot').forEach((el) => { el.innerHTML = botLink(); });
    }).catch(() => { botNameLoading = false; });
  }
  return `<span class="support-bot">${botLink()}</span>`;
}
// Аккаунт по почте без Telegram: забытый пароль сам не восстановить.
const noRecovery = () => Boolean(ui.user?.email && !ui.user.telegram);
function recoveryWarning({ dismiss = false } = {}) {
  return `
    <div class="warn-box">
      <strong>⚠️ ${T('Привяжи Telegram, чтобы не потерять доступ', 'Link Telegram so you don’t lose access')}</strong>
      <p>${T('Забытый пароль восстанавливается через бота игры в Telegram. Пока Telegram не привязан, сбросить пароль сам ты не сможешь — только написать в поддержку и подтвердить, что аккаунт твой (это дольше и не всегда возможно).',
        'A forgotten password is reset through the game bot in Telegram. Until Telegram is linked, you can’t reset it yourself — only by contacting support and proving the account is yours (slower and not always possible).')}</p>
      <div class="warn-actions">
        <button class="btn btn-small btn-primary" data-action="link-tg">${T('Привязать Telegram', 'Link Telegram')}</button>
        ${dismiss ? `<button class="btn btn-small btn-ghost" data-action="dismiss-tg-warn">${T('Позже', 'Later')}</button>` : ''}
      </div>
    </div>`;
}

// --- Восстановление пароля ---

// Экран «забыли пароль»: ввод почты. Ссылка для сброса придёт в Telegram.
function renderForgot(error = '') {
  showScreen('auth');
  $('#auth').innerHTML = `
    <div class="auth-card">
      <div class="auth-top"><h1 class="logo">${T('Древо жизни', 'Tree of Life')}</h1>${langSwitch('lang-auth')}</div>
      <h2>${T('Восстановление пароля', 'Reset your password')}</h2>
      <p class="auth-lead">${T('Укажи почту аккаунта. Если к нему привязан Telegram, бот пришлёт туда ссылку для нового пароля.', 'Enter your account email. If it has Telegram linked, the bot will send a reset link there.')}</p>
      <form id="forgot-form" novalidate>
        <label class="field"><span>${T('Почта', 'Email')}</span><input name="email" type="email" autocomplete="email" required placeholder="${T('you@mail.ru', 'you@example.com')}"></label>
        <p class="form-error" role="alert">${esc(error)}</p>
        <button class="btn btn-primary btn-wide" type="submit">${T('Прислать ссылку в Telegram', 'Send link to Telegram')}</button>
        <button type="button" class="linklike" data-action="back-to-login">${T('Назад ко входу', 'Back to login')}</button>
      </form>
      <div class="warn-box">
        <strong>${T('К аккаунту не привязан Telegram?', 'No Telegram linked to the account?')}</strong>
        <p>${T('Тогда ссылка не придёт, а сам сбросить пароль ты не сможешь. Напиши в поддержку —', 'Then no link will come, and you can’t reset the password yourself. Write to support —')} ${supportLink()}${T(': укажи почту аккаунта, имя в игре, примерно когда регистрировался и что отмечал. Разработчик проверит, что аккаунт твой, и пришлёт ссылку для нового пароля.', ': include the account email, your in-game name, roughly when you signed up and what you logged. The developer will check the account is yours and send a reset link.')}</p>
      </div>
    </div>`;
}

async function submitForgot(form) {
  const email = String(new FormData(form).get('email') || '').trim();
  if (!email) return renderForgot(T('Введите почту', 'Enter your email'));
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true; btn.textContent = T('Отправляю…', 'Sending…');
  try { await api.requestReset(email); } catch { /* ответ всегда одинаковый */ }
  // Ответ один и тот же, существует почта или нет — так безопаснее.
  $('#auth').innerHTML = `
    <div class="auth-card">
      <div class="auth-top"><h1 class="logo">${T('Древо жизни', 'Tree of Life')}</h1>${langSwitch('lang-auth')}</div>
      <h2>${T('Проверь Telegram', 'Check Telegram')}</h2>
      <p class="auth-lead">${T('Если аккаунт с этой почтой существует и к нему привязан Telegram, бот игры прислал туда ссылку для сброса пароля. Ссылка действует 30 минут.', 'If an account with this email exists and has Telegram linked, the game bot has sent a reset link there. The link is valid for 30 minutes.')}</p>
      <p class="small muted">${T('Ничего не пришло за пару минут? Значит, Telegram к аккаунту не привязан — напиши в поддержку', 'Nothing in a couple of minutes? Then Telegram isn’t linked to the account — write to support')}: ${supportLink()}.</p>
      <button type="button" class="btn btn-primary btn-wide" data-action="back-to-login">${T('Вернуться ко входу', 'Back to login')}</button>
    </div>`;
}

// Экран нового пароля — открывается по ссылке из Telegram (?pwreset=...).
let pendingResetCode = null;
function showResetPassword(code) {
  pendingResetCode = code;
  renderReset();
}
function renderReset(error = '') {
  showScreen('auth');
  $('#auth').innerHTML = `
    <div class="auth-card">
      <div class="auth-top"><h1 class="logo">${T('Древо жизни', 'Tree of Life')}</h1>${langSwitch('lang-auth')}</div>
      <h2>${T('Новый пароль', 'New password')}</h2>
      <p class="auth-lead">${T('Придумай новый пароль для входа по почте.', 'Choose a new password for email login.')}</p>
      <form id="reset-form" novalidate>
        <label class="field"><span>${T('Новый пароль', 'New password')}</span><input name="password" type="password" autocomplete="new-password" required minlength="6" placeholder="${T('Не короче 6 символов', 'At least 6 characters')}"></label>
        <label class="field"><span>${T('Повтори пароль', 'Repeat password')}</span><input name="password2" type="password" autocomplete="new-password" required minlength="6"></label>
        <p class="form-error" role="alert">${esc(error)}</p>
        <button class="btn btn-primary btn-wide" type="submit">${T('Сохранить и войти', 'Save and log in')}</button>
      </form>
    </div>`;
}

async function submitReset(form) {
  const fd = new FormData(form);
  const password = String(fd.get('password') || '');
  const password2 = String(fd.get('password2') || '');
  if (password.length < 6) return renderReset(T('Пароль должен быть не короче 6 символов', 'Password must be at least 6 characters'));
  if (password !== password2) return renderReset(T('Пароли не совпадают', 'Passwords don’t match'));
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true; btn.textContent = T('Сохраняю…', 'Saving…');
  try {
    const res = await api.resetPassword(pendingResetCode, password);
    pendingResetCode = null;
    auth.token = res.token;
    // Убираем код из адреса, чтобы ссылка не осталась в истории.
    try { history.replaceState(null, '', location.pathname); } catch { /* не важно */ }
    toast(T('Пароль обновлён', 'Password updated'), 'good');
    await loadGame();
  } catch (err) {
    renderReset(err.message);
  }
}

async function submitAuth(form) {
  const fd = new FormData(form);
  const email = String(fd.get('email') || '').trim();
  const password = String(fd.get('password') || '');
  const name = String(fd.get('name') || '').trim();
  if (!email || !password) return renderAuth(T('Заполните почту и пароль', 'Enter your email and password'));
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  btn.textContent = T('Секунду…', 'One moment…');
  try {
    const res = ui.authMode === 'register'
      ? await api.register(email, password, name)
      : await api.login(email, password);
    auth.token = res.token;
    if (TG.wa?.initData) {
      try { auth.token = (await api.telegram(TG.wa.initData)).token; } catch { /* привязка не обязательна */ }
    }
    await loadGame();
  } catch (err) {
    renderAuth(err.message);
    const f = $('#auth-form');
    f.email.value = email;
  }
}

// ---------------------------------------------------------------------------
// Сохранение: сначала на устройстве, затем на сервер
// ---------------------------------------------------------------------------

function readLocal(userId) {
  try { return JSON.parse(localStorage.getItem('tol_save_' + userId) || 'null'); } catch { return null; }
}
function writeLocal() {
  try {
    localStorage.setItem('tol_save_' + ui.user.id, JSON.stringify({ save: ui.save, savedAt: Date.now() }));
  } catch { /* нет места или приватный режим */ }
}

let syncTimer = null;
let retryTimer = null;
function queueSync() {
  clearTimeout(syncTimer);
  setSync('pending');
  syncTimer = setTimeout(syncNow, 700);
}
async function syncNow() {
  clearTimeout(retryTimer);
  if (!ui.save || !auth.token) return;
  try {
    const res = await api.save(ui.save);
    // Сервер вернул общую версию — с изменениями с других устройств.
    if (res.data && ui.save) {
      const merged = normalizeSave(mergeSaves(res.data, ui.save), ui.user.name);
      if (!sameSave(merged, ui.save)) {
        ui.save = merged;
        writeLocal();
        if ($('#sheet').hidden && !tourActive()) render();
      }
      // За время запроса игрок мог отметить что-то ещё — отправим и это.
      if (!sameSave(ui.save, normalizeSave(res.data, ui.user.name))) { queueSync(); return; }
    }
    setSync('saved');
  } catch (err) {
    if (err.status === 401) { auth.token = null; showAuth(); return; }
    setSync('offline', err.message);
    retryTimer = setTimeout(syncNow, 15000);
  }
}
function setSync(status, msg = '') {
  ui.sync = status;
  const el = $('#sync');
  if (!el) return;
  el.dataset.status = status;
  el.title = { saved: T('Прогресс сохранён', 'Progress saved'), pending: T('Сохраняем…', 'Saving…'), offline: T('Не удалось сохранить: ', 'Could not save: ') + msg }[status];
  el.querySelector('span').textContent = { saved: T('Сохранено', 'Saved'), pending: T('Сохраняем', 'Saving'), offline: T('Нет связи', 'Offline') }[status];
}

function commit() {
  ui.save.changedAt = Date.now();
  writeLocal();
  queueSync();
  render();
}

// ---------------------------------------------------------------------------
// Действия игрока
// ---------------------------------------------------------------------------

function eventTime() {
  return ui.logDay === 1 ? Date.now() - DAY : Date.now();
}

function addEvent(k, ref, t = eventTime(), extra = {}) {
  const before = ui.state;
  const e = { id: uid(), t, k, ref, c: Date.now(), ...extra };
  ui.save.events.push(e);
  const after = compute(ui.save);
  reportChange(before, after, e);
  if (after.effects[e.id]?.valid) {
    const info = eventInfo(e);
    showSnack(`${info.icon} ${info.title}`, T('Добавить заметку', 'Add a note'), () => openNote(e.id));
  }
  haptic(k === 'bad' ? 'warning' : after.player.level > before.player.level || after.effects[e.id]?.streak ? 'success' : 'light');
  commit();
  if (!reduceMotion) {
    const sphere = Object.keys(after.effects[e.id]?.gains || {})[0];
    if (sphere) requestAnimationFrame(() => pulse(sphere));
  }
}

function removeEvent(id) {
  hideSnack();
  const before = ui.state;
  ui.save.events = ui.save.events.filter(e => e.id !== id);
  ui.save.deleted = [...ui.save.deleted, id];
  const after = compute(ui.save);
  commit();
  if (after.player.level < before.player.level) toast(T(`Общий уровень откатился до ${after.player.level}`, `Overall level dropped back to ${after.player.level}`), 'info');
  else toast(T('Отметка отменена — дерево пересчитано', 'Entry undone — the tree was recalculated'), 'info');
}

function reportChange(before, after, e) {
  const eff = after.effects[e.id];
  if (!eff || !eff.valid) { toast(T('Это не засчиталось', 'That didn’t count'), 'info'); return; }
  if (eff.goal) toast(T('🎯 Цель выполнена — так держать!', '🎯 Goal completed — well done!'), 'level');
  for (const [sid, xp] of Object.entries(eff.gains)) {
    const sp = SPHERE_BY_ID[sid];
    const sub = eff.sub ? findSub(ui.save, eff.sub) : null;
    const note = eff.repeat ? T(' (повтор за день — опыта меньше)', ' (repeat today — less XP)')
      : eff.over ? T(` (больше ${SUB_RULES.dailyFullMinutes / 60} ч за день — опыт медленнее)`, ` (over ${SUB_RULES.dailyFullMinutes / 60} h today — slower XP)`) : '';
    const where = sub ? `${sp.icon} ${sub.name}${eff.minutes ? ', ' + formatMinutes(eff.minutes) : ''}` : `${sp.icon} ${nm(sp)}`;
    toast(T(`+${xp} опыта: ${where}${note}`, `+${xp} XP: ${where}${note}`), 'good');
    const lb = before.spheres[sid].level; const la = after.spheres[sid].level;
    if (la > lb) toast(T(`Ветвь «${nm(sp)}» выросла до уровня ${la}`, `The ${nm(sp)} branch grew to level ${la}`), 'level');
  }
  if (eff.act) {
    toast(T(`✓ Засчитано дело «${nm(findAction(ui.save, eff.act))}»`, `✓ Counted as “${nm(findAction(ui.save, eff.act))}”`), 'info');
  }
  const losses = Object.entries(eff.losses);
  if (losses.length) {
    toast(T('Листья желтеют: ', 'Leaves are turning yellow: ') + losses.map(([sid, v]) => `${nm(SPHERE_BY_ID[sid])} −${v}`).join(', '), 'bad');
  }
  if (eff.rest) toast(T('😮‍💨 Вчера был день отдыха — огонёк сохранён', '😮‍💨 Yesterday was a rest day — your streak is safe'), 'info');
  if (eff.streak) {
    const label = e.k === 'time' ? findSub(ui.save, e.ref)?.name : nm(findAction(ui.save, e.ref));
    toast(T(`🔥 ${eff.streak.days} ${daysWord(eff.streak.days)} подряд: «${label}». Бонус +${eff.streak.bonus}`, `🔥 ${eff.streak.days} ${daysWord(eff.streak.days)} in a row: “${label}”. Bonus +${eff.streak.bonus}`), 'level');
  } else if (e.k === 'act') {
    const k = after.streaks[e.ref];
    if (k && k.days >= 2 && after.effects[e.id]?.repeat === 0) toast(T(`🔥 Огонёк: ${k.days} ${daysWord(k.days)} подряд`, `🔥 Streak: ${k.days} ${daysWord(k.days)} in a row`), 'info');
  }
  if (after.path.index > before.path.index) {
    // Новая веха «Пути дерева» — отдельное поздравление вместо пачки уведомлений.
    const tier = after.path.tier;
    setTimeout(() => celebrateTier(tier), 700);
  } else if (after.player.level > before.player.level) {
    toast(T(`Общий уровень ${after.player.level}!`, `Overall level ${after.player.level}!`), 'level');
  }
}

// Поздравление с новой вехой: что открылось и немного конфетти.
function celebrateTier(tier) {
  if (!ui.save || tourActive() || !$('#sheet').hidden) {
    toast(T(`Новая веха: ${tierName(tier)}`, `New milestone: ${tierName(tier)}`), 'level');
    return;
  }
  hideSnack();
  const chips = tier.grants.map(grantChip).filter(Boolean).map(c => `<span class="rw">${c}</span>`).join('');
  const colors = ['#F6B93B', '#F07B3F', '#4CAF7A', '#5B8DEF', '#F06292', '#9B7BFF'];
  const confetti = reduceMotion ? '' : `<div class="confetti" aria-hidden="true">${Array.from({ length: 28 }, (_, i) =>
    `<i style="left:${(i * 37) % 100}%;background:${colors[i % colors.length]};animation-delay:${(i % 7) * 0.09}s;animation-duration:${1.6 + (i % 5) * 0.25}s"></i>`).join('')}</div>`;
  openSheet(`
    ${confetti}
    <div class="celebrate">
      <div class="celebrate-badge">${tier.level}</div>
      <p class="celebrate-kicker">${T('Новая веха Пути дерева', 'New Tree Path milestone')}</p>
      <h2>${esc(tierName(tier))}</h2>
      ${chips ? `<p>${T('Открылось:', 'Unlocked:')}</p><div class="rewards center">${chips}</div>` : ''}
    </div>
    <div class="sheet-actions stack">
      <button class="btn btn-primary" data-action="close-sheet">${T('Отлично!', 'Awesome!')}</button>
      <button class="btn btn-ghost" data-action="open-path">${T('Посмотреть весь путь', 'See the whole path')}</button>
    </div>`);
  haptic('success');
}

function pulse(sphereId) {
  const el = document.querySelector(`#tree .branch[data-sphere="${sphereId}"]`);
  if (!el) return;
  el.classList.remove('is-pulsing');
  void el.getBoundingClientRect();
  el.classList.add('is-pulsing');
}

// ---------------------------------------------------------------------------
// Отрисовка
// ---------------------------------------------------------------------------

const FLAME = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c1 4 5 5.5 5 11a5 5 0 0 1-10 0c0-2.5 1.2-4 2.5-5 .2 1.8 1 3 2.5 3.5C11 9 11 5.5 12 2z"/></svg>';

function flameChip(st, actionId) {
  const k = st.streaks[actionId];
  if (!k || !k.days) return '';
  const title = k.status === 'lit' ? T('дней подряд', 'days in a row') : T('дней подряд — продли сегодня', 'days in a row — keep it going today');
  return `<span class="flame-chip is-${k.status}" title="${k.days} ${title}">${FLAME}${k.days}</span>`;
}

function daysWord(n) {
  return plural(n, ['день', 'дня', 'дней'], ['day', 'days']);
}

function streaksBlock(st) {
  const ids = new Set(ui.save.tracked);
  for (const [id, k] of Object.entries(st.streaks)) if (k.days >= 2) ids.add(id);
  const items = [...ids].map(id => ({ a: findAction(ui.save, id), k: st.streaks[id] || { days: 0, best: 0, status: 'out' } }))
    .filter(x => x.a && !x.a.archived)
    .sort((x, y) => (y.k.days - x.k.days) || nm(x.a).localeCompare(nm(y.a)));

  const cards = items.map(({ a, k }) => {
    const sp = SPHERE_BY_ID[a.sphere];
    const pinned = ui.save.tracked.includes(a.id);
    const next = nextMilestone(k.days);
    let status;
    if (k.status === 'lit') status = T('Горит: сегодня уже сделано', 'Lit: done today');
    else if (k.rest) status = T('Вчера был день отдыха. Сделай сегодня — иначе огонёк погаснет', 'Yesterday was a rest day. Do it today or the streak goes out');
    else if (k.status === 'risk') status = T('Сделай сегодня, иначе огонёк погаснет', 'Do it today or the streak goes out');
    else status = k.best ? T(`Погас. Рекорд: ${k.best} ${daysWord(k.best)}`, `Out. Best: ${k.best} ${daysWord(k.best)}`) : T('Ещё не зажжён — начни сегодня', 'Not lit yet — start today');
    const goal = next ? `<small class="muted">${T(`До бонуса +${STREAK_MILESTONES[next]}: ещё ${next - k.days} ${daysWord(next - k.days)}`, `Bonus +${STREAK_MILESTONES[next]} in ${next - k.days} ${daysWord(next - k.days)}`)}</small>` : '';
    const btn = k.status === 'lit'
      ? `<span class="tr-done">✓ ${T('Сегодня', 'Today')}</span>`
      : `<button class="btn btn-small btn-primary" data-action="log-act" data-id="${a.id}" data-today="1">${T('Сделал сегодня', 'Done today')}</button>`;
    return `
      <div class="tracker is-${k.status}" style="--c:${sp.color}">
        <div class="tr-flame">${FLAME}<b>${k.days}</b></div>
        <div class="tr-body">
          <strong>${sp.icon} ${esc(nm(a))}</strong>
          <small>${status}</small>
          ${goal}
        </div>
        <div class="tr-side">
          ${btn}
          ${pinned ? `<button class="tr-unpin" data-action="untrack" data-id="${a.id}" aria-label="${T('Не следить за огоньком', 'Stop tracking this streak')}">${T('Убрать', 'Remove')}</button>` : ''}
        </div>
      </div>`;
  }).join('');

  return `<section id="streaks-block" class="streaks-block">
    <div class="panel-head">
      <h3>🔥 ${T('Огоньки', 'Streaks')}</h3>
      <button class="btn btn-small" data-action="add-tracker">＋ ${T('Следить', 'Track')}</button>
      ${cards ? '' : `<p class="muted">${T('Делай одно и то же дело несколько дней подряд — загорится огонёк. На 3, 7, 14, 30, 60 и 100 день — бонус опыта. Огонёк от 7 дней прощает один пропуск в неделю — день отдыха.', 'Do the same thing several days in a row and a streak lights up. Day 3, 7, 14, 30, 60 and 100 give bonus XP. Miss a day and it goes out.')}</p>`}
    </div>
    ${cards ? `<div class="tracker-list">${cards}</div>` : ''}
  </section>`;
}

function render() {
  const theme = THEME_BY_ID[ui.save.theme] || THEME_BY_ID.spring;
  applyTheme(theme);
  ui.state = compute(ui.save);
  ui.renderedDay = dayKey(Date.now());
  const st = ui.state;

  if (ui.zoom && ui.tab !== 'tree') ui.zoom = null;
  $('#game').dataset.tab = ui.tab;
  $('#game').classList.toggle('is-zoomed', Boolean(ui.zoom));
  renderTopbar(st);
  const tree = $('#tree');
  const html = ui.zoom
    ? renderBranch(st, theme, ui.zoom, {
      reduceMotion: reduceMotion || tree.dataset.view === 'branch:' + ui.zoom,
      neglectDays: SUB_RULES.neglectDays,
      labelScale: (tree.clientWidth || window.innerWidth) < 520 ? 1.45 : 1,
    })
    : renderTree(st, theme, { selected: ui.selected, reduceMotion });
  tree.innerHTML = html;
  tree.dataset.view = ui.zoom ? 'branch:' + ui.zoom : 'tree';
  $('#scene-caption').innerHTML = sceneCaption(st);
  for (const b of document.querySelectorAll('#tabs [data-tab]')) {
    b.setAttribute('aria-current', b.dataset.tab === ui.tab || (b.dataset.tab === 'skills' && ui.tab === 'materials') ? 'page' : 'false');
  }
  // Точка на вкладке «Цели», если есть награда, которую можно забрать.
  const readyGoal = activeGoals().some(g => { const p = goalProgress(ui.save, st, g); return g.kind !== 'custom' && p.done && !p.claimed; });
  $('#tabs [data-tab="goals"]')?.classList.toggle('has-dot', readyGoal);
  markFriendsTab();
  const panel = $('#panel');
  panel.innerHTML = ui.zoom ? panelBranch(st) : {
    tree: panelTree, log: panelLog, goals: panelGoals, skills: panelSkills, friends: panelFriends, materials: panelMaterials, history: panelHistory,
  }[ui.tab](st);
  syncTelegram();
}

function renderTopbar(st) {
  const p = st.player;
  $('#topbar').innerHTML = `
    <button class="tb-stage" data-action="open-path" title="${T('Открыть Путь дерева', 'Open the Tree Path')}">
      <div class="tb-level" style="--p:${Math.round(p.progress * 100)}" aria-label="${T('Уровень', 'Level')} ${p.level}">${p.level}</div>
      <div class="tb-text">
        <strong>${esc(nm(st.stage))}</strong>
        <span>${T(`${p.into} / ${p.need} опыта до уровня ${p.level + 1}`, `${p.into} / ${p.need} XP to level ${p.level + 1}`)}</span>
      </div>
    </button>
    <div class="tb-right">
      <button class="streak${st.streak ? '' : ' is-zero'}" data-action="tab" data-tab="log" title="${T('Дней подряд с полезными делами. Нажми, чтобы открыть огоньки', 'Days in a row with something useful. Tap to open streaks')}">
        ${FLAME}
        <span>${st.streak}</span>
      </button>
      <div id="sync" class="sync" data-status="${ui.sync}"><i></i><span></span></div>
      <button class="icon-btn" data-action="settings" aria-label="${T('Настройки и стиль', 'Settings and style')}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>
      </button>
    </div>`;
  setSync(ui.sync);
}

function sceneCaption(st) {
  if (ui.zoom) {
    const sp = SPHERE_BY_ID[ui.zoom];
    return `<div class="zoom-bar">
      <button class="caption-chip" data-action="zoom-out">← ${T('Всё дерево', 'Whole tree')}</button>
      <span class="caption-text">${sp.icon} ${T(`${nm(sp)} крупным планом. Нажми на подветвь, чтобы отметить время.`, `${nm(sp)} close up. Tap a sub-branch to log time.`)}</span>
    </div>`;
  }
  if (ui.selected) {
    const sp = SPHERE_BY_ID[ui.selected];
    const s = st.spheres[ui.selected];
    return `<button class="caption-chip" data-action="open-sphere" data-sphere="${sp.id}">${sp.icon} ${nm(sp)}: ${s.started ? T(`уровень ${s.level}, сила ${s.health}%`, `level ${s.level}, vitality ${s.health}%`) : T('ещё почка', 'still a bud')}</button>`;
  }
  const next = st.stage.next;
  return `<p class="caption-text">${next ? T(`До стадии «${nm(next)}» — общий уровень ${next.level}`, `Next stage “${nm(next)}” at overall level ${next.level}`) : T('Высшая стадия достигнута', 'Highest stage reached')}. ${T('Нажми на ветку, чтобы рассмотреть её.', 'Tap a branch to take a closer look.')}</p>`;
}

function healthWord(h) {
  if (h >= 85) return T('цветёт', 'blooming');
  if (h >= 60) return T('в порядке', 'doing fine');
  if (h >= 35) return T('желтеет', 'turning yellow');
  return T('сохнет', 'drying out');
}

// --- Вкладка «Дерево» ---
// Блок «Сегодня»: что уже сделано и что стоит сделать — ежедневный ориентир.
function todayCard(st) {
  if (st.totalXp === 0) return '';
  const today = dayKey(Date.now());
  let count = 0; let xp = 0;
  for (const e of ui.save.events) {
    if (dayKey(e.t) !== today) continue;
    const eff = st.effects[e.id];
    if (!eff?.valid || e.k === 'bad') continue;
    count++;
    for (const v of Object.values(eff.gains)) xp += v;
  }
  const tips = [];
  // 1. Награды за цели, которые уже можно забрать.
  for (const g of activeGoals()) {
    const p = goalProgress(ui.save, st, g);
    if (g.kind !== 'custom' && p.done && !p.claimed) tips.push({ icon: '🎁', text: T(`Цель выполнена: ${g.title}`, `Goal complete: ${g.title}`), btn: T('Забрать', 'Claim'), attrs: `data-action="goal-claim" data-id="${g.id}"` });
  }
  // 2. Огоньки, которые погаснут, если сегодня не сделать.
  const risk = Object.entries(st.streaks).filter(([id, k]) => k.status === 'risk' && (k.days >= 3 || (k.days >= 1 && ui.save.tracked.includes(id)))).sort((a, b) => b[1].days - a[1].days);
  for (const [id, k] of risk.slice(0, 2)) {
    const a = findAction(ui.save, id);
    if (a && !a.archived) tips.push({ icon: '🔥', text: k.rest ? T(`${nm(a)} — огонёк ${k.days} ${daysWord(k.days)} держится на дне отдыха, сегодня последний шанс`, `${nm(a)} — ${k.days}-day streak is on its rest day, today is the last chance`) : T(`${nm(a)} — огонёк ${k.days} ${daysWord(k.days)}, не дай погаснуть`, `${nm(a)} — ${k.days}-day streak, keep it alive`), btn: T('Сделал', 'Done'), attrs: `data-action="log-act" data-id="${a.id}" data-today="1"` });
  }
  // 3. Цели на неделю/месяц, до которых осталось немного.
  for (const g of activeGoals()) {
    if (tips.length >= 3) break;
    const p = goalProgress(ui.save, st, g);
    if (g.kind === 'custom' || g.kind === 'level' || p.done || p.claimed) continue;
    const left = p.target - p.value;
    tips.push({ icon: '🎯', text: `${g.title}: ${T('осталось', 'left')} ${g.kind === 'time' ? formatMinutes(left) : left}`, btn: T('К целям', 'Goals'), attrs: 'data-action="tab" data-tab="goals"' });
  }
  // 4. Ветвь, которая давно без внимания.
  if (tips.length < 3) {
    const dry = SPHERES.map(sp => ({ sp, s: st.spheres[sp.id] })).filter(x => x.s.started && x.s.idleDays > RULES.idleGraceDays).sort((a, b) => b.s.idleDays - a.s.idleDays)[0];
    if (dry) tips.push({ icon: dry.sp.icon, text: T(`«${nm(dry.sp)}» без внимания ${dry.s.idleDays} дн. — ветвь сохнет`, `${nm(dry.sp)} has had no attention for ${dry.s.idleDays} d — it’s drying out`), btn: T('Полить', 'Water'), attrs: `data-action="log-sphere" data-sphere="${dry.sp.id}"` });
  }
  const head = count
    ? T(`Сегодня: ${count} ${plural(count, ['дело', 'дела', 'дел'], ['activity', 'activities'])} · +${xp} опыта`, `Today: ${count} ${plural(count, ['дело', 'дела', 'дел'], ['activity', 'activities'])} · +${xp} XP`)
    : T('Сегодня ещё ничего не отмечено', 'Nothing logged today yet');
  const list = tips.slice(0, 3).map(t => `
    <li><span class="td-icon">${t.icon}</span><span class="td-text">${esc(t.text)}</span><button class="btn btn-small" ${t.attrs}>${t.btn}</button></li>`).join('');
  return `
    <section class="today${count ? ' has-done' : ''}">
      <div class="today-head"><strong>${head}</strong>${count ? '' : `<button class="btn btn-small btn-primary" data-action="tab" data-tab="log">${T('Отметить', 'Log')}</button>`}</div>
      ${list ? `<ul class="today-list">${list}</ul>` : count ? `<p class="muted small">${T('Всё под контролем: огоньки горят, ветви политы.', 'All good: streaks are lit and branches are watered.')}</p>` : ''}
    </section>`;
}

function panelTree(st) {
  const started = SPHERES.filter(s => st.spheres[s.id].started).length;
  // Предупреждение про пароль — после первых отметок, пока не привязан Telegram или не скрыто.
  const tgWarn = noRecovery() && st.totalXp > 0 && !ui.save.seenTips.includes('tg-warn') ? recoveryWarning({ dismiss: true }) : '';
  const intro = st.totalXp === 0 ? `
    <div class="callout">
      <h3>${T('С чего начать', 'Where to start')}</h3>
      <p>${T('Твоё дерево пока росток с восемью почками — по одной на каждую сферу жизни. Открой «Отметить» и отметь что-то полезное, что ты сделал сегодня: почка превратится в ветку.', 'Your tree is a sprout with eight buds — one for each area of life. Open “Log” and mark something useful you did today: a bud will turn into a branch.')}</p>
      <button class="btn btn-primary" data-action="tab" data-tab="log">${T('Отметить первое дело', 'Log your first activity')}</button>
    </div>` : '';
  const rows = SPHERES.map(sp => {
    const s = st.spheres[sp.id];
    const idle = s.started && s.idleDays > RULES.idleGraceDays ? `<span class="warn">${T(`не поливали ${s.idleDays} дн.`, `not watered for ${s.idleDays} d`)}</span>` : '';
    return `
      <button class="sphere-row${ui.selected === sp.id ? ' is-selected' : ''}" data-action="open-sphere" data-sphere="${sp.id}" style="--c:${sp.color}">
        <span class="sr-icon">${sp.icon}</span>
        <span class="sr-main">
          <span class="sr-top"><strong>${nm(sp)}</strong><span class="sr-lvl">${s.started ? T(`ур. ${s.level}`, `lv ${s.level}`) : T('почка', 'bud')}</span></span>
          <span class="bar"><i style="width:${Math.round(s.progress * 100)}%"></i></span>
          <span class="sr-sub">${s.started ? T(`${s.into}/${s.need} опыта · сила ${s.health}%, ${healthWord(s.health)}`, `${s.into}/${s.need} XP · vitality ${s.health}%, ${healthWord(s.health)}`) : T('ещё не начато', 'not started yet')}${s.subList.length ? ` · ${s.subList.length} ${subWord(s.subList.length)}` : ''} ${idle}</span>
        </span>
      </button>`;
  }).join('');
  return `
    ${intro}
    ${tgWarn}
    ${todayCard(st)}
    <div class="panel-head">
      <h2>${T('Ветви', 'Branches')}</h2>
      <p class="muted">${T(`${started} из ${SPHERES.length} сфер растут · ${st.totalXp} опыта всего`, `${started} of ${SPHERES.length} areas growing · ${st.totalXp} XP in total`)}</p>
    </div>
    <div class="sphere-list">${rows}</div>
    <details class="rules">
      <summary>${T('Как растёт дерево', 'How the tree grows')}</summary>
      <ul>
        <li>${T('Каждое полезное дело даёт опыт своей ветви. Ветвь становится длиннее, на ней больше листьев.', 'Every useful activity gives XP to its branch. The branch gets longer and grows more leaves.')}</li>
        <li>${T('Повтор одного и того же дела за день даёт меньше опыта: 100%, потом 50%, потом 20%. Так нельзя «нафармить» уровень.', 'Repeating the same activity in one day gives less XP: 100%, then 50%, then 20%. No grinding levels.')}</li>
        <li>${T('Освоенный навык — это новая веточка с плодом и большой бонус опыта.', 'A mastered skill is a new twig with fruit and a big XP bonus.')}</li>
        <li>${T('Вредные привычки отнимают жизненную силу: листья желтеют и опадают, а ветвь растёт медленнее (до половины скорости).', 'Bad habits drain vitality: leaves turn yellow and fall, and the branch grows slower (down to half speed).')}</li>
        <li>${T(`Если ветвь не поливать больше ${RULES.idleGraceDays} дней, она понемногу сохнет. Любое полезное дело лечит её.`, `If a branch isn’t watered for more than ${RULES.idleGraceDays} days, it slowly dries out. Any useful activity heals it.`)}</li>
        <li>${T('Отметил то, чего не было? Любую отметку можно отменить в «Истории» — дерево честно пересчитается.', 'Logged something that didn’t happen? Undo any entry in “History” — the tree recalculates honestly.')}</li>
      </ul>
    </details>`;
}

// --- Вкладка «Отметить» ---
function panelLog(st) {
  const t = eventTime();
  const chips = [{ id: 'all', name: T('Все', 'All'), icon: '' }, ...SPHERES].map(s =>
    `<button class="chip${ui.filter === s.id ? ' is-on' : ''}" data-action="filter" data-sphere="${s.id}">${s.icon ? s.icon + ' ' : ''}${nm(s)}</button>`
  ).join('');
  const acts = allActions(ui.save).filter(a => ui.filter === 'all' || a.sphere === ui.filter);
  const actHtml = acts.map(a => {
    const n = countOnDay(st, a.id, t);
    const f = RULES.repeatFactors[Math.min(n, RULES.repeatFactors.length - 1)];
    const sp = SPHERE_BY_ID[a.sphere];
    return `
      <button class="act${n ? ' is-done' : ''}" data-action="log-act" data-id="${a.id}" style="--c:${sp.color}">
        <span class="act-icon">${sp.icon}</span>
        <span class="act-name">${esc(nm(a))}</span>
        ${flameChip(st, a.id)}
        <span class="act-xp">+${Math.round(a.xp * f)}${n ? `<small>×${n}</small>` : ''}</span>
      </button>`;
  }).join('');

  const bads = allBadHabits(ui.save).map(b => {
    const dmg = Object.entries(b.damage).map(([sid, v]) => `${SPHERE_BY_ID[sid]?.icon || ''}−${v}`).join(' ');
    const clean = st.cleanDays[b.id];
    const cleanText = clean === undefined ? T('ни разу', 'never') : clean === 0 ? T('сегодня', 'today') : T(`${clean} дн. без срыва`, `${clean} d clean`);
    return `
      <button class="act act-bad" data-action="log-bad" data-id="${b.id}">
        <span class="act-name">${esc(nm(b))}</span>
        <span class="act-meta">${cleanText}</span>
        <span class="act-xp">${dmg}</span>
      </button>`;
  }).join('');

  // Быстрые отметки: то, что игрок отмечает чаще всего за последний месяц.
  const freq = {};
  for (const e of ui.save.events) if (e.k === 'act' && e.t > Date.now() - 30 * DAY) freq[e.ref] = (freq[e.ref] || 0) + 1;
  const quick = Object.entries(freq).filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([id]) => findAction(ui.save, id)).filter(a => a && !a.archived);
  const quickHtml = quick.length >= 2 ? `
    <div class="quick">
      <h3>${T('Часто отмечаешь', 'Your usual')}</h3>
      <div class="quick-list">${quick.map(a => {
        const n = countOnDay(st, a.id, t);
        return `<button class="quick-btn${n ? ' is-done' : ''}" data-action="log-act" data-id="${a.id}" style="--c:${SPHERE_BY_ID[a.sphere].color}"><span>${SPHERE_BY_ID[a.sphere].icon}</span>${esc(nm(a))}${n ? ' ✓' : ''}</button>`;
      }).join('')}</div>
    </div>` : '';

  return `
    <div class="panel-head">
      <h2>${T('Что ты сделал?', 'What did you do?')}</h2>
      <div class="segmented small">
        <button aria-selected="${ui.logDay === 0}" data-action="log-day" data-day="0">${T('Сегодня', 'Today')}</button>
        <button aria-selected="${ui.logDay === 1}" data-action="log-day" data-day="1">${T('Вчера', 'Yesterday')}</button>
      </div>
    </div>
    ${quickHtml}
    ${streaksBlock(st)}
    <h3 class="list-title">${T('Все дела', 'All activities')}</h3>
    <div class="chips">${chips}</div>
    <div class="act-list">${actHtml || `<p class="muted">${T('Здесь пока пусто.', 'Nothing here yet.')}</p>`}</div>
    <button class="btn btn-ghost btn-wide" data-action="custom-act">${T('Добавить своё дело', 'Add your own activity')}</button>

    <div class="panel-head spaced">
      <h2>${T('Вредные привычки', 'Bad habits')}</h2>
      <p class="muted">${T('Отмечай честно: так ты увидишь, что на самом деле мешает расти.', 'Be honest: this is how you see what really holds you back.')}</p>
    </div>
    <div class="act-list">${bads}</div>
    <button class="btn btn-ghost btn-wide" data-action="custom-bad">${T('Добавить свою привычку', 'Add your own habit')}</button>`;
}

// --- Вкладка «Цели» ---
// «3 раза», «5 дней» — число со словом для русских строк.
const ruN = (n, f) => {
  const a = Math.abs(n) % 10; const b = Math.abs(n) % 100;
  return `${n} ${a === 1 && b !== 11 ? f[0] : a >= 2 && a <= 4 && (b < 12 || b > 14) ? f[1] : f[2]}`;
};
const activeGoals = () => (ui.save.custom.goals || []).filter(g => !g.archived);

function goalPeriodText(period) {
  return { week: T('на этой неделе', 'this week'), month: T('в этом месяце', 'this month'), once: T('разовая цель', 'one-time goal') }[period];
}
function goalValueText(g, v) {
  return g.kind === 'time' ? formatMinutes(v) : String(v);
}
function goalIcon(g) {
  return SPHERE_BY_ID[g.sphere]?.icon || '🎯';
}
function deadlineText(g) {
  if (!g.deadline) return '';
  const end = new Date(g.deadline + 'T23:59:59').getTime();
  const days = Math.ceil((end - Date.now()) / DAY);
  const date = new Date(g.deadline + 'T12:00:00').toLocaleDateString(locale(), { day: 'numeric', month: 'long' });
  if (days < 0) return `<span class="goal-late">${T(`срок прошёл (${date})`, `overdue (${date})`)}</span>`;
  if (days === 0) return T('срок — сегодня', 'due today');
  return T(`до ${date} · ${ruN(days, ['день', 'дня', 'дней'])}`, `by ${date} · ${days} d left`);
}

function goalCard(st, g) {
  const p = goalProgress(ui.save, st, g);
  const sp = SPHERE_BY_ID[g.sphere];
  const pct = Math.min(100, Math.round(p.value / p.target * 100));
  const meta = [goalPeriodText(p.period)];
  if (p.period !== 'once' && p.times) meta.push(T(`выполнено ${ruN(p.times, ['раз', 'раза', 'раз'])}`, `done ${p.times}×`));
  const dl = p.period === 'once' && !p.claimed ? deadlineText(g) : '';
  if (dl) meta.push(dl);
  let action = '';
  if (p.claimed) {
    action = `<span class="goal-status">✓ ${p.period === 'once' ? T('Цель достигнута', 'Goal achieved') : p.period === 'week' ? T('Выполнено на этой неделе', 'Done this week') : T('Выполнено в этом месяце', 'Done this month')}</span>`;
  } else if (g.kind === 'custom') {
    action = `<button class="btn btn-primary btn-small" data-action="goal-claim" data-id="${g.id}">${T(`Я это сделал · +${p.reward}`, `I did it · +${p.reward}`)}</button>`;
  } else if (p.done) {
    action = `<button class="btn btn-primary btn-small goal-ready" data-action="goal-claim" data-id="${g.id}">🎁 ${T(`Забрать награду · +${p.reward}`, `Claim reward · +${p.reward}`)}</button>`;
  } else {
    const left = p.target - p.value;
    action = `<span class="goal-status muted">${g.kind === 'level' ? T(`ещё ${ruN(left, ['уровень', 'уровня', 'уровней'])}`, `${left} more level${left === 1 ? '' : 's'}`) : T(`осталось ${g.kind === 'count' ? ruN(left, ['раз', 'раза', 'раз']) : goalValueText(g, left)}`, `${goalValueText(g, left)} to go`)} · ${T(`награда +${p.reward}`, `reward +${p.reward}`)}</span>`;
  }
  return `
    <div class="goal${p.claimed ? ' is-claimed' : ''}${p.done && !p.claimed && g.kind !== 'custom' ? ' is-ready' : ''}" style="--c:${sp?.color || 'var(--accent)'}">
      <div class="goal-top">
        <span class="goal-icon">${goalIcon(g)}</span>
        <div class="goal-text"><strong>${esc(g.title)}</strong><small>${meta.join(' · ')}</small></div>
        <button class="icon-btn small" data-action="goal-menu" data-id="${g.id}" aria-label="${T('Меню цели', 'Goal menu')}">⋯</button>
      </div>
      ${g.kind === 'custom' ? '' : `<div class="goal-prog"><span class="bar"><i style="width:${pct}%"></i></span><span class="goal-num">${goalValueText(g, Math.min(p.value, p.target))} / ${goalValueText(g, p.target)}</span></div>`}
      <div class="goal-foot">${action}</div>
    </div>`;
}

// Готовые идеи для первой цели.
function goalTemplates() {
  const pick = (sphere) => ACTIONS.find(a => a.sphere === sphere);
  return [
    ['health', 3, 'week'], ['mind', 5, 'week'], ['soul', 10, 'month'],
  ].map(([sphere, n, period]) => ({ a: pick(sphere), n, period })).filter(x => x.a);
}

function panelGoals(st) {
  const goals = activeGoals();
  const order = (g) => { const p = goalProgress(ui.save, st, g); return p.done && !p.claimed ? 0 : p.claimed ? 2 : 1; };
  const open = goals.filter(g => !(goalPeriod(g) === 'once' && goalProgress(ui.save, st, g).claimed)).sort((a, b) => order(a) - order(b));
  const achieved = goals.filter(g => goalPeriod(g) === 'once' && goalProgress(ui.save, st, g).claimed);
  const tpl = goalTemplates().map(x => `
    <button class="chip" data-action="goal-template" data-act="${x.a.id}" data-n="${x.n}" data-period="${x.period}">
      ${SPHERE_BY_ID[x.a.sphere].icon} ${esc(nm(x.a))} · ${x.n} ${T(x.period === 'week' ? 'р/нед' : 'р/мес', x.period === 'week' ? '×/wk' : '×/mo')}
    </button>`).join('');
  return `
    <div class="panel-head">
      <h2>${T('Мои цели', 'My goals')}</h2>
      <p class="muted">${T('Поставь цель — и игра будет считать прогресс сама. За выполненную цель — награда опытом для ветви.', 'Set a goal and the game tracks progress for you. Completing it gives XP to its branch.')}</p>
    </div>
    ${open.length ? `<div class="goal-list">${open.map(g => goalCard(st, g)).join('')}</div>` : `
      <div class="callout">
        <h3>🎯 ${T('Пока целей нет', 'No goals yet')}</h3>
        <p class="muted">${T('Начни с готовой идеи или придумай свою:', 'Start with a ready idea or make your own:')}</p>
        <div class="chips wrap">${tpl}</div>
      </div>`}
    <button class="btn btn-primary btn-wide" data-action="add-goal">＋ ${T('Новая цель', 'New goal')}</button>
    ${achieved.length ? `
      <details class="goal-done-list">
        <summary>${T(`Достигнутые цели (${achieved.length})`, `Achieved goals (${achieved.length})`)}</summary>
        <div class="goal-list">${achieved.map(g => goalCard(st, g)).join('')}</div>
      </details>` : ''}`;
}

// Окно новой цели. kind: count | time | level | custom.
function openAddGoal(kind = 'count', preset = {}) {
  if (activeGoals().length >= GOAL_RULES.maxActive) {
    toast(T(`Можно держать до ${GOAL_RULES.maxActive} целей — убери выполненные или лишние`, `You can keep up to ${GOAL_RULES.maxActive} goals — remove some first`), 'info');
    return;
  }
  const st = ui.state || compute(ui.save);
  const subs = ui.save.custom.subs.filter(x => !x.archived);
  if (kind === 'time' && !subs.length) kind = 'count';
  const kinds = [
    ['count', T('Делать дело', 'Do an activity')],
    ['time', T('Время на подветвь', 'Time on a sub-branch')],
    ['level', T('Уровень ветви', 'Branch level')],
    ['custom', T('Своя цель', 'Custom goal')],
  ].filter(([k]) => k !== 'time' || subs.length);
  const tabs = kinds.map(([k, label]) => `<button type="button" aria-selected="${k === kind}" data-action="goal-kind" data-kind="${k}">${label}</button>`).join('');
  const periodSel = (allowOnce) => `
    <label class="field"><span>${T('Период', 'Period')}</span><select name="period">
      <option value="week"${(preset.period || 'week') === 'week' ? ' selected' : ''}>${T('Каждую неделю', 'Every week')}</option>
      <option value="month"${preset.period === 'month' ? ' selected' : ''}>${T('Каждый месяц', 'Every month')}</option>
      ${allowOnce ? `<option value="once"${preset.period === 'once' ? ' selected' : ''}>${T('Один раз (всего)', 'Once (in total)')}</option>` : ''}
    </select></label>`;
  const sphereSel = (name = 'sphere', sel) => `<select name="${name}">${SPHERES.map(s => `<option value="${s.id}"${s.id === sel ? ' selected' : ''}>${s.icon} ${nm(s)}</option>`).join('')}</select>`;
  const deadline = `<label class="field"><span>${T('Срок (необязательно)', 'Deadline (optional)')}</span><input type="date" name="deadline" min="${dayKey(Date.now())}"></label>`;
  let fields = '';
  if (kind === 'count') {
    const groups = SPHERES.map(s => {
      const acts = allActions(ui.save).filter(a => a.sphere === s.id);
      return acts.length ? `<optgroup label="${s.icon} ${esc(nm(s))}">${acts.map(a => `<option value="${a.id}"${a.id === preset.act ? ' selected' : ''}>${esc(nm(a))}</option>`).join('')}</optgroup>` : '';
    }).join('');
    fields = `
      <label class="field"><span>${T('Какое дело', 'Which activity')}</span><select name="ref">${groups}</select></label>
      <label class="field"><span>${T('Сколько раз', 'How many times')}</span><input type="number" name="target" min="1" max="100" value="${preset.n || 3}" required></label>
      ${periodSel(true)}`;
  } else if (kind === 'time') {
    fields = `
      <label class="field"><span>${T('Подветвь', 'Sub-branch')}</span><select name="ref">${subs.map(sb => `<option value="${sb.id}">${SPHERE_BY_ID[sb.sphere]?.icon || ''} ${esc(sb.name)}</option>`).join('')}</select></label>
      <label class="field"><span>${T('Сколько часов', 'How many hours')}</span><input type="number" name="target" min="0.5" max="200" step="0.5" value="3" required></label>
      ${periodSel(true)}`;
  } else if (kind === 'level') {
    fields = `
      <label class="field"><span>${T('Ветвь', 'Branch')}</span>${sphereSel('ref', preset.sphere || 'health')}</label>
      <label class="field"><span>${T('До какого уровня', 'Target level')}</span><input type="number" name="target" min="2" max="60" value="${Math.max(2, (st.spheres[preset.sphere || 'health']?.level || 0) + 3)}" required></label>
      <p class="field-hint">${T('Сейчас', 'Now')}: ${SPHERES.map(s => `${s.icon} ${st.spheres[s.id].level}`).join(' · ')}</p>
      ${deadline}`;
  } else {
    fields = `
      <label class="field"><span>${T('Цель', 'Goal')}</span><input name="title" maxlength="60" required placeholder="${T('Например: сдать сессию без троек', 'For example: pass all exams')}"></label>
      <label class="field"><span>${T('К какой ветви относится (туда пойдёт награда)', 'Which branch it belongs to (gets the reward)')}</span>${sphereSel('sphere', 'mind')}</label>
      ${deadline}`;
  }
  openSheet(`
    <h2>🎯 ${T('Новая цель', 'New goal')}</h2>
    <div class="segmented small wrap goal-kinds">${tabs}</div>
    <form id="sheet-form" novalidate>
      ${fields}
      <p class="field-hint">${T('Награда', 'Reward')}: +${GOAL_RULES.reward.week} ${T('опыта за неделю', 'XP per week')}, +${GOAL_RULES.reward.month} ${T('за месяц', 'per month')}, +${GOAL_RULES.reward.once} ${T('за разовую цель', 'for a one-time goal')}.</p>
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Поставить цель', 'Set goal')}</button>
      </div>
    </form>`, (fd) => {
    const err = $('#sheet .form-error');
    const goal = { id: 'g_' + uid(), kind, created: Date.now() };
    const period = String(fd.get('period') || 'week');
    const num = Number(fd.get('target'));
    if (kind === 'count') {
      const a = findAction(ui.save, String(fd.get('ref')));
      if (!a) { err.textContent = T('Выбери дело', 'Pick an activity'); return false; }
      if (!(num >= 1 && num <= 100)) { err.textContent = T('Сколько раз — от 1 до 100', 'Times must be 1–100'); return false; }
      Object.assign(goal, { ref: a.id, sphere: a.sphere, target: Math.round(num), period });
      goal.title = T(`${nm(a)} — ${ruN(goal.target, ['раз', 'раза', 'раз'])} ${{ week: 'в неделю', month: 'в месяц', once: 'всего' }[period]}`,
        `${nm(a)} — ${goal.target}× ${{ week: 'a week', month: 'a month', once: 'in total' }[period]}`);
    } else if (kind === 'time') {
      const sb = findSub(ui.save, String(fd.get('ref')));
      if (!sb) { err.textContent = T('Выбери подветвь', 'Pick a sub-branch'); return false; }
      if (!(num >= 0.5 && num <= 200)) { err.textContent = T('Часы — от 0,5 до 200', 'Hours must be 0.5–200'); return false; }
      const minutes = Math.round(num * 60);
      Object.assign(goal, { ref: sb.id, sphere: sb.sphere, target: minutes, period,
        title: T(`${sb.name} — ${formatMinutes(minutes)} ${{ week: 'в неделю', month: 'в месяц', once: 'всего' }[period]}`,
          `${sb.name} — ${formatMinutes(minutes)} ${{ week: 'a week', month: 'a month', once: 'in total' }[period]}`) });
    } else if (kind === 'level') {
      const sid = String(fd.get('ref'));
      const sp = SPHERE_BY_ID[sid];
      if (!sp) { err.textContent = T('Выбери ветвь', 'Pick a branch'); return false; }
      if (!(num >= 2 && num <= 60)) { err.textContent = T('Уровень — от 2 до 60', 'Level must be 2–60'); return false; }
      if (num <= st.spheres[sid].level) { err.textContent = T(`Ветвь уже на ${st.spheres[sid].level} уровне — выбери выше`, `This branch is already level ${st.spheres[sid].level} — aim higher`); return false; }
      Object.assign(goal, { ref: sid, sphere: sid, target: Math.round(num), period: 'once',
        title: T(`${nm(sp)}: дорасти до ${Math.round(num)} уровня`, `${nm(sp)}: reach level ${Math.round(num)}`) });
    } else {
      const title = String(fd.get('title') || '').trim().slice(0, 60);
      if (!title) { err.textContent = T('Напиши, чего хочешь добиться', 'Write what you want to achieve'); return false; }
      const sid = String(fd.get('sphere'));
      Object.assign(goal, { title, sphere: SPHERE_BY_ID[sid] ? sid : 'mind', target: 1, period: 'once' });
    }
    const dl = String(fd.get('deadline') || '');
    if (dl && /^\d{4}-\d{2}-\d{2}$/.test(dl) && goalPeriod(goal) === 'once') goal.deadline = dl;
    ui.save.custom.goals = [...(ui.save.custom.goals || []), goal];
    ui.tab = 'goals';
    commit();
    toast(T('Цель поставлена — вперёд!', 'Goal set — go for it!'), 'good');
    haptic('success');
  });
}

function claimGoal(id) {
  const g = findGoal(ui.save, id);
  if (!g) return;
  const st = ui.state || compute(ui.save);
  const p = goalProgress(ui.save, st, g);
  if (p.claimed) return;
  if (g.kind !== 'custom' && !p.done) { toast(T('Цель ещё не выполнена', 'The goal isn’t complete yet'), 'info'); return; }
  addEvent('goal', g.id, Date.now(), { p: p.key });
}

function openGoalMenu(id) {
  const g = findGoal(ui.save, id);
  if (!g) return;
  const st = ui.state || compute(ui.save);
  const p = goalProgress(ui.save, st, g);
  openSheet(`
    <h2>${goalIcon(g)} ${esc(g.title)}</h2>
    <p class="muted">${goalPeriodText(p.period)}${p.times ? ' · ' + T(`выполнена ${ruN(p.times, ['раз', 'раза', 'раз'])}`, `completed ${p.times}×`) : ''}</p>
    <div class="sheet-actions stack">
      <button class="btn btn-ghost" data-action="goal-rename" data-id="${g.id}">✏️ ${T('Переименовать', 'Rename')}</button>
      <button class="btn btn-ghost" data-action="goal-archive" data-id="${g.id}">🗂 ${T('Убрать из списка', 'Remove from list')}</button>
      <button class="btn btn-primary" data-action="close-sheet">${T('Готово', 'Done')}</button>
    </div>
    <p class="small muted">${T('Полученная за цель награда останется. Отменить награду можно в «Истории».', 'Rewards you already got stay. You can undo a reward in History.')}</p>`);
}

function renameGoal(id) {
  const g = findGoal(ui.save, id);
  if (!g) return;
  openSheet(`
    <h2>${T('Переименовать цель', 'Rename goal')}</h2>
    <form id="sheet-form" novalidate>
      <label class="field"><span>${T('Название', 'Name')}</span><input name="title" maxlength="60" required value="${esc(g.title)}"></label>
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Сохранить', 'Save')}</button>
      </div>
    </form>`, (fd) => {
    const title = String(fd.get('title') || '').trim().slice(0, 60);
    if (!title) { $('#sheet .form-error').textContent = T('Название не может быть пустым', 'Name can’t be empty'); return false; }
    ui.save.custom.goals = ui.save.custom.goals.map(x => x.id === id ? { ...x, title } : x);
    commit();
  });
}

function archiveGoal(id) {
  ui.save.custom.goals = ui.save.custom.goals.map(x => x.id === id ? { ...x, archived: true } : x);
  closeSheet();
  commit();
  toast(T('Цель убрана из списка', 'Goal removed from the list'), 'info');
}

// --- Вкладка «Друзья» ---
// Данные друзей приходят с сервера (только итоги, без личных записей).
const FRIENDS_TTL = 30 * 1000;
function loadFriends(force = false) {
  if (ui.friendsLoading || (!force && ui.friends && Date.now() - ui.friendsAt < FRIENDS_TTL)) return;
  ui.friendsLoading = true;
  api.friends().then((r) => {
    ui.friends = r; ui.friendsAt = Date.now(); ui.friendsError = null;
    ui.friendIncoming = r.incoming.length;
  }).catch((e) => { ui.friendsError = e.message; }).finally(() => {
    ui.friendsLoading = false;
    if (ui.tab === 'friends' && $('#sheet').hidden && !tourActive()) render();
  });
}

// «Полили дерево» и новые заявки — проверяем при входе и при возвращении в игру.
async function checkFriendInbox() {
  if (!ui.user || !navigator.onLine) return;
  try {
    const r = await api.friends('&inbox=1');
    for (const c of r.cheers.slice(-3)) toast(T(`💧 ${c.fromName} полил(а) твоё дерево`, `💧 ${c.fromName} watered your tree`), 'good');
    if (r.cheers.length > 3) toast(T(`💧 И ещё ${r.cheers.length - 3} — друзья болеют за тебя!`, `💧 And ${r.cheers.length - 3} more — your friends are rooting for you!`), 'good');
    if (r.incoming !== ui.friendIncoming) { ui.friendIncoming = r.incoming; if (r.incoming) ui.friendsAt = 0; markFriendsTab(); }
  } catch { /* не критично */ }
}
function markFriendsTab() {
  $('#tabs [data-tab="friends"]')?.classList.toggle('has-dot', Boolean(ui.friendIncoming));
}

const fmtCode = (c) => c ? c.slice(0, 4) + '-' + c.slice(4) : '';
function inviteLink(code) {
  return botName ? `https://t.me/${botName}?start=F${code}` : `${location.origin}/?friend=${code}`;
}
function agoText(t) {
  if (!t) return T('ещё ничего не отмечал', 'nothing logged yet');
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 60) return m < 2 ? T('только что', 'just now') : T(`${ruN(m, ['минуту', 'минуты', 'минут'])} назад`, `${m} min ago`);
  const h = Math.floor(m / 60);
  if (h < 24) return T(`${ruN(h, ['час', 'часа', 'часов'])} назад`, `${h} h ago`);
  const d = Math.floor(h / 24);
  return d === 1 ? T('вчера', 'yesterday') : T(`${ruN(d, ['день', 'дня', 'дней'])} назад`, `${d} days ago`);
}
function avatar(name, id) {
  const hue = (Number(id) * 67) % 360;
  return `<span class="avatar" style="--h:${hue}" aria-hidden="true">${esc((name || '?').trim().charAt(0).toUpperCase() || '?')}</span>`;
}
const stageText = (f) => f.stage ? T(f.stage.name, f.stage.en) : '—';
function friendStatus(f) {
  const parts = [];
  if (f.today) parts.push(`<span class="on">● ${T(`сегодня ${ruN(f.today, ['дело', 'дела', 'дел'])}`, `${f.today} today`)}</span>`);
  else parts.push(T(`последняя отметка: ${agoText(f.lastActive)}`, `last entry: ${agoText(f.lastActive)}`));
  if (f.streak) parts.push(`🔥 ${f.streak}`);
  return parts.join(' · ');
}
function miniSpheres(f) {
  return `<span class="mini-spheres" aria-hidden="true">${SPHERES.map((sp) => {
    const s = f.spheres.find(x => x.id === sp.id);
    const lvl = s?.started ? Math.min(1, 0.25 + s.level / 20) : 0.12;
    return `<i style="--c:${sp.color};opacity:${lvl.toFixed(2)}" title="${esc(nm(sp))}: ${s?.level || 0}"></i>`;
  }).join('')}</span>`;
}

function panelFriends() {
  const d = ui.friends;
  if (!d) {
    loadFriends();
    return `<div class="panel-head"><h2>${T('Друзья', 'Friends')}</h2></div>` + (ui.friendsError
      ? `<div class="callout"><p>${esc(ui.friendsError)}</p><button class="btn btn-primary" data-action="friends-reload">${T('Попробовать снова', 'Try again')}</button></div>`
      : `<div class="friends-loading"><i></i><i></i><i></i></div>`);
  }
  if (Date.now() - ui.friendsAt > FRIENDS_TTL) loadFriends();
  supportLink(); // подгружает имя бота для ссылки-приглашения
  const cheered = new Set(d.cheered);
  const incoming = d.incoming.map(r => `
    <div class="friend req">
      ${avatar(r.name, r.id)}
      <div class="friend-main"><strong>${esc(r.name)}</strong><small>${T('хочет дружить с тобой', 'wants to be your friend')}</small></div>
      <div class="req-actions">
        <button class="btn btn-small btn-primary" data-action="friend-accept" data-id="${r.id}">${T('Принять', 'Accept')}</button>
        <button class="btn btn-small btn-ghost" data-action="friend-decline" data-id="${r.id}" aria-label="${T('Отклонить', 'Decline')}">✕</button>
      </div>
    </div>`).join('');
  const friends = [...d.friends].sort((a, b) => (b.today > 0) - (a.today > 0) || b.lastActive - a.lastActive);
  const cards = friends.map(f => `
    <div class="friend" data-action="open-friend" data-id="${f.id}" role="button" tabindex="0">
      ${avatar(f.name, f.id)}
      <div class="friend-main">
        <strong>${esc(f.name)}</strong>
        <small>${T('ур.', 'lv')} ${f.level} · ${esc(stageText(f))}</small>
        <small class="friend-status">${friendStatus(f)}</small>
        ${miniSpheres(f)}
      </div>
      <button class="cheer-btn${cheered.has(f.id) ? ' is-done' : ''}" data-action="cheer" data-id="${f.id}" ${cheered.has(f.id) ? 'disabled' : ''}
        aria-label="${cheered.has(f.id) ? T('Сегодня уже полито', 'Already watered today') : T('Полить дерево', 'Water the tree')}">💧<span>${cheered.has(f.id) ? T('полито', 'done') : T('полить', 'water')}</span></button>
    </div>`).join('');
  // Рейтинг за 7 дней: ты и друзья.
  const board = [{ ...d.me, isMe: true }, ...d.friends].sort((a, b) => b.weekXp - a.weekXp);
  const top = Math.max(1, ...board.map(x => x.weekXp));
  const medal = (i) => ['🥇', '🥈', '🥉'][i] || `${i + 1}.`;
  const boardHtml = d.friends.length ? `
    <section class="board">
      <h3>🏆 ${T('Кто больше вырастил за 7 дней', 'Who grew the most in 7 days')}</h3>
      ${board.map((x, i) => `
        <div class="board-row${x.isMe ? ' is-me' : ''}">
          <span class="board-place">${medal(i)}</span>
          <span class="board-name">${esc(x.isMe ? T('Ты', 'You') : x.name)}</span>
          <span class="bar"><i style="width:${Math.round(x.weekXp / top * 100)}%"></i></span>
          <span class="board-xp">${x.weekXp}</span>
        </div>`).join('')}
    </section>` : '';
  const outgoing = d.outgoing.length ? `
    <h3 class="list-title">${T('Ждём ответа', 'Waiting for a reply')}</h3>
    ${d.outgoing.map(r => `<div class="friend req small">${avatar(r.name, r.id)}<div class="friend-main"><strong>${esc(r.name)}</strong><small>${T('заявка отправлена', 'request sent')}</small></div>
      <button class="btn btn-small btn-ghost" data-action="friend-decline" data-id="${r.id}">${T('Отменить', 'Cancel')}</button></div>`).join('')}` : '';
  const invite = `
    <section class="invite">
      <h3>${d.friends.length ? T('Добавить друга', 'Add a friend') : T('Растите вместе 🌳', 'Grow together 🌳')}</h3>
      ${d.friends.length ? '' : `<p class="muted">${T('Позови друзей — и вы будете видеть деревья, уровни и огоньки друг друга, соревноваться за неделю и поливать деревья, чтобы поддержать. Дневник, заметки и история отметок остаются только твоими.', 'Invite friends — you’ll see each other’s trees, levels and streaks, compete each week and water each other’s trees for support. Your journal, notes and history stay private.')}</p>`}
      <div class="code-box">
        <span class="muted small">${T('Твой код друга', 'Your friend code')}</span>
        <b class="code">${fmtCode(d.code)}</b>
        <div class="code-actions">
          <button class="btn btn-small btn-primary" data-action="friend-share">${T('Пригласить', 'Invite')}</button>
          <button class="btn btn-small btn-ghost" data-action="friend-copy">${T('Скопировать код', 'Copy code')}</button>
        </div>
      </div>
      <form id="friend-form" class="friend-add" novalidate>
        <input name="code" placeholder="${T('Код друга', 'Friend code')}" autocomplete="off" autocapitalize="characters" maxlength="80" aria-label="${T('Код друга', 'Friend code')}">
        <button class="btn btn-primary" type="submit">${T('Добавить', 'Add')}</button>
      </form>
    </section>`;
  return `
    <div class="panel-head">
      <h2>${T('Друзья', 'Friends')}</h2>
      <p class="muted">${d.friends.length ? T('Друзья видят твоё дерево, уровни и огоньки — но не дневник, заметки и историю отметок.', 'Friends see your tree, levels and streaks — not your journal, notes or history.') : ''}</p>
    </div>
    ${incoming ? `<h3 class="list-title">${T('Заявки в друзья', 'Friend requests')}</h3><div class="friend-list">${incoming}</div>` : ''}
    ${boardHtml}
    ${cards ? `<div class="friend-list">${cards}</div>` : ''}
    ${outgoing}
    ${invite}`;
}

// Дерево друга рисуется на той же странице, что и твоё, — у SVG свои id.
function scopeSvg(svg, prefix) {
  return svg.replace(/id="([^"]+)"/g, `id="${prefix}$1"`).replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`).replace(/href="#([^"]+)"/g, `href="#${prefix}$1"`);
}

async function openFriend(id) {
  openSheet(`<div class="friends-loading"><i></i><i></i><i></i></div>`);
  let f;
  try { f = (await api.friends('&id=' + id)).friend; } catch (e) { closeSheet(); toast(e.message, 'bad'); return; }
  const tree = { ...f.tree, perks: { ...f.tree.perks, decor: new Set(f.tree.perks.decor) } };
  const theme = THEME_BY_ID[f.theme] || THEME_BY_ID.spring;
  const svg = scopeSvg(renderTree(tree, theme, { reduceMotion: true }), 'fr' + f.id + '-');
  const spheres = SPHERES.map((sp) => {
    const s = f.spheres.find(x => x.id === sp.id) || { level: 0, health: 0 };
    return `<div class="fs-row"><span>${sp.icon} ${esc(nm(sp))}</span><b>${T('ур.', 'lv')} ${s.level}</b>
      <span class="bar" title="${T('сила', 'vitality')} ${s.health}%"><i style="width:${s.started ? s.health : 0}%;background:${sp.color}"></i></span></div>`;
  }).join('');
  const streaks = (f.topStreaks || []).map(k => { const a = findAction(ui.save, k.act); return a ? `<span class="chip">🔥 ${k.days} · ${esc(nm(a))}</span>` : ''; }).join('');
  const badges = BADGES.filter(b => f.badges.includes(b.id)).map(b => `<span class="fb-badge" title="${esc(T(b.desc[0], b.desc[1]))}">${b.icon}<small>${esc(T(b.name[0], b.name[1]))}</small></span>`).join('');
  openSheet(`
    <div class="friend-tree">${svg}</div>
    <div class="friend-head">${avatar(f.name, f.id)}<div><h2>${esc(f.name)}</h2><p class="muted">${T('ур.', 'lv')} ${f.level} · ${esc(stageText(f))} · ${friendStatus(f)}</p></div></div>
    <div class="stat-tiles">
      <div class="stat-tile"><b>+${f.weekXp}</b><span>${T('опыта за 7 дней', 'XP in 7 days')}</span></div>
      <div class="stat-tile"><b>${f.totalXp}</b><span>${T('опыта всего', 'XP in total')}</span></div>
      <div class="stat-tile"><b>🔥 ${f.streak}</b><span>${T('лучший огонёк сейчас', 'best streak now')}</span></div>
      <div class="stat-tile"><b>💧 ${f.cheers}</b><span>${T('раз полили друзья', 'times watered by friends')}</span></div>
    </div>
    <h3>${T('Ветви', 'Branches')}</h3>
    <div class="fs-list">${spheres}</div>
    ${streaks ? `<h3>${T('Огоньки', 'Streaks')}</h3><div class="chips wrap">${streaks}</div>` : ''}
    <h3>${T('Бейджи', 'Badges')} <span class="muted small">${f.badges.length}/${BADGES.length}</span></h3>
    ${badges ? `<div class="fb-badges">${badges}</div>` : `<p class="muted small">${T('Пока нет — всё впереди.', 'None yet — all ahead.')}</p>`}
    <div class="sheet-actions stack">
      <button class="btn btn-primary" data-action="cheer" data-id="${f.id}" ${f.cheeredToday ? 'disabled' : ''}>💧 ${f.cheeredToday ? T('Сегодня уже полито', 'Already watered today') : T('Полить дерево — поддержать', 'Water the tree — cheer them on')}</button>
      <button class="btn btn-ghost btn-danger-text" data-action="friend-remove-ask" data-id="${f.id}">${T('Удалить из друзей', 'Remove friend')}</button>
    </div>`);
}

async function friendAction(body, okText) {
  try {
    const r = await api.friendsDo(body);
    if (r.message || okText) toast(r.message || okText, 'good');
    haptic('success');
    ui.friendsAt = 0; loadFriends(true);
    return r;
  } catch (e) { toast(e.message, 'bad'); return null; }
}

async function cheerFriend(id) {
  const r = await friendAction({ action: 'cheer', id: Number(id) });
  if (!r) return;
  toast(r.already ? T('Сегодня ты уже поливал это дерево', 'You already watered this tree today') : T('💧 Полито! Друг увидит, что ты за него болеешь', '💧 Watered! Your friend will see you’re rooting for them'), r.already ? 'info' : 'good');
  if (ui.friends) ui.friends.cheered = [...new Set([...ui.friends.cheered, Number(id)])];
  if (!$('#sheet').hidden) closeSheet();
  render();
}

async function shareInvite() {
  const code = ui.friends?.code;
  if (!code) return;
  if (!botName) { try { botName = (await api.botInfo()).bot || null; } catch { /* без бота — ссылка на сайт */ } }
  const link = inviteLink(code);
  const text = T(`Давай расти вместе в «Древе жизни» 🌳 Мой код друга: ${fmtCode(code)}`, `Let’s grow together in Tree of Life 🌳 My friend code: ${fmtCode(code)}`);
  if (TG.wa?.openTelegramLink) { TG.wa.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`); return; }
  if (navigator.share) { try { await navigator.share({ text, url: link }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
  copyText(`${text}\n${link}`, T('Приглашение скопировано — отправь его другу', 'Invite copied — send it to a friend'));
}
function copyText(text, okText) {
  const done = () => toast(okText, 'good');
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => prompt(T('Скопируй:', 'Copy:'), text));
  else prompt(T('Скопируй:', 'Copy:'), text);
}

// Ссылка-приглашение (?friend=КОД): спрашиваем, добавить ли этого игрока.
async function offerFriendFromLink() {
  let code = null;
  try { code = sessionStorage.getItem('tol_friend'); sessionStorage.removeItem('tol_friend'); } catch { /* нет хранилища */ }
  if (!code) return;
  let r;
  try { r = await api.friendsDo({ action: 'preview', code }); } catch (e) { toast(e.message, 'bad'); return; }
  ui.tab = 'friends'; render();
  if (r.status === 'friends') { toast(T(`Вы уже друзья с «${r.name}»`, `You’re already friends with “${r.name}”`), 'info'); return; }
  openSheet(`
    <h2>🤝 ${T('Добавить в друзья?', 'Add as a friend?')}</h2>
    <p>${T(`«${esc(r.name)}» зовёт тебя в друзья. Вы будете видеть деревья, уровни и огоньки друг друга. Дневник, заметки и история отметок останутся личными.`, `“${esc(r.name)}” invites you to be friends. You’ll see each other’s trees, levels and streaks. Journals, notes and history stay private.`)}</p>
    <div class="sheet-actions">
      <button class="btn btn-ghost" data-action="close-sheet">${T('Не сейчас', 'Not now')}</button>
      <button class="btn btn-primary" data-action="friend-add-code" data-code="${esc(code)}">${T('Добавить', 'Add')}</button>
    </div>`);
}

// --- Вкладка «Навыки» ---
function panelSkills(st) {
  const chips = SPHERES.map(s =>
    `<button class="chip${ui.skillSphere === s.id ? ' is-on' : ''}" data-action="skill-sphere" data-sphere="${s.id}">${s.icon} ${nm(s)}</button>`
  ).join('');
  const sp = SPHERE_BY_ID[ui.skillSphere];
  const s = st.spheres[sp.id];
  const list = SKILLS[sp.id];
  const depth = (sk) => { let d = 0; let p = sk.parent; while (p) { d++; p = SKILL_BY_ID[p].parent; } return d; };

  // порядок: как дерево (родитель, затем его дети)
  const ordered = [];
  const walk = (parent) => list.filter(k => k.parent === parent).forEach(k => { ordered.push(k); walk(k.id); });
  walk(null);

  const nodes = ordered.map(sk => {
    const status = skillStatus(st, sk.id);
    const bonus = RULES.skillXp(sk.minLevel);
    let action = '';
    let note = '';
    if (status === 'done') {
      action = `<button class="btn btn-small btn-ghost" data-action="undo-skill" data-id="${sk.id}">${T('Откатить', 'Undo')}</button>`;
      note = T('Освоено', 'Mastered');
    } else if (status === 'ready') {
      action = `<button class="btn btn-small btn-primary" data-action="unlock-skill" data-id="${sk.id}">${T('Я освоил', 'I did it')}</button>`;
      note = T(`+${bonus} опыта`, `+${bonus} XP`);
    } else if (status === 'needLevel') {
      note = T(`Откроется на уровне ${sk.minLevel} (сейчас ${s.level})`, `Unlocks at level ${sk.minLevel} (now ${s.level})`);
    } else {
      note = T(`Сначала: ${nm(SKILL_BY_ID[sk.parent])}`, `First: ${nm(SKILL_BY_ID[sk.parent])}`);
    }
    return `
      <li class="skill is-${status}" style="--d:${depth(sk)};--c:${sp.color}">
        <span class="skill-dot" aria-hidden="true"></span>
        <span class="skill-body">
          <strong>${esc(nm(sk))}</strong>
          <small>${note}</small>
        </span>
        ${action}
      </li>`;
  }).join('');

  return `
    <div class="segmented grow-switch">
      <button aria-selected="${ui.tab === 'skills'}" data-action="tab" data-tab="skills">${T('Навыки', 'Skills')}</button>
      <button aria-selected="${ui.tab === 'materials'}" data-action="tab" data-tab="materials">${T('Материалы', 'Resources')}</button>
    </div>
    <div class="panel-head">
      <h2>${T('Навыки', 'Skills')}</h2>
      <p class="muted">${T('Каждый освоенный навык — новая веточка с плодом. Отмечай, только когда действительно получилось.', 'Every mastered skill is a new twig with fruit. Only mark it when you’ve really done it.')}</p>
    </div>
    <div class="chips">${chips}</div>
    <div class="skill-summary" style="--c:${sp.color}">
      <span>${sp.icon}</span>
      <div><strong>${nm(sp)}</strong><span class="muted">${T(`Уровень ${s.level} · освоено ${s.unlocked.length} из ${list.length}`, `Level ${s.level} · ${s.unlocked.length} of ${list.length} mastered`)}</span></div>
    </div>
    <ul class="skill-tree">${nodes}</ul>`;
}

// --- Вкладка «Материалы» ---
function panelMaterials(st) {
  const chips = [{ id: 'all', name: T('Все', 'All'), icon: '' }, ...SPHERES].map(s =>
    `<button class="chip${ui.matSphere === s.id ? ' is-on' : ''}" data-action="mat-sphere" data-sphere="${s.id}">${s.icon ? s.icon + ' ' : ''}${nm(s)}</button>`
  ).join('');
  // Русскоязычные сайты показываем только на русском, англоязычные — только на английском.
  const items = MATERIALS.filter(m => (!m.only || m.only === getLang()) && (ui.matSphere === 'all' || m.sphere === ui.matSphere)).map(m => {
    const sp = SPHERE_BY_ID[m.sphere];
    const done = st.learned.has(m.id);
    const url = nm(m, 'url');
    return `
      <article class="mat${done ? ' is-done' : ''}" style="--c:${sp.color}">
        <div class="mat-kind">${sp.icon} ${esc(nm(m, 'kind'))}</div>
        <h3>${esc(nm(m, 'title'))}</h3>
        <p>${esc(nm(m, 'note'))}</p>
        <div class="mat-actions">
          ${url ? `<a class="btn btn-small btn-ghost" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${T('Открыть', 'Open')}</a>` : `<span class="muted small">${T('Ищи в библиотеке или книжном', 'Find it at a library or bookshop')}</span>`}
          ${done
            ? `<button class="btn btn-small btn-ghost" data-action="undo-mat" data-id="${m.id}">${T('Изучено ✓', 'Done ✓')}</button>`
            : `<button class="btn btn-small btn-primary" data-action="learn" data-id="${m.id}">${T('Изучил', 'Done')} · +${RULES.materialXp}</button>`}
        </div>
      </article>`;
  }).join('');
  return `
    <div class="segmented grow-switch">
      <button aria-selected="${ui.tab === 'skills'}" data-action="tab" data-tab="skills">${T('Навыки', 'Skills')}</button>
      <button aria-selected="${ui.tab === 'materials'}" data-action="tab" data-tab="materials">${T('Материалы', 'Resources')}</button>
    </div>
    <div class="panel-head">
      <h2>${T('Материалы', 'Resources')}</h2>
      <p class="muted">${T('Книги, курсы и сайты, которые помогут прокачать каждую ветвь.', 'Books, courses and websites to help each branch grow.')}</p>
    </div>
    <div class="chips">${chips}</div>
    <div class="mat-list">${items}</div>`;
}

// --- Вкладка «История» ---
// Название, значок и сфера отметки — для истории и дневника.
function eventInfo(e) {
  if (e.k === 'act') { const a = findAction(ui.save, e.ref); return { title: a ? nm(a) : T('Удалённое дело', 'Deleted activity'), icon: SPHERE_BY_ID[a?.sphere]?.icon || '•', sphere: a?.sphere }; }
  if (e.k === 'time') { const sb = findSub(ui.save, e.ref); return { title: `${sb?.name || T('Удалённая подветвь', 'Deleted sub-branch')} · ${formatMinutes(Number(e.m) || 0)}`, icon: SPHERE_BY_ID[sb?.sphere]?.icon || '⏱', sphere: sb?.sphere }; }
  if (e.k === 'bad') { const b = findBad(ui.save, e.ref); return { title: b ? nm(b) : T('Удалённая привычка', 'Deleted habit'), icon: '🥀', sphere: b ? Object.keys(b.damage || {})[0] : null, bad: true }; }
  if (e.k === 'skill') { const k = SKILL_BY_ID[e.ref]; return { title: T('Навык: ', 'Skill: ') + (k ? nm(k) : '?'), icon: '🌱', sphere: k?.sphere }; }
  if (e.k === 'goal') { const g = findGoal(ui.save, e.ref); return { title: T('Цель выполнена: ', 'Goal completed: ') + (g ? g.title : '?'), icon: '🎯', sphere: g?.sphere }; }
  if (e.k === 'mat') { const m = findMaterial(e.ref); return { title: T('Изучил: ', 'Studied: ') + (m ? nm(m, 'title') || m.title || m.title_en : '?'), icon: '📖', sphere: m?.sphere }; }
  return { title: '?', icon: '•', sphere: null };
}

function fmtDay(t) {
  const k = dayKey(t);
  if (k === dayKey(Date.now())) return T('Сегодня', 'Today');
  if (k === dayKey(Date.now() - DAY)) return T('Вчера', 'Yesterday');
  return new Date(t).toLocaleDateString(locale(), { day: 'numeric', month: 'long', weekday: 'short' });
}
const fmtTime = (t) => new Date(t).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
const hasNote = (e) => Boolean(e.note || e.mood);

function panelHistory(st) {
  const notes = ui.save.events.filter(hasNote).length;
  const head = `
    <div class="panel-head">
      <h2>${ui.histMode === 'diary' ? T('Дневник', 'Journal') : ui.histMode === 'stats' ? T('Итоги', 'Summary') : T('История', 'History')}</h2>
      <div class="segmented small hist-switch">
        <button aria-selected="${ui.histMode === 'all'}" data-action="hist-mode" data-mode="all">${T('Отметки', 'Entries')}</button>
        <button aria-selected="${ui.histMode === 'diary'}" data-action="hist-mode" data-mode="diary">${T('Дневник', 'Journal')}${notes ? ` · ${notes}` : ''}</button>
        <button aria-selected="${ui.histMode === 'stats'}" data-action="hist-mode" data-mode="stats">${T('Итоги', 'Summary')}</button>
      </div>
      <p class="muted">${ui.histMode === 'stats'
        ? T('Как ты растёшь: активность по дням, сравнение недель и баланс сфер.', 'How you’re growing: activity by day, week-over-week and the balance of your areas.')
        : ui.histMode === 'diary'
        ? T('Твои заметки к делам: что получилось, что мешало, какие мысли. Добавить заметку можно сразу после отметки или кнопкой ✎ в отметках.', 'Your notes on activities: what worked, what got in the way, your thoughts. Add a note right after logging or with the ✎ button in entries.')
        : T('Понял, что был не так хорош, как отметил? Отмени — дерево пересчитается честно. Кнопка ✎ — заметка к делу.', 'Realised you logged more than you did? Undo it — the tree recalculates honestly. The ✎ button adds a note.')}</p>
    </div>`;
  if (ui.histMode === 'diary') return head + panelDiary(st);
  if (ui.histMode === 'stats') return head + panelStats(st);

  const total = ui.save.events.length;
  const events = [...ui.save.events].sort((a, b) => b.t - a.t).slice(0, ui.histLimit);
  if (!events.length) {
    return head + `<div class="callout"><p>${T('Здесь будут все твои отметки. Любую можно отменить, если понял, что поторопился.', 'All your entries will appear here. You can undo any of them if you were too quick.')}</p>
      <button class="btn btn-primary" data-action="tab" data-tab="log">${T('Отметить первое дело', 'Log your first activity')}</button></div>`;
  }
  let html = '';
  let lastDay = '';
  for (const e of events) {
    const d = fmtDay(e.t);
    if (d !== lastDay) { html += `<h3 class="hist-day">${d}</h3>`; lastDay = d; }
    const eff = st.effects[e.id] || { gains: {}, losses: {} };
    const { title, icon } = eventInfo(e);
    const fx = [
      ...Object.entries(eff.gains).map(([sid, v]) => `<span class="fx-good">+${v} ${nm(SPHERE_BY_ID[sid])}</span>`),
      ...Object.entries(eff.losses).map(([sid, v]) => `<span class="fx-bad">−${v} ${T('сила', 'vitality')}: ${nm(SPHERE_BY_ID[sid])}</span>`),
      ...(eff.act ? [`<span class="fx-act">✓ ${esc(nm(findAction(ui.save, eff.act)))}</span>`] : []),
    ].join(' ') || `<span class="muted">${T('не засчитано', 'didn’t count')}</span>`;
    const note = hasNote(e)
      ? `<button class="hist-note" data-action="note" data-id="${e.id}">${e.mood ? MOODS[e.mood - 1] + ' ' : ''}${esc((e.note || '').slice(0, 140))}${(e.note || '').length > 140 ? '…' : ''}</button>`
      : '';
    html += `
      <div class="hist${eff.valid === false ? ' is-void' : ''}">
        <span class="hist-icon">${icon}</span>
        <span class="hist-body"><strong>${esc(title)}</strong><small>${fmtTime(e.t)} · ${fx}</small>${note}</span>
        <span class="hist-actions">
          <button class="icon-btn small${hasNote(e) ? ' is-on' : ''}" data-action="note" data-id="${e.id}" aria-label="${hasNote(e) ? T('Изменить заметку', 'Edit note') : T('Добавить заметку', 'Add a note')}" title="${T('Заметка', 'Note')}">✎</button>
          <button class="btn btn-small btn-ghost" data-action="undo" data-id="${e.id}">${T('Отменить', 'Undo')}</button>
        </span>
      </div>`;
  }
  const more = total > events.length
    ? `<button class="btn btn-ghost btn-wide" data-action="hist-more">${T(`Показать ещё (осталось ${total - events.length})`, `Show more (${total - events.length} left)`)}</button>` : '';
  return head + `<div class="hist-list">${html}</div>${more}`;
}

// Итоги: активность по дням, сравнение недель, баланс сфер.
function panelStats(st) {
  const now = Date.now();
  const dayXp = {}; const sphereXp = {}; let actions = 0;
  for (const e of ui.save.events) {
    const eff = st.effects[e.id];
    if (!eff?.valid || e.k === 'bad') continue;
    let xp = 0;
    for (const [sid, v] of Object.entries(eff.gains)) { xp += v; if (e.t > now - 30 * DAY) sphereXp[sid] = (sphereXp[sid] || 0) + v; }
    const k = dayKey(e.t);
    dayXp[k] = (dayXp[k] || 0) + xp;
    if (e.k !== 'goal') actions++;
  }
  if (!actions) {
    return `<div class="callout"><p>${T('Итоги появятся после первых отметок.', 'Your summary appears after the first entries.')}</p>
      <button class="btn btn-primary" data-action="tab" data-tab="log">${T('Отметить первое дело', 'Log your first activity')}</button></div>`;
  }
  const sumDays = (from, n) => { let x = 0; let active = 0; for (let i = 0; i < n; i++) { const v = dayXp[dayKey(now - (from + i) * DAY)] || 0; x += v; if (v) active++; } return { x, active }; };
  const w0 = sumDays(0, 7); const w1 = sumDays(7, 7);
  const diff = w1.x ? Math.round((w0.x - w1.x) / w1.x * 100) : null;
  const trend = diff === null ? T('первая неделя', 'first week') : diff >= 0 ? `▲ +${diff}% ${T('к прошлой', 'vs last')}` : `▼ ${diff}% ${T('к прошлой', 'vs last')}`;
  const best = Math.max(0, ...Object.values(st.streaks).map(r => r.best || 0));

  // Календарь активности: 15 недель, столбец — неделя, сверху понедельник.
  const WEEKS = 15;
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const dow = (today.getDay() + 6) % 7;
  const start = today.getTime() - (dow + (WEEKS - 1) * 7) * DAY;
  const vals = Object.values(dayXp).filter(Boolean).sort((a, b) => a - b);
  const q = (p) => vals[Math.min(vals.length - 1, Math.floor(vals.length * p))] || 1;
  const lvl = (v) => (!v ? 0 : v <= q(0.25) ? 1 : v <= q(0.5) ? 2 : v <= q(0.8) ? 3 : 4);
  let cells = '';
  for (let w = 0; w < WEEKS; w++) {
    for (let d = 0; d < 7; d++) {
      const t = start + (w * 7 + d) * DAY;
      if (t > today.getTime()) { cells += '<i class="hm-cell is-future"></i>'; continue; }
      const v = dayXp[dayKey(t)] || 0;
      const label = `${new Date(t).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })}: ${v ? '+' + v + ' ' + T('опыта', 'XP') : T('пусто', 'nothing')}`;
      cells += `<i class="hm-cell l${lvl(v)}" title="${label}" data-action="hm-day" data-label="${label}"></i>`;
    }
  }
  const maxS = Math.max(1, ...SPHERES.map(sp => sphereXp[sp.id] || 0));
  const weakest = SPHERES.filter(sp => st.spheres[sp.id].started).sort((a, b) => (sphereXp[a.id] || 0) - (sphereXp[b.id] || 0))[0];
  const bars = SPHERES.map(sp => `
    <div class="bal-row" style="--c:${sp.color}">
      <span class="bal-name">${sp.icon} ${nm(sp)}</span>
      <span class="bar"><i style="width:${Math.round((sphereXp[sp.id] || 0) / maxS * 100)}%"></i></span>
      <span class="bal-num">${sphereXp[sp.id] || 0}</span>
    </div>`).join('');
  return `
    <div class="stat-tiles">
      <div class="stat-tile"><b>+${w0.x}</b><span>${T('опыта за 7 дней', 'XP in 7 days')}</span><small class="${diff !== null && diff < 0 ? 'down' : 'up'}">${trend}</small></div>
      <div class="stat-tile"><b>${w0.active}/7</b><span>${T('активных дней', 'active days')}</span><small>${T(`на прошлой: ${w1.active}/7`, `last week: ${w1.active}/7`)}</small></div>
      <div class="stat-tile"><b>${actions}</b><span>${T('отметок всего', 'entries in total')}</span><small>${T(`уровень ${st.player.level}`, `level ${st.player.level}`)}</small></div>
      <div class="stat-tile"><b>🔥 ${st.streak}</b><span>${T('дней подряд с делами', 'days in a row')}</span><small>${T(`рекорд огонька дела: ${best}`, `best activity streak: ${best}`)}</small></div>
    </div>
    <h3 class="list-title">${T('Активность за 15 недель', 'Activity over 15 weeks')}</h3>
    <div class="heatmap" role="img" aria-label="${T('Календарь активности', 'Activity calendar')}">${cells}</div>
    <p class="hm-legend muted small">${T('меньше', 'less')} <i class="hm-cell l0"></i><i class="hm-cell l1"></i><i class="hm-cell l2"></i><i class="hm-cell l3"></i><i class="hm-cell l4"></i> ${T('больше', 'more')}</p>
    <h3 class="list-title">${T('Баланс сфер за 30 дней', 'Balance of areas, 30 days')}</h3>
    <div class="balance">${bars}</div>
    ${weakest && (sphereXp[weakest.id] || 0) < maxS * 0.25 ? `<p class="muted small">${T(`Меньше всего внимания получает «${nm(weakest)}». Одно дело в день уже выровняет дерево.`, `${nm(weakest)} gets the least attention. One activity a day will even out your tree.`)} <button class="linklike inline" data-action="log-sphere" data-sphere="${weakest.id}">${T('Отметить', 'Log one')}</button></p>` : ''}`;
}

function panelDiary(st) {
  const all = ui.save.events.filter(hasNote);
  if (!all.length) {
    return `<div class="callout">
      <h3>${T('Дневник пока пуст', 'Your journal is empty')}</h3>
      <p>${T('Отметь дело — внизу появится кнопка «Добавить заметку». Напиши пару слов: что получилось, что было трудно, как настроение. Здесь соберётся твой дневник прогресса.', 'Log an activity and an “Add a note” button appears at the bottom. Write a few words: what worked, what was hard, how you feel. Your progress journal builds up here.')}</p>
      <button class="btn btn-primary" data-action="tab" data-tab="log">${T('Отметить дело', 'Log an activity')}</button>
    </div>`;
  }
  const spheresUsed = new Set(all.map(e => eventInfo(e).sphere).filter(Boolean));
  const chips = [{ id: 'all', name: T('Все', 'All'), icon: '' }, ...SPHERES.filter(sp => spheresUsed.has(sp.id))].map(sp =>
    `<button class="chip${ui.diarySphere === sp.id ? ' is-on' : ''}" data-action="diary-sphere" data-sphere="${sp.id}">${sp.icon ? sp.icon + ' ' : ''}${nm(sp)}</button>`).join('');
  return `
    <label class="field diary-search"><span class="sr-only">${T('Поиск по дневнику', 'Search the journal')}</span>
      <input id="diary-search" type="search" placeholder="${T('Поиск по заметкам', 'Search notes')}" value="${esc(ui.diaryQuery)}" autocomplete="off">
    </label>
    <div class="chips">${chips}</div>
    <div id="diary-list" class="diary-list">${diaryList()}</div>
    ${TG.wa ? '' : `<button class="btn btn-ghost btn-wide" data-action="diary-export">${T('Скачать дневник текстом', 'Download journal as text')}</button>`}`;
}

function diaryEntries() {
  const q = ui.diaryQuery.trim().toLowerCase();
  return ui.save.events.filter(hasNote).map(e => ({ e, info: eventInfo(e) }))
    .filter(({ e, info }) => ui.diarySphere === 'all' || info.sphere === ui.diarySphere)
    .filter(({ e, info }) => !q || (e.note || '').toLowerCase().includes(q) || info.title.toLowerCase().includes(q))
    .sort((a, b) => b.e.t - a.e.t);
}

function diaryList() {
  const items = diaryEntries();
  if (!items.length) return `<p class="muted">${T('Ничего не нашлось.', 'Nothing found.')}</p>`;
  let html = '';
  let lastDay = '';
  for (const { e, info } of items) {
    const d = fmtDay(e.t);
    if (d !== lastDay) { html += `<h3 class="hist-day">${d}</h3>`; lastDay = d; }
    const sp = SPHERE_BY_ID[info.sphere];
    html += `
      <article class="diary-entry${info.bad ? ' is-bad' : ''}" style="--c:${info.bad ? 'var(--bad)' : sp?.color || 'var(--line)'}">
        <header>
          <span class="de-title">${info.icon} ${esc(info.title)}</span>
          <span class="de-time">${fmtTime(e.t)}</span>
        </header>
        ${e.note ? `<p class="de-text">${esc(e.note)}</p>` : ''}
        <footer>
          ${e.mood ? `<span class="de-mood" title="${T('Настроение', 'Mood')}">${MOODS[e.mood - 1]}</span>` : '<span></span>'}
          <button class="link-btn" data-action="note" data-id="${e.id}">${T('Изменить', 'Edit')}</button>
        </footer>
      </article>`;
  }
  return html;
}

function exportDiary() {
  const items = diaryEntries().reverse();
  const text = T('Дневник — Древо жизни', 'Journal — Tree of Life') + '\n\n' + items.map(({ e, info }) =>
    `${new Date(e.t).toLocaleString(locale(), { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}\n` +
    `${info.title}${e.mood ? '  ' + MOODS[e.mood - 1] : ''}\n${e.note || ''}`).join('\n\n———\n\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${T('dnevnik', 'journal')}-${dayKey(Date.now())}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openNote(eventId) {
  const e = ui.save.events.find(x => x.id === eventId);
  if (!e) return;
  const info = eventInfo(e);
  const when = new Date(e.t).toLocaleString(locale(), { day: 'numeric', month: 'long', weekday: 'long', hour: '2-digit', minute: '2-digit' });
  openSheet(`
    <h2>${info.icon} ${esc(info.title)}</h2>
    <p class="small">${when}</p>
    <form id="sheet-form" novalidate>
      <fieldset class="field mood-field"><legend>${T('Настроение', 'Mood')}</legend>
        <div class="mood-row">${MOODS.map((m, i) => `
          <label class="mood"><input type="radio" name="mood" value="${i + 1}"${e.mood === i + 1 ? ' checked' : ''}><span>${m}</span></label>`).join('')}
        </div>
      </fieldset>
      <label class="field"><span>${T('Заметка', 'Note')}</span>
        <textarea name="note" rows="6" maxlength="2000" placeholder="${info.bad ? T('Что привело к срыву? Что поможет в следующий раз?', 'What led to the slip? What will help next time?') : T('Что получилось? Что было трудно? Что понял?', 'What worked? What was hard? What did you learn?')}">${esc(e.note || '')}</textarea>
      </label>
      <div class="sheet-actions">
        ${hasNote(e) ? `<button type="button" class="btn btn-ghost" data-action="note-delete" data-id="${e.id}">${T('Удалить', 'Delete')}</button>` : ''}
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Сохранить', 'Save')}</button>
      </div>
    </form>`, (fd) => {
    const note = String(fd.get('note') || '').trim().slice(0, 2000);
    const mood = Number(fd.get('mood')) || 0;
    if (note) e.note = note; else delete e.note;
    if (mood) e.mood = mood; else delete e.mood;
    e.ne = Date.now();
    commit();
    toast(note || mood ? T('Заметка сохранена в дневнике', 'Note saved to your journal') : T('Заметка удалена', 'Note deleted'), 'info');
  });
  // Курсор сразу в поле заметки, если это компьютер.
  if (window.matchMedia('(pointer: fine)').matches) setTimeout(() => $('#sheet textarea')?.focus(), 40);
}

// Плашка внизу экрана с кнопкой действия (например, «Добавить заметку»).
let snackTimer = null;
function showSnack(text, actionLabel, onAction) {
  let el = $('#snack');
  if (!el) {
    el = document.createElement('div');
    el.id = 'snack';
    el.className = 'snack';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.innerHTML = `<span class="snack-text">${esc(text)}</span><button class="snack-btn">${esc(actionLabel)}</button>`;
  el.querySelector('.snack-btn').onclick = () => { hideSnack(); onAction(); };
  el.classList.add('is-visible');
  clearTimeout(snackTimer);
  snackTimer = setTimeout(hideSnack, 6000);
}
function hideSnack() {
  clearTimeout(snackTimer);
  $('#snack')?.classList.remove('is-visible');
}

// ---------------------------------------------------------------------------
// Всплывающие окна
// ---------------------------------------------------------------------------

function openSheet(html, onSubmit) {
  const sheet = $('#sheet');
  sheet.innerHTML = `<div class="sheet-backdrop" data-action="close-sheet"></div>
    <div class="sheet-card" role="dialog" aria-modal="true">${html}</div>`;
  sheet.hidden = false;
  sheet._onSubmit = onSubmit;
  lockScroll();
  syncTelegram();
  // На телефоне не ставим фокус сами: иначе выскакивает клавиатура.
  if (window.matchMedia('(pointer: fine)').matches) {
    const first = sheet.querySelector('input, select, button.btn-primary');
    if (first) setTimeout(() => first.focus(), 30);
  }
}
function closeSheet() {
  const sheet = $('#sheet');
  sheet.hidden = true;
  sheet.innerHTML = '';
  sheet._onSubmit = null;
  unlockScroll();
  syncTelegram();
}

// Пока открыто окно, страница под ним не должна прокручиваться.
// На iPhone (и в Telegram) overflow: hidden не помогает, поэтому страницу
// «замораживаем» на месте через position: fixed и потом возвращаем прокрутку.
let lockedY = null;
function lockScroll() {
  if (lockedY !== null) return;
  lockedY = window.scrollY;
  const b = document.body.style;
  b.position = 'fixed';
  b.top = `-${lockedY}px`;
  b.left = '0';
  b.right = '0';
  b.overflow = 'hidden';
}
function unlockScroll() {
  if (lockedY === null) return;
  const b = document.body.style;
  b.position = ''; b.top = ''; b.left = ''; b.right = ''; b.overflow = '';
  window.scrollTo(0, lockedY);
  lockedY = null;
}

function confirmSheet(title, text, okLabel, onOk, danger = false) {
  openSheet(`
    <h2>${title}</h2>
    <p>${text}</p>
    <div class="sheet-actions">
      <button class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-action="sheet-ok">${okLabel}</button>
    </div>`, () => { onOk(); });
}

// ---------------------------------------------------------------------------
// Обучение
// ---------------------------------------------------------------------------

// Открыть нужный экран без анимаций — для шагов обучения.
function navigate({ tab = 'tree', zoom = null, histMode } = {}) {
  if (!$('#sheet').hidden) closeSheet();
  hideSnack();
  ui.selected = null;
  ui.tab = tab;
  ui.zoom = tab === 'tree' ? zoom : null;
  if (histMode) ui.histMode = histMode;
  render();
  syncTelegram();
}

function startTour(plan) {
  if (!plan || !ui.save) return;
  closeSheet();
  hideSnack();
  runTour(plan, {
    navigate,
    reduceMotion,
    onFinish: ({ features }) => {
      // Обучение показываем один раз — даже если игрок его пропустил.
      ui.save.seenTips = [...new Set([...ui.save.seenTips, ...features])];
      commit();
      syncTelegram();
    },
  });
  syncTelegram();
}

// Новичкам и тем, кто ещё не проходил, — полное обучение;
// остальным — короткий тур по новым функциям, если они появились.
function maybeStartTour() {
  const plan = planTour(ui.save.seenTips);
  if (plan) setTimeout(() => { if (ui.save && !tourActive() && $('#sheet').hidden) startTour(plan); }, 600);
}

// ---------------------------------------------------------------------------
// Приближение к ветви и подветви
// ---------------------------------------------------------------------------

function subWord(n) {
  return plural(n, ['подветвь', 'подветви', 'подветвей'], ['sub-branch', 'sub-branches']);
}

function animateViewBox(svg, from, to, ms) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const ease = (t) => (t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const step = (now) => {
      const k = Math.min(1, (now - t0) / ms);
      const e = ease(k);
      svg.setAttribute('viewBox', from.map((v, i) => (v + (to[i] - v) * e).toFixed(1)).join(' '));
      if (k < 1) requestAnimationFrame(step); else resolve();
    };
    requestAnimationFrame(step);
  });
}

// Камера плавно наезжает на ветку, потом показываем её крупным планом.
async function zoomTo(sphereId) {
  if (ui.zooming) return;
  ui.selected = null;
  ui.tab = 'tree';
  const svg = $('#tree svg');
  const g = svg?.querySelector(`.branch[data-sphere="${sphereId}"]`);
  if (svg && g && !reduceMotion && $('#tree').dataset.view === 'tree') {
    ui.zooming = true;
    try {
      const from = svg.getAttribute('viewBox').split(/\s+/).map(Number);
      const bb = g.getBBox();
      const aspect = from[2] / from[3];
      let w = Math.max(bb.width, bb.height * aspect) * 1.35;
      w = Math.max(w, 120);
      const h = w / aspect;
      const to = [bb.x + bb.width / 2 - w / 2, bb.y + bb.height / 2 - h / 2, w, h];
      $('#tree').classList.add('is-zooming');
      await animateViewBox(svg, from, to, 420);
    } catch { /* без анимации */ }
    $('#tree').classList.remove('is-zooming');
    ui.zooming = false;
  }
  ui.zoom = sphereId;
  render();
  if (window.matchMedia('(max-width: 899px)').matches) window.scrollTo({ top: 0, behavior: 'auto' });
}

async function zoomOut() {
  const sphereId = ui.zoom;
  ui.zoom = null;
  render();
  const svg = $('#tree svg');
  const g = svg?.querySelector(`.branch[data-sphere="${sphereId}"]`);
  if (!svg || !g || reduceMotion) return;
  try {
    const full = svg.getAttribute('viewBox').split(/\s+/).map(Number);
    const bb = g.getBBox();
    const aspect = full[2] / full[3];
    const w = Math.max(120, Math.max(bb.width, bb.height * aspect) * 1.35);
    const h = w / aspect;
    const from = [bb.x + bb.width / 2 - w / 2, bb.y + bb.height / 2 - h / 2, w, h];
    svg.setAttribute('viewBox', from.join(' '));
    await animateViewBox(svg, from, full, 380);
  } catch { /* без анимации */ }
}

function periodValue(sb, kind) {
  const key = { week: 7, month: 30, all: '' }[ui.subPeriod];
  return sb[kind + key];
}

function panelBranch(st) {
  const sp = SPHERE_BY_ID[ui.zoom];
  const s = st.spheres[ui.zoom];
  const subs = s.subList;
  const t = eventTime();

  // Сравнение подветвей за выбранный период: по времени, а если времени нет — по опыту.
  const byMinutes = subs.some(x => periodValue(x, 'minutes') > 0);
  const kind = byMinutes ? 'minutes' : 'xp';
  const rows = [...subs].sort((a, b) => periodValue(b, kind) - periodValue(a, kind) || a.order - b.order);
  const max = Math.max(1, ...rows.map(x => periodValue(x, kind)));
  const sum = rows.reduce((a, x) => a + periodValue(x, kind), 0);
  const periodName = { week: T('за неделю', 'this week'), month: T('за месяц', 'this month'), all: T('за всё время', 'all time') }[ui.subPeriod];

  let insight = '';
  if (subs.length >= 2 && sum > 0) {
    const top = rows[0];
    const neglected = subs.filter(x => x.idleDays == null || x.idleDays >= SUB_RULES.neglectDays)
      .sort((a, b) => (b.idleDays ?? 1e9) - (a.idleDays ?? 1e9))[0];
    const pct = Math.round(periodValue(top, kind) / sum * 100);
    insight = `<p class="insight">${T(`Больше всего ${byMinutes ? 'времени' : 'опыта'} ${periodName}: <b>${esc(top.name)}</b> — ${pct}%.`, `Most ${byMinutes ? 'time' : 'XP'} ${periodName}: <b>${esc(top.name)}</b> — ${pct}%.`)}` +
      (neglected ? ' ' + T(`Давно не поливал: <b>${esc(neglected.name)}</b>${neglected.idleDays == null ? ' (ещё ни разу)' : ` — ${neglected.idleDays} ${daysWord(neglected.idleDays)}`}.`, `Neglected for a while: <b>${esc(neglected.name)}</b>${neglected.idleDays == null ? ' (never yet)' : ` — ${neglected.idleDays} ${daysWord(neglected.idleDays)}`}.`) : '') + '</p>';
  }

  const subRows = rows.map((sb) => {
    const i = subs.indexOf(sb);
    const v = periodValue(sb, kind);
    const minutesP = periodValue(sb, 'minutes');
    const idle = sb.idleDays == null ? T('ещё не начато', 'not started yet') : sb.idleDays === 0 ? T('сегодня', 'today') : sb.idleDays === 1 ? T('вчера', 'yesterday') : T(`${sb.idleDays} ${daysWord(sb.idleDays)} назад`, `${sb.idleDays} ${daysWord(sb.idleDays)} ago`);
    const warn = sb.idleDays == null || sb.idleDays >= SUB_RULES.neglectDays;
    return `
      <div class="sub-row" style="--c:${subColor(sp.color, i)}">
        <button class="sub-main" data-action="sub-menu" data-id="${sb.id}">
          <span class="sub-top"><strong>${esc(sb.name)}</strong>${flameChip(st, linkedAction(ui.save, findSub(ui.save, sb.id)) || sb.id)}<span class="sub-lvl">${T('ур.', 'lv')} ${sb.level}</span></span>
          <span class="bar"><i style="width:${Math.round(v / max * 100)}%"></i></span>
          ${linkLine(sb.id)}
          <span class="sub-meta">${formatMinutes(minutesP)} ${periodName} · ${T(`${sb.xp} опыта всего`, `${sb.xp} XP total`)} · <span class="${warn ? 'warn' : ''}">${idle}</span></span>
        </button>
        <button class="btn btn-small btn-primary" data-action="log-time" data-id="${sb.id}" aria-label="${T('Отметить время', 'Log time')}: ${esc(sb.name)}">+ ${T('время', 'time')}</button>
      </div>`;
  }).join('');

  const acts = allActions(ui.save).filter(a => a.sphere === ui.zoom);
  return `
    <div class="sphere-head" style="--c:${sp.color}">
      <span class="sh-icon">${sp.icon}</span>
      <div><h2>${nm(sp)}</h2><p class="muted">${s.started ? T(`Уровень ${s.level} · ${s.into}/${s.need} опыта`, `Level ${s.level} · ${s.into}/${s.need} XP`) : T('Ветвь ещё не проросла', 'This branch hasn’t sprouted yet')}</p></div>
    </div>
    <div class="meters">
      <div><span>${T(`Опыт до уровня ${s.level + 1}`, `XP to level ${s.level + 1}`)}</span><div class="bar"><i style="width:${Math.round(s.progress * 100)}%;background:${sp.color}"></i></div></div>
      <div><span>${T('Жизненная сила', 'Vitality')}: ${s.health}% — ${healthWord(s.health)}</span><div class="bar"><i style="width:${s.health}%;background:${s.health >= 60 ? 'var(--good)' : s.health >= 35 ? '#E0A526' : 'var(--bad)'}"></i></div></div>
    </div>

    <div class="panel-head spaced">
      <h2>${T('Подветви', 'Sub-branches')}</h2>
      ${subs.length ? `<div class="segmented small">
        <button aria-selected="${ui.subPeriod === 'week'}" data-action="sub-period" data-period="week">${T('Неделя', 'Week')}</button>
        <button aria-selected="${ui.subPeriod === 'month'}" data-action="sub-period" data-period="month">${T('Месяц', 'Month')}</button>
        <button aria-selected="${ui.subPeriod === 'all'}" data-action="sub-period" data-period="all">${T('Всё', 'All')}</button>
      </div>` : ''}
      <p class="muted">${subs.length
        ? T('Раздели ветвь на части — предметы, виды спорта, проекты — и отмечай время на каждую. Сразу видно, чему уделяешь больше, а что забросил.', 'Split a branch into parts — subjects, sports, projects — and log time for each. You’ll see right away what gets most of your time and what you’ve neglected.')
        : T('Ветвь можно разделить на подветви: например, «Разум» — на предметы в вузе. Отмечай время на каждую, и станет видно, чему ты уделяешь больше, а что забросил.', 'A branch can be split into sub-branches: for example, “Mind” into your university subjects. Log time for each and you’ll see what gets most attention and what you’ve neglected.')}</p>
    </div>
    ${insight}
    ${subRows ? `<div class="sub-list">${subRows}</div>` : ''}
    ${subs.length < SUB_RULES.maxPerSphere ? `<button class="btn ${subs.length ? 'btn-ghost' : 'btn-primary'} btn-wide" data-action="add-sub">${T('Добавить подветвь', 'Add a sub-branch')}</button>` : ''}

    <div class="panel-head spaced">
      <h2>${T('Дела ветви', 'Branch activities')}</h2>
      <div class="segmented small">
        <button aria-selected="${ui.logDay === 0}" data-action="log-day" data-day="0">${T('Сегодня', 'Today')}</button>
        <button aria-selected="${ui.logDay === 1}" data-action="log-day" data-day="1">${T('Вчера', 'Yesterday')}</button>
      </div>
    </div>
    <div class="act-list">
      ${acts.map(a => {
        const sb = a.sub ? findSub(ui.save, a.sub) : null;
        return `<button class="act" data-action="log-act" data-id="${a.id}" style="--c:${sp.color}">
        <span class="act-name">${esc(nm(a))}${sb ? `<small class="act-sub">${esc(sb.name)}</small>` : ''}</span>${flameChip(st, a.id)}<span class="act-xp">+${Math.round(a.xp * RULES.repeatFactors[Math.min(countOnDay(st, a.id, t), 2)])}</span></button>`;
      }).join('')}
    </div>
    <div class="sheet-actions">
      <button class="btn btn-ghost" data-action="custom-act" data-sphere="${sp.id}">${T('Своё дело', 'Own activity')}</button>
      <button class="btn btn-ghost" data-action="branch-notes" data-sphere="${sp.id}">${T('Заметки ветви', 'Branch notes')}</button>
      <button class="btn btn-ghost" data-action="goto-skills" data-sphere="${sp.id}">${T('Навыки ветви', 'Branch skills')}</button>
    </div>`;
}

// Подсказки названий подветвей: [по-русски, по-английски].
const SUB_SUGGESTIONS = {
  health: [['Бег', 'Running'], ['Зал', 'Gym'], ['Плавание', 'Swimming'], ['Йога', 'Yoga'], ['Велосипед', 'Cycling'], ['Футбол', 'Football']],
  mind: [['Математика', 'Maths'], ['Английский', 'Foreign language'], ['Физика', 'Physics'], ['Программирование', 'Programming'], ['История', 'History'], ['Чтение', 'Reading']],
  career: [['Учёба по профессии', 'Job training'], ['Свой проект', 'Side project'], ['Портфолио', 'Portfolio'], ['Подработка', 'Part-time job'], ['Стажировка', 'Internship']],
  finance: [['Бюджет', 'Budget'], ['Накопления', 'Savings'], ['Инвестиции', 'Investing'], ['Подработка', 'Side income']],
  social: [['Семья', 'Family'], ['Друзья', 'Friends'], ['Отношения', 'Partner'], ['Новые знакомства', 'Meeting people']],
  creative: [['Рисование', 'Drawing'], ['Музыка', 'Music'], ['Фото', 'Photography'], ['Писательство', 'Writing'], ['Видео', 'Video']],
  soul: [['Медитация', 'Meditation'], ['Дневник', 'Journaling'], ['Прогулки', 'Walks'], ['Чтение для души', 'Reading for fun']],
  home: [['Готовка', 'Cooking'], ['Уборка', 'Cleaning'], ['Ремонт', 'Repairs'], ['Растения', 'Plants']],
};

function openAddSub(sphereId) {
  const sp = SPHERE_BY_ID[sphereId];
  const taken = new Set(subsOf(ui.save, sphereId).map(x => x.name.toLowerCase()));
  const ideas = (SUB_SUGGESTIONS[sphereId] || []).map(([ru, en]) => T(ru, en)).filter(x => !taken.has(x.toLowerCase()));
  openSheet(`
    <h2>${T('Новая подветвь', 'New sub-branch')}: ${sp.icon} ${nm(sp)}</h2>
    <form id="sheet-form" novalidate>
      <label class="field"><span>${T('Название', 'Name')}</span><input name="name" maxlength="30" required placeholder="${T('Например', 'For example')}: ${esc(ideas[0] || T('Матанализ', 'Calculus'))}"></label>
      ${ideas.length ? `<div class="chips wrap">${ideas.map(x => `<button type="button" class="chip" data-action="fill-sub" data-name="${esc(x)}">${esc(x)}</button>`).join('')}</div>` : ''}
      ${linkSelect(sphereId, null, true)}
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Добавить', 'Add')}</button>
      </div>
    </form>`, (fd) => {
    const name = String(fd.get('name') || '').trim().slice(0, 30);
    const err = $('#sheet .form-error');
    if (!name) { err.textContent = T('Напиши название', 'Enter a name'); return false; }
    if (taken.has(name.toLowerCase())) { err.textContent = T('Такая подветвь уже есть', 'That sub-branch already exists'); return false; }
    const order = Math.max(-1, ...ui.save.custom.subs.filter(x => x.sphere === sphereId).map(x => x.order ?? 0)) + 1;
    const id = 'sb_' + uid();
    const sub = { id, sphere: sphereId, name, order, createdAt: Date.now() };
    const link = String(fd.get('act') || 'auto');
    if (link !== 'auto') sub.act = link === 'none' ? null : link; // иначе — угадываем по названию
    ui.save.custom.subs.push(sub);
    commit();
    toast(T(`Подветвь «${name}» проросла`, `Sub-branch “${name}” has sprouted`), 'good');
    haptic('success');
    setTimeout(() => openLogTime(id, true), 150);
  });
}

function openLogTime(subId, fresh = false) {
  const sb = findSub(ui.save, subId);
  if (!sb) return;
  const sp = SPHERE_BY_ID[sb.sphere];
  const presets = [15, 30, 45, 60, 90, 120, 180];
  openSheet(`
    <h2>${sp.icon} ${esc(sb.name)}</h2>
    <p>${fresh ? T('Сколько времени ты уже уделил этому? Можно пропустить и отметить потом.', 'How much time have you already spent on this? You can skip and log it later.') : T('Сколько времени ты на это потратил?', 'How much time did you spend on it?')}</p>
    <form id="sheet-form" novalidate>
      <div class="segmented small">
        <button type="button" aria-selected="${ui.logDay === 0}" data-action="time-day" data-day="0">${T('Сегодня', 'Today')}</button>
        <button type="button" aria-selected="${ui.logDay === 1}" data-action="time-day" data-day="1">${T('Вчера', 'Yesterday')}</button>
      </div>
      <div class="time-grid">
        ${presets.map(m => `<button type="button" class="time-chip" data-action="pick-time" data-m="${m}">${formatMinutes(m)}</button>`).join('')}
      </div>
      <label class="field"><span>${T('Или своё число минут', 'Or enter minutes')}</span><input name="m" type="number" inputmode="numeric" min="1" max="900" placeholder="${T('Например, 50', 'e.g. 50')}"></label>
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${fresh ? T('Пропустить', 'Skip') : T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Отметить', 'Log')}</button>
      </div>
    </form>`, (fd) => {
    const m = Math.round(Number(fd.get('m')));
    if (!m || m < 1 || m > 900) { $('#sheet .form-error').textContent = T('Выбери время или впиши число минут от 1 до 900', 'Pick a time or enter 1 to 900 minutes'); return false; }
    addEvent('time', subId, eventTime(), { m });
  });
}

function subNotes(subId) {
  const list = ui.save.events
    .filter(e => hasNote(e) && ((e.k === 'time' && e.ref === subId) || (e.k === 'act' && findAction(ui.save, e.ref)?.sub === subId)))
    .sort((a, b) => b.t - a.t).slice(0, 3);
  if (!list.length) return '';
  return `<div class="sub-notes"><h3>${T('Последние заметки', 'Recent notes')}</h3>${list.map(e => `
    <button class="sub-note" data-action="note" data-id="${e.id}">
      <small>${fmtDay(e.t)}${e.mood ? ' · ' + MOODS[e.mood - 1] : ''}</small>
      <span>${esc((e.note || '').slice(0, 160))}${(e.note || '').length > 160 ? '…' : ''}</span>
    </button>`).join('')}</div>`;
}

// Подпись «↳ засчитывается как …» под названием подветви.
function linkLine(subId) {
  const actId = linkedAction(ui.save, findSub(ui.save, subId));
  if (!actId) return '';
  return `<span class="sub-link">↳ ${T('засчитывается как', 'counts as')} «${esc(nm(findAction(ui.save, actId)))}»</span>`;
}

// Выбор дела, которое засчитывается при отметке времени на подветвь.
function linkSelect(sphereId, sb, fresh) {
  const acts = allActions(ui.save).filter(a => a.sphere === sphereId && !a.sub);
  const explicit = sb && Object.prototype.hasOwnProperty.call(sb, 'act');
  const current = explicit ? (sb.act || 'none') : 'auto';
  const guess = sb ? guessAction(sb.name, sphereId) : null;
  const autoLabel = fresh
    ? T('Определить по названию', 'Pick by name')
    : guess ? T(`Автоматически: «${nm(findAction(ui.save, guess))}»`, `Automatic: “${nm(findAction(ui.save, guess))}”`) : T('Автоматически: не найдено', 'Automatic: none found');
  return `<label class="field"><span>${T('Засчитывать как дело', 'Count as activity')}</span>
    <select name="act">
      <option value="auto"${current === 'auto' ? ' selected' : ''}>${autoLabel}</option>
      ${acts.map(a => `<option value="${a.id}"${current === a.id ? ' selected' : ''}>${esc(nm(a))}</option>`).join('')}
      <option value="none"${current === 'none' ? ' selected' : ''}>${T('Не засчитывать', 'Don’t count')}</option>
    </select>
    <small class="field-hint">${T('Отметил время на подветвь — это дело тоже отметится за день и продлит свой огонёк.', 'Log time on the sub-branch and this activity is marked done for the day too, keeping its streak going.')}</small>
  </label>`;
}

function openSubMenu(subId) {
  const sb = findSub(ui.save, subId);
  if (!sb) return;
  const sp = SPHERE_BY_ID[sb.sphere];
  const stat = ui.state.subStats[subId];
  openSheet(`
    <h2>${sp.icon} ${esc(sb.name)}</h2>
    <p>${stat.minutes ? T(`Всего ${formatMinutes(stat.minutes)}, ${stat.xp} опыта. `, `${formatMinutes(stat.minutes)} in total, ${stat.xp} XP. `) : stat.xp ? T(`${stat.xp} опыта. `, `${stat.xp} XP. `) : T('Пока ни одной отметки. ', 'No entries yet. ')}${T(`За неделю — ${formatMinutes(stat.minutes7)}, за месяц — ${formatMinutes(stat.minutes30)}.`, `This week: ${formatMinutes(stat.minutes7)}, this month: ${formatMinutes(stat.minutes30)}.`)}</p>
    ${subNotes(sb.id)}
    <form id="sheet-form" novalidate>
      <label class="field"><span>${T('Название', 'Name')}</span><input name="name" maxlength="30" value="${esc(sb.name)}"></label>
      ${linkSelect(sb.sphere, sb, false)}
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions stack">
        <button type="button" class="btn btn-primary" data-action="log-time" data-id="${sb.id}">${T('Отметить время', 'Log time')}</button>
        <button class="btn btn-ghost" type="submit">${T('Сохранить', 'Save')}</button>
        <button type="button" class="btn btn-ghost" data-action="delete-sub" data-id="${sb.id}">${T('Удалить подветвь', 'Delete sub-branch')}</button>
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Закрыть', 'Close')}</button>
      </div>
    </form>`, (fd) => {
    const name = String(fd.get('name') || '').trim().slice(0, 30);
    if (!name) { $('#sheet .form-error').textContent = T('Название не может быть пустым', 'The name can’t be empty'); return false; }
    if (subsOf(ui.save, sb.sphere).some(x => x.id !== sb.id && x.name.toLowerCase() === name.toLowerCase())) {
      $('#sheet .form-error').textContent = T('Такая подветвь уже есть', 'That sub-branch already exists'); return false;
    }
    sb.name = name;
    const link = String(fd.get('act') || 'auto');
    if (link === 'auto') delete sb.act; else sb.act = link === 'none' ? null : link;
    commit();
    toast(T('Сохранено', 'Saved'), 'info');
  });
}

function openSettings() {
  const level = (ui.state || compute(ui.save)).player.level;
  const themes = THEMES.map(th => {
    const leaves = th.tree.leaves || ['#5CF2C4', '#FF6B8B', '#5B8DEF'];
    const locked = th.minLevel && level < th.minLevel;
    const act = locked ? `data-action="locked-theme" data-lvl="${th.minLevel}"` : `data-action="theme" data-id="${th.id}"`;
    return `
      <button class="theme-card${ui.save.theme === th.id ? ' is-on' : ''}${locked ? ' is-locked' : ''}" ${act}
        style="--s1:${th.tree.sky[0]};--s2:${th.tree.sky[1]};--g:${th.tree.ground};--t:${th.tree.trunk};--l1:${leaves[0]};--l2:${leaves[1]};--l3:${leaves[2]}">
        <span class="theme-preview ${th.tree.pixel ? 'is-pixel' : ''}"><i class="tp-trunk"></i><i class="tp-l1"></i><i class="tp-l2"></i><i class="tp-l3"></i></span>
        <span>${nm(th)}${locked ? ` <span class="lock">🔒 ${T('ур.', 'lv')} ${th.minLevel}</span>` : ''}</span>
      </button>`;
  }).join('');
  openSheet(`
    <h2>${T('Настройки', 'Settings')}</h2>
    <h3>${T('Язык', 'Language')}</h3>
    ${langSwitch('lang-settings')}
    <h3>${T('Стиль игры', 'Game style')}</h3>
    <div class="theme-grid">${themes}</div>
    <h3>${T('Профиль', 'Profile')}</h3>
    <label class="field"><span>${T('Имя', 'Name')}</span><input id="set-name" maxlength="40" value="${esc(ui.save.name || ui.user.name)}"></label>
    ${accountBlock()}
    ${remindRow()}
    <div class="sheet-actions stack">
      <button class="btn btn-ghost" data-action="save-name">${T('Сохранить имя', 'Save name')}</button>
      <button class="btn btn-ghost" data-action="tour-again">${T('Пройти обучение заново', 'Replay the tutorial')}</button>
      <button class="btn btn-ghost" data-action="reset">${T('Начать заново', 'Start over')}</button>
      <button class="btn btn-ghost" data-action="logout">${T('Выйти из аккаунта', 'Log out')}</button>
    </div>
    <h3>${T('Помощь', 'Help')}</h3>
    <div class="sheet-actions stack">
      ${installButton()}
      <button class="btn btn-ghost" data-action="feedback">💬 ${T('Написать разработчику', 'Message the developer')}</button>
      <a class="btn btn-ghost" href="/privacy.html${T('', '?lang=en')}" target="_blank" rel="noopener">${T('Политика конфиденциальности', 'Privacy policy')}</a>
      <button class="btn btn-ghost btn-danger-text" data-action="delete-account">${T('Удалить аккаунт', 'Delete account')}</button>
      <button class="btn btn-primary" data-action="close-sheet">${T('Готово', 'Done')}</button>
    </div>`);
}

// --- Установка на главный экран (как приложение) ---
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; });
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
function installButton() {
  if (TG.wa || isStandalone() || (!installPrompt && !isIos())) return '';
  return `<button class="btn btn-ghost" data-action="install-app">📲 ${T('Установить как приложение', 'Install as an app')}</button>`;
}
async function installApp() {
  if (installPrompt) {
    installPrompt.prompt();
    try { await installPrompt.userChoice; } catch { /* закрыли окно */ }
    installPrompt = null;
    return closeSheet();
  }
  openSheet(`
    <h2>📲 ${T('Установить на iPhone', 'Install on iPhone')}</h2>
    <p>${T('Открой эту страницу в Safari, нажми «Поделиться» (квадрат со стрелкой) и выбери «На экран „Домой“». Игра появится среди приложений и будет открываться на весь экран.', 'Open this page in Safari, tap Share (the square with an arrow) and choose “Add to Home Screen”. The game will appear among your apps and open full screen.')}</p>
    <div class="sheet-actions"><button class="btn btn-primary" data-action="close-sheet">${T('Понятно', 'Got it')}</button></div>`);
}

// --- Отзыв разработчику ---
function openFeedback() {
  openSheet(`
    <h2>${T('Написать разработчику', 'Message the developer')}</h2>
    <p>${T('Нашёл ошибку, чего-то не хватает или есть идея? Напиши — сообщение придёт разработчику.', 'Found a bug, missing something, or have an idea? Write it here — it goes straight to the developer.')}
      ${ui.user.telegram ? T('Ответ придёт в Telegram от бота игры.', 'The reply will come to you in Telegram from the game bot.') : T('Чтобы получить ответ, привяжи Telegram в настройках.', 'To get a reply, link Telegram in settings.')}</p>
    <form id="sheet-form" novalidate>
      <label class="field"><span>${T('Сообщение', 'Message')}</span>
        <textarea name="text" rows="5" maxlength="2000" required placeholder="${T('Например: хочу, чтобы…', 'For example: I wish that…')}"></textarea></label>
      <p class="field-hint">${T('Не пиши сюда пароли и личные данные.', 'Don’t include passwords or personal details.')}</p>
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Отправить', 'Send')}</button>
      </div>
    </form>`, async (fd) => {
    const text = String(fd.get('text') || '').trim();
    const err = $('#sheet .form-error');
    if (text.length < 3) { err.textContent = T('Напиши хотя бы пару слов', 'Write at least a few words'); return false; }
    const btn = $('#sheet button[type=submit]');
    btn.disabled = true;
    try {
      await api.feedback(text, TG.wa ? 'telegram' : 'web');
      closeSheet();
      toast(T('Спасибо! Сообщение отправлено', 'Thank you! Your message was sent'), 'good');
    } catch (e) { err.textContent = e.message; btn.disabled = false; }
    return false;
  });
}

// --- Удаление аккаунта ---
function openDeleteAccount() {
  const needPass = Boolean(ui.user.email);
  openSheet(`
    <h2>${T('Удалить аккаунт?', 'Delete your account?')}</h2>
    <p>${T('Аккаунт, всё дерево, история, заметки и отзывы будут удалены с сервера навсегда. Это нельзя отменить.', 'Your account, the whole tree, history, notes and feedback will be permanently deleted from the server. This can’t be undone.')}</p>
    <form id="sheet-form" novalidate>
      ${needPass ? `<label class="field"><span>${T('Пароль для подтверждения', 'Password to confirm')}</span><input name="password" type="password" autocomplete="current-password" required></label>` : ''}
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-danger" type="submit">${T('Удалить навсегда', 'Delete forever')}</button>
      </div>
    </form>`, async (fd) => {
    const err = $('#sheet .form-error');
    try {
      await api.deleteAccount(String(fd.get('password') || ''));
      auth.token = null;
      ui.user = null; ui.save = null; ui.selected = null;
      closeSheet();
      applyTheme(THEME_BY_ID.spring);
      showAuth();
      toast(T('Аккаунт удалён', 'Account deleted'), 'info');
    } catch (e) { err.textContent = e.message; }
    return false;
  });
}

// --- Связь аккаунтов сайта и Telegram ---
function accountBlock() {
  const u = ui.user;
  const mail = u.email
    ? `<span class="tr-done">✓</span>`
    : `<button class="btn btn-small btn-primary" data-action="attach-email">${T('Добавить', 'Add')}</button>`;
  const tgBtn = u.telegram
    ? (u.email ? `<button class="btn btn-small btn-ghost" data-action="unlink-tg">${T('Отвязать', 'Unlink')}</button>` : `<span class="tr-done">✓</span>`)
    : `<button class="btn btn-small btn-primary" data-action="link-tg">${T('Привязать', 'Link')}</button>`;
  return `
    <h3>${T('Аккаунт', 'Account')}</h3>
    <div class="link-list">
      <div class="link-row">
        <span class="link-ic">✉️</span>
        <span class="link-body"><strong>${T('Вход по почте', 'Email login')}</strong><small>${u.email ? esc(u.email) : T('Не добавлен: без него не войти на сайте', 'Not added: you need it to log in on the website')}</small></span>
        ${mail}
      </div>
      <div class="link-row">
        <span class="link-ic">✈️</span>
        <span class="link-body"><strong>Telegram</strong><small>${u.telegram ? T('Привязан: на сайте и в Telegram одно дерево', 'Linked: one tree on the website and in Telegram') : T('Не привязан', 'Not linked')}</small></span>
        ${tgBtn}
      </div>
    </div>
    ${noRecovery() ? recoveryWarning() : ''}
    ${TG.wa && !u.email ? `<button class="btn btn-ghost btn-wide" data-action="merge-login">${T('Уже играю на сайте — объединить', 'I already play on the website — merge')}</button>` : ''}
    <p class="small muted">${T('Связанные вход по почте и Telegram — это один аккаунт: отметил дело на телефоне — увидишь его на компьютере. При объединении прогресс складывается, ничего не теряется.', 'Linked email login and Telegram are one account: log on your phone, see it on your computer. Merging adds the progress together — nothing is lost.')}</p>`;
}

// Управление ежедневными напоминаниями бота (только если привязан Telegram).
function remindRow() {
  const u = ui.user;
  if (!u.telegram) {
    return `<h3>${T('Напоминания', 'Reminders')}</h3>
      <p class="small muted">${T('Привяжи Telegram выше — и бот будет раз в день напоминать зайти в игру.', 'Link Telegram above and the bot will remind you once a day to drop into the game.')}</p>`;
  }
  const off = (u.remindOff || 0) > Date.now();
  const until = off ? new Date(u.remindOff).toLocaleDateString(T('ru-RU', 'en-US')) : '';
  return `<h3>${T('Напоминания', 'Reminders')}</h3>
    <p class="small muted">${off
      ? T(`Напоминания выключены до ${until}.`, `Reminders are off until ${until}.`)
      : T('Бот раз в день напоминает зайти в игру, если ты ещё не заходил в этот день.', 'The bot reminds you once a day to drop in, unless you’ve already been in that day.')}</p>
    <button class="btn btn-ghost btn-wide" data-action="${off ? 'remind-on' : 'remind-off'}">${off
      ? T('Включить напоминания', 'Turn reminders on')
      : T('🔕 Не напоминать 2 недели', '🔕 Mute for 2 weeks')}</button>`;
}

async function setReminders(off) {
  try {
    const res = await api.reminders(off);
    ui.user.remindOff = res.remindOff;
    openSettings();
    toast(off ? T('Напоминания выключены на 2 недели', 'Reminders muted for 2 weeks') : T('Напоминания включены', 'Reminders turned on'), 'good');
  } catch (e) { toast(e.message, 'bad'); }
}

function credentialsForm(title, text, submitLabel, extra = '') {
  return `
    <h2>${title}</h2>
    <p>${text}</p>
    <form id="sheet-form" novalidate>
      <label class="field"><span>${T('Почта', 'Email')}</span><input name="email" type="email" autocomplete="email" required placeholder="${T('you@mail.ru', 'you@example.com')}"></label>
      <label class="field"><span>${T('Пароль', 'Password')}</span><input name="password" type="password" autocomplete="current-password" required minlength="6" placeholder="${T('Не короче 6 символов', 'At least 6 characters')}"></label>
      <p class="form-error" role="alert"></p>
      ${extra}
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${submitLabel}</button>
      </div>
    </form>`;
}

// Войти в аккаунт с сайта прямо в Telegram — прогресс объединится.
async function mergeLogin(email, password) {
  const res = await api.login(email, password);
  auth.token = res.token;
  if (TG.wa?.initData) {
    const linked = await api.telegram(TG.wa.initData);
    auth.token = linked.token;
    if (linked.notice) toast(linked.notice, 'info');
  }
  closeSheet();
  await loadGame();
  toast(T('Аккаунты объединены: теперь здесь и на сайте одно дерево', 'Accounts merged: now it’s one tree here and on the website'), 'good');
}

function openMergeLogin() {
  openSheet(credentialsForm(T('Объединить с аккаунтом сайта', 'Merge with your website account'),
    T('Введи почту и пароль, с которыми играешь на сайте. Прогресс из Telegram сложится с прогрессом на сайте.', 'Enter the email and password you use on the website. Your Telegram progress will be added to it.'),
    T('Объединить', 'Merge')), async (fd) => {
    const err = $('#sheet .form-error');
    try {
      await mergeLogin(String(fd.get('email') || '').trim(), String(fd.get('password') || ''));
    } catch (e) { err.textContent = e.message; }
    return false;
  });
}

function openAttachEmail() {
  openSheet(credentialsForm(T('Вход по почте', 'Email login'),
    T('Добавь почту и пароль, чтобы заходить в этот же аккаунт с сайта на компьютере.', 'Add an email and password to open this same account on the website.'),
    T('Добавить', 'Add')), async (fd) => {
    const email = String(fd.get('email') || '').trim();
    const password = String(fd.get('password') || '');
    const err = $('#sheet .form-error');
    try {
      const res = await api.attachEmail(email, password);
      ui.user = res.user;
      closeSheet();
      toast(T('Готово: теперь можно входить на сайте по почте', 'Done: you can now log in on the website with your email'), 'good');
    } catch (e) {
      err.textContent = e.message;
      if (e.code === 'email_taken' && TG.wa) {
        err.insertAdjacentHTML('afterend', `<button type="button" class="btn btn-primary btn-wide" data-action="merge-now">${T('Объединить с этим аккаунтом', 'Merge with this account')}</button>`);
        $('#sheet')._merge = { email, password };
      }
    }
    return false;
  });
}

async function startLinkTelegram() {
  let res;
  try { res = await api.linkCode(); } catch (e) { toast(e.message, 'bad'); return; }
  openSheet(`
    <h2>${T('Привязать Telegram', 'Link Telegram')}</h2>
    <p>${T(`Открой бота @${esc(res.bot)} и нажми «Start». Бот привяжет твой Telegram к этому аккаунту. Ссылка действует 30 минут.`, `Open the bot @${esc(res.bot)} and press “Start”. The bot will link your Telegram to this account. The link works for 30 minutes.`)}</p>
    <p>${T('Если ты уже играл в Telegram, прогресс оттуда сложится с этим.', 'If you’ve already played in Telegram, that progress will be added to this one.')}</p>
    <div class="sheet-actions stack">
      <a class="btn btn-primary" href="${esc(res.url)}" target="_blank" rel="noopener">${T('Открыть бота', 'Open the bot')}</a>
      <button class="btn btn-ghost" data-action="check-link">${T('Я нажал Start', 'I pressed Start')}</button>
    </div>`);
}

async function refreshUser() {
  const res = await api.load();
  ui.user = res.user;
  if (res.data) {
    ui.save = normalizeSave(mergeSaves(res.data, ui.save), ui.user.name);
    writeLocal();
  }
  return res.user;
}

function openAddTracker() {
  const groups = SPHERES.map(sp => {
    const acts = allActions(ui.save).filter(a => a.sphere === sp.id && !ui.save.tracked.includes(a.id));
    if (!acts.length) return '';
    return `<h3>${sp.icon} ${nm(sp)}</h3><div class="act-list compact">${acts.map(a =>
      `<button class="act" data-action="track" data-id="${a.id}" style="--c:${sp.color}"><span class="act-name">${esc(nm(a))}</span>${flameChip(ui.state, a.id)}</button>`).join('')}</div>`;
  }).join('');
  openSheet(`
    <h2>${T('За каким делом следить?', 'Which activity to track?')}</h2>
    <p>${T('Огонёк будет всегда на виду, даже когда погаснет. Своё дело можно сначала добавить во вкладке «Отметить».', 'Its streak will always be visible, even when it goes out. You can add your own activity first in the “Log” tab.')}</p>
    ${groups}
    <div class="sheet-actions"><button class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button></div>`);
}

function openCustomAct(presetSphere) {
  const pre = presetSphere || (ui.filter !== 'all' ? ui.filter : null);
  const subGroups = SPHERES.map(sp => {
    const list = subsOf(ui.save, sp.id);
    return list.length ? `<optgroup label="${sp.icon} ${nm(sp)}">${list.map(sb => `<option value="${sb.id}">${esc(sb.name)}</option>`).join('')}</optgroup>` : '';
  }).join('');
  openSheet(`
    <h2>${T('Своё полезное дело', 'Your own activity')}</h2>
    <form id="sheet-form">
      <label class="field"><span>${T('Что ты делаешь', 'What do you do')}</span><input name="name" required maxlength="60" placeholder="${T('Например: решал задачи по матану', 'e.g. solved calculus problems')}"></label>
      <label class="field"><span>${T('Какую ветвь растит', 'Which branch it grows')}</span>
        <select name="sphere">${SPHERES.map(s => `<option value="${s.id}"${pre === s.id ? ' selected' : ''}>${s.icon} ${nm(s)}</option>`).join('')}</select>
      </label>
      ${subGroups ? `<label class="field"><span>${T('Подветвь (необязательно)', 'Sub-branch (optional)')}</span>
        <select name="sub"><option value="">${T('Без подветви', 'No sub-branch')}</option>${subGroups}</select>
      </label>` : ''}
      <label class="field"><span>${T('Насколько это трудно', 'How hard is it')}</span>
        <select name="xp">
          <option value="6">${T('Легко, пара минут — 6 опыта', 'Easy, a few minutes — 6 XP')}</option>
          <option value="12" selected>${T('Обычно, полчаса — 12 опыта', 'Normal, half an hour — 12 XP')}</option>
          <option value="20">${T('Серьёзно, час и больше — 20 опыта', 'Serious, an hour or more — 20 XP')}</option>
          <option value="30">${T('Подвиг — 30 опыта', 'Heroic — 30 XP')}</option>
        </select>
      </label>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Добавить', 'Add')}</button>
      </div>
    </form>`, (fd) => {
    const name = String(fd.get('name') || '').trim();
    if (!name) return false;
    const sub = fd.get('sub') ? findSub(ui.save, fd.get('sub')) : null;
    ui.save.custom.acts.push({
      id: 'ca_' + uid(), name, sphere: sub ? sub.sphere : fd.get('sphere'), xp: Number(fd.get('xp')) || 12,
      ...(sub ? { sub: sub.id } : {}),
    });
    toast(T('Дело добавлено в список', 'Activity added to the list'), 'info');
    commit();
  });
}

function openCustomBad() {
  openSheet(`
    <h2>${T('Своя вредная привычка', 'Your own bad habit')}</h2>
    <form id="sheet-form">
      <label class="field"><span>${T('Что мешает', 'What holds you back')}</span><input name="name" required maxlength="60" placeholder="${T('Например: ночные сериалы', 'e.g. late-night TV shows')}"></label>
      <fieldset class="field"><legend>${T('Какие ветви страдают', 'Which branches suffer')}</legend>
        <div class="check-grid">${SPHERES.map(s => `<label class="check"><input type="checkbox" name="sp" value="${s.id}"> ${s.icon} ${nm(s)}</label>`).join('')}</div>
      </fieldset>
      <label class="field"><span>${T('Насколько вредит', 'How harmful')}</span>
        <select name="dmg">
          <option value="5">${T('Немного — −5 силы', 'A little — −5 vitality')}</option>
          <option value="10" selected>${T('Заметно — −10 силы', 'Noticeably — −10 vitality')}</option>
          <option value="15">${T('Сильно — −15 силы', 'A lot — −15 vitality')}</option>
        </select>
      </label>
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions">
        <button type="button" class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
        <button class="btn btn-primary" type="submit">${T('Добавить', 'Add')}</button>
      </div>
    </form>`, (fd) => {
    const name = String(fd.get('name') || '').trim();
    const spheres = fd.getAll('sp');
    if (!name || !spheres.length) {
      $('#sheet .form-error').textContent = T('Напиши название и выбери хотя бы одну ветвь', 'Enter a name and pick at least one branch');
      return false;
    }
    const dmg = Number(fd.get('dmg')) || 10;
    ui.save.custom.bads.push({ id: 'cb_' + uid(), name, damage: Object.fromEntries(spheres.map(s => [s, dmg])) });
    toast(T('Привычка добавлена', 'Habit added'), 'info');
    commit();
  });
}

// ---------------------------------------------------------------------------
// Уведомления
// ---------------------------------------------------------------------------

function toast(text, kind = 'info') {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = text;
  box.appendChild(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 300); }, kind === 'level' ? 4200 : 2800);
}

// ---------------------------------------------------------------------------
// Обработка нажатий
// ---------------------------------------------------------------------------

// Когда игрок возвращается в приложение (например, отметил что-то на другом
// устройстве), подтягиваем свежую версию с сервера.
let lastPull = 0;
async function pullFromServer() {
  if (!ui.save || !auth.token || Date.now() - lastPull < 5000) return;
  lastPull = Date.now();
  try {
    const res = await api.load();
    if (res.user) ui.user = res.user;
    if (!res.data || !ui.save) return;
    const merged = normalizeSave(mergeSaves(res.data, ui.save), ui.user.name);
    if (!sameSave(merged, ui.save)) {
      ui.save = merged;
      writeLocal();
      if ($('#sheet').hidden && !tourActive()) render();
    }
    if (!sameSave(merged, normalizeSave(res.data, ui.user.name))) queueSync();
  } catch { /* нет связи — попробуем позже */ }
}

function bindEvents() {
  document.addEventListener('input', (e) => {
    if (e.target.id === 'diary-search') {
      ui.diaryQuery = e.target.value;
      const list = $('#diary-list');
      if (list) list.innerHTML = diaryList();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    // Вкладка была открыта с вчерашнего дня — обновляем «сегодня» и огоньки.
    if (ui.save && ui.renderedDay && ui.renderedDay !== dayKey(Date.now()) && $('#sheet').hidden && !tourActive()) render();
    pullFromServer();
    checkFriendInbox();
  });
  window.addEventListener('focus', pullFromServer);
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#sheet').hidden) closeSheet();
      else if (ui.zoom) zoomOut();
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('#tree .branch')) {
      e.preventDefault();
      zoomTo(e.target.closest('.branch').dataset.sphere);
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('#tree [data-sub]')) {
      e.preventDefault();
      openSubMenu(e.target.closest('[data-sub]').dataset.sub);
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('#tree .add-sub')) {
      e.preventDefault();
      openAddSub(ui.zoom);
    }
  });
  document.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.id === 'auth-form') return submitAuth(e.target);
    if (e.target.id === 'forgot-form') return submitForgot(e.target);
    if (e.target.id === 'friend-form') {
      const code = String(new FormData(e.target).get('code') || '').trim();
      if (!code) return toast(T('Введи код друга', 'Enter a friend code'), 'info');
      return friendAction({ action: 'add', code });
    }
    if (e.target.id === 'reset-form') return submitReset(e.target);
    if (e.target.id === 'sheet-form') {
      const fn = $('#sheet')._onSubmit;
      if (!fn) return;
      const result = fn(new FormData(e.target));
      // Асинхронные формы сами закрывают окно, когда всё получилось.
      if (!(result instanceof Promise) && result !== false) closeSheet();
    }
  });
}

function onClick(e) {
  const branch = e.target.closest('#tree .branch');
  if (branch) return zoomTo(branch.dataset.sphere);
  const subEl = e.target.closest('#tree [data-sub]');
  if (subEl) return openSubMenu(subEl.dataset.sub);

  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  const id = el.dataset.id;

  switch (a) {
    case 'retry': return loadGame();
    case 'auth-mode': ui.authMode = el.dataset.mode; return renderAuth();
    case 'set-lang': {
      if (el.dataset.lang === getLang()) return;
      setLang(el.dataset.lang);
      applyStaticTexts();
      if (!ui.save) return renderAuth();
      ui.save.lang = getLang();
      const inSettings = !$('#sheet').hidden;
      commit();
      if (inSettings) openSettings();
      return;
    }
    case 'tab':
      ui.tab = el.dataset.tab;
      render();
      return window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
    case 'open-sphere': return zoomTo(el.dataset.sphere);
    case 'zoom-out': return zoomOut();
    case 'tour-again':
      closeSheet();
      return startTour(planTour(ui.save.seenTips, { full: true }));
    case 'hist-mode': ui.histMode = el.dataset.mode; ui.histLimit = 40; return render();
    case 'hist-more': ui.histLimit += 80; return render();
    case 'hm-day': return toast(el.dataset.label, 'info');
    case 'diary-sphere': ui.diarySphere = el.dataset.sphere; return render();
    case 'diary-export': return exportDiary();
    case 'note': return openNote(id);
    case 'note-delete': {
      const e2 = ui.save.events.find(x => x.id === id);
      if (e2) { delete e2.note; delete e2.mood; e2.ne = Date.now(); commit(); toast(T('Заметка удалена', 'Note deleted'), 'info'); }
      return closeSheet();
    }
    case 'branch-notes':
      ui.tab = 'history'; ui.histMode = 'diary'; ui.diarySphere = el.dataset.sphere; ui.zoom = null;
      render();
      return window.scrollTo({ top: 0, behavior: 'auto' });
    case 'sub-period': ui.subPeriod = el.dataset.period; return render();
    case 'add-sub': return openAddSub(ui.zoom);
    case 'fill-sub': {
      const input = $('#sheet input[name=name]');
      if (input) { input.value = el.dataset.name; input.focus(); }
      return;
    }
    case 'sub-menu': return openSubMenu(id);
    case 'log-time': return openLogTime(id);
    case 'pick-time': {
      const input = $('#sheet input[name=m]');
      if (input) input.value = el.dataset.m;
      for (const b of document.querySelectorAll('#sheet .time-chip')) b.classList.toggle('is-on', b === el);
      return;
    }
    case 'time-day': {
      ui.logDay = Number(el.dataset.day);
      for (const b of document.querySelectorAll('#sheet [data-action=time-day]')) b.setAttribute('aria-selected', String(b === el));
      return;
    }
    case 'delete-sub': {
      const sb = findSub(ui.save, id);
      return confirmSheet(T('Удалить подветвь?', 'Delete sub-branch?'), T(`«${esc(sb.name)}» исчезнет с дерева. Опыт останется в ветви «${nm(SPHERE_BY_ID[sb.sphere])}», отметки — в истории.`, `“${esc(sb.name)}” will disappear from the tree. Its XP stays in the ${nm(SPHERE_BY_ID[sb.sphere])} branch, entries stay in history.`),
        T('Удалить', 'Delete'), () => { sb.archived = true; commit(); toast(T('Подветвь удалена', 'Sub-branch deleted'), 'info'); }, true);
    }
    case 'filter': ui.filter = el.dataset.sphere; return render();
    case 'log-sphere': ui.filter = el.dataset.sphere; ui.tab = 'log'; ui.zoom = null; render(); return window.scrollTo({ top: 0 });
    case 'skill-sphere': ui.skillSphere = el.dataset.sphere; return render();
    case 'mat-sphere': ui.matSphere = el.dataset.sphere; return render();
    case 'log-day': ui.logDay = Number(el.dataset.day); return render();
    case 'log-act':
      addEvent('act', id, el.dataset.today ? Date.now() : eventTime());
      return;
    case 'log-bad': {
      const b = findBad(ui.save, id);
      return confirmSheet(T('Отметить срыв?', 'Log a slip?'), T(`«${esc(nm(b))}». Листья на затронутых ветвях пожелтеют. Это нормально — главное видеть, что происходит, и не сдаваться.`, `“${esc(nm(b))}”. Leaves on the affected branches will turn yellow. That’s okay — what matters is seeing what’s going on and not giving up.`),
        T('Отметить честно', 'Log it honestly'), () => addEvent('bad', id));
    }
    case 'custom-act': return openCustomAct(el.dataset.sphere);
    case 'add-tracker': return openAddTracker();
    case 'attach-email': return openAttachEmail();
    case 'merge-login': return openMergeLogin();
    case 'merge-now': {
      const m = $('#sheet')._merge;
      if (m) mergeLogin(m.email, m.password).catch(err => toast(err.message, 'bad'));
      return;
    }
    case 'link-tg': return startLinkTelegram();
    case 'feedback': return openFeedback();
    case 'delete-account': return openDeleteAccount();
    case 'forgot-pass': return renderForgot();
    case 'back-to-login': return showAuth();
    case 'open-path': return openPath();
    case 'friends-reload': ui.friendsError = null; loadFriends(true); return render();
    case 'open-friend': return openFriend(el.dataset.id);
    case 'cheer': return cheerFriend(el.dataset.id);
    case 'friend-accept': return friendAction({ action: 'accept', id: Number(el.dataset.id) }, T('Теперь вы друзья 🤝', 'You’re friends now 🤝'));
    case 'friend-decline': return friendAction({ action: 'decline', id: Number(el.dataset.id) });
    case 'friend-share': return shareInvite();
    case 'friend-copy': return copyText(fmtCode(ui.friends?.code), T('Код скопирован', 'Code copied'));
    case 'friend-add-code': closeSheet(); return friendAction({ action: 'add', code: el.dataset.code });
    case 'friend-remove-ask': {
      const f = ui.friends?.friends.find(x => x.id === Number(el.dataset.id));
      return openSheet(`
        <h2>${T('Удалить из друзей?', 'Remove friend?')}</h2>
        <p>${T(`Вы с «${esc(f?.name || '')}» перестанете видеть прогресс друг друга. Добавиться снова можно по коду.`, `You and “${esc(f?.name || '')}” will stop seeing each other’s progress. You can add each other again with a code.`)}</p>
        <div class="sheet-actions">
          <button class="btn btn-ghost" data-action="close-sheet">${T('Отмена', 'Cancel')}</button>
          <button class="btn btn-primary" data-action="friend-remove" data-id="${el.dataset.id}">${T('Удалить', 'Remove')}</button>
        </div>`);
    }
    case 'friend-remove': {
      const fr = (ui.friends?.friends || []).find(x => x.id === Number(el.dataset.id));
      closeSheet();
      if (!fr) return toast(T('Не получилось — обнови список и попробуй ещё раз', 'Didn’t work — refresh and try again'), 'bad');
      return friendAction({ action: 'remove', id: fr.since }, T(`«${fr.name}» больше не в друзьях`, `“${fr.name}” removed from friends`));
    }
    case 'dismiss-tg-warn': ui.save.seenTips = [...new Set([...ui.save.seenTips, 'tg-warn'])]; commit(); return toast(T('Напомню в настройках → «Аккаунт»', 'You’ll find it in Settings → Account'), 'info');
    case 'install-app': return installApp();
    case 'add-goal': return openAddGoal();
    case 'goal-kind': return openAddGoal(el.dataset.kind);
    case 'goal-template': return openAddGoal('count', { act: el.dataset.act, n: Number(el.dataset.n), period: el.dataset.period });
    case 'goal-claim': return claimGoal(el.dataset.id);
    case 'goal-menu': return openGoalMenu(el.dataset.id);
    case 'goal-rename': return renameGoal(el.dataset.id);
    case 'goal-archive': return archiveGoal(el.dataset.id);
    case 'locked-theme': return toast(T(`Стиль откроется на уровне ${el.dataset.lvl} — иди по Пути дерева`, `This style unlocks at level ${el.dataset.lvl} — follow the Tree Path`), 'info');
    case 'remind-off': return setReminders(true);
    case 'remind-on': return setReminders(false);
    case 'check-link':
      refreshUser().then((u) => {
        closeSheet();
        render();
        toast(u.telegram ? T('Telegram привязан: теперь одно дерево на сайте и в Telegram', 'Telegram linked: now it’s one tree on the website and in Telegram') : T('Пока не привязан. Открой бота и нажми Start', 'Not linked yet. Open the bot and press Start'), u.telegram ? 'good' : 'info');
        if (u.telegram) openSettings();
      }).catch(err => toast(err.message, 'bad'));
      return;
    case 'unlink-tg':
      return confirmSheet(T('Отвязать Telegram?', 'Unlink Telegram?'), T('Прогресс останется в этом аккаунте. Открыв бота снова, ты начнёшь новое дерево, пока не привяжешь Telegram обратно.', 'Your progress stays in this account. If you open the bot again, you’ll start a new tree until you link Telegram back.'),
        T('Отвязать', 'Unlink'), async () => {
          try { ui.user = (await api.unlinkTelegram()).user; toast(T('Telegram отвязан', 'Telegram unlinked'), 'info'); } catch (e) { toast(e.message, 'bad'); }
        }, true);
    case 'track':
      if (!ui.save.tracked.includes(id)) ui.save.tracked.push(id);
      closeSheet(); commit(); toast(T('Огонёк добавлен', 'Streak added'), 'info');
      return;
    case 'untrack':
      ui.save.tracked = ui.save.tracked.filter(x => x !== id);
      commit();
      return;
    case 'custom-bad': return openCustomBad();
    case 'unlock-skill': {
      const sk = SKILL_BY_ID[id];
      return confirmSheet(T('Навык освоен?', 'Skill mastered?'), T(`«${esc(nm(sk))}». Отмечай, только если это правда получилось. Если поторопился — навык можно откатить.`, `“${esc(nm(sk))}”. Only mark it if you really did it. If you were too quick, you can undo it.`),
        T('Да, освоил', 'Yes, I did it'), () => addEvent('skill', id, Date.now()));
    }
    case 'undo-skill': {
      const deps = dependentSkills(ui.state, id);
      const ev = [...ui.save.events].reverse().find(e2 => e2.k === 'skill' && e2.ref === id && ui.state.effects[e2.id]?.valid);
      const depList = deps.map(d => esc(nm(SKILL_BY_ID[d]))).join(', ');
      const depText = deps.length ? '<br><br>' + T(`Вместе с ним закроются зависимые навыки: ${depList}.`, `Dependent skills will be locked too: ${depList}.`) : '';
      return confirmSheet(T('Откатить навык?', 'Undo this skill?'), T(`«${esc(nm(SKILL_BY_ID[id]))}» снова станет неосвоенным, а бонус опыта уйдёт.`, `“${esc(nm(SKILL_BY_ID[id]))}” will be un-mastered and its XP bonus removed.`) + depText,
        T('Откатить', 'Undo'), () => { if (ev) removeEvent(ev.id); }, true);
    }
    case 'learn': return addEvent('mat', id, Date.now());
    case 'undo-mat': {
      const ev = ui.save.events.find(e2 => e2.k === 'mat' && e2.ref === id);
      return confirmSheet(T('Отменить отметку?', 'Undo this entry?'), T('Материал снова станет неизученным, опыт за него уйдёт.', 'The resource will be marked as not done and its XP removed.'), T('Отменить отметку', 'Undo entry'), () => { if (ev) removeEvent(ev.id); }, true);
    }
    case 'undo': {
      return confirmSheet(T('Отменить отметку?', 'Undo this entry?'), T('Дерево пересчитается так, будто этого не было. Навыки, которые держались на этом опыте, могут закрыться.', 'The tree will be recalculated as if it never happened. Skills that relied on this XP may get locked.'),
        T('Отменить', 'Undo'), () => removeEvent(id), true);
    }
    case 'goto-skills':
      ui.skillSphere = el.dataset.sphere; ui.tab = 'skills'; closeSheet(); render();
      return;
    case 'settings': return openSettings();
    case 'theme':
      ui.save.theme = id;
      commit();
      return openSettings();
    case 'save-name': {
      const v = $('#set-name').value.trim().slice(0, 40);
      ui.save.name = v; commit(); toast(T('Имя сохранено', 'Name saved'), 'info');
      return;
    }
    case 'reset':
      return confirmSheet(T('Начать заново?', 'Start over?'), T('Весь прогресс, история и свои привычки будут удалены. Стиль оформления останется. Это нельзя отменить.', 'All progress, history and your own habits will be deleted. Your style stays. This can’t be undone.'),
        T('Удалить прогресс', 'Delete progress'), () => {
          const { theme, lang, seenTips } = ui.save;
          ui.save = newSave(ui.save.name);
          Object.assign(ui.save, { theme, lang, seenTips, resetAt: Date.now() });
          ui.selected = null; commit();
        }, true);
    case 'logout':
      clearTimeout(syncTimer); clearTimeout(retryTimer);
      // На общем компьютере не оставляем чужой прогресс — но только если он
      // уже сохранён на сервере.
      try {
        if (ui.sync === 'saved' && ui.user) localStorage.removeItem('tol_save_' + ui.user.id);
        localStorage.removeItem('tol_user');
      } catch { /* приватный режим */ }
      auth.token = null;
      ui.user = null; ui.save = null; ui.selected = null;
      closeSheet();
      applyTheme(THEME_BY_ID.spring);
      return showAuth();
    case 'close-sheet':
      closeSheet();
      if (ui.selected) { ui.selected = null; render(); }
      return;
    case 'sheet-ok': {
      const fn = $('#sheet')._onSubmit;
      closeSheet();
      if (fn) fn();
      return;
    }
  }
}

start();
