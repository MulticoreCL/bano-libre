'use strict';

/* ==========================================================================
   Baño Libre · cliente
   - Sincronización en tiempo real con el servidor mediante SSE.
   - Turnos: ocupar, hacer fila, salir, liberar y saltar turnos ausentes.
   - Avisos: pitido de 5 s a los 10 min, dos pitidos de 5 s a los 20 min y
     alarma continua a partir de los 21 min hasta marcar salida.
   ========================================================================== */

(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const THRESHOLDS = Object.freeze({
    warn1: 10 * 60 * 1000,
    warn2: 20 * 60 * 1000,
    overdue: 21 * 60 * 1000,
  });
  const STORAGE_KEYS = Object.freeze({
    clientId: 'banoLibre.clientId',
    name: 'banoLibre.name',
  });
  const MAX_NAME_LENGTH = 15;
  const DEFAULT_EARLY_EXIT_TARGET_MINUTES = 10;
  const DEFAULT_POINTS_PER_MINUTE = 1;
  const DEFAULT_MIN_POINTS_USE_MS = 60_000;
  const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
  const ROOM_CODE_PATTERN = /^[A-Z0-9]{6}$/;
  const REFRESH_META_MS = 30_000;
  const GAME_HIDDEN_KEY = 'banoLibre.gameHidden';
  const LANG_STORAGE_KEY = 'banoLibre.lang';
  const mobileGameQuery = window.matchMedia('(max-width: 700px)');

  function readGameHidden() {
    try {
      return window.sessionStorage.getItem(GAME_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeGameHidden(hidden) {
    try {
      if (hidden) window.sessionStorage.setItem(GAME_HIDDEN_KEY, '1');
      else window.sessionStorage.removeItem(GAME_HIDDEN_KEY);
    } catch {
      /* sin sessionStorage: el cierre se recuerda solo en memoria */
    }
  }

  const memoryStorage = Object.create(null);
  const storage = {
    get(key) {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return key in memoryStorage ? memoryStorage[key] : null;
      }
    },
    set(key, value) {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        memoryStorage[key] = value;
      }
    },
  };

  // ------------------------------------------------------------- idioma

  const I18N = (typeof window !== 'undefined' && window.BANO_I18N) || { es: {}, en: {} };
  const SUPPORTED_LANGS = ['es', 'en'];
  let currentLang = 'es';
  try {
    const savedLang = storage.get(LANG_STORAGE_KEY);
    if (SUPPORTED_LANGS.includes(savedLang)) currentLang = savedLang;
  } catch {
    currentLang = 'es';
  }

  /** Traduce una clave y sustituye marcadores {nombre}. Si falta en inglés, usa español. */
  function t(key, vars) {
    const dict = I18N[currentLang] || I18N.es || {};
    let value = dict[key];
    if (value === undefined) {
      const fallback = I18N.es || {};
      value = fallback[key] !== undefined ? fallback[key] : key;
    }
    if (vars) {
      value = value.replace(/\{(\w+)\}/g, (match, name) =>
        vars[name] !== undefined && vars[name] !== null ? String(vars[name]) : match
      );
    }
    return value;
  }

  /**
   * Mensaje de error localizado a partir del código de la API.
   * En español se conserva el mensaje del servidor (incluye detalles como el
   * nombre en conflicto); en inglés se traduce según el código.
   */
  function errorMessage(error, fallbackKey = 'error.generic') {
    const code = error && error.code;
    if (currentLang === 'es' && error && error.message) return error.message;
    if (code && I18N[currentLang] && I18N[currentLang][`error.${code}`] !== undefined) {
      return t(`error.${code}`);
    }
    if (code && I18N.es && I18N.es[`error.${code}`] !== undefined) {
      return t(`error.${code}`);
    }
    return error && error.message ? error.message : t(fallbackKey);
  }

  function localPrivateRoomName(ownerName) {
    if (!ownerName) return t('private.privateGeneric');
    return t('private.privateOf', { name: ownerName });
  }

  function localRoomName(meta) {
    if (!meta || meta.scope !== 'private') return t('private.publicName');
    return localPrivateRoomName(meta.ownerName);
  }

  /** Traduce los textos estáticos de index.html y sincroniza el selector ES/EN. */
  function applyStaticTranslations() {
    document.documentElement.lang = currentLang;

    const metaDescription = document.querySelector('meta[name="description"]');
    if (metaDescription) metaDescription.setAttribute('content', t('meta.description'));

    document.querySelectorAll('[data-i18n]').forEach((node) => {
      node.textContent = t(node.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-title]').forEach((node) => {
      node.setAttribute('title', t(node.dataset.i18nTitle));
    });
    document.querySelectorAll('[data-i18n-aria-label]').forEach((node) => {
      node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel));
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
      node.setAttribute('placeholder', t(node.dataset.i18nPlaceholder));
    });
    document.querySelectorAll('.lang-btn').forEach((button) => {
      button.setAttribute('aria-pressed', button.dataset.lang === currentLang ? 'true' : 'false');
    });
  }

  /** Avisa al minijuego incrustado para que también cambie de idioma sin recargarse. */
  function postGameLanguage() {
    if (!gameIframe || !gameIframe.contentWindow) return;
    try {
      gameIframe.contentWindow.postMessage({ type: 'bano-libre-lang', lang: currentLang }, window.location.origin);
    } catch {
      /* el iframe aún no está listo o se está cerrando */
    }
  }

  // ------------------------------------------------------------- utilidades

  function makeClientId() {
    const bytes = new Uint8Array(16);
    try {
      window.crypto.getRandomValues(bytes);
    } catch {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    return `c-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }

  function normalizeName(value) {
    return String(value == null ? '' : value)
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function initialsOf(name) {
    const words = normalizeName(name).split(' ').filter(Boolean);
    if (words.length === 0) return '?';
    return words
      .slice(0, 2)
      .map((word) => Array.from(word)[0] || '')
      .join('')
      .toUpperCase();
  }

  function hashHue(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    return hash % 360;
  }

  function formatClock(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const seconds = totalSeconds % 60;
    const totalMinutes = Math.floor(totalSeconds / 60);
    const minutes = totalMinutes % 60;
    const hours = Math.floor(totalMinutes / 60);
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  function formatElapsedForSpeech(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return t('timer.spoken', { minutes, seconds });
  }

  function formatWait(ms) {
    const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
    if (totalMinutes < 1) return t('wait.now');
    if (totalMinutes < 60) return t('wait.min', { n: totalMinutes });
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes > 0 ? t('wait.hourMin', { h: hours, m: minutes }) : t('wait.hour', { h: hours });
  }

  function thresholdLevel(elapsedMs) {
    if (elapsedMs >= THRESHOLDS.overdue) return 21;
    if (elapsedMs >= THRESHOLDS.warn2) return 20;
    if (elapsedMs >= THRESHOLDS.warn1) return 10;
    return 0;
  }

  function earlyExitTargetMinutes() {
    const value = state && state.scoring ? Number(state.scoring.earlyExitTargetMinutes) : NaN;
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_EARLY_EXIT_TARGET_MINUTES;
  }

  function pointsPerMinute() {
    const value = state && state.scoring ? Number(state.scoring.pointsPerMinute) : NaN;
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_POINTS_PER_MINUTE;
  }

  function minPointsUseMs() {
    const value = state && state.scoring ? Number(state.scoring.minUseMs) : NaN;
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_MIN_POINTS_USE_MS;
  }

  /**
   * Puntos que ganaría quien ocupa el baño si saliera ahora mismo. Debe coincidir
   * con pointsForExit() del servidor: 0 antes de 1 minuto de uso; después,
   * 10 pts menos 1 por cada minuto completo dentro.
   */
  function pointsIfExitNow(elapsedMs) {
    const ms = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
    if (ms < minPointsUseMs()) return 0;
    const minutesUsed = Math.floor(ms / 60_000);
    return Math.max(0, earlyExitTargetMinutes() - minutesUsed) * pointsPerMinute();
  }

  function pointsLabel(points) {
    return t(points === 1 ? 'points.labelOne' : 'points.labelMany', { n: points });
  }

  function pointsWord(points) {
    return t(points === 1 ? 'points.wordOne' : 'points.wordMany', { n: points });
  }

  function svgIcon(name, className = 'icon') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#${name}`);
    svg.append(use);
    return svg;
  }

  // ------------------------------------------------------------- identidad

  let clientId = storage.get(STORAGE_KEYS.clientId);
  if (!clientId || !CLIENT_ID_PATTERN.test(clientId)) {
    clientId = makeClientId();
    storage.set(STORAGE_KEYS.clientId, clientId);
  }

  let myName = normalizeName(storage.get(STORAGE_KEYS.name) || '');
  if (Array.from(myName).length > MAX_NAME_LENGTH) myName = '';

  // ------------------------------------------------------------- sala actual

  /** Devuelve el código de sala de la URL (/sala/CODIGO) o null para el baño público. */
  function parseRoomCodeFromPath() {
    const match = window.location.pathname.match(/^\/sala\/([^/]+)\/?$/);
    if (!match) return null;
    let raw = match[1];
    try {
      raw = decodeURIComponent(raw);
    } catch {
      /* se usa tal cual */
    }
    return raw.trim().toUpperCase();
  }

  const currentRoomCode = parseRoomCodeFromPath();

  /** Añade ?room=CODIGO a una ruta de API cuando estamos en una sala privada. */
  function withRoomQuery(path) {
    if (!currentRoomCode) return path;
    const separator = path.includes('?') ? '&' : '?';
    return `${path}${separator}room=${encodeURIComponent(currentRoomCode)}`;
  }

  /** Añade el campo room al cuerpo de una acción cuando estamos en una sala privada. */
  function withRoom(payload = {}) {
    return currentRoomCode ? { ...payload, room: currentRoomCode } : payload;
  }

  // ------------------------------------------------------------- estado local

  let state = null; // último estado recibido del servidor
  let serverOffset = 0; // serverNow - Date.now()
  let stateReceivedOnce = false;
  let actionPending = null;
  let autoRegisterAttempt = null;
  let myRooms = [];
  let creatingRoom = false;
  let roomUnavailable = false;
  let gameVisible = false;
  let gameIframe = null;
  let gameDismissed = readGameHidden();
  let wasMyTurn = false;
  let turnToastEl = null;
  let alarmTurn = null; // { key, fired: Set<number> }
  const alarmToasts = new Set();
  let audioUnlocked = false;
  let lastRenderAt = 0;
  let eventSource = null;
  let els = null;
  let thresholdCards = [];
  let nameDialogRequired = true;
  let nameDialogMeta = { required: true, conflict: false };
  let confirmResolver = null;
  let currentConnectionStatus = 'connecting';

  const toastTimers = new WeakMap();

  // ------------------------------------------------------------- sonido

  class SoundEngine {
    constructor() {
      this.ctx = null;
      this.output = null;
      this.alarmVoices = new Set();
      this.chimeVoices = new Set();
      this.sirenTimer = null;
      this.sirenNextTime = null;
      this.sirenStep = 0;
      this.longAlarmActive = false;
    }

    ensureContext() {
      if (this.ctx) return this.ctx;
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return null;
      try {
        this.ctx = new AudioCtor();
        this.output = this.ctx.createGain();
        this.output.gain.value = 0.85;
        this.output.connect(this.ctx.destination);
      } catch {
        this.ctx = null;
        this.output = null;
        return null;
      }
      return this.ctx;
    }

    async unlock() {
      const ctx = this.ensureContext();
      if (!ctx) return false;
      try {
        if (ctx.state !== 'running') await ctx.resume();
      } catch {
        /* el navegador puede requerir un gesto del usuario */
      }
      return ctx.state === 'running';
    }

    resumeIfNeeded() {
      const ctx = this.ctx;
      if (ctx && ctx.state === 'suspended') {
        try {
          const result = ctx.resume();
          if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch {
          /* ignorar */
        }
      }
    }

    createVoice(collection, options) {
      const ctx = this.ensureContext();
      if (!ctx || !this.output) return null;

      const {
        freq,
        startAt = null,
        duration,
        gain = 0.2,
        type = 'sine',
        attack = 0.02,
        release = 0.06,
      } = options;

      const start = Math.max(ctx.currentTime, startAt == null ? ctx.currentTime : startAt);
      const safeAttack = Math.min(attack, duration * 0.3);
      const safeRelease = Math.min(release, duration * 0.3);
      const sustainUntil = Math.max(start + safeAttack + 0.005, start + duration - safeRelease);

      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, start);

      const peak = Math.max(0.0003, gain);
      env.gain.setValueAtTime(0.0001, start);
      env.gain.exponentialRampToValueAtTime(peak, start + safeAttack);
      env.gain.setValueAtTime(peak, sustainUntil);
      env.gain.exponentialRampToValueAtTime(0.0001, start + duration);

      osc.connect(env);
      env.connect(this.output);

      const voice = { osc, env, collection };
      collection.add(voice);

      osc.onended = () => {
        collection.delete(voice);
        try {
          osc.disconnect();
          env.disconnect();
        } catch {
          /* ignorar */
        }
      };

      try {
        osc.start(start);
        osc.stop(start + duration + 0.05);
      } catch {
        collection.delete(voice);
        return null;
      }
      return voice;
    }

    stopVoices(collection) {
      for (const voice of [...collection]) {
        collection.delete(voice);
        try {
          voice.osc.onended = null;
        } catch {
          /* ignorar */
        }
        try {
          voice.osc.stop();
        } catch {
          /* ya estaba detenido */
        }
        try {
          voice.osc.disconnect();
          voice.env.disconnect();
        } catch {
          /* ignorar */
        }
      }
    }

    /** Un pitido (count = 1) o dos pitidos (count = 2) de 5 segundos cada uno. */
    playBeeps(count) {
      if (this.longAlarmActive) return;
      const ctx = this.ensureContext();
      if (!ctx) return;
      this.resumeIfNeeded();
      this.stopVoices(this.alarmVoices);

      const beepSeconds = 5;
      const gapSeconds = 0.7;
      const baseFreq = count === 1 ? 880 : 987.77;
      const startBase = ctx.currentTime + 0.06;

      for (let i = 0; i < count; i += 1) {
        const startAt = startBase + i * (beepSeconds + gapSeconds);
        this.createVoice(this.alarmVoices, {
          freq: baseFreq,
          startAt,
          duration: beepSeconds,
          gain: 0.23,
          type: 'sine',
          attack: 0.02,
          release: 0.08,
        });
        this.createVoice(this.alarmVoices, {
          freq: baseFreq / 2,
          startAt,
          duration: beepSeconds,
          gain: 0.06,
          type: 'sine',
          attack: 0.02,
          release: 0.08,
        });
      }
    }

    /**
     * Alarma larga: tonos alternos urgentes programados por lotes contra el
     * reloj de audio (no depende de que el temporizador de JS corra fino).
     * Solo se detiene con stopAlarm(), que se llama al marcar salida.
     */
    startLongAlarm() {
      const ctx = this.ensureContext();
      if (!ctx) return;
      this.resumeIfNeeded();
      this.stopAlarm();

      this.longAlarmActive = true;
      this.sirenStep = 0;
      this.sirenNextTime = ctx.currentTime + 0.05;
      this.scheduleSirenBatch();

      this.sirenTimer = window.setInterval(() => this.scheduleSirenBatch(), 1200);
    }

    scheduleSirenBatch() {
      if (!this.longAlarmActive) return;
      const ctx = this.ensureContext();
      if (!ctx) return;

      if (this.sirenNextTime == null || this.sirenNextTime < ctx.currentTime) {
        this.sirenNextTime = ctx.currentTime + 0.05;
      }

      const horizon = ctx.currentTime + 3.2;
      while (this.sirenNextTime < horizon) {
        const high = this.sirenStep % 2 === 0;
        const baseFreq = high ? 1046.5 : 784; // C6 / G5
        const startAt = this.sirenNextTime;

        this.createVoice(this.alarmVoices, {
          freq: baseFreq,
          startAt,
          duration: 0.42,
          gain: 0.24,
          type: 'sine',
          attack: 0.02,
          release: 0.07,
        });
        this.createVoice(this.alarmVoices, {
          freq: baseFreq / 2,
          startAt,
          duration: 0.42,
          gain: 0.055,
          type: 'sine',
          attack: 0.02,
          release: 0.07,
        });

        this.sirenNextTime += 0.56;
        this.sirenStep += 1;
      }
    }

    stopAlarm() {
      this.longAlarmActive = false;
      if (this.sirenTimer != null) {
        window.clearInterval(this.sirenTimer);
        this.sirenTimer = null;
      }
      this.sirenNextTime = null;
      this.sirenStep = 0;
      this.stopVoices(this.alarmVoices);
    }

    /** Campanilla alegre para avisar de que llegó el turno. */
    playTurnChime() {
      const ctx = this.ensureContext();
      if (!ctx) return;
      this.resumeIfNeeded();
      this.stopVoices(this.chimeVoices);

      const notes = [659.25, 830.61, 987.77, 1318.51]; // E5 · G#5 · B5 · E6
      const base = ctx.currentTime + 0.06;

      for (const roundOffset of [0, 1.05]) {
        notes.forEach((freq, index) => {
          const startAt = base + roundOffset + index * 0.15;
          const isLast = index === notes.length - 1;
          this.createVoice(this.chimeVoices, {
            freq,
            startAt,
            duration: isLast ? 0.85 : 0.42,
            gain: 0.16,
            type: 'sine',
            attack: 0.012,
            release: 0.12,
          });
          this.createVoice(this.chimeVoices, {
            freq: freq * 2,
            startAt,
            duration: 0.32,
            gain: 0.032,
            type: 'sine',
            attack: 0.012,
            release: 0.1,
          });
        });
      }
    }

    stopChime() {
      this.stopVoices(this.chimeVoices);
    }
  }

  const sounds = new SoundEngine();

  // ------------------------------------------------------------- notificaciones

  function notificationsSupported() {
    return 'Notification' in window && Boolean(window.isSecureContext);
  }

  function currentNotificationPermission() {
    if (!notificationsSupported()) return 'unsupported';
    try {
      return Notification.permission;
    } catch {
      return 'unsupported';
    }
  }

  function showBrowserNotification(title, body, tag) {
    if (currentNotificationPermission() !== 'granted') return;
    try {
      const notification = new Notification(title, { body, tag, icon: '/icon.svg' });
      notification.onclick = () => {
        try {
          window.focus();
          notification.close();
        } catch {
          /* ignorar */
        }
      };
    } catch {
      /* algunos móviles exigen Service Worker; el aviso en página y el sonido siguen funcionando */
    }
  }

  function updateAlertsUI() {
    if (!els) return;
    const perm = currentNotificationPermission();
    let mode = 'idle';
    let label = t('alerts.enable');
    let title = t('alerts.titleIdle');
    let icon = 'i-bell';

    if (audioUnlocked && perm === 'granted') {
      mode = 'on';
      label = t('alerts.enabled');
      title = t('alerts.titleOn');
      icon = 'i-bell-ring';
    } else if (audioUnlocked && perm === 'default') {
      label = t('alerts.enable');
      title = t('alerts.titleAudioReady');
    } else if (audioUnlocked) {
      mode = 'sound';
      label = t('alerts.soundOn');
      icon = 'i-volume';
      title = perm === 'denied' ? t('alerts.titleDenied') : t('alerts.titleUnsupported');
    } else if (perm === 'granted') {
      label = t('alerts.enableSound');
      title = t('alerts.titleNeedSound');
      icon = 'i-volume';
    }

    els.alertsBtn.dataset.state = mode;
    els.alertsLabel.textContent = label;
    els.alertsBtn.title = title;
    els.alertsIconUse.setAttribute('href', `#${icon}`);
  }

  async function handleAlertsClick() {
    let permissionPromise = null;
    if (notificationsSupported()) {
      try {
        if (Notification.permission === 'default') permissionPromise = Notification.requestPermission();
        if (permissionPromise && typeof permissionPromise.catch === 'function') {
          permissionPromise.catch(() => {});
        }
      } catch {
        permissionPromise = null;
      }
    }

    const ok = await sounds.unlock();
    if (ok) audioUnlocked = true;
    updateAlertsUI();
    refreshHintOnly();

    if (!ok) {
      showToast('error', t('toast.soundErrorTitle'), t('toast.soundErrorText'));
      return;
    }

    if (permissionPromise) {
      try {
        await permissionPromise;
      } catch {
        /* permiso denegado o no disponible */
      }
      updateAlertsUI();
    }

    const perm = currentNotificationPermission();
    if (perm === 'granted') {
      showToast('success', t('toast.alertsOnTitle'), t('toast.alertsOnText'));
    } else if (perm === 'denied') {
      showToast('success', t('toast.soundOnTitle'), t('toast.soundOnDenied'));
    } else {
      showToast('success', t('toast.soundOnTitle'), t('toast.soundOnUnsupported'));
    }
  }

  /** Desbloquea el audio con el primer gesto (política de autoplay de los navegadores). */
  async function armAudio() {
    if (audioUnlocked) return;
    const ok = await sounds.unlock();
    if (!ok) return;
    audioUnlocked = true;
    updateAlertsUI();
    refreshHintOnly();
  }

  // ------------------------------------------------------------- toasts

  function removeToast(el, immediate = false) {
    if (!el) return;
    const timer = toastTimers.get(el);
    if (timer) {
      window.clearTimeout(timer);
      toastTimers.delete(el);
    }
    if (immediate) {
      el.remove();
      return;
    }
    if (el.classList.contains('is-leaving')) return;
    el.classList.add('is-leaving');
    window.setTimeout(() => el.remove(), 220);
  }

  /** Deja como máximo un aviso normal a la vez; el de turno es independiente. */
  function clearRegularToasts() {
    for (const toast of [...els.toastStack.querySelectorAll('.toast:not(.toast--turn)')]) {
      removeToast(toast, true);
    }
  }

  function addToast({
    type = 'info',
    title,
    text,
    icon = 'i-info',
    duration = 4500,
    sticky = false,
    action = null,
    role = null,
    onDismiss = null,
  }) {
    // El aviso más reciente sustituye a los anteriores para no tapar la interfaz,
    // sobre todo en pantallas de móvil. El toast de turno se gestiona aparte.
    if (type !== 'turn') clearRegularToasts();

    const el = document.createElement('div');
    el.className = `toast toast--${type}`;
    el.setAttribute('role', role || (type === 'error' ? 'alert' : 'status'));

    const iconWrap = document.createElement('span');
    iconWrap.className = 'toast__icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(svgIcon(icon));

    const body = document.createElement('div');
    body.className = 'toast__body';

    const titleEl = document.createElement('span');
    titleEl.className = 'toast__title';
    titleEl.textContent = title;

    const textEl = document.createElement('span');
    textEl.className = 'toast__text';
    textEl.textContent = text;

    body.append(titleEl, textEl);

    if (action) {
      const row = document.createElement('div');
      row.className = 'toast__actions';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'toast__cta';
      if (action.icon) button.append(svgIcon(action.icon));
      const label = document.createElement('span');
      label.textContent = action.label;
      button.append(label);
      button.addEventListener('click', () => {
        removeToast(el, true);
        if (typeof onDismiss === 'function') onDismiss();
        if (typeof action.onClick === 'function') action.onClick();
      });
      row.append(button);
      body.append(row);
    }

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast__close';
    close.setAttribute('aria-label', t('toast.closeAria'));
    close.append(svgIcon('i-x'));
    close.addEventListener('click', () => {
      removeToast(el);
      if (typeof onDismiss === 'function') onDismiss();
    });

    el.append(iconWrap, body, close);
    els.toastStack.append(el);

    if (!sticky) {
      const timer = window.setTimeout(() => {
        removeToast(el);
        if (typeof onDismiss === 'function') onDismiss();
      }, duration);
      toastTimers.set(el, timer);
    }

    return el;
  }

  function showToast(type, title, text, options = {}) {
    const icons = { error: 'i-alert', success: 'i-check', info: 'i-info', turn: 'i-bell-ring' };
    return addToast({
      type,
      title,
      text,
      icon: options.icon || icons[type] || 'i-info',
      ...options,
    });
  }

  function showTurnToast() {
    hideTurnToast();
    clearRegularToasts();
    let el = null;
    const dismiss = () => {
      if (turnToastEl === el) turnToastEl = null;
    };
    el = addToast({
      type: 'turn',
      title: t('turn.toastTitle'),
      text: myName ? t('turn.toastNamed', { name: myName }) : t('turn.toastUnnamed'),
      icon: 'i-bell-ring',
      sticky: true,
      role: 'alert',
      action: {
        label: t('turn.cta'),
        icon: 'i-login',
        onClick: () => {
          void runAction('occupy');
        },
      },
      onDismiss: dismiss,
    });
    turnToastEl = el;
  }

  function hideTurnToast() {
    if (!turnToastEl) return;
    const el = turnToastEl;
    turnToastEl = null;
    removeToast(el, true);
  }

  function announce(message) {
    if (!els || !message) return;
    els.announcer.textContent = '';
    window.setTimeout(() => {
      els.announcer.textContent = message;
    }, 40);
  }

  // ------------------------------------------------------------- estado derivado

  function serverNow() {
    return Date.now() + serverOffset;
  }

  function getView() {
    const queue = state ? state.queue : [];
    const occupant = state && state.bathroom.occupied ? state.bathroom.occupant : null;
    const myIndex = queue.findIndex((person) => person.id === clientId);
    const iAmQueued = myIndex >= 0;
    const iAmOccupant = Boolean(occupant && occupant.id === clientId);
    const head = queue.length > 0 ? queue[0] : null;
    const iAmHead = Boolean(head && head.id === clientId);
    const myTurn = Boolean(state && !occupant && iAmHead);
    const elapsed = occupant ? Math.max(0, serverNow() - occupant.startedAt) : 0;
    const level = occupant ? thresholdLevel(elapsed) : 0;
    return { queue, occupant, myIndex, iAmQueued, iAmOccupant, head, iAmHead, myTurn, elapsed, level };
  }

  function renderedLevel() {
    if (!els || els.heroCard.dataset.theme !== 'busy') return 0;
    return Number(els.heroCard.dataset.level) || 0;
  }

  function computeHint(v) {
    if (!myName) return t('hint.needName');

    if (v.occupant) {
      if (v.iAmOccupant) {
        if (v.level >= 21) return t('hint.self.overdue');
        return t('hint.self.normal');
      }

      if (v.level >= 21) {
        return t('hint.other.overdue');
      }

      if (v.iAmQueued) {
        const base =
          v.myIndex === 0 ? t('hint.queued.first') : t('hint.queued.pos', { pos: v.myIndex + 1 });
        return audioUnlocked ? t('hint.keepTab', { base }) : t('hint.enableAlerts', { base });
      }

      return t('hint.other.normal');
    }

    // El baño está libre.
    if (v.queue.length === 0) {
      return t('hint.free.empty');
    }
    if (v.iAmHead) {
      return t('hint.free.head');
    }
    if (v.iAmQueued) {
      return t('hint.free.queued', { name: v.head.name, pos: v.myIndex + 1 });
    }
    return t('hint.free.other', { name: v.head.name });
  }

  function computeActions(v) {
    if (!myName) return [];
    const actions = [];

    if (v.occupant) {
      if (v.iAmOccupant) {
        actions.push({ action: 'exit', label: t('action.exit'), variant: 'primary', icon: 'i-logout' });
      } else if (v.iAmQueued) {
        actions.push({ action: 'leave', label: t('action.leave'), variant: 'secondary', icon: 'i-x' });
      } else {
        actions.push({ action: 'join', label: t('action.join'), variant: 'primary', icon: 'i-users' });
      }

      if (!v.iAmOccupant) {
        actions.push({ action: 'force-exit', label: t('action.forceExit'), variant: 'ghost', icon: null });
      }
      return actions;
    }

    if (v.queue.length === 0) {
      actions.push({ action: 'occupy', label: t('action.occupy'), variant: 'primary', icon: 'i-login' });
      return actions;
    }

    if (v.iAmHead) {
      actions.push({ action: 'occupy', label: t('action.enter'), variant: 'primary', icon: 'i-login' });
      actions.push({ action: 'leave', label: t('action.leaveTurn'), variant: 'secondary', icon: 'i-x' });
      return actions;
    }

    if (v.iAmQueued) {
      actions.push({ action: 'leave', label: t('action.leave'), variant: 'secondary', icon: 'i-x' });
    } else {
      actions.push({ action: 'join', label: t('action.join'), variant: 'primary', icon: 'i-users' });
    }
    actions.push({
      action: 'skip-head',
      label: t('action.skipHead', { name: v.head.name }),
      variant: 'ghost',
      icon: null,
    });
    return actions;
  }

  // ------------------------------------------------------------- render

  function updateProfileUI() {
    if (!els) return;
    els.profileName.textContent = myName || t('profile.defaultName');
    els.profileAvatar.textContent = initialsOf(myName);
    const hue = hashHue(myName || 'bano-libre');
    els.profileAvatar.style.background = `hsl(${hue} 72% 90%)`;
    els.profileAvatar.style.color = `hsl(${hue} 62% 28%)`;
    els.profileBtn.title = myName ? t('profile.changeTitle', { name: myName }) : t('profile.setTitle');
    els.profileBtn.setAttribute('aria-label', myName ? t('profile.changeAria', { name: myName }) : t('profile.setTitle'));
    if (els.profileSr) els.profileSr.textContent = myName ? t('profile.changeAria', { name: myName }) : t('profile.setTitle');
  }

  function renderActions(actions) {
    els.heroActions.replaceChildren();
    for (const item of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `btn-hero btn-hero--${item.variant}`;
      button.dataset.action = item.action;
      button.disabled = Boolean(actionPending);
      if (actionPending === item.action) {
        button.classList.add('is-pending');
        button.setAttribute('aria-busy', 'true');
      }
      if (item.icon) button.append(svgIcon(item.icon));
      const label = document.createElement('span');
      label.textContent = item.label;
      button.append(label);
      els.heroActions.append(button);
    }
  }

  function renderThresholds(v) {
    const level = v.occupant ? v.level : 0;
    for (const card of thresholdCards) {
      const cardLevel = Number(card.dataset.level);
      const active = level > 0 && cardLevel === level;
      const passed = level > 0 && cardLevel < level;
      card.classList.toggle('is-active', active);
      card.classList.toggle('is-passed', passed);

      const stateLabel = card.querySelector('[data-state-label]');
      if (!stateLabel) continue;
      if (active) stateLabel.textContent = cardLevel === 21 ? t('threshold.active21') : t('threshold.active');
      else if (passed) stateLabel.textContent = t('threshold.passed');
      else stateLabel.textContent = t('threshold.idle');
    }
  }

  function renderQueue(v) {
    els.queueCount.textContent = String(v.queue.length);
    els.queueEmpty.hidden = v.queue.length > 0;
    els.queueList.replaceChildren();

    const now = serverNow();
    v.queue.forEach((person, index) => {
      const li = document.createElement('li');
      li.className = `queue-item${person.id === clientId ? ' is-me' : ''}`;

      const pos = document.createElement('span');
      pos.className = 'queue-item__pos';
      pos.textContent = String(index + 1);
      pos.setAttribute('aria-label', t('queue.posAria', { n: index + 1 }));

      const info = document.createElement('div');
      info.className = 'queue-item__info';

      const nameRow = document.createElement('div');
      nameRow.className = 'queue-item__name';
      const name = document.createElement('span');
      name.textContent = person.name;
      nameRow.append(name);
      if (person.id === clientId) {
        const you = document.createElement('span');
        you.className = 'you-pill';
        you.textContent = t('profile.youPill');
        nameRow.append(you);
      }

      const meta = document.createElement('div');
      meta.className = 'queue-item__meta';
      meta.textContent = t('queue.inQueue', { wait: formatWait(now - person.joinedAt) });

      info.append(nameRow, meta);
      li.append(pos, info);

      if (index === 0) {
        const tag = document.createElement('span');
        if (v.occupant) {
          tag.className = 'queue-item__tag queue-item__tag--next';
          tag.textContent = t('queue.next');
        } else {
          tag.className = 'queue-item__tag queue-item__tag--turn';
          tag.textContent = t('queue.turn');
        }
        li.append(tag);
      }

      els.queueList.append(li);
    });

    let note = '';
    if (!myName) {
      note = t('queue.noteNeedName');
    } else if (v.queue.length === 0) {
      note = v.occupant ? t('queue.noteEmptyOccupied') : t('queue.noteEmptyFree');
    } else if (v.occupant) {
      note = t('queue.noteWaiting', { name: v.head.name });
    } else {
      note = t('queue.noteHead', { name: v.head.name });
    }

    els.queueNote.hidden = !note;
    els.queueNoteText.textContent = note;
  }

  /** Muestra a quien ocupa el baño cuántos puntos ganaría si saliera ahora. */
  function updateHeroPoints(v) {
    if (!els.heroPoints) return;
    if (!v.occupant || !v.iAmOccupant) {
      els.heroPoints.hidden = true;
      return;
    }

    els.heroPoints.hidden = false;
    const target = earlyExitTargetMinutes();
    const minUseMs = minPointsUseMs();

    if (v.level >= 10) {
      els.heroPoints.dataset.state = 'none';
      els.heroPointsText.textContent = t('points.off', { target });
      return;
    }

    if (v.elapsed < minUseMs) {
      els.heroPoints.dataset.state = 'waiting';
      els.heroPointsText.textContent = t('points.countdown', { time: formatClock(minUseMs - v.elapsed) });
      return;
    }

    const points = pointsIfExitNow(v.elapsed);
    if (points <= 0) {
      els.heroPoints.dataset.state = 'none';
      els.heroPointsText.textContent = t('points.off', { target });
    } else {
      els.heroPoints.dataset.state = 'earning';
      els.heroPointsText.textContent = t('points.preview', { points: pointsWord(points) });
    }
  }

  /** Pinta la tabla global de usuarios ordenada por puntos. */
  function renderLeaderboard() {
    const board = state && Array.isArray(state.leaderboard) ? state.leaderboard : [];
    els.leaderboardCount.textContent = String(board.length);
    els.leaderboardEmpty.hidden = board.length > 0;
    els.leaderboardTableWrap.hidden = board.length === 0;
    els.leaderboardBody.replaceChildren();

    const mine = board.find((entry) => entry.id === clientId) || null;
    if (mine) {
      els.myPoints.hidden = false;
      els.myRank.textContent = t('points.rank', { rank: mine.rank, total: board.length });
      els.myPointsTotal.textContent = pointsLabel(mine.points);
      if (mine.earlyExits > 0) {
        const exitsText =
          mine.earlyExits === 1
            ? t('leaderboard.exitsOne', { n: mine.earlyExits })
            : t('leaderboard.exitsMany', { n: mine.earlyExits });
        els.myPointsDetail.textContent = t('leaderboard.detailWith', { exits: exitsText });
      } else {
        els.myPointsDetail.textContent = t('leaderboard.detailNone');
      }
    } else {
      els.myPoints.hidden = true;
    }

    for (const entry of board) {
      const row = document.createElement('tr');
      if (entry.id === clientId) row.className = 'is-me';

      const rankCell = document.createElement('td');
      rankCell.className = 'col-rank';
      const badge = document.createElement('span');
      badge.className = `rank-badge${entry.rank <= 3 ? ` rank-badge--${entry.rank}` : ''}`;
      badge.textContent = String(entry.rank);
      rankCell.append(badge);

      const userCell = document.createElement('td');
      const userWrap = document.createElement('div');
      userWrap.className = 'leaderboard-user';

      const avatar = document.createElement('span');
      avatar.className = 'leaderboard-avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = initialsOf(entry.name);
      const hue = hashHue(entry.name);
      avatar.style.background = `hsl(${hue} 70% 91%)`;
      avatar.style.color = `hsl(${hue} 62% 28%)`;

      const nameWrap = document.createElement('span');
      nameWrap.className = 'leaderboard-name';
      const nameText = document.createElement('span');
      nameText.textContent = entry.name;
      nameWrap.append(nameText);
      if (entry.id === clientId) {
        const you = document.createElement('span');
        you.className = 'you-pill';
        you.textContent = t('profile.youPill');
        nameWrap.append(you);
      }

      userWrap.append(avatar, nameWrap);
      userCell.append(userWrap);

      const exitsCell = document.createElement('td');
      exitsCell.className = 'col-exits leaderboard-exits';
      exitsCell.textContent = String(entry.earlyExits);

      const pointsCell = document.createElement('td');
      pointsCell.className = 'col-points leaderboard-points';
      pointsCell.textContent = pointsLabel(entry.points);

      row.append(rankCell, userCell, exitsCell, pointsCell);
      els.leaderboardBody.append(row);
    }
  }

  // ------------------------------------------------------------- sala, compartir y baños privados

  function currentRoomMeta() {
    if (state && state.room) return state.room;
    if (currentRoomCode) {
      return {
        code: currentRoomCode,
        scope: 'private',
        name: t('private.salaFallback', { code: currentRoomCode }),
        ownerName: null,
        createdAt: null,
        urlPath: `/sala/${currentRoomCode}`,
      };
    }
    return {
      code: null,
      scope: 'public',
      name: t('private.publicName'),
      ownerName: null,
      createdAt: null,
      urlPath: '/',
    };
  }

  function currentShareUrl() {
    const meta = currentRoomMeta();
    return `${window.location.origin}${meta.urlPath || '/'}`;
  }

  function buildSharePayload() {
    const meta = currentRoomMeta();
    const url = currentShareUrl();
    if (meta.scope === 'private') {
      const roomName = localRoomName(meta);
      const text = t('share.textPrivate', { name: roomName, code: meta.code });
      const subject = `${roomName} · Baño Libre`;
      return {
        meta,
        url,
        title: subject,
        subject,
        text,
        emailBody: t('share.emailBody', { text, url }),
      };
    }
    const text = t('share.textPublic');
    const subject = t('share.subjectPublic');
    return {
      meta,
      url,
      title: subject,
      subject,
      text,
      emailBody: t('share.emailBody', { text, url }),
    };
  }

  /** Actualiza los enlaces de compartir (WhatsApp, redes, email) para la sala actual. */
  function updateShareLinks() {
    if (!els || !els.shareCard) return;
    const { meta, url, text, subject, emailBody } = buildSharePayload();
    const isPrivate = meta.scope === 'private';

    els.shareTitle.textContent = isPrivate ? t('share.titlePrivate') : t('share.titlePublic');
    els.shareDesc.textContent = isPrivate
      ? t('share.descPrivate', { code: meta.code })
      : t('share.descPublic');
    els.shareUrl.textContent = url.replace(/^https?:\/\//, '');
    els.shareUrl.title = url;

    els.shareWhatsapp.href = `https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`;
    els.shareX.href = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
    els.shareFacebook.href = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`;
    els.shareTelegram.href = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`;
    els.shareLinkedin.href = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`;
    els.shareEmail.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(emailBody)}`;
    els.shareNative.hidden = typeof navigator.share !== 'function';
  }

  function renderRoomContext() {
    if (!els || !els.roomContext) return;
    const meta = currentRoomMeta();
    const isPrivate = meta.scope === 'private';

    els.roomContext.hidden = !isPrivate;
    if (isPrivate) {
      els.roomContextName.textContent = localRoomName(meta);
      els.roomContextCode.textContent = meta.code || '';
    }

    els.leaderboardEyebrow.textContent = isPrivate ? t('leaderboard.eyebrowPrivate') : t('leaderboard.eyebrowPublic');
    els.leaderboardDesc.textContent = isPrivate ? t('leaderboard.descPrivate') : t('leaderboard.descPublic');

    updateShareLinks();
  }

  function formatRoomDate(timestamp) {
    if (!Number.isFinite(timestamp)) return '';
    try {
      return new Date(timestamp).toLocaleDateString(currentLang === 'en' ? 'en' : 'es', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
    } catch {
      return '';
    }
  }

  /** Lista «Mis baños privados» con enlace y código de cada sala propia. */
  function renderPrivateSection() {
    if (!els || !els.myRoomsList) return;
    els.myRoomsCount.textContent = String(myRooms.length);
    els.myRoomsList.replaceChildren();
    els.myRoomsEmpty.hidden = myRooms.length > 0;
    updateCreateRoomUI();

    for (const room of myRooms) {
      const item = document.createElement('li');
      const isCurrent = currentRoomCode === room.code;
      item.className = `room-item${isCurrent ? ' is-current' : ''}`;

      const info = document.createElement('div');
      info.className = 'room-item__info';

      const nameRow = document.createElement('div');
      nameRow.className = 'room-item__name';
      const name = document.createElement('span');
      name.textContent = localPrivateRoomName(room.ownerName);
      const code = document.createElement('span');
      code.className = 'room-item__code';
      code.textContent = room.code;
      nameRow.append(name, code);
      if (isCurrent) {
        const here = document.createElement('span');
        here.className = 'you-pill';
        here.textContent = t('private.current');
        nameRow.append(here);
      }

      const meta = document.createElement('div');
      meta.className = 'room-item__meta';
      const created = formatRoomDate(room.createdAt);
      meta.textContent = created ? t('private.createdOn', { date: created }) : t('private.permanentLink');

      info.append(nameRow, meta);

      const actions = document.createElement('div');
      actions.className = 'room-item__actions';

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'room-item__btn';
      copy.dataset.copyRoom = room.code;
      copy.title = t('private.copyTitle');
      copy.append(svgIcon('i-link'));
      const copyTextLabel = document.createElement('span');
      copyTextLabel.textContent = t('private.copyLink');
      copy.append(copyTextLabel);

      const open = document.createElement('a');
      open.className = 'room-item__btn room-item__btn--open';
      open.href = room.urlPath || `/sala/${room.code}`;
      open.textContent = isCurrent ? t('private.view') : t('private.open');

      actions.append(copy, open);
      item.append(info, actions);
      els.myRoomsList.append(item);
    }
  }

  async function loadMyRooms() {
    try {
      const data = await apiRequest(`/api/rooms?owner=${encodeURIComponent(clientId)}`);
      myRooms = Array.isArray(data.rooms) ? data.rooms : [];
    } catch {
      myRooms = [];
    }
    renderPrivateSection();
  }

  function updateCreateRoomUI() {
    if (!els || !els.createRoomBtn) return;
    els.createRoomBtn.disabled = creatingRoom;
    els.createRoomLabel.textContent = creatingRoom ? t('private.creating') : t('private.create');
    els.createRoomBtn.classList.toggle('is-loading', creatingRoom);
  }

  async function createPrivateRoom() {
    if (creatingRoom) return;
    if (!myName) {
      openNameDialog({ required: true });
      return;
    }

    creatingRoom = true;
    updateCreateRoomUI();
    try {
      const result = await apiRequest('/api/rooms', { clientId, name: myName });
      if (result && result.urlPath) {
        window.location.assign(result.urlPath);
        return;
      }
      throw new ApiClientError(t('room.createFailedText'), 'ROOM_CREATE_FAILED');
    } catch (error) {
      showToast('error', t('room.createFailedTitle'), errorMessage(error, 'room.createFailedText'));
      creatingRoom = false;
      updateCreateRoomUI();
    }
  }

  function handleJoinRoomSubmit(event) {
    event.preventDefault();
    const raw = normalizeName(els.joinRoomInput.value).replace(/\s+/g, '').toUpperCase();
    if (!ROOM_CODE_PATTERN.test(raw)) {
      showToast('error', t('room.invalidCodeTitle'), t('room.invalidCodeText'));
      els.joinRoomInput.focus();
      return;
    }
    if (raw === currentRoomCode) {
      showToast('info', t('room.sameRoomTitle'), t('room.sameRoomText', { code: raw }));
      return;
    }
    window.location.assign(`/sala/${raw}`);
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* se intenta el método clásico */
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.append(area);
      area.focus();
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function handleCopyShareLink() {
    const url = currentShareUrl();
    const ok = await copyText(url);
    if (ok) {
      showToast('success', t('link.copiedTitle'), t('link.copiedText'), { icon: 'i-copy' });
    } else {
      showToast('error', t('link.copyFailedTitle'), t('link.copyManually', { url }));
    }
  }

  async function handleCopyRoomCode() {
    const meta = currentRoomMeta();
    if (meta.scope !== 'private' || !meta.code) return;
    const ok = await copyText(meta.code);
    if (ok) {
      showToast('success', t('private.codeCopiedTitle'), t('private.codeCopiedText', { code: meta.code }), {
        icon: 'i-copy',
      });
    } else {
      showToast('error', t('link.copyFailedTitle'), t('private.copyCodeManually', { code: meta.code }));
    }
  }

  async function copyRoomLink(code) {
    const room = myRooms.find((item) => item.code === code);
    const url = `${window.location.origin}${(room && room.urlPath) || `/sala/${code}`}`;
    const ok = await copyText(url);
    if (ok) {
      const text = room
        ? t('link.roomCopiedText', {
            name: localPrivateRoomName(room.ownerName),
            url: url.replace(/^https?:\/\//, ''),
          })
        : url;
      showToast('success', t('link.copiedTitle'), text, { icon: 'i-copy' });
    } else {
      showToast('error', t('link.copyFailedTitle'), t('link.copyManually', { url }));
    }
  }

  async function handleNativeShare() {
    if (typeof navigator.share !== 'function') return;
    const payload = buildSharePayload();
    try {
      await navigator.share({ title: payload.title, text: payload.text, url: payload.url });
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      showToast('error', t('room.shareFailedTitle'), t('room.shareFailedText'));
    }
  }

  function updateRoomErrorText() {
    if (!els || !els.roomErrorDesc) return;
    const shown = currentRoomCode || '';
    els.roomErrorDesc.textContent = shown
      ? t('room.notFoundDescCode', { code: shown })
      : t('room.notFoundDescNoCode');
  }

  function showRoomNotFound() {
    roomUnavailable = true;
    hideGameSheet();
    if (els.mainLayout) els.mainLayout.hidden = true;
    if (els.roomError) els.roomError.hidden = false;
    updateRoomErrorText();
    if (els.connPill) els.connPill.hidden = true;
    document.title = t('title.roomNotFound');
  }

  // ------------------------------------------------------------- minijuego en móvil

  /** El juego aparece en móvil cuando la persona ocupa el baño o está en la cola. */
  function gameIsActive(v) {
    return Boolean(v && (v.iAmOccupant || v.iAmQueued));
  }

  function createGameFrame() {
    const iframe = document.createElement('iframe');
    iframe.className = 'game-sheet__iframe';
    iframe.src = currentLang === 'es' ? '/juego/saltarin.html' : `/juego/saltarin.html?lang=${encodeURIComponent(currentLang)}`;
    iframe.title = t('game.title');
    iframe.setAttribute('allow', 'autoplay');
    iframe.setAttribute('aria-label', t('game.aria'));
    iframe.addEventListener('load', () => postGameLanguage());
    return iframe;
  }

  function showGameSheet() {
    if (!els || !els.gameSheet || gameVisible) return;
    gameVisible = true;
    els.gameSheet.hidden = false;
    document.body.classList.add('has-game-sheet');
    if (!gameIframe) {
      gameIframe = createGameFrame();
      els.gameFrameSlot.replaceChildren(gameIframe);
    }
  }

  function hideGameSheet() {
    if (!els || !els.gameSheet) return;
    if (!gameVisible && els.gameSheet.hidden) return;
    gameVisible = false;
    els.gameSheet.hidden = true;
    document.body.classList.remove('has-game-sheet');
    if (gameIframe) {
      // Quitar el iframe detiene el juego y su audio por completo.
      gameIframe.remove();
      gameIframe = null;
    }
    if (els.gameFrameSlot) els.gameFrameSlot.replaceChildren();
  }

  function dismissGameSheet() {
    gameDismissed = true;
    writeGameHidden(true);
    hideGameSheet();
    announce(t('announce.gameClosed'));
  }

  function syncGameSheet(v) {
    if (!els || !els.gameSheet) return;
    const active = gameIsActive(v || getView());

    if (!active) {
      // Al salir del baño o de la cola, el próximo ingreso volverá a mostrar el juego.
      if (gameDismissed) {
        gameDismissed = false;
        writeGameHidden(false);
      }
      hideGameSheet();
      return;
    }

    if (mobileGameQuery.matches && !gameDismissed) showGameSheet();
    else hideGameSheet();
  }

  function handleMobileGameChange() {
    if (!state || roomUnavailable) {
      hideGameSheet();
      return;
    }
    syncGameSheet(getView());
  }

  function updateDocumentTitle(v) {
    let title;
    if (v.myTurn) title = t('title.turn');
    else if (v.occupant) {
      title = v.iAmOccupant
        ? t('title.mine', { time: formatClock(v.elapsed) })
        : t('title.occupied');
    } else {
      title = v.queue.length > 0 ? t('title.freeQueue') : t('title.free');
    }
    if (document.title !== title) document.title = title;
  }

  function updateTimerDom(v) {
    if (!v.occupant) return;
    els.timerValue.textContent = formatClock(v.elapsed);
    const aria = formatElapsedForSpeech(v.elapsed);
    if (els.timerValue.getAttribute('aria-label') !== aria) {
      els.timerValue.setAttribute('aria-label', aria);
    }
    els.timerFill.style.width = `${Math.min(100, (v.elapsed / THRESHOLDS.overdue) * 100)}%`;
  }

  function render() {
    if (!state || !els) return;
    const v = getView();

    // ---------------------------------------------------------- héroe
    let theme = 'free';
    let chipText = t('state.availableChip');
    let eyebrow = t('state.roomEyebrow');
    let title = t('state.availableTitle');
    let desc = '';

    if (v.myTurn) {
      theme = 'turn';
      chipText = t('state.turnChip');
      eyebrow = t('state.turnEyebrow');
      title = t('state.turnTitle');
      desc = t('state.turnDesc');
    } else if (!v.occupant) {
      theme = 'free';
      chipText = t('state.availableChip');
      title = t('state.availableTitle');
      if (v.queue.length === 0) {
        desc = t('state.availableDescEmpty');
      } else if (v.iAmQueued) {
        desc = t('state.availableDescQueuedMine', { name: v.head.name, pos: v.myIndex + 1 });
      } else {
        desc = t('state.availableDescNext', { name: v.head.name });
      }
    } else {
      theme = 'busy';
      if (v.iAmOccupant) {
        chipText = t('state.occupiedByYouChip');
        if (v.level >= 21) {
          eyebrow = t('self.eyebrowOverdue');
          title = t('self.title21');
          desc = t('self.desc21');
        } else if (v.level >= 20) {
          eyebrow = t('self.eyebrow20');
          title = t('self.title20');
          desc = t('self.desc20');
        } else if (v.level >= 10) {
          eyebrow = t('self.eyebrow10');
          title = t('self.title10');
          desc = t('self.desc10');
        } else {
          eyebrow = t('self.eyebrowDefault');
          title = t('self.title0');
          desc = t('self.desc0');
        }
      } else {
        chipText = t('state.occupiedChip');
        eyebrow = v.level >= 21 ? t('state.occupiedEyebrowOverdue') : t('state.roomEyebrow');
        title = t('state.occupiedTitle');
        let base = t('state.occupiedBy', { name: v.occupant.name });
        if (v.iAmQueued) {
          base += t('state.youAreInQueuePos', { pos: v.myIndex + 1 });
        } else if (v.queue.length > 0) {
          base +=
            v.queue.length === 1
              ? t('state.peopleWaitingOne')
              : t('state.peopleWaitingMany', { count: v.queue.length });
        } else {
          base += t('state.joinHintOccupied');
        }
        desc = base;
      }
    }

    els.heroCard.dataset.theme = theme;
    els.heroCard.dataset.level = String(theme === 'busy' ? v.level : 0);
    els.chipText.textContent = chipText;
    els.eyebrow.textContent = eyebrow;
    els.title.textContent = title;
    els.desc.textContent = desc;

    // Chip del ocupante
    if (v.occupant) {
      els.occupantChip.hidden = false;
      els.occupantAvatar.textContent = initialsOf(v.occupant.name);
      els.occupantName.textContent = v.iAmOccupant
        ? t('timer.youSuffix', { name: v.occupant.name })
        : v.occupant.name;
    } else {
      els.occupantChip.hidden = true;
    }

    // Temporizador
    els.heroTimer.hidden = !v.occupant;
    if (v.occupant) {
      els.timerLabel.textContent = v.iAmOccupant ? t('timer.you') : t('timer.other');
      const chipLabels = {
        0: '',
        10: t('timer.chip10'),
        20: t('timer.chip20'),
        21: t('timer.chip21'),
      };
      els.timerChip.hidden = v.level === 0;
      if (v.level > 0) els.timerChip.textContent = chipLabels[v.level];
      updateTimerDom(v);
    } else {
      els.timerChip.hidden = true;
      els.timerFill.style.width = '0%';
    }
    updateHeroPoints(v);

    // Acciones y pista
    renderActions(computeActions(v));
    els.hint.textContent = computeHint(v);

    // Umbrales, cola, clasificación, sala y secciones de compartir
    renderThresholds(v);
    renderQueue(v);
    renderLeaderboard();
    renderRoomContext();
    renderPrivateSection();
    syncGameSheet(v);

    // Otros
    updateDocumentTitle(v);
    updateProfileUI();
    updateAlertsUI();

    lastRenderAt = Date.now();
  }

  function refreshHintOnly() {
    if (!state || !els) return;
    els.hint.textContent = computeHint(getView());
  }

  // ------------------------------------------------------------- avisos y alarmas

  function clearAlarmToasts() {
    for (const toast of alarmToasts) {
      if (toast && toast.isConnected) removeToast(toast, true);
    }
    alarmToasts.clear();
  }

  function ensureAlarmTurn(occupant) {
    const key = String(occupant.startedAt);
    if (!alarmTurn || alarmTurn.key !== key) {
      sounds.stopAlarm();
      clearAlarmToasts();
      alarmTurn = { key, fired: new Set() };
    }
    return alarmTurn;
  }

  /**
   * Dispara un nivel de alarma una sola vez por turno.
   * 10 -> un pitido de 5 s · 20 -> dos pitidos de 5 s · 21 -> alarma continua.
   */
  function triggerAlarm(level) {
    if (!state || !state.bathroom.occupied) return;
    const occupant = state.bathroom.occupant;
    if (!occupant || occupant.id !== clientId) return;

    const turn = ensureAlarmTurn(occupant);
    if (turn.fired.has(level)) return;

    for (const step of [10, 20, 21]) {
      if (step <= level) turn.fired.add(step);
    }

    // El aviso del tramo anterior deja paso al nuevo.
    clearAlarmToasts();

    if (level === 21) {
      sounds.startLongAlarm();
      showBrowserNotification(t('alarm.notif21Title'), t('alarm.notif21Text'), 'bano-libre-alarma-21');
      rememberAlarmToast(
        showToast('error', t('alarm.toast21Title'), t('alarm.toast21Text'), {
          duration: 9000,
        })
      );
    } else if (level === 20) {
      sounds.playBeeps(2);
      showBrowserNotification(t('alarm.notif20Title'), t('alarm.notif20Text'), 'bano-libre-alarma-20');
      rememberAlarmToast(
        showToast('info', t('alarm.toast20Title'), t('alarm.toast20Text'), {
          duration: 8000,
        })
      );
    } else if (level === 10) {
      sounds.playBeeps(1);
      showBrowserNotification(t('alarm.notif10Title'), t('alarm.notif10Text'), 'bano-libre-alarma-10');
      rememberAlarmToast(
        showToast('info', t('alarm.toast10Title'), t('alarm.toast10Text'), {
          duration: 7000,
        })
      );
    }
  }

  /** Los avisos de tiempo se cierran solos al marcar salida (o al cambiar de turno). */
  function rememberAlarmToast(toast) {
    if (!toast) return;
    toast.dataset.alarmToast = 'true';
    alarmToasts.add(toast);
  }

  /**
   * Comprueba el tiempo transcurrido y dispara lo que corresponda. Si la
   * pestaña se abrió tarde, solo suena el aviso del tramo actual (no todos).
   */
  function evaluateAlarms() {
    if (!state) return;
    const occupant = state.bathroom.occupied ? state.bathroom.occupant : null;

    if (!occupant || occupant.id !== clientId) {
      if (alarmTurn) {
        alarmTurn = null;
        sounds.stopAlarm();
        clearAlarmToasts();
      }
      return;
    }

    const turn = ensureAlarmTurn(occupant);
    const elapsed = Math.max(0, serverNow() - occupant.startedAt);
    const level = thresholdLevel(elapsed);
    if (level === 0) return;

    if (level === 21) {
      turn.fired.add(10);
      turn.fired.add(20);
      triggerAlarm(21);
    } else if (level === 20) {
      turn.fired.add(10);
      triggerAlarm(20);
    } else if (level === 10) {
      triggerAlarm(10);
    }
  }

  /** Evento `alarm` enviado por el servidor justo al cruzar cada umbral. */
  function handleAlarmEvent(data) {
    if (!data || !state) return;
    const occupant = state.bathroom.occupied ? state.bathroom.occupant : null;
    if (!occupant || occupant.id !== clientId) return;
    if (occupant.id !== data.occupantId || occupant.startedAt !== data.startedAt) return;

    const level = Number(data.level);
    if (![10, 20, 21].includes(level)) return;

    if (Number.isFinite(data.at)) serverOffset = data.at - Date.now();

    const turn = ensureAlarmTurn(occupant);
    if (level === 21) {
      turn.fired.add(10);
      turn.fired.add(20);
    } else if (level === 20) {
      turn.fired.add(10);
    }

    triggerAlarm(level);

    const v = getView();
    if (v.level !== renderedLevel()) render();
    updateTimerDom(v);
    updateHeroPoints(v);
  }

  // ------------------------------------------------------------- turno y estado

  function handleTurnTransition(v, initial) {
    if (initial) {
      wasMyTurn = v.myTurn;
      return;
    }

    if (v.myTurn && !wasMyTurn) {
      wasMyTurn = true;
      showTurnToast();
      sounds.playTurnChime();
      showBrowserNotification(t('turn.notifTitle'), t('turn.notifText'), 'bano-libre-turno');
      announce(t('announce.turn'));
    } else if (!v.myTurn && wasMyTurn) {
      wasMyTurn = false;
      hideTurnToast();
    } else {
      wasMyTurn = v.myTurn;
    }
  }

  function announceStateChange(previousState, v) {
    if (v.myTurn) return; // el turno tiene su propio anuncio

    const prevOcc = previousState.bathroom.occupied ? previousState.bathroom.occupant : null;

    if (prevOcc && !v.occupant) {
      announce(v.queue.length > 0 ? t('announce.freeNext', { name: v.head.name }) : t('announce.free'));
      return;
    }

    if (!prevOcc && v.occupant) {
      announce(
        v.iAmOccupant ? t('announce.youOccupied') : t('announce.occupiedBy', { name: v.occupant.name })
      );
      return;
    }

    const previousIds = new Set(previousState.queue.map((person) => person.id));
    const added = v.queue.filter((person) => !previousIds.has(person.id));
    if (added.length === 1) {
      const person = added[0];
      announce(
        person.id === clientId
          ? t('announce.joinedPos', { pos: v.myIndex + 1 })
          : t('announce.joinedOther', { name: person.name })
      );
      return;
    }

    if (v.queue.length < previousState.queue.length) {
      announce(t('announce.queueChanged'));
    }
  }

  function applyState(next, { initial = false } = {}) {
    if (!next || typeof next !== 'object' || !next.bathroom || !Array.isArray(next.queue)) return false;

    // Descarta estados atrasados del mismo servidor (p. ej. una respuesta HTTP
    // que llega después de un evento SSE más reciente).
    if (
      state &&
      next.instanceId &&
      state.instanceId === next.instanceId &&
      Number.isFinite(next.revision) &&
      Number.isFinite(state.revision) &&
      next.revision < state.revision
    ) {
      return false;
    }

    const previousState = state;
    state = next;
    if (Number.isFinite(next.serverNow)) serverOffset = next.serverNow - Date.now();

    const firstState = initial || !stateReceivedOnce;
    stateReceivedOnce = true;

    const v = getView();
    handleTurnTransition(v, firstState);
    render();
    evaluateAlarms();
    if (!firstState && previousState) announceStateChange(previousState, v);
    ensureSilentRegistration();
    return true;
  }

  function tick() {
    if (!state || !els) return;
    const v = getView();

    if (v.occupant) {
      evaluateAlarms();
      updateTimerDom(v);
      updateHeroPoints(v);
      updateDocumentTitle(v);
      if (v.level !== renderedLevel()) render();
    } else {
      evaluateAlarms();
    }

    if (
      Date.now() - lastRenderAt > REFRESH_META_MS &&
      !actionPending &&
      !els.nameDialog.open &&
      !els.confirmDialog.open
    ) {
      render();
    }
  }

  // ------------------------------------------------------------- API y acciones

  class ApiClientError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'ApiClientError';
      this.code = code || 'REQUEST_FAILED';
    }
  }

  async function apiRequest(path, body) {
    const options = { method: body === undefined ? 'GET' : 'POST', headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await fetch(path, options);
    } catch {
      throw new ApiClientError(t('error.network'), 'NETWORK');
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || !payload || payload.ok === false) {
      const code = (payload && payload.code) || 'HTTP_ERROR';
      throw new ApiClientError((payload && payload.error) || t('error.generic'), code);
    }

    return payload;
  }

  async function fetchInitialState() {
    try {
      const data = await apiRequest(withRoomQuery('/api/state'));
      applyState(data, { initial: true });
      return { ok: true };
    } catch (error) {
      if (error && (error.code === 'ROOM_NOT_FOUND' || error.code === 'INVALID_ROOM')) {
        return { ok: false, code: 'ROOM_NOT_FOUND', message: error.message };
      }
      return { ok: false, code: (error && error.code) || 'NETWORK' };
    }
  }

  // ------------------------------------------------------------- registro de usuario

  function isRegisteredInState() {
    return Boolean(
      state && Array.isArray(state.leaderboard) && state.leaderboard.some((entry) => entry.id === clientId)
    );
  }

  /** Registra al usuario o cambia su nombre en el servidor; conserva sus puntos. */
  async function registerIdentity(name) {
    const result = await apiRequest('/api/register', withRoom({ clientId, name }));
    autoRegisterAttempt = null;
    if (result && result.state) applyState(result.state);
    return result;
  }

  /**
   * Si el navegador ya tenía un nombre guardado pero el servidor no conoce a
   * este dispositivo (primer arranque tras la actualización, estado reiniciado,
   * etc.), lo registra en segundo plano. Si el nombre está ocupado, pide otro.
   */
  function ensureSilentRegistration() {
    if (!state || !myName || isRegisteredInState()) return;
    if (els && els.nameDialog && els.nameDialog.open) return;

    const key = `${state.instanceId}|${myName}`;
    if (autoRegisterAttempt === key) return;
    autoRegisterAttempt = key;

    apiRequest('/api/register', withRoom({ clientId, name: myName }))
      .then((result) => {
        if (result && result.state) applyState(result.state);
      })
      .catch((error) => {
        if (error && (error.code === 'NAME_TAKEN' || error.code === 'INVALID_NAME')) {
          openNameDialog({ required: true, prefill: myName, error: errorMessage(error, 'name.errorSave') });
        } else {
          autoRegisterAttempt = null;
        }
      });
  }

  /** Garantiza que el dispositivo esté registrado antes de ejecutar una acción. */
  async function ensureRegistered() {
    if (isRegisteredInState()) return true;
    try {
      await registerIdentity(myName);
      return true;
    } catch (error) {
      if (error && (error.code === 'NAME_TAKEN' || error.code === 'INVALID_NAME')) {
        openNameDialog({ required: true, prefill: myName, error: errorMessage(error, 'name.errorSave') });
      } else {
        showToast('error', t('toast.networkErrorTitle'), errorMessage(error, 'toast.actionFailedText'));
      }
      return false;
    }
  }

  async function runAction(action) {
    if (actionPending) return;
    void armAudio();

    if (!myName) {
      openNameDialog({ required: true });
      return;
    }

    const ready = await ensureRegistered();
    if (!ready) return;

    const view = getView();

    if (action === 'leave') {
      const confirmed = await askConfirm({
        title: t('confirm.leaveTitle'),
        message: t('confirm.leaveMsg'),
        confirmLabel: t('confirm.leaveOk'),
      });
      if (!confirmed) return;
    } else if (action === 'force-exit') {
      if (!view.occupant) return;
      const confirmed = await askConfirm({
        title: t('confirm.forceTitle'),
        message: t('confirm.forceMsg', { name: view.occupant.name }),
        confirmLabel: t('confirm.forceOk'),
        danger: true,
      });
      if (!confirmed) return;
    } else if (action === 'skip-head') {
      if (!view.head) return;
      const confirmed = await askConfirm({
        title: t('confirm.skipTitle', { name: view.head.name }),
        message: t('confirm.skipMsg'),
        confirmLabel: t('confirm.skipOk'),
        danger: true,
      });
      if (!confirmed) return;
    }

    const requests = {
      occupy: { path: '/api/occupy', body: withRoom({ clientId }) },
      join: { path: '/api/queue', body: withRoom({ clientId }) },
      leave: { path: '/api/leave', body: withRoom({ clientId }) },
      exit: { path: '/api/exit', body: withRoom({ clientId }) },
      'force-exit': { path: '/api/exit', body: withRoom({ clientId }) },
      'skip-head': { path: '/api/skip-head', body: withRoom({ clientId }) },
    };

    const request = requests[action];
    if (!request) return;

    actionPending = action;
    render();

    try {
      const result = await apiRequest(request.path, request.body);
      actionPending = null;

      if (result && result.state) applyState(result.state);
      else render();

      if (action === 'occupy' && result.occupied) {
        sounds.stopChime();
      } else if (action === 'join' && result.joined) {
        const current = getView();
        const text =
          current.myIndex >= 0
            ? t('toast.joinedTextPos', { pos: current.myIndex + 1 })
            : t('toast.joinedText');
        showToast('success', t('toast.joinedTitle'), text);
      } else if (action === 'leave' && result.left) {
        showToast('info', t('toast.leftTitle'), t('toast.leftText'));
      } else if (action === 'exit' && result && !result.forced && !result.alreadyFree) {
        const earned = Number(result.pointsEarned) || 0;
        const total = Number.isFinite(result.totalPoints) ? result.totalPoints : null;
        if (earned > 0) {
          const extra = total !== null ? t('toast.pointsTotal', { total: pointsWord(total) }) : '';
          showToast(
            'success',
            t('toast.pointsEarnedTitle', { points: pointsWord(earned) }),
            t('toast.pointsEarnedText', { extra }),
            {
              icon: 'i-star',
              duration: 6000,
            }
          );
        } else {
          const elapsed = Number(result.elapsedMs);
          const tooShort = Number.isFinite(elapsed) && elapsed < minPointsUseMs();
          showToast(
            'info',
            t('toast.noPointsTitle'),
            tooShort ? t('toast.noPointsShort') : t('toast.noPointsLate')
          );
        }
      } else if (action === 'force-exit' && result.forced) {
        showToast('success', t('toast.freedTitle'), t('toast.freedText'));
      } else if (action === 'skip-head' && result.skipped) {
        const who = result.skippedClient && result.skippedClient.name ? result.skippedClient.name : t('toast.skippedUnknown');
        showToast('info', t('toast.skippedTitle'), t('toast.skippedText', { name: who }));
      }
    } catch (error) {
      actionPending = null;
      render();
      showToast('error', t('toast.actionFailedTitle'), errorMessage(error, 'toast.actionFailedText'));

      const code = error && error.code;
      if (
        ['BATHROOM_FREE', 'OCCUPIED', 'NOT_YOUR_TURN', 'ALREADY_OCCUPANT', 'CANNOT_SKIP_SELF', 'NOT_REGISTERED'].includes(
          code
        )
      ) {
        fetchInitialState();
      }
    }
  }

  // ------------------------------------------------------------- diálogos

  function showNameError(message) {
    els.nameError.textContent = message;
    els.nameError.hidden = false;
    els.nameInput.setAttribute('aria-invalid', 'true');
  }

  function clearNameError() {
    els.nameError.hidden = true;
    els.nameError.textContent = '';
    els.nameInput.removeAttribute('aria-invalid');
  }

  function updateNameCounter() {
    if (!els || !els.nameCounter) return;
    const length = Array.from(normalizeName(els.nameInput.value)).length;
    els.nameCounter.textContent = `${length}/${MAX_NAME_LENGTH}`;
    els.nameCounter.classList.toggle('is-over', length > MAX_NAME_LENGTH);
  }

  /** Pinta los textos del diálogo de nombre según el idioma y su modo actual. */
  function paintNameDialog() {
    if (!els || !els.nameDialog) return;
    const required = nameDialogMeta.required;
    if (nameDialogMeta.conflict) {
      els.nameEyebrow.textContent = t('name.eyebrowConflict');
      els.nameTitle.textContent = t('name.titleConflict');
      els.nameDesc.textContent = t('name.descConflict');
    } else if (required) {
      els.nameEyebrow.textContent = t('name.eyebrowStart');
      els.nameTitle.textContent = t('name.titleStart');
      els.nameDesc.textContent = t('name.descStart');
    } else {
      els.nameEyebrow.textContent = t('name.eyebrowProfile');
      els.nameTitle.textContent = t('name.titleEdit');
      els.nameDesc.textContent = t('name.descEdit');
    }

    els.nameCancel.textContent = t('name.cancel');
    els.nameSubmitLabel.textContent = required ? t('name.continue') : t('name.save');
    els.nameInput.placeholder = t('name.placeholder');
    els.nameLabel.textContent = t('name.label');
    els.nameCancel.hidden = required;
  }

  function openNameDialog({ required = false, prefill = null, error = null } = {}) {
    if (!els || els.nameDialog.open) return;
    nameDialogRequired = Boolean(required) || !myName;
    nameDialogMeta = { required: nameDialogRequired, conflict: Boolean(error) && nameDialogRequired };

    paintNameDialog();
    els.nameInput.value = prefill != null ? prefill : myName || '';
    els.nameSubmit.disabled = false;
    els.nameCancel.disabled = false;
    clearNameError();
    updateNameCounter();
    if (error) showNameError(error);

    els.nameDialog.showModal();
    window.setTimeout(() => {
      els.nameInput.focus();
      els.nameInput.select();
    }, 30);
  }

  function closeNameDialog() {
    if (nameDialogRequired) return;
    if (els.nameDialog.open) els.nameDialog.close();
  }

  async function handleNameSubmit(event) {
    event.preventDefault();
    clearNameError();

    const name = normalizeName(els.nameInput.value);
    if (!name) {
      showNameError(t('name.errorEmpty'));
      els.nameInput.focus();
      return;
    }
    if (Array.from(name).length > MAX_NAME_LENGTH) {
      showNameError(t('name.errorTooLong', { max: MAX_NAME_LENGTH }));
      els.nameInput.focus();
      return;
    }

    const previousName = myName;
    els.nameSubmit.disabled = true;
    els.nameCancel.disabled = true;

    try {
      await registerIdentity(name);

      myName = name;
      storage.set(STORAGE_KEYS.name, myName);
      updateProfileUI();
      if (els.nameDialog.open) els.nameDialog.close();
      render();

      if (!previousName) {
        showToast('success', t('name.helloTitle', { name: myName }), t('name.helloText'), { icon: 'i-check' });
      } else if (previousName !== myName) {
        showToast('success', t('name.updatedTitle'), t('name.updatedText', { name: myName }), { icon: 'i-check' });
      }
    } catch (error) {
      if (error && error.code === 'NAME_TAKEN' && nameDialogRequired) {
        nameDialogMeta = { required: true, conflict: true };
        paintNameDialog();
      }
      showNameError(errorMessage(error, 'name.errorSave'));
      els.nameInput.focus();
      els.nameInput.select();
    } finally {
      els.nameSubmit.disabled = false;
      els.nameCancel.disabled = false;
    }
  }

  function settleConfirm(result) {
    const resolve = confirmResolver;
    confirmResolver = null;
    if (els.confirmDialog.open) els.confirmDialog.close();
    if (resolve) resolve(result);
  }

  function askConfirm({ title, message, confirmLabel, cancelLabel = null, danger = false }) {
    return new Promise((resolve) => {
      if (confirmResolver) settleConfirm(false);
      confirmResolver = resolve;

      els.confirmTitle.textContent = title;
      els.confirmDesc.textContent = message;
      els.confirmOk.textContent = confirmLabel || t('confirm.ok');
      els.confirmCancel.textContent = cancelLabel || t('confirm.cancel');
      els.confirmOk.classList.toggle('btn-danger', Boolean(danger));
      els.confirmOk.classList.toggle('btn-primary', !danger);

      els.confirmDialog.showModal();
      window.setTimeout(() => els.confirmCancel.focus(), 25);
    });
  }

  // ------------------------------------------------------------- conexión SSE

  function setConnection(status) {
    currentConnectionStatus = status;
    if (!els) return;
    els.connPill.dataset.state = status;
    els.connText.textContent =
      status === 'online' ? t('conn.online') : status === 'offline' ? t('conn.offline') : t('conn.connecting');
  }

  /** Cambia el idioma de toda la interfaz sin recargar ni perder el estado. */
  function setLanguage(lang) {
    if (!SUPPORTED_LANGS.includes(lang)) return;
    if (lang === currentLang) {
      applyStaticTranslations();
      return;
    }

    currentLang = lang;
    storage.set(LANG_STORAGE_KEY, currentLang);
    applyStaticTranslations();

    if (els) {
      if (els.nameDialog && els.nameDialog.open) {
        paintNameDialog();
        if (els.nameError && !els.nameError.hidden) {
          // Vuelve a calcular el error visible en el nuevo idioma.
          const raw = normalizeName(els.nameInput.value);
          if (!raw) showNameError(t('name.errorEmpty'));
          else if (Array.from(raw).length > MAX_NAME_LENGTH) {
            showNameError(t('name.errorTooLong', { max: MAX_NAME_LENGTH }));
          } else if (nameDialogMeta.conflict) {
            showNameError(t('error.NAME_TAKEN'));
          } else {
            clearNameError();
          }
        }
      }
      clearRegularToasts();
      updateProfileUI();
      updateAlertsUI();
      setConnection(currentConnectionStatus);
      if (turnToastEl) showTurnToast();

      if (roomUnavailable) {
        updateRoomErrorText();
        document.title = t('title.roomNotFound');
      } else if (state) {
        render();
      } else {
        document.title = t('meta.title');
      }
      postGameLanguage();
    }

    announce(t('announce.langChanged'));
  }

  function startPollingFallback() {
    setConnection('offline');
    const poll = async () => {
      try {
        const data = await apiRequest(withRoomQuery('/api/state'));
        setConnection('online');
        applyState(data);
      } catch {
        setConnection('offline');
      }
    };
    void poll();
    window.setInterval(poll, 2000);
  }

  function connectEvents() {
    if (!('EventSource' in window)) {
      startPollingFallback();
      return;
    }

    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        /* ignorar */
      }
    }

    eventSource = new EventSource(withRoomQuery('/api/events'));

    eventSource.onopen = () => {
      setConnection('online');
    };

    eventSource.addEventListener('state', (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      setConnection('online');
      applyState(data);
    });

    eventSource.addEventListener('alarm', (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      handleAlarmEvent(data);
    });

    eventSource.onerror = () => {
      setConnection('offline');
    };
  }

  // ------------------------------------------------------------- inicialización

  function cacheDom() {
    const byId = (id) => document.getElementById(id);
    els = {
      connPill: byId('conn-pill'),
      connText: byId('conn-text'),
      alertsBtn: byId('alerts-btn'),
      alertsLabel: byId('alerts-label'),
      alertsIconUse: byId('alerts-icon-use'),
      profileBtn: byId('profile-btn'),
      profileAvatar: byId('profile-avatar'),
      profileName: byId('profile-name'),
      profileSr: byId('profile-sr'),

      mainLayout: byId('main-layout'),
      roomContext: byId('room-context'),
      roomContextName: byId('room-context-name'),
      roomContextCode: byId('room-context-code'),
      copyRoomCode: byId('copy-room-code'),
      roomError: byId('room-error'),
      roomErrorDesc: byId('room-error-desc'),

      gameSheet: byId('game-sheet'),
      gameFrameSlot: byId('game-frame-slot'),
      gameClose: byId('game-close'),

      heroCard: byId('hero-card'),
      chipText: byId('status-chip-text'),
      occupantChip: byId('occupant-chip'),
      occupantAvatar: byId('occupant-avatar'),
      occupantName: byId('occupant-name'),
      eyebrow: byId('hero-eyebrow'),
      title: byId('hero-title'),
      desc: byId('hero-desc'),
      heroTimer: byId('hero-timer'),
      timerLabel: byId('timer-label'),
      timerChip: byId('timer-chip'),
      timerValue: byId('timer-value'),
      timerFill: byId('timer-fill'),
      heroPoints: byId('hero-points'),
      heroPointsText: byId('hero-points-text'),
      heroActions: byId('hero-actions'),
      hint: byId('hero-hint'),

      queueCount: byId('queue-count'),
      queueList: byId('queue-list'),
      queueEmpty: byId('queue-empty'),
      queueNote: byId('queue-note'),
      queueNoteText: byId('queue-note-text'),

      leaderboardCount: byId('leaderboard-count'),
      leaderboardEyebrow: byId('leaderboard-eyebrow'),
      leaderboardDesc: byId('leaderboard-desc'),
      leaderboardTableWrap: byId('leaderboard-table-wrap'),
      leaderboardBody: byId('leaderboard-body'),
      leaderboardEmpty: byId('leaderboard-empty'),
      myPoints: byId('my-points'),
      myRank: byId('my-rank'),
      myPointsTotal: byId('my-points-total'),
      myPointsDetail: byId('my-points-detail'),

      shareCard: byId('compartir'),
      shareTitle: byId('share-title'),
      shareDesc: byId('share-desc'),
      shareUrl: byId('share-url'),
      shareCopyInline: byId('share-copy-inline'),
      shareWhatsapp: byId('share-whatsapp'),
      shareX: byId('share-x'),
      shareFacebook: byId('share-facebook'),
      shareTelegram: byId('share-telegram'),
      shareLinkedin: byId('share-linkedin'),
      shareEmail: byId('share-email'),
      shareCopy: byId('share-copy'),
      shareNative: byId('share-native'),

      createRoomBtn: byId('create-room-btn'),
      createRoomLabel: byId('create-room-label'),
      joinRoomForm: byId('join-room-form'),
      joinRoomInput: byId('join-room-input'),
      myRoomsCount: byId('my-rooms-count'),
      myRoomsList: byId('my-rooms-list'),
      myRoomsEmpty: byId('my-rooms-empty'),

      announcer: byId('sr-announcer'),
      toastStack: byId('toast-stack'),

      nameDialog: byId('name-dialog'),
      nameForm: byId('name-form'),
      nameEyebrow: byId('name-dialog-eyebrow'),
      nameTitle: byId('name-dialog-title'),
      nameDesc: byId('name-dialog-desc'),
      nameLabel: document.querySelector('label[for="name-input"]'),
      nameInput: byId('name-input'),
      nameCounter: byId('name-counter'),
      nameError: byId('name-error'),
      nameCancel: byId('name-cancel'),
      nameSubmit: byId('name-submit'),
      nameSubmitLabel: byId('name-submit-label'),

      confirmDialog: byId('confirm-dialog'),
      confirmForm: byId('confirm-form'),
      confirmTitle: byId('confirm-title'),
      confirmDesc: byId('confirm-desc'),
      confirmCancel: byId('confirm-cancel'),
      confirmOk: byId('confirm-ok'),
    };
    thresholdCards = [...document.querySelectorAll('.threshold-card')];
  }

  function bindEvents() {
    els.heroActions.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button || button.disabled) return;
      void runAction(button.dataset.action);
    });

    els.alertsBtn.addEventListener('click', () => {
      void handleAlertsClick();
    });

    document.querySelectorAll('.lang-btn').forEach((button) => {
      button.addEventListener('click', () => setLanguage(button.dataset.lang));
    });

    els.profileBtn.addEventListener('click', () => openNameDialog({ required: false }));

    // Baños privados
    els.createRoomBtn.addEventListener('click', () => {
      void createPrivateRoom();
    });
    els.joinRoomForm.addEventListener('submit', handleJoinRoomSubmit);
    els.joinRoomInput.addEventListener('input', () => {
      const clean = els.joinRoomInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (els.joinRoomInput.value !== clean) els.joinRoomInput.value = clean;
    });
    els.copyRoomCode.addEventListener('click', () => {
      void handleCopyRoomCode();
    });
    els.myRoomsList.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-copy-room]');
      if (button) void copyRoomLink(button.dataset.copyRoom);
    });

    // Minijuego en móvil
    els.gameClose.addEventListener('click', dismissGameSheet);
    if (typeof mobileGameQuery.addEventListener === 'function') {
      mobileGameQuery.addEventListener('change', handleMobileGameChange);
    } else if (typeof mobileGameQuery.addListener === 'function') {
      mobileGameQuery.addListener(handleMobileGameChange);
    }

    // Compartir
    els.shareCopy.addEventListener('click', () => {
      void handleCopyShareLink();
    });
    els.shareCopyInline.addEventListener('click', () => {
      void handleCopyShareLink();
    });
    els.shareNative.addEventListener('click', () => {
      void handleNativeShare();
    });

    els.nameForm.addEventListener('submit', (event) => {
      void handleNameSubmit(event);
    });
    els.nameInput.addEventListener('input', () => {
      clearNameError();
      updateNameCounter();
    });
    els.nameCancel.addEventListener('click', closeNameDialog);
    els.nameDialog.addEventListener('cancel', (event) => {
      if (nameDialogRequired) event.preventDefault();
    });
    els.nameDialog.addEventListener('click', (event) => {
      if (event.target === els.nameDialog && !nameDialogRequired) closeNameDialog();
    });
    els.nameDialog.addEventListener('close', () => {
      ensureSilentRegistration();
    });

    els.confirmForm.addEventListener('submit', (event) => {
      event.preventDefault();
      settleConfirm(true);
    });
    els.confirmCancel.addEventListener('click', () => settleConfirm(false));
    els.confirmDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      settleConfirm(false);
    });
    els.confirmDialog.addEventListener('click', (event) => {
      if (event.target === els.confirmDialog) settleConfirm(false);
    });

    // Cualquier primer gesto habilita el audio (sin re-renderizar botones:
    // así no se pierde el clic que el usuario acaba de hacer).
    document.addEventListener('pointerdown', () => void armAudio(), { capture: true, passive: true });
    document.addEventListener('keydown', () => void armAudio(), { capture: true });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        updateAlertsUI();
        if (!state && !roomUnavailable) void fetchInitialState();
        tick();
      }
    });

    window.addEventListener('focus', () => {
      updateAlertsUI();
    });
  }

  async function init() {
    cacheDom();
    applyStaticTranslations();
    bindEvents();
    updateProfileUI();
    updateAlertsUI();
    render();
    setConnection('connecting');
    if (!state && !roomUnavailable) document.title = t('meta.title');

    // Primero se comprueba que la sala existe (si es una URL /sala/CODIGO).
    const initial = await fetchInitialState();
    if (initial && initial.code === 'ROOM_NOT_FOUND') {
      showRoomNotFound();
      return;
    }

    if (!myName) openNameDialog({ required: true });

    connectEvents();
    window.setInterval(tick, 250);
    void loadMyRooms();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
