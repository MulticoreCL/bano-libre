'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  EARLY_EXIT_TARGET_MINUTES,
  MAX_NAME_LENGTH,
  MAX_ROOMS_PER_OWNER,
  MIN_POINTS_USE_MS,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  ROOM_CODE_PATTERN,
  startServer,
  cleanName,
  nameKey,
  pointsForExit,
  getLanUrls,
} = require('../server.js');

const silentLogger = { warn() {}, error() {}, info() {}, log() {} };

const A = 'client-aaaa-0001';
const B = 'client-bbbb-0002';
const C = 'client-cccc-0003';
const D = 'client-dddd-0004';
const E = 'client-eeee-0005';
const F = 'client-ffff-0006';

function tempDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bano-libre-'));
  return { dir, dataFile: path.join(dir, 'state.json') };
}

async function launch(t, options = {}) {
  const ownsDir = !options.dataFile;
  const { dir, dataFile } = ownsDir ? tempDataFile() : { dir: null, dataFile: options.dataFile };
  const handle = await startServer({
    host: '127.0.0.1',
    port: 0,
    dataFile,
    logger: silentLogger,
    thresholds: options.thresholds,
    ...(options.now ? { now: options.now } : {}),
  });
  const base = `http://127.0.0.1:${handle.port}`;
  t.after(async () => {
    await handle.close();
    if (ownsDir) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { base, handle, dir, dataFile };
}

async function post(base, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, headers: response.headers, data };
}

async function getState(base) {
  const response = await fetch(`${base}/api/state`);
  return { status: response.status, headers: response.headers, data: await response.json() };
}

async function register(base, clientId, name, room = null) {
  const result = await post(base, '/api/register', { clientId, name, ...(room ? { room } : {}) });
  assert.equal(result.status, 200, `registro de "${name}": ${JSON.stringify(result.data)}`);
  return result;
}

async function createRoom(base, clientId, name) {
  const result = await post(base, '/api/rooms', { clientId, name });
  assert.equal(result.status, 200, `creación de sala para "${name}": ${JSON.stringify(result.data)}`);
  return result;
}

async function getRoomState(base, room) {
  const response = await fetch(`${base}/api/state?room=${encodeURIComponent(room)}`);
  return { status: response.status, data: await response.json() };
}

async function openSse(base, room = null) {
  const controller = new AbortController();
  const events = [];
  const url = `${base}/api/events${room ? `?room=${encodeURIComponent(room)}` : ''}`;

  const response = await fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  });

  const pump = (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let index;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const event = { event: 'message', data: '', parsed: null };
          for (const line of raw.split('\n')) {
            if (line.startsWith(':') || line.trim() === '') continue;
            if (line.startsWith('event:')) event.event = line.slice(6).trim();
            else if (line.startsWith('data:')) event.data += line.slice(5).trim();
          }
          if (!event.data) continue;
          try {
            event.parsed = JSON.parse(event.data);
          } catch {
            event.parsed = null;
          }
          events.push(event);
        }
      }
    } catch {
      /* la conexión se cerró intencionalmente */
    }
  })();

  async function waitFor(predicate, { timeout = 3000, label = 'evento SSE' } = {}) {
    const started = Date.now();
    for (;;) {
      const found = events.find(predicate);
      if (found) return found;
      if (Date.now() - started > timeout) {
        throw new Error(
          `Tiempo de espera agotado para ${label}. Recibidos: ${JSON.stringify(
            events.map((e) => ({ event: e.event, parsed: e.parsed }))
          )}`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  function close() {
    controller.abort();
    return pump.catch(() => {});
  }

  return { response, events, waitFor, close };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------

test('utilidades: nombres, claves, puntos y URLs de red', () => {
  assert.equal(MAX_NAME_LENGTH, 15);
  assert.equal(EARLY_EXIT_TARGET_MINUTES, 10);

  // cleanName: espacios, controles, longitud máxima de 15 caracteres
  assert.equal(cleanName('  Ana   María  '), 'Ana María');
  assert.equal(cleanName('Ana\nMaría\tLópez'), 'Ana María López');
  assert.equal(cleanName('A\u200bna'), 'Ana');
  assert.equal(cleanName('   '), null);
  assert.equal(cleanName('\u200b\u200c'), null);
  assert.equal(cleanName(123), null);
  assert.equal(cleanName(null), null);
  assert.equal(cleanName('a'.repeat(15)), 'a'.repeat(15));
  assert.equal(cleanName('a'.repeat(16)), null);
  assert.equal(cleanName('😀'.repeat(15)), '😀'.repeat(15));
  assert.equal(cleanName('😀'.repeat(16)), null);
  assert.equal(cleanName('  Ana   María   López  '), 'Ana María López');

  // nameKey: sin mayúsculas, acentos ni espacios extra
  assert.equal(nameKey('  Ána '), 'ana');
  assert.equal(nameKey('ANA'), 'ana');
  assert.equal(nameKey('José'), nameKey('Jose'));
  assert.equal(nameKey('Peña'), nameKey('PENA'));
  assert.notEqual(nameKey('Ana'), nameKey('Ana 2'));

  // Puntos: solo se generan tras 1 minuto de uso; desde ahí, 10 menos 1 por
  // cada minuto completo dentro del baño.
  assert.equal(MIN_POINTS_USE_MS, 60_000);
  assert.equal(pointsForExit(0), 0);
  assert.equal(pointsForExit(1), 0);
  assert.equal(pointsForExit(30_000), 0);
  assert.equal(pointsForExit(59_999), 0, 'Antes de 1 minuto no se generan puntos');
  assert.equal(pointsForExit(60_000), 9, 'Al cumplir 1 minuto empiezan a generarse puntos');
  assert.equal(pointsForExit(60_001), 9);
  assert.equal(pointsForExit(7 * 60_000), 3);
  assert.equal(pointsForExit(7 * 60_000 + 59_999), 3);
  assert.equal(pointsForExit(9 * 60_000 + 59_999), 1);
  assert.equal(pointsForExit(10 * 60_000), 0);
  assert.equal(pointsForExit(15 * 60_000), 0);
  assert.equal(pointsForExit(-500), 0);
  assert.equal(pointsForExit(Number.NaN), 0);

  const urls = getLanUrls(4321);
  assert.ok(Array.isArray(urls));
  for (const url of urls) assert.match(url, /^http:\/\/\d+\.\d+\.\d+\.\d+:4321$/);
});

test('flujo completo de turnos, cola, prioridad y registro', async (t) => {
  const { base } = await launch(t);

  // Estado inicial
  const initial = await getState(base);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  assert.equal(initial.data.bathroom.occupied, false);
  assert.equal(initial.data.bathroom.occupant, null);
  assert.deepEqual(initial.data.queue, []);
  assert.equal(initial.data.headId, null);
  assert.deepEqual(initial.data.leaderboard, []);
  assert.deepEqual(initial.data.scoring, { earlyExitTargetMinutes: 10, pointsPerMinute: 1, minUseMs: 60_000 });
  assert.equal(typeof initial.data.instanceId, 'string');
  assert.ok(initial.data.instanceId.length > 8);
  assert.ok(Number.isFinite(initial.data.serverNow));

  // Los nombres se registran una vez y se normalizan
  const regA = await register(base, A, '  Ana   María ');
  assert.equal(regA.data.registered, true);
  assert.equal(regA.data.created, true);
  assert.equal(regA.data.user.name, 'Ana María');
  assert.equal(regA.data.user.points, 0);
  assert.equal(regA.data.state.leaderboard[0].name, 'Ana María');
  await register(base, B, 'Beto');
  await register(base, C, 'Carla');

  // No se puede hacer fila si el baño está libre y no hay nadie esperando
  const joinWhenFree = await post(base, '/api/queue', { clientId: B });
  assert.equal(joinWhenFree.status, 409);
  assert.equal(joinWhenFree.data.code, 'BATHROOM_FREE');

  // A ocupa el baño; el nombre viene de su registro
  const occA = await post(base, '/api/occupy', { clientId: A, name: 'Nombre ignorado' });
  assert.equal(occA.status, 200);
  assert.equal(occA.data.ok, true);
  assert.equal(occA.data.occupied, true);
  assert.equal(occA.data.already, false);
  assert.equal(occA.data.state.bathroom.occupied, true);
  assert.equal(occA.data.state.bathroom.occupant.id, A);
  assert.equal(occA.data.state.bathroom.occupant.name, 'Ana María');
  const startedAtA = occA.data.state.bathroom.occupant.startedAt;
  assert.ok(Number.isFinite(startedAtA));
  const revisionOccupied = occA.data.state.revision;

  // Ocupar de nuevo es idempotente y no reinicia el temporizador
  const occAgain = await post(base, '/api/occupy', { clientId: A });
  assert.equal(occAgain.status, 200);
  assert.equal(occAgain.data.already, true);
  assert.equal(occAgain.data.state.bathroom.occupant.startedAt, startedAtA);
  assert.equal(occAgain.data.state.bathroom.occupant.name, 'Ana María');
  assert.equal(occAgain.data.state.revision, revisionOccupied);

  // Otro usuario no puede ocupar un baño ocupado
  const occB = await post(base, '/api/occupy', { clientId: B });
  assert.equal(occB.status, 409);
  assert.equal(occB.data.code, 'OCCUPIED');

  // El ocupante no puede unirse a la cola
  const joinA = await post(base, '/api/queue', { clientId: A });
  assert.equal(joinA.status, 409);
  assert.equal(joinA.data.code, 'ALREADY_OCCUPANT');

  // B y C hacen fila; repetir no duplica
  const joinB = await post(base, '/api/queue', { clientId: B });
  assert.equal(joinB.status, 200);
  assert.equal(joinB.data.joined, true);
  assert.equal(joinB.data.already, false);
  assert.deepEqual(
    joinB.data.state.queue.map((p) => p.id),
    [B]
  );

  const joinBAgain = await post(base, '/api/queue', { clientId: B });
  assert.equal(joinBAgain.status, 200);
  assert.equal(joinBAgain.data.already, true);
  assert.equal(joinBAgain.data.state.queue.length, 1);
  assert.equal(joinBAgain.data.state.revision, joinB.data.state.revision);

  const joinC = await post(base, '/api/queue', { clientId: C });
  assert.equal(joinC.status, 200);
  assert.deepEqual(
    joinC.data.state.queue.map((p) => p.id),
    [B, C]
  );

  // A sale: el baño queda libre y el turno pasa a B
  const exitA = await post(base, '/api/exit', { clientId: A });
  assert.equal(exitA.status, 200);
  assert.equal(exitA.data.forced, false);
  assert.equal(exitA.data.alreadyFree, false);
  assert.equal(exitA.data.pointsEarned, 0, 'Salir antes de 1 minuto no genera puntos');
  assert.equal(exitA.data.totalPoints, 0);
  assert.equal(exitA.data.state.bathroom.occupied, false);
  assert.equal(exitA.data.state.headId, B);
  assert.deepEqual(
    exitA.data.state.queue.map((p) => p.id),
    [B, C]
  );
  assert.deepEqual(
    exitA.data.state.leaderboard.map((u) => [u.rank, u.name, u.points, u.earlyExits]),
    [
      [1, 'Ana María', 0, 0],
      [2, 'Beto', 0, 0],
      [3, 'Carla', 0, 0],
    ]
  );

  // C no puede saltarse el turno de B
  const occC = await post(base, '/api/occupy', { clientId: C });
  assert.equal(occC.status, 409);
  assert.equal(occC.data.code, 'NOT_YOUR_TURN');

  // B entra desde la cabecera de la cola
  const occB2 = await post(base, '/api/occupy', { clientId: B });
  assert.equal(occB2.status, 200);
  assert.equal(occB2.data.state.bathroom.occupant.id, B);
  assert.deepEqual(
    occB2.data.state.queue.map((p) => p.id),
    [C]
  );

  // Mientras el baño está ocupado no se puede saltar el turno de nadie
  const skipWhileBusy = await post(base, '/api/skip-head', { clientId: C });
  assert.equal(skipWhileBusy.status, 409);
  assert.equal(skipWhileBusy.data.code, 'OCCUPIED');

  // B sale; baño libre con C como cabeza. Ninguno de los dos usos llegó al minuto.
  const exitB = await post(base, '/api/exit', { clientId: B });
  assert.equal(exitB.data.forced, false);
  assert.equal(exitB.data.pointsEarned, 0);
  assert.equal(exitB.data.state.headId, C);
  assert.deepEqual(
    exitB.data.state.leaderboard.map((u) => [u.rank, u.name, u.points, u.earlyExits]),
    [
      [1, 'Ana María', 0, 0],
      [2, 'Beto', 0, 0],
      [3, 'Carla', 0, 0],
    ]
  );

  // La cabeza no puede saltarse a sí misma
  const skipSelf = await post(base, '/api/skip-head', { clientId: C });
  assert.equal(skipSelf.status, 409);
  assert.equal(skipSelf.data.code, 'CANNOT_SKIP_SELF');

  // A se une detrás de C aunque el baño esté libre (hay cola)
  const joinA2 = await post(base, '/api/queue', { clientId: A });
  assert.equal(joinA2.status, 200);
  assert.deepEqual(
    joinA2.data.state.queue.map((p) => p.id),
    [C, A]
  );

  // A salta el turno de C (ausente) y pasa a ser la cabeza
  const skipC = await post(base, '/api/skip-head', { clientId: A });
  assert.equal(skipC.status, 200);
  assert.equal(skipC.data.skipped, true);
  assert.deepEqual(skipC.data.skippedClient, { id: C, name: 'Carla' });
  assert.deepEqual(
    skipC.data.state.queue.map((p) => p.id),
    [A]
  );
  assert.equal(skipC.data.state.headId, A);

  // A entra y luego sale: todo queda vacío y libre
  const occA2 = await post(base, '/api/occupy', { clientId: A });
  assert.equal(occA2.status, 200);
  assert.equal(occA2.data.state.bathroom.occupant.id, A);
  assert.deepEqual(occA2.data.state.queue, []);

  const exitA2 = await post(base, '/api/exit', { clientId: A });
  assert.equal(exitA2.data.pointsEarned, 0);
  assert.equal(exitA2.data.totalPoints, 0);
  assert.equal(exitA2.data.state.bathroom.occupied, false);
  assert.equal(exitA2.data.state.headId, null);
  assert.equal(exitA2.data.state.leaderboard.every((u) => u.points === 0 && u.earlyExits === 0), true);

  // Salir sin baño ocupado es idempotente
  const exitAgain = await post(base, '/api/exit', { clientId: A });
  assert.equal(exitAgain.status, 200);
  assert.equal(exitAgain.data.alreadyFree, true);
  assert.equal(exitAgain.data.forced, false);
  assert.equal(exitAgain.data.pointsEarned, 0);
});

test('nombres únicos (sin distinguir mayúsculas ni acentos) y máximo 15 caracteres', async (t) => {
  const { base } = await launch(t);

  // Registro y nombre duplicado
  await register(base, A, 'Ana');
  for (const duplicate of ['Ana', '  ana ', 'ANA', 'Ána']) {
    const result = await post(base, '/api/register', { clientId: B, name: duplicate });
    assert.equal(result.status, 409, `"${duplicate}" debe rechazarse`);
    assert.equal(result.data.code, 'NAME_TAKEN');
    assert.match(result.data.error, /ya está en uso/);
  }
  let state = (await getState(base)).data;
  assert.equal(state.leaderboard.length, 1, 'Los intentos rechazados no crean usuarios');

  // Un nombre distinto sí se acepta
  const regB = await register(base, B, 'Ana 2');
  assert.equal(regB.data.created, true);
  assert.equal(regB.data.user.name, 'Ana 2');
  state = regB.data.state;
  assert.deepEqual(
    state.leaderboard.map((u) => [u.rank, u.name, u.points]),
    [
      [1, 'Ana', 0],
      [2, 'Ana 2', 0],
    ]
  );

  // No se puede robar el nombre de otro usuario al renombrarse
  const steal = await post(base, '/api/register', { clientId: A, name: 'Ana 2' });
  assert.equal(steal.status, 409);
  assert.equal(steal.data.code, 'NAME_TAKEN');

  // Registrarse con el mismo nombre es idempotente y no crea otro usuario
  const same = await register(base, A, 'Ana');
  assert.equal(same.data.created, false);
  assert.equal(same.data.renamed, false);
  assert.equal(same.data.state.leaderboard.length, 2);

  // Cambiar solo mayúsculas del propio nombre sí se permite
  const caps = await register(base, A, 'ANA');
  assert.equal(caps.data.renamed, true);
  assert.equal(caps.data.user.name, 'ANA');
  assert.equal(caps.data.state.leaderboard.find((u) => u.id === A).name, 'ANA');

  // Límite de 15 caracteres (contando puntos de código Unicode)
  const tooLong = await post(base, '/api/register', { clientId: C, name: 'a'.repeat(16) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.data.code, 'INVALID_NAME');
  assert.match(tooLong.data.error, /15 caracteres/);

  const exact = await register(base, C, 'a'.repeat(15));
  assert.equal(exact.data.user.name, 'a'.repeat(15));

  const emojiTooLong = await post(base, '/api/register', { clientId: E, name: '😀'.repeat(16) });
  assert.equal(emojiTooLong.status, 400);
  assert.equal(emojiTooLong.data.code, 'INVALID_NAME');
  const emojiExact = await register(base, E, '😀'.repeat(15));
  assert.equal(emojiExact.data.user.name, '😀'.repeat(15));

  const blank = await post(base, '/api/register', { clientId: F, name: ' \u200b ' });
  assert.equal(blank.status, 400);
  assert.equal(blank.data.code, 'INVALID_NAME');

  // Un cliente sin registrar no puede realizar acciones
  for (const [pathname, body] of [
    ['/api/occupy', { clientId: F }],
    ['/api/queue', { clientId: F }],
    ['/api/leave', { clientId: F }],
    ['/api/skip-head', { clientId: F }],
  ]) {
    const result = await post(base, pathname, body);
    assert.equal(result.status, 409, `${pathname} debe exigir registro`);
    assert.equal(result.data.code, 'NOT_REGISTERED');
  }

  const invalidId = await post(base, '/api/register', { clientId: 'corto', name: 'Nadie' });
  assert.equal(invalidId.status, 400);
  assert.equal(invalidId.data.code, 'INVALID_CLIENT');
});

test('puntos solo tras 1 min de uso, clasificación global y renombrado', async (t) => {
  let clock = 1_000_000;
  const advance = (ms) => {
    clock += ms;
  };
  const { base } = await launch(t, { now: () => clock });

  await register(base, A, 'Ana');
  await register(base, B, 'Beto');
  await register(base, C, 'Carla');

  // A: 3 min 20 s dentro -> 10 - 3 = 7 pts
  await post(base, '/api/occupy', { clientId: A });
  advance(3 * 60_000 + 20_000);
  let exit = await post(base, '/api/exit', { clientId: A });
  assert.equal(exit.data.forced, false);
  assert.equal(exit.data.elapsedMs, 3 * 60_000 + 20_000);
  assert.equal(exit.data.pointsEarned, 7);
  assert.equal(exit.data.totalPoints, 7);
  let board = exit.data.state.leaderboard;
  assert.deepEqual(
    board.map((u) => [u.rank, u.name, u.points, u.earlyExits]),
    [
      [1, 'Ana', 7, 1],
      [2, 'Beto', 0, 0],
      [3, 'Carla', 0, 0],
    ]
  );

  // B: 1 min 20 s dentro -> ya puntúa: 10 - 1 = 9 pts
  await post(base, '/api/occupy', { clientId: B });
  advance(60_000 + 20_000);
  exit = await post(base, '/api/exit', { clientId: B });
  assert.equal(exit.data.elapsedMs, 80_000);
  assert.equal(exit.data.pointsEarned, 9);
  assert.equal(exit.data.totalPoints, 9);
  board = exit.data.state.leaderboard;
  assert.deepEqual(
    board.map((u) => [u.name, u.points]),
    [
      ['Beto', 9],
      ['Ana', 7],
      ['Carla', 0],
    ]
  );

  // C: 59,999 s dentro -> todavía no se generan puntos
  await post(base, '/api/occupy', { clientId: C });
  advance(59_999);
  exit = await post(base, '/api/exit', { clientId: C });
  assert.equal(exit.data.elapsedMs, 59_999);
  assert.equal(exit.data.pointsEarned, 0, 'Antes de 1 minuto no se generan puntos');
  assert.equal(exit.data.totalPoints, 0);
  let carlaRow = exit.data.state.leaderboard.find((u) => u.id === C);
  assert.deepEqual([carlaRow.points, carlaRow.earlyExits], [0, 0]);
  assert.deepEqual(
    exit.data.state.leaderboard.map((u) => [u.name, u.points]),
    [
      ['Beto', 9],
      ['Ana', 7],
      ['Carla', 0],
    ]
  );

  // A: exactamente 10 minutos -> 0 pts y no suma salida anticipada
  await post(base, '/api/occupy', { clientId: A });
  advance(10 * 60_000);
  exit = await post(base, '/api/exit', { clientId: A });
  assert.equal(exit.data.elapsedMs, 10 * 60_000);
  assert.equal(exit.data.pointsEarned, 0);
  assert.equal(exit.data.totalPoints, 7);
  let anaRow = exit.data.state.leaderboard.find((u) => u.id === A);
  assert.deepEqual([anaRow.points, anaRow.earlyExits], [7, 1]);

  // A: 9 min 59,999 s -> 1 pt (aún le queda 1 punto por debajo de 10 min)
  await post(base, '/api/occupy', { clientId: A });
  advance(9 * 60_000 + 59_999);
  exit = await post(base, '/api/exit', { clientId: A });
  assert.equal(exit.data.pointsEarned, 1);
  assert.equal(exit.data.totalPoints, 8);
  anaRow = exit.data.state.leaderboard.find((u) => u.id === A);
  assert.deepEqual([anaRow.points, anaRow.earlyExits], [8, 2]);

  // Salida forzada: no puntúa ni al ocupante ni a quien libera el baño
  await post(base, '/api/occupy', { clientId: A });
  advance(30_000);
  exit = await post(base, '/api/exit', { clientId: B });
  assert.equal(exit.data.forced, true);
  assert.equal(exit.data.pointsEarned, 0);
  assert.equal(exit.data.totalPoints, 9, 'Beto conserva sus 9 puntos');
  anaRow = exit.data.state.leaderboard.find((u) => u.id === A);
  assert.deepEqual([anaRow.points, anaRow.earlyExits], [8, 2], 'Ana no suma nada en una salida forzada');

  // C: ahora sí, 1 min 30 s -> 9 pts; empata con Beto y gana el desempate alfabético
  await post(base, '/api/occupy', { clientId: C });
  advance(60_000 + 30_000);
  exit = await post(base, '/api/exit', { clientId: C });
  assert.equal(exit.data.pointsEarned, 9);
  assert.equal(exit.data.totalPoints, 9);
  assert.deepEqual(
    exit.data.state.leaderboard.map((u) => [u.rank, u.name, u.points, u.earlyExits]),
    [
      [1, 'Beto', 9, 1],
      [2, 'Carla', 9, 1],
      [3, 'Ana', 8, 2],
    ]
  );

  // C: segundo uso a los 9 min 50 s -> 1 pt más y lidera con 10 pts
  await post(base, '/api/occupy', { clientId: C });
  advance(9 * 60_000 + 50_000);
  exit = await post(base, '/api/exit', { clientId: C });
  assert.equal(exit.data.pointsEarned, 1);
  assert.equal(exit.data.totalPoints, 10);
  board = exit.data.state.leaderboard;
  assert.deepEqual(
    board.map((u) => [u.rank, u.id, u.name, u.points, u.earlyExits]),
    [
      [1, C, 'Carla', 10, 2],
      [2, B, 'Beto', 9, 1],
      [3, A, 'Ana', 8, 2],
    ]
  );

  // Renombrar conserva los puntos y actualiza la clasificación
  const renamed = await register(base, C, 'Carla R.');
  assert.equal(renamed.data.renamed, true);
  assert.equal(renamed.data.user.points, 10);
  assert.equal(renamed.data.state.leaderboard[0].name, 'Carla R.');
  assert.equal(renamed.data.state.leaderboard[0].points, 10);

  // El nombre se sincroniza en el baño y en la cola sin perder puntos
  await post(base, '/api/occupy', { clientId: C });
  await post(base, '/api/queue', { clientId: A });
  const renameOccupant = await register(base, C, 'Carla Jefa');
  assert.equal(renameOccupant.data.state.bathroom.occupant.name, 'Carla Jefa');
  assert.equal(renameOccupant.data.state.leaderboard[0].name, 'Carla Jefa');
  assert.equal(renameOccupant.data.state.leaderboard[0].points, 10);
  const renameQueued = await register(base, A, 'Ana María');
  assert.equal(renameQueued.data.state.queue[0].name, 'Ana María');
  assert.equal(renameQueued.data.state.leaderboard.find((u) => u.id === A).points, 8);
  assert.equal(renameQueued.data.state.leaderboard.find((u) => u.id === A).name, 'Ana María');

  // Tercer uso de Carla: 1 min 05 s -> 9 pts más (total 19, 3 salidas anticipadas)
  advance(60_000 + 5_000);
  exit = await post(base, '/api/exit', { clientId: C });
  assert.equal(exit.data.pointsEarned, 9);
  assert.equal(exit.data.totalPoints, 19);
  assert.equal(exit.data.state.leaderboard[0].points, 19);
  assert.equal(exit.data.state.leaderboard[0].earlyExits, 3);
});

test('salida forzada, validaciones de la API y errores', async (t) => {
  const { base } = await launch(t);

  await register(base, A, 'Ana');
  await register(base, B, 'Beto');
  await register(base, C, 'Carla');

  await post(base, '/api/occupy', { clientId: A });
  await post(base, '/api/queue', { clientId: B });
  await post(base, '/api/queue', { clientId: C });

  // Cualquier cliente registrado puede liberar el baño si el ocupante olvidó salir
  const forced = await post(base, '/api/exit', { clientId: C });
  assert.equal(forced.status, 200);
  assert.equal(forced.data.forced, true);
  assert.equal(forced.data.alreadyFree, false);
  assert.equal(forced.data.pointsEarned, 0);
  assert.equal(forced.data.state.bathroom.occupied, false);
  assert.equal(forced.data.state.headId, B);
  assert.deepEqual(
    forced.data.state.queue.map((p) => p.id),
    [B, C]
  );
  assert.equal(forced.data.state.leaderboard.every((u) => u.points === 0), true);

  // Renombrar a alguien de la cola
  const renamed = await register(base, B, '  Bruno   X ');
  assert.equal(renamed.data.renamed, true);
  assert.equal(renamed.data.user.name, 'Bruno X');
  assert.equal(renamed.data.state.queue[0].name, 'Bruno X');

  // Registrar a un usuario nuevo (D) no altera la cola
  const regD = await register(base, D, 'Dani');
  assert.equal(regD.data.created, true);
  assert.equal(regD.data.state.leaderboard.length, 4);
  assert.deepEqual(
    regD.data.state.queue.map((p) => p.id),
    [B, C]
  );

  // Renombrar al ocupante
  const bOccupies = await post(base, '/api/occupy', { clientId: B });
  assert.equal(bOccupies.status, 200);
  const renamedOcc = await register(base, B, 'Bruno');
  assert.equal(renamedOcc.data.renamed, true);
  assert.equal(renamedOcc.data.state.bathroom.occupant.name, 'Bruno');
  assert.equal(renamedOcc.data.state.leaderboard.find((u) => u.id === B).name, 'Bruno');

  // --- Validaciones ---
  const badNameEmpty = await post(base, '/api/register', { clientId: E, name: '   ' });
  assert.equal(badNameEmpty.status, 400);
  assert.equal(badNameEmpty.data.code, 'INVALID_NAME');

  const badNameLong = await post(base, '/api/register', { clientId: E, name: 'x'.repeat(16) });
  assert.equal(badNameLong.status, 400);
  assert.equal(badNameLong.data.code, 'INVALID_NAME');

  const nameTaken = await post(base, '/api/register', { clientId: D, name: 'Bruno' });
  assert.equal(nameTaken.status, 409);
  assert.equal(nameTaken.data.code, 'NAME_TAKEN');

  const badId = await post(base, '/api/exit', { clientId: 'corto' });
  assert.equal(badId.status, 400);
  assert.equal(badId.data.code, 'INVALID_CLIENT');

  const missingId = await post(base, '/api/leave', {});
  assert.equal(missingId.status, 400);
  assert.equal(missingId.data.code, 'INVALID_CLIENT');

  const badJson = await post(base, '/api/exit', '{esto no es json');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.data.code, 'INVALID_JSON');

  const arrayJson = await post(base, '/api/exit', '[]');
  assert.equal(arrayJson.status, 400);
  assert.equal(arrayJson.data.code, 'INVALID_BODY');

  const huge = await post(base, '/api/exit', JSON.stringify({ clientId: A, padding: 'x'.repeat(20 * 1024) }));
  assert.equal(huge.status, 413);
  assert.equal(huge.data.code, 'PAYLOAD_TOO_LARGE');

  const unknownApi = await post(base, '/api/no-existe', {});
  assert.equal(unknownApi.status, 404);
  assert.equal(unknownApi.data.code, 'NOT_FOUND');

  const oldRename = await post(base, '/api/rename', { clientId: B, name: 'Otro' });
  assert.equal(oldRename.status, 404, 'La API antigua de renombrado se sustituyó por /api/register');

  const wrongMethod = await fetch(`${base}/api/occupy`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, POST');
  assert.equal((await wrongMethod.json()).code, 'METHOD_NOT_ALLOWED');

  const wrongMethodState = await post(base, '/api/state', {});
  assert.equal(wrongMethodState.status, 405);
  assert.equal(wrongMethodState.data.code, 'METHOD_NOT_ALLOWED');

  // D hace fila detrás de C y luego se renombra con HTML: se guarda como texto plano
  const joinD = await post(base, '/api/queue', { clientId: D });
  assert.equal(joinD.status, 200);
  assert.deepEqual(
    joinD.data.state.queue.map((p) => [p.id, p.name]),
    [
      [C, 'Carla'],
      [D, 'Dani'],
    ]
  );
  const htmlName = await register(base, D, '<b>Dani</b>');
  assert.equal(htmlName.data.renamed, true);
  assert.equal(htmlName.data.state.queue.find((p) => p.id === D).name, '<b>Dani</b>');

  const finalState = await getState(base);
  assert.equal(finalState.data.bathroom.occupant.id, B);
  assert.equal(finalState.data.bathroom.occupant.name, 'Bruno');
  assert.deepEqual(
    finalState.data.queue.map((p) => p.id),
    [C, D]
  );
});

test('persistencia en disco, puntos y recuperación tras reiniciar', async (t) => {
  const { dir, dataFile } = tempDataFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let clock = 5_000_000;
  const now = () => clock;

  const first = await launch(t, { dataFile, now });
  await register(first.base, A, 'Ana');
  await register(first.base, B, 'Beto');
  await register(first.base, C, 'Carla');

  // Ana usa el baño 3 min 10 s y gana 7 puntos; después vuelve a ocuparlo
  await post(first.base, '/api/occupy', { clientId: A });
  clock += 3 * 60_000 + 10_000;
  const scoredExit = await post(first.base, '/api/exit', { clientId: A });
  assert.equal(scoredExit.data.pointsEarned, 7);
  assert.equal(scoredExit.data.totalPoints, 7);

  await post(first.base, '/api/occupy', { clientId: A });
  const stateBefore = (await getState(first.base)).data;
  const startedAt = stateBefore.bathroom.occupant.startedAt;
  await post(first.base, '/api/queue', { clientId: B });
  await post(first.base, '/api/queue', { clientId: C });

  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(saved.version, 3);
  assert.deepEqual(saved.rooms, []);
  assert.equal(saved.occupant.id, A);
  assert.deepEqual(
    saved.queue.map((p) => p.id),
    [B, C]
  );
  assert.equal(saved.users.length, 3);
  const savedAna = saved.users.find((u) => u.id === A);
  assert.equal(savedAna.points, 7);
  assert.equal(savedAna.earlyExits, 1);
  assert.equal(savedAna.name, 'Ana');

  const oldInstanceId = stateBefore.instanceId;
  await first.handle.close();

  // Segundo arranque con el mismo archivo
  const second = await launch(t, { dataFile, now });
  const restored = await getState(second.base);
  assert.equal(restored.data.instanceId === oldInstanceId, false);
  assert.equal(restored.data.bathroom.occupied, true);
  assert.equal(restored.data.bathroom.occupant.id, A);
  assert.equal(restored.data.bathroom.occupant.name, 'Ana');
  assert.equal(restored.data.bathroom.occupant.startedAt, startedAt);
  assert.deepEqual(
    restored.data.queue.map((p) => p.id),
    [B, C]
  );
  assert.equal(restored.data.headId, null);
  assert.deepEqual(
    restored.data.leaderboard.map((u) => [u.rank, u.name, u.points, u.earlyExits]),
    [
      [1, 'Ana', 7, 1],
      [2, 'Beto', 0, 0],
      [3, 'Carla', 0, 0],
    ]
  );

  // El estado restaurado sigue gobernando las acciones y los puntos se conservan
  const blocked = await post(second.base, '/api/occupy', { clientId: B });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'OCCUPIED');

  // El temporizador sigue corriendo tras reiniciar: 2 minutos más -> 10 - 2 = 8 pts
  clock += 2 * 60_000;
  const exitA = await post(second.base, '/api/exit', { clientId: A });
  assert.equal(exitA.data.pointsEarned, 8);
  assert.equal(exitA.data.totalPoints, 15);
  assert.equal(exitA.data.state.headId, B);
  assert.equal(exitA.data.state.leaderboard[0].points, 15);
  const occB = await post(second.base, '/api/occupy', { clientId: B });
  assert.equal(occB.status, 200);
  assert.equal(occB.data.state.bathroom.occupant.id, B);
  assert.deepEqual(
    occB.data.state.queue.map((p) => p.id),
    [C]
  );
  await second.handle.close();

  const savedAgain = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(savedAgain.occupant.id, B);
  assert.deepEqual(
    savedAgain.queue.map((p) => p.id),
    [C]
  );
  assert.equal(savedAgain.users.find((u) => u.id === A).points, 15);
  assert.equal(savedAgain.users.find((u) => u.id === A).earlyExits, 2);

  // Un archivo corrupto no impide arrancar: se empieza limpio
  fs.writeFileSync(dataFile, '{ esto no es json', 'utf8');
  const third = await launch(t, { dataFile });
  const fresh = await getState(third.base);
  assert.equal(fresh.data.bathroom.occupied, false);
  assert.deepEqual(fresh.data.queue, []);
  assert.deepEqual(fresh.data.leaderboard, []);
  await third.handle.close();
});

test('migración de un estado antiguo sin usuarios ni puntos', async (t) => {
  const { dir, dataFile } = tempDataFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const longName = 'Un Nombre Demasiado Largo Para Quince';
  const timestamp = Date.now();
  fs.writeFileSync(
    dataFile,
    JSON.stringify({
      version: 1,
      // Ocupante con más de 3 minutos de uso: al salir le corresponden 7 puntos
      occupant: { id: A, name: longName, startedAt: timestamp - (3 * 60_000 + 10_000) },
      queue: [
        { id: B, name: longName, joinedAt: timestamp - 2_000 },
        { id: C, name: 'Carla', joinedAt: timestamp - 1_000 },
      ],
    }),
    'utf8'
  );

  const { base } = await launch(t, { dataFile });
  const state = (await getState(base)).data;
  assert.equal(state.bathroom.occupied, true);
  assert.equal(state.bathroom.occupant.id, A);
  assert.ok(Array.from(state.bathroom.occupant.name).length <= 15);
  assert.equal(state.queue.length, 2);
  assert.equal(state.queue[1].name, 'Carla');
  assert.notEqual(
    nameKey(state.bathroom.occupant.name),
    nameKey(state.queue[0].name),
    'Los nombres duplicados del estado antiguo se deduplican'
  );
  assert.equal(state.leaderboard.length, 3, 'Ocupante y cola generan sus fichas de usuario');
  assert.equal(state.leaderboard.every((u) => u.points === 0), true);

  // Los usuarios migrados pueden seguir usando la app y puntúan al salir
  const exit = await post(base, '/api/exit', { clientId: A });
  assert.equal(exit.status, 200);
  assert.equal(exit.data.forced, false);
  assert.equal(exit.data.pointsEarned, 7, '3 minutos completos dentro: 10 - 3 = 7 pts');
  assert.equal(exit.data.state.leaderboard.find((u) => u.id === A).points, 7);

  const occB = await post(base, '/api/occupy', { clientId: B });
  assert.equal(occB.status, 200);
  assert.equal(occB.data.state.bathroom.occupant.name, state.queue[0].name);
  await post(base, '/api/exit', { clientId: B });
  await post(base, '/api/occupy', { clientId: C });
  await post(base, '/api/exit', { clientId: C });

  // Tras el primer cambio, el archivo se guarda ya en versión 3 con usuarios
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(saved.version, 3);
  assert.equal(saved.users.length, 3);
  assert.deepEqual(saved.rooms, []);
});

test('SSE: estado en tiempo real, alarmas 10/20/21 y cancelación al salir', async (t) => {
  const thresholds = [
    { level: 10, afterMs: 130 },
    { level: 20, afterMs: 260 },
    { level: 21, afterMs: 390 },
  ];
  const { base } = await launch(t, { thresholds });

  const sseA = await openSse(base);
  t.after(() => sseA.close());
  assert.equal(sseA.response.status, 200);
  assert.match(sseA.response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(sseA.response.headers.get('cache-control'), 'no-cache, no-transform');

  const first = await sseA.waitFor((e) => e.event === 'state', { label: 'estado inicial' });
  assert.equal(first.parsed.bathroom.occupied, false);
  assert.equal(first.parsed.revision, 0);
  assert.deepEqual(first.parsed.leaderboard, []);

  // Registro de participantes: también se difunde por SSE
  await register(base, A, 'Ana');
  await register(base, B, 'Beto');
  await register(base, C, 'Carla');
  await sseA.waitFor(
    (e) => e.event === 'state' && e.parsed.leaderboard.length === 3,
    { label: 'leaderboard con 3 usuarios' }
  );

  // Ocupa A: evento state para todos
  await post(base, '/api/occupy', { clientId: A });
  const occupiedEvent = await sseA.waitFor(
    (e) => e.event === 'state' && e.parsed.bathroom.occupied && e.parsed.bathroom.occupant.id === A,
    { label: 'estado ocupado por A' }
  );
  const startedAt = occupiedEvent.parsed.bathroom.occupant.startedAt;

  // Un cliente que se conecta tarde recibe el estado actual al instante
  const sseB = await openSse(base);
  t.after(() => sseB.close());
  const lateState = await sseB.waitFor((e) => e.event === 'state', { label: 'estado inicial tardío' });
  assert.equal(lateState.parsed.bathroom.occupant.id, A);

  // B se une a la cola: ambos reciben la actualización
  await post(base, '/api/queue', { clientId: B });
  const queuedA = await sseA.waitFor(
    (e) => e.event === 'state' && e.parsed.queue.length === 1 && e.parsed.queue[0].id === B,
    { label: 'cola con B (A)' }
  );
  const queuedB = await sseB.waitFor(
    (e) => e.event === 'state' && e.parsed.queue.length === 1 && e.parsed.queue[0].id === B,
    { label: 'cola con B (B)' }
  );
  assert.equal(queuedA.parsed.revision, queuedB.parsed.revision);

  // Llegan las tres alarmas de A en orden, una vez cada una
  await sseA.waitFor((e) => e.event === 'alarm' && e.parsed.level === 21, {
    timeout: 2500,
    label: 'alarma de 21',
  });
  const alarmsA = sseA.events.filter((e) => e.event === 'alarm' && e.parsed.startedAt === startedAt);
  assert.deepEqual(
    alarmsA.map((e) => e.parsed.level),
    [10, 20, 21]
  );
  for (const alarm of alarmsA) {
    assert.equal(alarm.parsed.occupantId, A);
    assert.equal(alarm.parsed.startedAt, startedAt);
    assert.ok(Number.isFinite(alarm.parsed.at));
  }

  // Las alarmas se difunden a todos, pero siempre identifican al ocupante:
  // el cliente B las ignora porque no son para él.
  const alarmsSeenByB = sseB.events.filter((e) => e.event === 'alarm');
  assert.ok(alarmsSeenByB.length >= alarmsA.length);
  for (const alarm of alarmsSeenByB) {
    assert.notEqual(alarm.parsed.occupantId, B);
    assert.equal(alarm.parsed.occupantId, A);
  }

  // A sale -> estado libre con B como cabeza, y su puntuación se difunde
  await post(base, '/api/exit', { clientId: A });
  const freeEvent = await sseA.waitFor(
    (e) => e.event === 'state' && !e.parsed.bathroom.occupied && e.parsed.queue.length === 1,
    { label: 'baño libre con B en cabeza' }
  );
  assert.equal(freeEvent.parsed.headId, B);
  assert.equal(
    freeEvent.parsed.leaderboard.find((u) => u.id === A).points,
    0,
    'En esta prueba A sale antes de 1 minuto: no suma puntos'
  );
  const countAfterExit = sseA.events.filter((e) => e.event === 'alarm').length;

  // B ocupa y sale antes del primer umbral: sus alarmas se cancelan y suma puntos
  await post(base, '/api/occupy', { clientId: B });
  await sseA.waitFor(
    (e) => e.event === 'state' && e.parsed.bathroom.occupied && e.parsed.bathroom.occupant.id === B,
    { label: 'B ocupa' }
  );
  await post(base, '/api/exit', { clientId: B });
  const bFree = await sseA.waitFor(
    (e) =>
      e.event === 'state' &&
      !e.parsed.bathroom.occupied &&
      e.parsed.queue.length === 0 &&
      e.parsed.revision > freeEvent.parsed.revision,
    { label: 'B sale' }
  );
  assert.equal(bFree.parsed.leaderboard.find((u) => u.id === B).points, 0, 'Uso menor a 1 minuto: 0 pts');
  const countAfterBExit = sseA.events.filter((e) => e.event === 'alarm').length;
  assert.equal(countAfterBExit, countAfterExit);

  await delay(520);
  assert.equal(
    sseA.events.filter((e) => e.event === 'alarm').length,
    countAfterExit,
    'No deben dispararse alarmas de un turno que ya terminó'
  );

  // C ocupa, A se une y A libera el baño (salida forzada): se cancelan las alarmas de C
  await post(base, '/api/occupy', { clientId: C });
  await post(base, '/api/queue', { clientId: A });
  await sseA.waitFor(
    (e) => e.event === 'state' && e.parsed.bathroom.occupied && e.parsed.bathroom.occupant.id === C,
    { label: 'C ocupa' }
  );
  const forced = await post(base, '/api/exit', { clientId: A });
  assert.equal(forced.data.forced, true);
  const forcedEvent = await sseA.waitFor(
    (e) => e.event === 'state' && !e.parsed.bathroom.occupied && e.parsed.headId === A,
    { label: 'salida forzada de C' }
  );
  assert.equal(forcedEvent.parsed.queue.length, 1);
  assert.equal(forcedEvent.parsed.leaderboard.find((u) => u.id === C).points, 0, 'La salida forzada no puntúa');

  const countAfterForced = sseA.events.filter((e) => e.event === 'alarm').length;
  assert.equal(countAfterForced, countAfterExit);
  await delay(520);
  assert.equal(
    sseA.events.filter((e) => e.event === 'alarm').length,
    countAfterExit,
    'La salida forzada debe cancelar las alarmas del ocupante anterior'
  );

  // A (cabeza) entra y las alarmas vuelven a funcionar para su nuevo turno
  await post(base, '/api/occupy', { clientId: A });
  await sseA.waitFor(
    (e) => e.event === 'alarm' && e.parsed.occupantId === A && e.parsed.level === 21 && e.parsed.startedAt !== startedAt,
    { timeout: 2500, label: 'alarmas del nuevo turno de A' }
  );

  await sseA.close();
  await sseB.close();
});

test('baños privados: código aleatorio de 6, salas independientes, propiedad y persistencia', async (t) => {
  const { dir, dataFile } = tempDataFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let clock = 20_000_000;
  const now = () => clock;
  const advance = (ms) => {
    clock += ms;
  };

  const first = await launch(t, { dataFile, now });
  await register(first.base, A, 'Ana');

  // A crea su primer baño privado: código aleatorio de 6 caracteres alfanuméricos
  const created1 = await createRoom(first.base, A, 'Ana');
  const room1 = created1.data.room;
  assert.equal(created1.data.created, true);
  assert.equal(room1.scope, 'private');
  assert.equal(room1.code.length, ROOM_CODE_LENGTH);
  assert.match(room1.code, ROOM_CODE_PATTERN);
  for (const char of room1.code) assert.ok(ROOM_CODE_ALPHABET.includes(char), `Carácter no permitido: ${char}`);
  assert.equal(room1.urlPath, `/sala/${room1.code}`);
  assert.equal(created1.data.urlPath, `/sala/${room1.code}`);
  assert.equal(room1.name, 'Baño privado de Ana');
  assert.equal(room1.ownerName, 'Ana');
  assert.ok(Number.isFinite(room1.createdAt));
  assert.equal(created1.data.state.room.code, room1.code);
  assert.equal(created1.data.state.bathroom.occupied, false);
  assert.deepEqual(
    created1.data.state.leaderboard.map((u) => [u.name, u.points]),
    [['Ana', 0]]
  );

  advance(1000);
  const created2 = await createRoom(first.base, A, 'Ana');
  const room2 = created2.data.room;
  assert.notEqual(room2.code, room1.code, 'Cada sala recibe un código único');

  advance(1000);
  const createdB = await createRoom(first.base, B, 'Beto');
  const roomB = createdB.data.room;
  assert.notEqual(roomB.code, room1.code);
  assert.notEqual(roomB.code, room2.code);

  // Listado de salas propias: solo las del propietario, más recientes primero
  const listA = await (await fetch(`${first.base}/api/rooms?owner=${A}`)).json();
  assert.deepEqual(
    listA.rooms.map((r) => r.code),
    [room2.code, room1.code]
  );
  const listB = await (await fetch(`${first.base}/api/rooms?owner=${B}`)).json();
  assert.deepEqual(
    listB.rooms.map((r) => r.code),
    [roomB.code]
  );
  const listC = await (await fetch(`${first.base}/api/rooms?owner=${C}`)).json();
  assert.deepEqual(listC.rooms, []);
  const noOwner = await fetch(`${first.base}/api/rooms`);
  assert.equal(noOwner.status, 400);
  assert.equal((await noOwner.json()).code, 'INVALID_CLIENT');

  // Resolución de salas: sin distinguir mayúsculas; desconocida o inválida -> 404
  const privState = await getRoomState(first.base, room1.code.toLowerCase());
  assert.equal(privState.status, 200);
  assert.equal(privState.data.room.code, room1.code);
  assert.equal(privState.data.room.scope, 'private');
  assert.equal(privState.data.bathroom.occupied, false);

  for (const bad of ['ZZZZZZ', 'abc', 'ABC12', 'ABC1234']) {
    const response = await fetch(`${first.base}/api/state?room=${bad}`);
    assert.equal(response.status, 404, `La sala "${bad}" no existe`);
    assert.equal((await response.json()).code, 'ROOM_NOT_FOUND');
  }

  const badAction = await post(first.base, '/api/occupy', { clientId: A, room: 'ZZZZZZ' });
  assert.equal(badAction.status, 404);
  assert.equal(badAction.data.code, 'ROOM_NOT_FOUND');

  // El baño público sigue siendo independiente y solo tiene a Ana
  const globalState = (await getState(first.base)).data;
  assert.equal(globalState.room.scope, 'public');
  assert.equal(globalState.room.code, null);
  assert.equal(globalState.room.urlPath, '/');
  assert.deepEqual(
    globalState.leaderboard.map((u) => u.name),
    ['Ana']
  );
  assert.equal(globalState.bathroom.occupied, false);

  // Los nombres son únicos dentro de cada sala, no entre salas distintas:
  // B es «Beto» en la sala privada; C no puede repetirlo allí, pero sí en el baño público.
  const bInRoom = await register(first.base, B, 'Beto', room1.code);
  assert.equal(bInRoom.data.state.room.code, room1.code);
  assert.equal(bInRoom.data.created, true);
  const dupInRoom = await post(first.base, '/api/register', { clientId: C, name: '  beto ', room: room1.code });
  assert.equal(dupInRoom.status, 409);
  assert.equal(dupInRoom.data.code, 'NAME_TAKEN');
  const cGlobal = await register(first.base, C, 'Beto');
  assert.equal(cGlobal.data.created, true);
  assert.equal(cGlobal.data.state.room.scope, 'public');
  assert.equal(cGlobal.data.state.leaderboard.filter((u) => u.name === 'Beto').length, 1);

  // Ocupar el baño público no afecta a la sala privada
  await post(first.base, '/api/occupy', { clientId: A });
  assert.equal((await getState(first.base)).data.bathroom.occupied, true);
  assert.equal((await getRoomState(first.base, room1.code)).data.bathroom.occupied, false);
  const quickGlobalExit = await post(first.base, '/api/exit', { clientId: A });
  assert.equal(quickGlobalExit.data.pointsEarned, 0, 'Salida pública antes de 1 minuto: 0 pts');

  // Puntos independientes en la sala privada: 2 min 30 s -> 10 - 2 = 8 pts
  await post(first.base, '/api/occupy', { clientId: A, room: room1.code });
  advance(2 * 60_000 + 30_000);
  const exitRoom = await post(first.base, '/api/exit', { clientId: A, room: room1.code });
  assert.equal(exitRoom.data.forced, false);
  assert.equal(exitRoom.data.pointsEarned, 8);
  assert.equal(exitRoom.data.totalPoints, 8);
  assert.equal(exitRoom.data.state.room.code, room1.code);
  assert.deepEqual(
    exitRoom.data.state.leaderboard.map((u) => [u.name, u.points]),
    [
      ['Ana', 8],
      ['Beto', 0],
    ]
  );
  const globalAfter = (await getState(first.base)).data;
  assert.equal(globalAfter.bathroom.occupied, false);
  assert.equal(globalAfter.leaderboard.find((u) => u.name === 'Ana' && u.points === 0).points, 0, 'Los 8 pts no pasan al baño público');
  assert.equal(globalAfter.leaderboard.length, 2, 'El baño público solo tiene a Ana y Beto (Carla)');

  // Un cliente sin registrar en la sala no puede actuar en ella
  const notRegistered = await post(first.base, '/api/occupy', { clientId: D, room: room1.code });
  assert.equal(notRegistered.status, 409);
  assert.equal(notRegistered.data.code, 'NOT_REGISTERED');

  // Renombrar en la sala privada conserva puntos y actualiza el propietario
  const renameOwner = await register(first.base, A, 'Ana Jefa', room1.code);
  assert.equal(renameOwner.data.renamed, true);
  assert.equal(renameOwner.data.state.room.code, room1.code);
  assert.equal(renameOwner.data.state.room.ownerName, 'Ana Jefa');
  assert.equal(renameOwner.data.state.leaderboard.find((u) => u.id === A).name, 'Ana Jefa');
  assert.equal(renameOwner.data.state.leaderboard.find((u) => u.id === A).points, 8);
  // El mismo cliente en el baño público conserva su nombre anterior («Ana»)
  const globalStillAna = (await getState(first.base)).data;
  assert.equal(globalStillAna.leaderboard.some((u) => u.name === 'Ana'), true);
  assert.equal(globalStillAna.leaderboard.some((u) => u.name === 'Ana Jefa'), false);

  // Persistencia en disco
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(saved.version, 3);
  assert.equal(saved.rooms.length, 3);
  const savedRoom1 = saved.rooms.find((r) => r.code === room1.code);
  assert.equal(savedRoom1.ownerId, A);
  assert.equal(savedRoom1.ownerName, 'Ana Jefa');
  assert.equal(savedRoom1.users.find((u) => u.id === A).points, 8);
  assert.equal(savedRoom1.users.length, 2);
  const oldInstanceId = globalAfter.instanceId;
  await first.handle.close();

  // Reinicio: la sala permanente sigue existiendo con su código, usuarios y puntos
  const second = await launch(t, { dataFile, now });
  assert.equal((await getState(second.base)).data.instanceId === oldInstanceId, false);
  const restored = await getRoomState(second.base, room1.code);
  assert.equal(restored.status, 200);
  assert.equal(restored.data.room.code, room1.code);
  assert.equal(restored.data.room.ownerName, 'Ana Jefa');
  assert.equal(restored.data.bathroom.occupied, false);
  assert.deepEqual(
    restored.data.leaderboard.map((u) => [u.name, u.points]),
    [
      ['Ana Jefa', 8],
      ['Beto', 0],
    ]
  );
  const restoredList = await (await fetch(`${second.base}/api/rooms?owner=${A}`)).json();
  assert.deepEqual(
    restoredList.rooms.map((r) => r.code),
    [room2.code, room1.code]
  );

  // Límite de salas por propietario: A ya tiene 2; puede crear hasta 10 en total
  for (let i = 0; i < MAX_ROOMS_PER_OWNER - 2; i += 1) {
    advance(1000);
    const extra = await createRoom(second.base, A, 'Ana Jefa');
    assert.equal(extra.data.room.code.length, ROOM_CODE_LENGTH);
  }
  advance(1000);
  const overLimit = await post(second.base, '/api/rooms', { clientId: A, name: 'Ana Jefe' });
  assert.equal(overLimit.status, 409);
  assert.equal(overLimit.data.code, 'ROOM_LIMIT');
  const allA = await (await fetch(`${second.base}/api/rooms?owner=${A}`)).json();
  assert.equal(allA.rooms.length, MAX_ROOMS_PER_OWNER);
  assert.equal(new Set(allA.rooms.map((r) => r.code)).size, MAX_ROOMS_PER_OWNER, 'Todos los códigos son únicos');
  for (const room of allA.rooms) {
    assert.match(room.code, ROOM_CODE_PATTERN);
    assert.equal(room.urlPath, `/sala/${room.code}`);
  }

  // Validaciones de creación
  const createNoName = await post(second.base, '/api/rooms', { clientId: B, name: '   ' });
  assert.equal(createNoName.status, 400);
  assert.equal(createNoName.data.code, 'INVALID_NAME');
  const createNoClient = await post(second.base, '/api/rooms', { name: 'Beto' });
  assert.equal(createNoClient.status, 400);
  assert.equal(createNoClient.data.code, 'INVALID_CLIENT');
  const roomsPostWrong = await fetch(`${second.base}/api/rooms?owner=${A}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: B, name: 'Beto' }),
  });
  assert.equal(roomsPostWrong.status, 200, 'POST /api/rooms crea una sala aunque la URL tenga ?owner');
  await second.handle.close();
});

test('SSE y alarmas separadas por sala privada', async (t) => {
  const thresholds = [
    { level: 10, afterMs: 140 },
    { level: 20, afterMs: 280 },
    { level: 21, afterMs: 420 },
  ];
  const { base } = await launch(t, { thresholds });

  await register(base, A, 'Ana');
  const created = await createRoom(base, A, 'Ana');
  const code = created.data.room.code;

  const sseGlobal = await openSse(base);
  t.after(() => sseGlobal.close());
  const firstGlobal = await sseGlobal.waitFor((e) => e.event === 'state', { label: 'estado público inicial' });
  assert.equal(firstGlobal.parsed.room.scope, 'public');

  const ssePrivate = await openSse(base, code);
  t.after(() => ssePrivate.close());
  const firstPrivate = await ssePrivate.waitFor((e) => e.event === 'state', { label: 'estado privado inicial' });
  assert.equal(firstPrivate.parsed.room.scope, 'private');
  assert.equal(firstPrivate.parsed.room.code, code);

  const globalEventsBefore = sseGlobal.events.length;

  // A ocupa la sala privada: solo la sala privada recibe estado y alarmas
  await post(base, '/api/occupy', { clientId: A, room: code });
  await ssePrivate.waitFor((e) => e.event === 'state' && e.parsed.bathroom.occupied, {
    label: 'ocupado en sala privada',
  });
  await ssePrivate.waitFor((e) => e.event === 'alarm' && e.parsed.level === 21, {
    timeout: 2500,
    label: 'alarma 21 en sala privada',
  });
  const privateAlarms = ssePrivate.events.filter((e) => e.event === 'alarm');
  assert.deepEqual(
    privateAlarms.map((e) => e.parsed.level),
    [10, 20, 21]
  );
  for (const alarm of privateAlarms) {
    assert.equal(alarm.parsed.occupantId, A);
    assert.equal(alarm.parsed.room, code, 'La alarma identifica la sala privada');
  }
  assert.equal(sseGlobal.events.length, globalEventsBefore, 'El SSE público no recibe eventos de la sala privada');
  assert.equal(sseGlobal.events.some((e) => e.event === 'state' && e.parsed.bathroom.occupied), false);
  assert.equal(sseGlobal.events.some((e) => e.event === 'alarm'), false);

  await post(base, '/api/exit', { clientId: A, room: code });
  await ssePrivate.waitFor(
    (e) =>
      e.event === 'state' &&
      !e.parsed.bathroom.occupied &&
      e.parsed.revision > firstPrivate.parsed.revision + 1,
    { label: 'salida de la sala privada' }
  );
  assert.equal(sseGlobal.events.length, globalEventsBefore);

  // A ocupa ahora el baño público: la sala privada no debe enterarse
  const privateEventsBefore = ssePrivate.events.length;
  await post(base, '/api/occupy', { clientId: A });
  await sseGlobal.waitFor((e) => e.event === 'state' && e.parsed.bathroom.occupied, {
    label: 'ocupado en baño público',
  });
  await delay(160);
  assert.equal(ssePrivate.events.length, privateEventsBefore, 'La sala privada no recibe eventos del baño público');

  await sseGlobal.waitFor((e) => e.event === 'alarm' && e.parsed.level === 21, {
    timeout: 2500,
    label: 'alarma 21 en baño público',
  });
  const publicAlarms = sseGlobal.events.filter((e) => e.event === 'alarm');
  assert.deepEqual(
    publicAlarms.map((e) => e.parsed.level),
    [10, 20, 21]
  );
  assert.equal(publicAlarms.every((e) => e.parsed.room === null), true);
  assert.equal(ssePrivate.events.filter((e) => e.event === 'alarm').length, 3, 'Sin alarmas públicas en la sala privada');

  await post(base, '/api/exit', { clientId: A });
  await ssePrivate.close();
  await sseGlobal.close();
});

test('archivos estáticos, cabeceras y protección de rutas', async (t) => {
  const { base } = await launch(t);

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /^text\/html/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  const html = await home.text();
  assert.match(html, /Baño Libre/);
  assert.match(html, /id="hero-card"/);
  assert.match(html, /id="leaderboard-body"/);
  assert.match(html, /id="name-input"[^>]*maxlength="15"/);

  // Pie de página: repositorio de GitHub con icono y crédito a Multicore.cl
  assert.match(html, /id="i-github"/);
  assert.match(
    html,
    /<a class="footer-github" href="https:\/\/github\.com\/MulticoreCL\/bano-libre" target="_blank" rel="noopener noreferrer"/
  );
  assert.match(
    html,
    /<span data-i18n="footer\.developedBy">Desarrollado por<\/span>\s*<a href="https:\/\/multicore\.cl" target="_blank" rel="noopener noreferrer">Multicore\.cl<\/a>/
  );

  // Licencia CC BY-ND 4.0 con iconos oficiales y enlace a Creative Commons
  assert.match(
    html,
    /<a class="footer-license__badge" href="https:\/\/creativecommons\.org\/licenses\/by-nd\/4\.0\/" target="_blank" rel="license noopener noreferrer"/
  );
  assert.match(html, /<img src="\/license\/cc\.svg" alt="" width="28" height="28">/);
  assert.match(html, /<img src="\/license\/by\.svg" alt="" width="28" height="28">/);
  assert.match(html, /<img src="\/license\/nd\.svg" alt="" width="28" height="28">/);
  assert.match(html, /CC BY-ND 4\.0/);
  assert.match(
    html,
    /<span data-i18n="footer\.licensePrefix">Proyecto protegido por<\/span>\s*<a href="https:\/\/creativecommons\.org\/licenses\/by-nd\/4\.0\/"[^>]*>Creative Commons/
  );

  // Selector de idioma español (por defecto) e inglés, con traducciones y juego
  assert.match(html, /<html lang="es">/);
  assert.match(html, /id="lang-switch"[^>]*role="group"[^>]*aria-label="Idioma"/);
  assert.match(html, /data-lang="es"[^>]*aria-pressed="true"[^>]*>ES<\/button>/);
  assert.match(html, /data-lang="en"[^>]*aria-pressed="false"[^>]*>EN<\/button>/);
  assert.match(html, /<script src="\/i18n\.js" defer><\/script>/);
  assert.match(html, /lang-switch--modal/);
  const i18n = await fetch(`${base}/i18n.js`);
  assert.equal(i18n.status, 200);
  assert.match(i18n.headers.get('content-type'), /^text\/javascript/);
  const i18nSource = await i18n.text();
  assert.match(i18nSource, /window\.BANO_I18N = \{/);
  assert.match(i18nSource, /'meta\.title': 'Baño Libre · Lista de espera'/);
  assert.match(i18nSource, /'meta\.title': 'Baño Libre · Waiting list'/);
  assert.match(i18nSource, /'leaderboard\.title': 'Mejores puntuaciones'/);
  assert.match(i18nSource, /'leaderboard\.title': 'Top scores'/);

  for (const iconPath of ['/license/cc.svg', '/license/by.svg', '/license/nd.svg', '/license/by-nd.svg']) {
    const iconResponse = await fetch(`${base}${iconPath}`);
    assert.equal(iconResponse.status, 200, `${iconPath} debe servirse`);
    assert.match(iconResponse.headers.get('content-type'), /^image\/svg\+xml/);
    assert.match(await iconResponse.text(), /<svg/);
  }

  // Minijuego incrustado en móvil y rutas /sala/CODIGO (SPA)
  assert.match(html, /id="game-sheet"/);
  assert.match(html, /id="game-close"/);
  assert.match(html, /id="game-frame-slot"/);
  const roomPage = await fetch(`${base}/sala/ABC123`);
  assert.equal(roomPage.status, 200);
  assert.match(roomPage.headers.get('content-type'), /^text\/html/);
  assert.match(await roomPage.text(), /id="game-sheet"/);
  const gameFile = await fetch(`${base}/juego/saltarin.html`);
  assert.equal(gameFile.status, 200);
  assert.match(gameFile.headers.get('content-type'), /^text\/html/);
  const gameHtml = await gameFile.text();
  assert.match(gameHtml, /class="embed"/);
  assert.match(gameHtml, /id="lienzo"/);
  assert.match(gameHtml, /id="btn-jugar"/);
  assert.match(gameHtml, /Integración en Baño Libre/);
  assert.match(gameHtml, /const TEXTOS = \{/);
  assert.match(gameHtml, /'start\.play': 'Jugar'/);
  assert.match(gameHtml, /'start\.play': 'Play'/);
  assert.match(gameHtml, /'hud\.points': 'POINTS'/);
  assert.match(gameHtml, /bano-libre-lang/);

  const css = await fetch(`${base}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.match(await css.text(), /hero-card/);

  const js = await fetch(`${base}/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /^text\/javascript/);
  assert.match(await js.text(), /SoundEngine/);

  const icon = await fetch(`${base}/icon.svg`);
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get('content-type'), /^image\/svg\+xml/);

  const headHome = await fetch(`${base}/`, { method: 'HEAD' });
  assert.equal(headHome.status, 200);
  assert.equal(await headHome.text(), '');

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.service, 'baño-libre');
  assert.equal((await fetch(`${base}/healthz`, { method: 'POST' })).status, 405);

  const missing = await fetch(`${base}/no-existe.html`);
  assert.equal(missing.status, 404);

  const pathTraversal = await fetch(`${base}/%2e%2e%2fserver.js`);
  assert.equal(pathTraversal.status, 404);
  assert.doesNotMatch(await pathTraversal.text(), /require\('node:http'\)/);

  const backslashTraversal = await fetch(`${base}/%2e%2e%5cpackage.json`);
  assert.equal(backslashTraversal.status, 404);

  const badMethod = await fetch(`${base}/`, { method: 'POST' });
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get('allow'), 'GET, HEAD');
});
