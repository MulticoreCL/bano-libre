'use strict';

/**
 * Baño Libre · servidor local sin dependencias externas.
 *
 * - Sirve la interfaz web en el puerto indicado (0.0.0.0 por defecto).
 * - Mantiene el estado del baño y la lista de espera.
 * - Sincroniza a todos los clientes con Server-Sent Events (SSE).
 * - Programa los avisos de 10, 20 y 21 minutos para el ocupante actual.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_DATA_FILE = path.join(__dirname, 'data', 'state.json');
const DEFAULT_PORT = 3000;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_NAME_LENGTH = 15;
const EARLY_EXIT_TARGET_MINUTES = 10;
const POINTS_PER_MINUTE = 1;
const MIN_POINTS_USE_MS = 60_000;
const ROOM_CODE_LENGTH = 6;
// Alfabeto sin caracteres ambiguos (0/O, 1/I): 32^6 combinaciones alfanuméricas.
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_PATTERN = /^[A-Z0-9]{6}$/;
const MAX_ROOMS_PER_OWNER = 10;
const MAX_ROOM_NAME_LENGTH = 60;
const PUBLIC_ROOM_KEY = 'public';
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const HEARTBEAT_MS = 20_000;
const SSE_RETRY_MS = 2_500;

const DEFAULT_THRESHOLDS = Object.freeze([
  { level: 10, afterMs: 10 * 60 * 1000 },
  { level: 20, afterMs: 20 * 60 * 1000 },
  { level: 21, afterMs: 21 * 60 * 1000 },
]);

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
});

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** Limpia espacios y caracteres invisibles; no aplica todavía el límite de longitud. */
function sanitizeNameBase(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanName(raw) {
  const name = sanitizeNameBase(raw);
  if (!name) return null;
  if (Array.from(name).length > MAX_NAME_LENGTH) return null;
  return name;
}

/**
 * Clave para comparar nombres: sin distinguir mayúsculas, acentos ni espacios
 * repetidos. «Ana», «ana» y «Ána» se consideran el mismo nombre.
 */
function nameKey(raw) {
  return sanitizeNameBase(raw)
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

/**
 * Puntos por salir antes de los 10 minutos, solo si se ha usado el baño al
 * menos 1 minuto. A partir del minuto 1 se parte de 10 puntos y se pierde 1
 * por cada minuto completo dentro: 1:00–1:59 da 9 pts, 7:xx da 3 pts,
 * 9:xx da 1 pt y desde 10:00 no se gana nada. Menos de 1 minuto da 0 pts.
 */
function pointsForExit(elapsedMs) {
  const ms = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  if (ms < MIN_POINTS_USE_MS) return 0;
  const minutesUsed = Math.floor(ms / 60_000);
  return Math.max(0, EARLY_EXIT_TARGET_MINUTES - minutesUsed) * POINTS_PER_MINUTE;
}

function cleanRoomName(raw) {
  const base = sanitizeNameBase(raw);
  if (!base) return null;
  return Array.from(base).slice(0, MAX_ROOM_NAME_LENGTH).join('').trim() || null;
}

/**
 * Interpreta el parámetro `room` de la API: vacío, null o «public» equivalen
 * al baño público; cualquier otra cosa es un código de sala (en mayúsculas).
 */
function parseRoomParam(raw) {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!value || value.toLowerCase() === 'public') return null;
  return value.toUpperCase();
}

/** Código aleatorio de 6 caracteres alfanuméricos, único entre las salas. */
function generateRoomCode(existingCodes = new Set()) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
    }
    if (!existingCodes.has(code)) return code;
  }
  throw new Error('No se pudo generar un código de sala único.');
}

function isClientId(value) {
  return typeof value === 'string' && CLIENT_ID_PATTERN.test(value);
}

function requireClientId(body) {
  if (!isPlainObject(body) || !isClientId(body.clientId)) {
    throw new ApiError(400, 'INVALID_CLIENT', 'Identificador de cliente no válido.');
  }
  return body.clientId;
}

function requireName(body) {
  const name = cleanName(body && body.name);
  if (!name) {
    throw new ApiError(
      400,
      'INVALID_NAME',
      `El nombre es obligatorio y no puede superar los ${MAX_NAME_LENGTH} caracteres.`
    );
  }
  return name;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptyState() {
  return { occupant: null, queue: [], users: [], rooms: [] };
}

/**
 * Sanea el contenido de un baño (público o privado): usuarios con sus puntos,
 * ocupante y cola. Migra datos antiguos sin fichas de usuario y deduplica
 * nombres recortándolos a 15 caracteres.
 */
function sanitizeRoomData(raw, now) {
  const data = { occupant: null, queue: [], users: [] };
  if (!isPlainObject(raw)) return data;

  const usersById = new Map();
  const usedKeys = new Set();

  function loadedName(rawName) {
    const base = sanitizeNameBase(rawName);
    if (!base) return null;
    return Array.from(base).slice(0, MAX_NAME_LENGTH).join('').trim() || null;
  }

  function uniqueLoadedName(rawName) {
    const base = loadedName(rawName);
    if (!base) return null;
    const baseChars = Array.from(base);
    let candidate = base;
    let suffixNumber = 2;
    while (usedKeys.has(nameKey(candidate))) {
      const suffix = ` ${suffixNumber}`;
      const room = Math.max(1, MAX_NAME_LENGTH - Array.from(suffix).length);
      candidate = `${baseChars.slice(0, room).join('').trim()}${suffix}`;
      suffixNumber += 1;
    }
    usedKeys.add(nameKey(candidate));
    return candidate;
  }

  function ensureUser(id, rawName, rawPoints, rawEarlyExits, rawCreatedAt, rawUpdatedAt) {
    if (!isClientId(id)) return null;
    if (usersById.has(id)) return usersById.get(id);
    const name = uniqueLoadedName(rawName);
    if (!name) return null;

    const points = Number.isFinite(rawPoints) ? Math.max(0, Math.floor(rawPoints)) : 0;
    const earlyExits = Number.isFinite(rawEarlyExits) ? Math.max(0, Math.floor(rawEarlyExits)) : 0;
    const createdAt = Number.isFinite(rawCreatedAt) && rawCreatedAt > 0 ? rawCreatedAt : now();
    const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : createdAt;

    const user = { id, name, points, earlyExits, createdAt, updatedAt };
    data.users.push(user);
    usersById.set(id, user);
    return user;
  }

  // 1. Fichas de usuario ya guardadas (con sus puntos).
  if (Array.isArray(raw.users)) {
    for (const item of raw.users) {
      if (!isPlainObject(item)) continue;
      ensureUser(item.id, item.name, item.points, item.earlyExits, item.createdAt, item.updatedAt);
    }
  }

  // 2. Ocupante y cola activos; si no tenían ficha (estado antiguo), se crea.
  const activeIds = new Set();

  const occ = raw.occupant;
  if (isPlainObject(occ) && isClientId(occ.id) && Number.isFinite(occ.startedAt) && occ.startedAt > 0) {
    const user = usersById.get(occ.id) || ensureUser(occ.id, occ.name, 0, 0, now(), now());
    if (user) {
      data.occupant = { id: occ.id, name: user.name, startedAt: occ.startedAt };
      activeIds.add(occ.id);
    }
  }

  if (Array.isArray(raw.queue)) {
    for (const item of raw.queue) {
      if (!isPlainObject(item) || !isClientId(item.id) || activeIds.has(item.id)) continue;
      const user = usersById.get(item.id) || ensureUser(item.id, item.name, 0, 0, now(), now());
      if (!user) continue;
      const joinedAt = Number.isFinite(item.joinedAt) && item.joinedAt > 0 ? item.joinedAt : now();
      data.queue.push({ id: item.id, name: user.name, joinedAt });
      activeIds.add(item.id);
    }
  }

  return data;
}

/**
 * Carga y sanea el estado guardado en disco. Si no existe o está roto, empieza
 * limpio. El estado incluye el baño público (campos raíz) y las salas privadas
 * permanentes en `rooms`.
 */
function loadState(dataFile, now, logger) {
  if (!dataFile) return emptyState();

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn(`[baño-libre] No se pudo leer ${dataFile}; se empieza con el estado vacío.`);
    }
    return emptyState();
  }

  if (!isPlainObject(raw)) return emptyState();

  const globalData = sanitizeRoomData(raw, now);
  const state = { ...globalData, rooms: [] };

  if (Array.isArray(raw.rooms)) {
    const usedCodes = new Set();
    for (const rawRoom of raw.rooms) {
      if (!isPlainObject(rawRoom) || !isClientId(rawRoom.ownerId)) continue;
      const code = typeof rawRoom.code === 'string' ? rawRoom.code.trim().toUpperCase() : '';
      if (!ROOM_CODE_PATTERN.test(code) || usedCodes.has(code)) continue;

      const data = sanitizeRoomData(rawRoom, now);
      const ownerId = rawRoom.ownerId;
      let owner = data.users.find((user) => user.id === ownerId) || null;

      if (!owner) {
        const baseOwner =
          Array.from(sanitizeNameBase(rawRoom.ownerName || rawRoom.name || 'Dueño'))
            .slice(0, MAX_NAME_LENGTH)
            .join('')
            .trim() || 'Dueño';
        const keys = new Set(data.users.map((user) => nameKey(user.name)));
        const baseChars = Array.from(baseOwner);
        let candidate = baseOwner;
        let suffixNumber = 2;
        while (keys.has(nameKey(candidate))) {
          const suffix = ` ${suffixNumber}`;
          const room = Math.max(1, MAX_NAME_LENGTH - Array.from(suffix).length);
          candidate = `${baseChars.slice(0, room).join('').trim()}${suffix}`;
          suffixNumber += 1;
        }
        const timestamp = now();
        owner = { id: ownerId, name: candidate, points: 0, earlyExits: 0, createdAt: timestamp, updatedAt: timestamp };
        data.users.push(owner);
      }

      usedCodes.add(code);
      state.rooms.push({
        code,
        name: cleanRoomName(rawRoom.name) || `Baño privado de ${owner.name}`,
        ownerId,
        ownerName: owner.name,
        createdAt: Number.isFinite(rawRoom.createdAt) && rawRoom.createdAt > 0 ? rawRoom.createdAt : now(),
        occupant: data.occupant,
        queue: data.queue,
        users: data.users,
      });
    }
  }

  return state;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(text);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) {
        reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', 'La petición es demasiado grande.'));
        return;
      }
      if (total === 0) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new ApiError(400, 'INVALID_JSON', 'El cuerpo de la petición no es JSON válido.'));
        return;
      }
      if (!isPlainObject(parsed)) {
        reject(new ApiError(400, 'INVALID_BODY', 'El cuerpo de la petición debe ser un objeto JSON.'));
        return;
      }
      resolve(parsed);
    });

    req.on('error', () => {
      reject(new ApiError(400, 'BAD_REQUEST', 'No se pudo leer la petición.'));
    });
  });
}

/**
 * Crea la aplicación (estado, acciones, SSE y servidor HTTP) sin abrir el puerto.
 * Opciones útiles para pruebas: dataFile (null = sin persistencia), thresholds, logger, now.
 */
function createApp(options = {}) {
  const dataFile = options.dataFile === undefined ? DEFAULT_DATA_FILE : options.dataFile;
  const thresholds = (options.thresholds || DEFAULT_THRESHOLDS).map((t) => ({
    level: t.level,
    afterMs: t.afterMs,
  }));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const logger = options.logger || console;

  const state = loadState(dataFile, now, logger);
  const instanceId = typeof options.instanceId === 'string' ? options.instanceId : crypto.randomUUID();
  const sseClients = new Map(); // res -> roomKey
  const alarmTimers = new Map(); // roomKey -> Map(level -> timer)
  let revision = 0;
  let updatedAt = now();
  let closed = false;

  /** Clave interna de una sala: «public» para el baño público o el código de la privada. */
  function roomKey(room) {
    return room === state ? PUBLIC_ROOM_KEY : room.code;
  }

  /** Resuelve el parámetro `room` de la API a la sala correspondiente. */
  function resolveRoom(rawCode) {
    const code = parseRoomParam(rawCode);
    if (code === null) return state;
    if (!ROOM_CODE_PATTERN.test(code)) {
      throw new ApiError(404, 'ROOM_NOT_FOUND', 'El baño privado no existe o el código no es válido.');
    }
    const room = state.rooms.find((item) => item.code === code);
    if (!room) {
      throw new ApiError(404, 'ROOM_NOT_FOUND', 'El baño privado no existe o el código no es válido.');
    }
    return room;
  }

  function roomMeta(room) {
    if (room === state) {
      return {
        code: null,
        scope: 'public',
        name: 'Baño público',
        ownerName: null,
        createdAt: null,
        urlPath: '/',
      };
    }
    return {
      code: room.code,
      scope: 'private',
      name: room.name,
      ownerName: room.ownerName,
      createdAt: room.createdAt,
      urlPath: `/sala/${room.code}`,
    };
  }

  function findUserById(room, id) {
    return room.users.find((user) => user.id === id) || null;
  }

  /** Devuelve el usuario de la sala que ya usa esa clave de nombre (excluyendo opcionalmente a uno). */
  function findNameOwner(room, key, exceptId = null) {
    return room.users.find((user) => user.id !== exceptId && nameKey(user.name) === key) || null;
  }

  function requireRegistered(room, clientId) {
    const user = findUserById(room, clientId);
    if (!user) {
      throw new ApiError(409, 'NOT_REGISTERED', 'Primero elige un nombre disponible.');
    }
    return user;
  }

  function buildLeaderboard(room) {
    return [...room.users]
      .sort(
        (a, b) =>
          b.points - a.points ||
          b.earlyExits - a.earlyExits ||
          a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
      )
      .map((user, index) => ({
        rank: index + 1,
        id: user.id,
        name: user.name,
        points: user.points,
        earlyExits: user.earlyExits,
      }));
  }

  function publicState(room = state) {
    const occ = room.occupant;
    return {
      instanceId,
      serverNow: now(),
      revision,
      updatedAt,
      room: roomMeta(room),
      bathroom: {
        occupied: Boolean(occ),
        occupant: occ ? { id: occ.id, name: occ.name, startedAt: occ.startedAt } : null,
      },
      queue: room.queue.map((item) => ({
        id: item.id,
        name: item.name,
        joinedAt: item.joinedAt,
      })),
      headId: !occ && room.queue.length > 0 ? room.queue[0].id : null,
      leaderboard: buildLeaderboard(room),
      scoring: {
        earlyExitTargetMinutes: EARLY_EXIT_TARGET_MINUTES,
        pointsPerMinute: POINTS_PER_MINUTE,
        minUseMs: MIN_POINTS_USE_MS,
      },
    };
  }

  function persist() {
    if (!dataFile) return;
    const payload = JSON.stringify(
      {
        version: 3,
        occupant: state.occupant,
        queue: state.queue,
        users: state.users,
        rooms: state.rooms.map((room) => ({
          code: room.code,
          name: room.name,
          ownerId: room.ownerId,
          ownerName: room.ownerName,
          createdAt: room.createdAt,
          occupant: room.occupant,
          queue: room.queue,
          users: room.users,
        })),
      },
      null,
      2
    );
    const tmpFile = `${dataFile}.tmp`;
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, dataFile);
    } catch (err) {
      // En Windows el rename puede fallar si otro proceso tiene el archivo abierto.
      try {
        fs.writeFileSync(dataFile, payload, 'utf8');
      } catch (err2) {
        logger.error(`[baño-libre] No se pudo guardar el estado: ${err2.message}`);
      }
    }
  }

  function sseSend(res, event, data) {
    if (res.destroyed || res.writableEnded) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** Difunde un evento solo a los clientes conectados a la sala indicada. */
  function broadcast(key, event, data) {
    let payload;
    try {
      payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    } catch {
      return;
    }
    for (const [res, clientKey] of [...sseClients.entries()]) {
      if (clientKey !== key) continue;
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function clearAlarmTimers(room) {
    const key = roomKey(room);
    const timers = alarmTimers.get(key);
    if (!timers) return;
    for (const timer of timers.values()) clearTimeout(timer);
    alarmTimers.delete(key);
  }

  function clearAllAlarmTimers() {
    for (const timers of alarmTimers.values()) {
      for (const timer of timers.values()) clearTimeout(timer);
    }
    alarmTimers.clear();
  }

  /**
   * Programa los avisos del ocupante actual de una sala. Los umbrales ya
   * vencidos no se reemiten al reiniciar: el cliente los recupera con startedAt.
   */
  function scheduleAlarmTimers(room) {
    const key = roomKey(room);
    clearAlarmTimers(room);
    const occ = room.occupant;
    if (!occ) return;

    const occupantId = occ.id;
    const startedAt = occ.startedAt;
    const timers = new Map();

    for (const threshold of thresholds) {
      const delay = startedAt + threshold.afterMs - now();
      if (!Number.isFinite(delay) || delay <= 0) continue;

      const timer = setTimeout(() => {
        timers.delete(threshold.level);
        if (timers.size === 0 && alarmTimers.get(key) === timers) alarmTimers.delete(key);
        const current = room.occupant;
        if (!current || current.id !== occupantId || current.startedAt !== startedAt) return;
        broadcast(key, 'alarm', {
          room: key === PUBLIC_ROOM_KEY ? null : key,
          occupantId,
          startedAt,
          level: threshold.level,
          at: now(),
        });
      }, delay);

      if (typeof timer.unref === 'function') timer.unref();
      timers.set(threshold.level, timer);
    }

    if (timers.size > 0) alarmTimers.set(key, timers);
  }

  function commit(room, { reschedule = false } = {}) {
    revision += 1;
    updatedAt = now();
    persist();
    if (reschedule) scheduleAlarmTimers(room);
    broadcast(roomKey(room), 'state', publicState(room));
  }

  // ---------------------------------------------------------------- acciones

  /**
   * Registra a un usuario nuevo o cambia su nombre. Los nombres son únicos a
   * nivel global (comparando sin mayúsculas ni acentos) y conservan sus puntos
   * al renombrarse. También actualiza su nombre en el baño y en la cola.
   */
  function registerClient(body) {
    const room = resolveRoom(body && body.room);
    const clientId = requireClientId(body);
    const name = requireName(body);
    const key = nameKey(name);

    const owner = findNameOwner(room, key, clientId);
    if (owner) {
      throw new ApiError(409, 'NAME_TAKEN', `El nombre «${owner.name}» ya está en uso. Elige otro.`);
    }

    let user = findUserById(room, clientId);
    const created = !user;
    let renamed = false;

    if (!user) {
      const timestamp = now();
      user = { id: clientId, name, points: 0, earlyExits: 0, createdAt: timestamp, updatedAt: timestamp };
      room.users.push(user);
    } else if (user.name !== name) {
      user.name = name;
      user.updatedAt = now();
      renamed = true;
    }

    if (room.occupant && room.occupant.id === clientId) room.occupant.name = user.name;
    const queued = room.queue.find((item) => item.id === clientId);
    if (queued) queued.name = user.name;
    if (room !== state && room.ownerId === clientId) room.ownerName = user.name;

    if (created || renamed) commit(room);

    return {
      registered: true,
      created,
      renamed,
      user: { id: user.id, name: user.name, points: user.points, earlyExits: user.earlyExits },
      state: publicState(room),
    };
  }

  function occupy(body) {
    const room = resolveRoom(body && body.room);
    const clientId = requireClientId(body);
    const user = requireRegistered(room, clientId);
    const current = room.occupant;

    if (current) {
      if (current.id === clientId) {
        return { occupied: true, already: true, state: publicState(room) };
      }
      throw new ApiError(409, 'OCCUPIED', 'El baño está ocupado. Puedes unirte a la lista de espera.');
    }

    const head = room.queue[0];

    if (head && head.id !== clientId) {
      throw new ApiError(409, 'NOT_YOUR_TURN', `Es el turno de ${head.name}. Respeta el orden de la lista.`);
    }

    if (head && head.id === clientId) {
      room.queue.shift();
    } else {
      const idx = room.queue.findIndex((item) => item.id === clientId);
      if (idx !== -1) room.queue.splice(idx, 1);
    }

    room.occupant = { id: clientId, name: user.name, startedAt: now() };
    commit(room, { reschedule: true });
    return { occupied: true, already: false, state: publicState(room) };
  }

  function joinQueue(body) {
    const room = resolveRoom(body && body.room);
    const clientId = requireClientId(body);
    const user = requireRegistered(room, clientId);

    if (room.occupant && room.occupant.id === clientId) {
      throw new ApiError(409, 'ALREADY_OCCUPANT', 'Ya estás usando el baño.');
    }

    const existing = room.queue.find((item) => item.id === clientId);
    if (existing) {
      return { joined: true, already: true, state: publicState(room) };
    }

    if (!room.occupant && room.queue.length === 0) {
      throw new ApiError(
        409,
        'BATHROOM_FREE',
        'El baño está libre ahora mismo. Puedes ocuparlo directamente.'
      );
    }

    room.queue.push({ id: clientId, name: user.name, joinedAt: now() });
    commit(room);
    return { joined: true, already: false, state: publicState(room) };
  }

  function leaveQueue(body) {
    const room = resolveRoom(body && body.room);
    const clientId = requireClientId(body);
    requireRegistered(room, clientId);
    const idx = room.queue.findIndex((item) => item.id === clientId);
    if (idx === -1) return { left: false, state: publicState(room) };
    room.queue.splice(idx, 1);
    commit(room);
    return { left: true, state: publicState(room) };
  }

  function exitBathroom(body) {
    const room = resolveRoom(body && body.room);
    const clientId = requireClientId(body);
    const current = room.occupant;

    if (!current) {
      const existing = findUserById(room, clientId);
      return {
        forced: false,
        alreadyFree: true,
        pointsEarned: 0,
        totalPoints: existing ? existing.points : null,
        state: publicState(room),
      };
    }

    const actor = requireRegistered(room, clientId);
    const forced = current.id !== clientId;
    let pointsEarned = 0;
    let elapsedMs = null;

    if (!forced) {
      // Salida voluntaria: solo puntúa si el uso duró al menos 1 minuto, según
      // los minutos completos que falten para los 10. Las salidas forzadas por
      // otra persona no dan puntos.
      elapsedMs = Math.max(0, now() - current.startedAt);
      pointsEarned = pointsForExit(elapsedMs);
      if (pointsEarned > 0) {
        actor.points += pointsEarned;
        actor.earlyExits += 1;
        actor.updatedAt = now();
      }
    }

    room.occupant = null;
    commit(room, { reschedule: true });
    return {
      forced,
      alreadyFree: false,
      pointsEarned,
      elapsedMs,
      totalPoints: actor.points,
      state: publicState(room),
    };
  }

  function skipHead(body) {
    const room = resolveRoom(body && body.room);
    const clientId = requireClientId(body);
    requireRegistered(room, clientId);

    if (room.occupant) {
      throw new ApiError(
        409,
        'OCCUPIED',
        'El baño está ocupado. Solo se puede saltar un turno cuando el baño está libre.'
      );
    }

    const head = room.queue[0];
    if (!head) return { skipped: false, state: publicState(room) };
    if (head.id === clientId) {
      throw new ApiError(409, 'CANNOT_SKIP_SELF', 'Para ceder tu turno, usa «Dejar mi turno».');
    }

    room.queue.shift();
    commit(room);
    return { skipped: true, skippedClient: { id: head.id, name: head.name }, state: publicState(room) };
  }

  /**
   * Crea una sala de baño privada y permanente con un código aleatorio de 6
   * caracteres alfanuméricos. El creador queda como propietario y primer usuario.
   */
  function createRoom(body) {
    const clientId = requireClientId(body);
    const name = requireName(body);

    const owned = state.rooms.filter((room) => room.ownerId === clientId).length;
    if (owned >= MAX_ROOMS_PER_OWNER) {
      throw new ApiError(
        409,
        'ROOM_LIMIT',
        `Puedes crear hasta ${MAX_ROOMS_PER_OWNER} baños privados por usuario.`
      );
    }

    const existingCodes = new Set(state.rooms.map((room) => room.code));
    const code = generateRoomCode(existingCodes);
    const timestamp = now();
    const room = {
      code,
      name: `Baño privado de ${name}`,
      ownerId: clientId,
      ownerName: name,
      createdAt: timestamp,
      occupant: null,
      queue: [],
      users: [{ id: clientId, name, points: 0, earlyExits: 0, createdAt: timestamp, updatedAt: timestamp }],
    };

    state.rooms.push(room);
    revision += 1;
    updatedAt = timestamp;
    persist();

    return {
      created: true,
      room: roomMeta(room),
      urlPath: `/sala/${code}`,
      state: publicState(room),
    };
  }

  function listRooms(ownerId) {
    if (!isClientId(ownerId)) {
      throw new ApiError(400, 'INVALID_CLIENT', 'Identificador de cliente no válido.');
    }
    return state.rooms
      .filter((room) => room.ownerId === ownerId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((room) => ({
        code: room.code,
        name: room.name,
        ownerName: room.ownerName,
        createdAt: room.createdAt,
        urlPath: `/sala/${room.code}`,
      }));
  }

  const actions = {
    '/api/register': registerClient,
    '/api/occupy': occupy,
    '/api/queue': joinQueue,
    '/api/leave': leaveQueue,
    '/api/exit': exitBathroom,
    '/api/skip-head': skipHead,
    '/api/rooms': createRoom,
  };

  // -------------------------------------------------------------------- SSE

  function handleEvents(req, res, key, room) {
    if (req.socket && typeof req.socket.setTimeout === 'function') req.socket.setTimeout(0);
    if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: ${SSE_RETRY_MS}\n\n`);
    sseClients.set(res, key);
    sseSend(res, 'state', publicState(room));

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);
  }

  // ---------------------------------------------------------------- HTTP API

  async function handleApi(req, res, method, pathname, url) {
    if (pathname === '/api/state') {
      if (method !== 'GET' && method !== 'HEAD') {
        throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Método no permitido.');
      }
      const room = resolveRoom(url.searchParams.get('room'));
      return sendJson(res, 200, publicState(room));
    }

    if (pathname === '/api/events') {
      if (method !== 'GET') {
        throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Método no permitido.');
      }
      const room = resolveRoom(url.searchParams.get('room'));
      handleEvents(req, res, roomKey(room), room);
      return undefined;
    }

    // Lista de salas privadas propiedad de un cliente (para «Mis baños privados»).
    if (pathname === '/api/rooms' && method === 'GET') {
      const rooms = listRooms(url.searchParams.get('owner') || '');
      return sendJson(res, 200, { ok: true, rooms });
    }

    const action = Object.prototype.hasOwnProperty.call(actions, pathname) ? actions[pathname] : null;
    if (!action) {
      throw new ApiError(404, 'NOT_FOUND', 'Recurso no encontrado.');
    }
    if (method !== 'POST') {
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Método no permitido.');
    }

    const body = await readJsonBody(req);
    const result = action(body);
    // Cada acción devuelve su propio `state` (el de la sala sobre la que actúa).
    sendJson(res, 200, { ok: true, ...result });
    return undefined;
  }

  // ------------------------------------------------------------ estáticos

  async function serveStatic(req, res, method, pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendText(res, 400, 'Solicitud no válida.');
      return;
    }

    if (decoded.includes('\0')) {
      sendText(res, 400, 'Solicitud no válida.');
      return;
    }

    // Tanto la raíz como /sala/CODIGO sirven la misma SPA; el cliente detecta la sala.
    const isRoomPage = /^\/sala\/[A-Za-z0-9]{1,12}\/?$/.test(decoded);
    const relative = decoded === '/' || isRoomPage ? '/index.html' : decoded;
    const filePath = path.resolve(PUBLIC_DIR, `.${relative}`);

    if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
      sendText(res, 404, 'No encontrado.');
      return;
    }

    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      sendText(res, 404, 'No encontrado.');
      return;
    }

    if (!stat.isFile()) {
      sendText(res, 404, 'No encontrado.');
      return;
    }

    let data;
    try {
      data = await fs.promises.readFile(filePath);
    } catch {
      sendText(res, 500, 'No se pudo leer el archivo.');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(method === 'HEAD' ? undefined : data);
  }

  async function handler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendText(res, 400, 'Solicitud no válida.');
      return;
    }
    const pathname = parsedUrl.pathname;

    // Comprobación de salud para plataformas de despliegue (Render, Railway, Docker…).
    if (pathname === '/healthz') {
      if (method !== 'GET') {
        sendText(res, 405, 'Método no permitido.', { Allow: 'GET' });
        return;
      }
      sendJson(res, 200, { ok: true, service: 'baño-libre', now: now() });
      return;
    }

    if (pathname.startsWith('/api/')) {
      try {
        await handleApi(req, res, method, pathname, parsedUrl);
      } catch (err) {
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (err instanceof ApiError) {
          const headers = err.status === 405 ? { Allow: 'GET, POST' } : {};
          sendJson(res, err.status, { ok: false, code: err.code, error: err.message }, headers);
        } else {
          logger.error('[baño-libre] Error inesperado en la API:', err);
          sendJson(res, 500, {
            ok: false,
            code: 'INTERNAL_ERROR',
            error: 'Error interno del servidor.',
          });
        }
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Método no permitido.', { Allow: 'GET, HEAD' });
      return;
    }

    try {
      await serveStatic(req, res, method, pathname);
    } catch (err) {
      logger.error('[baño-libre] Error sirviendo un archivo:', err);
      if (!res.headersSent) sendText(res, 500, 'Error interno del servidor.');
      else if (!res.writableEnded) res.end();
    }
  }

  const heartbeat = setInterval(() => {
    for (const res of [...sseClients.keys()]) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      // Un cliente que no consume se descarta para no acumular memoria.
      if (res.writableLength > 4 * 1024 * 1024) {
        sseClients.delete(res);
        try {
          res.end();
        } catch {
          /* ignorar */
        }
        continue;
      }
      try {
        res.write(': latido\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  scheduleAlarmTimers(state);
  for (const room of state.rooms) scheduleAlarmTimers(room);

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearAllAlarmTimers();
    for (const res of [...sseClients.keys()]) {
      try {
        res.end();
      } catch {
        /* ignorar */
      }
    }
    sseClients.clear();
  }

  return { handler, close, publicState, logger };
}

/** Arranca el servidor HTTP y devuelve un handle con close() para apagarlo. */
function startServer(options = {}) {
  const host = options.host === undefined ? process.env.HOST || '0.0.0.0' : options.host;
  const port = options.port === undefined ? DEFAULT_PORT : options.port;
  const envDataFile = process.env.DATA_FILE && process.env.DATA_FILE.trim() ? process.env.DATA_FILE.trim() : undefined;
  const dataFile = options.dataFile === undefined ? envDataFile : options.dataFile;
  const app = createApp({ ...options, dataFile });
  const server = http.createServer(app.handler);

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      app.close();
      reject(err);
    };

    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);

      let closing = null;
      const close = () => {
        if (closing) return closing;
        closing = new Promise((done) => {
          app.close();
          server.close(() => done());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        });
        return closing;
      };

      resolve({ server, app, host, port: server.address().port, close });
    });
  });
}

function getLanUrls(port) {
  const urls = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (isV4 && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return [...new Set(urls)];
}

function printBanner(port) {
  const lanUrls = getLanUrls(port);
  console.log('');
  console.log('  Baño Libre está funcionando');
  console.log('  --------------------------------------------------');
  console.log(`  En esta computadora:  http://localhost:${port}`);
  if (lanUrls.length > 0) {
    console.log('  En tu red local (comparte una de estas direcciones):');
    for (const url of lanUrls) console.log(`    ${url}`);
  } else {
    console.log('  No se detectó una IP de red local. Conéctate a una red Wi-Fi o Ethernet.');
  }
  console.log('');
  console.log('  Deja esta ventana abierta mientras se usa la app. Ctrl+C para detenerla.');
  console.log('');
}

async function main() {
  const rawPort = process.env.PORT;
  let basePort = DEFAULT_PORT;
  let fixedPort = false;

  if (rawPort !== undefined && rawPort !== '') {
    const parsed = Number(rawPort);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      console.error(`PORT no válido: "${rawPort}". Usa un número entre 1 y 65535.`);
      process.exit(1);
    }
    basePort = parsed;
    fixedPort = true;
  }

  const attempts = fixedPort ? 1 : 11;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = basePort + attempt;
    try {
      const started = await startServer({ port });
      printBanner(started.port);

      const shutdown = () => {
        started.close().finally(() => process.exit(0));
        setTimeout(() => process.exit(0), 1500).unref();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      return;
    } catch (err) {
      const isBusy = err && err.code === 'EADDRINUSE';
      if (isBusy && attempt < attempts - 1) continue;
      if (isBusy) {
        console.error(`El puerto ${port} está ocupado. Libre otro puerto con PORT=otro_numero o cierra el programa que lo usa.`);
      } else {
        console.error('No se pudo iniciar Baño Libre:', err && err.message ? err.message : err);
      }
      process.exit(1);
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  ApiError,
  DEFAULT_THRESHOLDS,
  EARLY_EXIT_TARGET_MINUTES,
  MAX_NAME_LENGTH,
  MAX_ROOMS_PER_OWNER,
  MAX_ROOM_NAME_LENGTH,
  MIN_POINTS_USE_MS,
  POINTS_PER_MINUTE,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  ROOM_CODE_PATTERN,
  cleanName,
  createApp,
  getLanUrls,
  nameKey,
  pointsForExit,
  startServer,
};
