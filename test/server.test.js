'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer, cleanName, getLanUrls } = require('../server.js');

const silentLogger = { warn() {}, error() {}, info() {}, log() {} };

const A = 'client-aaaa-0001';
const B = 'client-bbbb-0002';
const C = 'client-cccc-0003';
const D = 'client-dddd-0004';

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

async function openSse(base) {
  const controller = new AbortController();
  const events = [];

  const response = await fetch(`${base}/api/events`, {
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

test('utilidades: cleanName, ids y URLs de red', () => {
  assert.equal(cleanName('  Ana   María  '), 'Ana María');
  assert.equal(cleanName('Ana\nMaría\tLópez'), 'Ana María López');
  assert.equal(cleanName('   '), null);
  assert.equal(cleanName(123), null);
  assert.equal(cleanName(null), null);
  assert.equal(cleanName('a'.repeat(30)), 'a'.repeat(30));
  assert.equal(cleanName('a'.repeat(31)), null);
  assert.equal(cleanName('😀'.repeat(30)), '😀'.repeat(30));
  assert.equal(cleanName('😀'.repeat(31)), null);

  const urls = getLanUrls(4321);
  assert.ok(Array.isArray(urls));
  for (const url of urls) assert.match(url, /^http:\/\/\d+\.\d+\.\d+\.\d+:4321$/);
});

test('flujo completo de turnos, cola y prioridad', async (t) => {
  const { base } = await launch(t);

  // Estado inicial
  const initial = await getState(base);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  assert.equal(initial.data.bathroom.occupied, false);
  assert.equal(initial.data.bathroom.occupant, null);
  assert.deepEqual(initial.data.queue, []);
  assert.equal(initial.data.headId, null);
  assert.equal(typeof initial.data.instanceId, 'string');
  assert.ok(initial.data.instanceId.length > 8);
  assert.ok(Number.isFinite(initial.data.serverNow));

  // No se puede hacer fila si el baño está libre y no hay nadie esperando
  const joinWhenFree = await post(base, '/api/queue', { clientId: B, name: 'Beto' });
  assert.equal(joinWhenFree.status, 409);
  assert.equal(joinWhenFree.data.code, 'BATHROOM_FREE');

  // A ocupa el baño; el nombre se normaliza
  const occA = await post(base, '/api/occupy', { clientId: A, name: '  Ana   María ' });
  assert.equal(occA.status, 200);
  assert.equal(occA.data.ok, true);
  assert.equal(occA.data.occupied, true);
  assert.equal(occA.data.already, false);
  assert.equal(occA.data.state.bathroom.occupied, true);
  assert.equal(occA.data.state.bathroom.occupant.id, A);
  assert.equal(occA.data.state.bathroom.occupant.name, 'Ana María');
  const startedAtA = occA.data.state.bathroom.occupant.startedAt;
  assert.ok(Number.isFinite(startedAtA));
  assert.equal(occA.data.state.revision, 1);

  // Ocupar de nuevo es idempotente y no reinicia el temporizador
  const occAgain = await post(base, '/api/occupy', { clientId: A, name: 'Otro nombre' });
  assert.equal(occAgain.status, 200);
  assert.equal(occAgain.data.already, true);
  assert.equal(occAgain.data.state.bathroom.occupant.startedAt, startedAtA);
  assert.equal(occAgain.data.state.bathroom.occupant.name, 'Ana María');
  assert.equal(occAgain.data.state.revision, 1);

  // Otro usuario no puede ocupar un baño ocupado
  const occB = await post(base, '/api/occupy', { clientId: B, name: 'Beto' });
  assert.equal(occB.status, 409);
  assert.equal(occB.data.code, 'OCCUPIED');

  // El ocupante no puede unirse a la cola
  const joinA = await post(base, '/api/queue', { clientId: A, name: 'Ana María' });
  assert.equal(joinA.status, 409);
  assert.equal(joinA.data.code, 'ALREADY_OCCUPANT');

  // B y C hacen fila; repetir no duplica
  const joinB = await post(base, '/api/queue', { clientId: B, name: 'Beto' });
  assert.equal(joinB.status, 200);
  assert.equal(joinB.data.joined, true);
  assert.equal(joinB.data.already, false);
  assert.deepEqual(
    joinB.data.state.queue.map((p) => p.id),
    [B]
  );

  const joinBAgain = await post(base, '/api/queue', { clientId: B, name: 'Beto' });
  assert.equal(joinBAgain.status, 200);
  assert.equal(joinBAgain.data.already, true);
  assert.equal(joinBAgain.data.state.queue.length, 1);
  assert.equal(joinBAgain.data.state.revision, joinB.data.state.revision);

  const joinC = await post(base, '/api/queue', { clientId: C, name: 'Carla' });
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
  assert.equal(exitA.data.state.bathroom.occupied, false);
  assert.equal(exitA.data.state.headId, B);
  assert.deepEqual(
    exitA.data.state.queue.map((p) => p.id),
    [B, C]
  );

  // C no puede saltarse el turno de B
  const occC = await post(base, '/api/occupy', { clientId: C, name: 'Carla' });
  assert.equal(occC.status, 409);
  assert.equal(occC.data.code, 'NOT_YOUR_TURN');

  // B entra desde la cabecera de la cola
  const occB2 = await post(base, '/api/occupy', { clientId: B, name: 'Beto' });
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

  // B sale; baño libre con C como cabeza
  const exitB = await post(base, '/api/exit', { clientId: B });
  assert.equal(exitB.data.state.headId, C);

  // La cabeza no puede saltarse a sí misma
  const skipSelf = await post(base, '/api/skip-head', { clientId: C });
  assert.equal(skipSelf.status, 409);
  assert.equal(skipSelf.data.code, 'CANNOT_SKIP_SELF');

  // A se une detrás de C aunque el baño esté libre (hay cola)
  const joinA2 = await post(base, '/api/queue', { clientId: A, name: 'Ana María' });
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
  const occA2 = await post(base, '/api/occupy', { clientId: A, name: 'Ana María' });
  assert.equal(occA2.status, 200);
  assert.equal(occA2.data.state.bathroom.occupant.id, A);
  assert.deepEqual(occA2.data.state.queue, []);

  const exitA2 = await post(base, '/api/exit', { clientId: A });
  assert.equal(exitA2.data.state.bathroom.occupied, false);
  assert.equal(exitA2.data.state.headId, null);

  // Salir sin baño ocupado es idempotente
  const exitAgain = await post(base, '/api/exit', { clientId: A });
  assert.equal(exitAgain.status, 200);
  assert.equal(exitAgain.data.alreadyFree, true);
  assert.equal(exitAgain.data.forced, false);
});

test('salida forzada, renombrado y validaciones de la API', async (t) => {
  const { base } = await launch(t);

  await post(base, '/api/occupy', { clientId: A, name: 'Ana' });
  await post(base, '/api/queue', { clientId: B, name: 'Beto' });
  await post(base, '/api/queue', { clientId: C, name: 'Carla' });

  // Cualquier cliente puede liberar el baño si el ocupante olvidó salir
  const forced = await post(base, '/api/exit', { clientId: C });
  assert.equal(forced.status, 200);
  assert.equal(forced.data.forced, true);
  assert.equal(forced.data.alreadyFree, false);
  assert.equal(forced.data.state.bathroom.occupied, false);
  assert.equal(forced.data.state.headId, B);
  assert.deepEqual(
    forced.data.state.queue.map((p) => p.id),
    [B, C]
  );

  // Renombrar a alguien de la cola
  const renamed = await post(base, '/api/rename', { clientId: B, name: '  Bruno   X ' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.updated, true);
  assert.equal(renamed.data.state.queue[0].name, 'Bruno X');

  // Renombrar a alguien que no está en la cola ni ocupa el baño
  const renamedNobody = await post(base, '/api/rename', { clientId: D, name: 'Dani' });
  assert.equal(renamedNobody.status, 200);
  assert.equal(renamedNobody.data.updated, false);

  // Renombrar al ocupante
  const bOccupies = await post(base, '/api/occupy', { clientId: B, name: 'Bruno X' });
  assert.equal(bOccupies.status, 200);
  const renamedOcc = await post(base, '/api/rename', { clientId: B, name: 'Bruno' });
  assert.equal(renamedOcc.data.updated, true);
  assert.equal(renamedOcc.data.state.bathroom.occupant.name, 'Bruno');

  // --- Validaciones ---
  const badNameEmpty = await post(base, '/api/queue', { clientId: D, name: '   ' });
  assert.equal(badNameEmpty.status, 400);
  assert.equal(badNameEmpty.data.code, 'INVALID_NAME');

  const badNameLong = await post(base, '/api/queue', { clientId: D, name: 'x'.repeat(31) });
  assert.equal(badNameLong.status, 400);
  assert.equal(badNameLong.data.code, 'INVALID_NAME');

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

  const wrongMethod = await fetch(`${base}/api/occupy`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, POST');
  assert.equal((await wrongMethod.json()).code, 'METHOD_NOT_ALLOWED');

  const wrongMethodState = await post(base, '/api/state', {});
  assert.equal(wrongMethodState.status, 405);
  assert.equal(wrongMethodState.data.code, 'METHOD_NOT_ALLOWED');

  // Un nombre con HTML se guarda como texto plano (el cliente usa textContent)
  const htmlName = await post(base, '/api/queue', { clientId: D, name: '<b>Dani</b>' });
  assert.equal(htmlName.status, 200);
  assert.equal(htmlName.data.state.queue.find((p) => p.id === D).name, '<b>Dani</b>');

  // La lista sigue siendo válida tras todas las validaciones
  const finalState = await getState(base);
  assert.equal(finalState.data.bathroom.occupant.id, B);
  assert.deepEqual(
    finalState.data.queue.map((p) => p.id),
    [C, D]
  );
});

test('persistencia en disco y recuperación tras reiniciar', async (t) => {
  const { dir, dataFile } = tempDataFile();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = await launch(t, { dataFile });
  await post(first.base, '/api/occupy', { clientId: A, name: 'Ana' });
  const stateBefore = (await getState(first.base)).data;
  const startedAt = stateBefore.bathroom.occupant.startedAt;
  await post(first.base, '/api/queue', { clientId: B, name: 'Beto' });
  await post(first.base, '/api/queue', { clientId: C, name: 'Carla' });

  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.occupant.id, A);
  assert.deepEqual(
    saved.queue.map((p) => p.id),
    [B, C]
  );

  const oldInstanceId = stateBefore.instanceId;
  await first.handle.close();

  // Segundo arranque con el mismo archivo
  const second = await launch(t, { dataFile });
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

  // El estado restaurado sigue gobernando las acciones
  const blocked = await post(second.base, '/api/occupy', { clientId: B, name: 'Beto' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'OCCUPIED');

  const exitA = await post(second.base, '/api/exit', { clientId: A });
  assert.equal(exitA.data.state.headId, B);
  const occB = await post(second.base, '/api/occupy', { clientId: B, name: 'Beto' });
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

  // Un archivo corrupto no impide arrancar: se empieza limpio
  fs.writeFileSync(dataFile, '{ esto no es json', 'utf8');
  const third = await launch(t, { dataFile });
  const fresh = await getState(third.base);
  assert.equal(fresh.data.bathroom.occupied, false);
  assert.deepEqual(fresh.data.queue, []);
  await third.handle.close();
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

  // Ocupa A: evento state para todos
  await post(base, '/api/occupy', { clientId: A, name: 'Ana' });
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
  await post(base, '/api/queue', { clientId: B, name: 'Beto' });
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

  // A sale -> estado libre con B como cabeza; no debe haber más alarmas de A
  await post(base, '/api/exit', { clientId: A });
  const freeEvent = await sseA.waitFor(
    (e) => e.event === 'state' && !e.parsed.bathroom.occupied && e.parsed.queue.length === 1,
    { label: 'baño libre con B en cabeza' }
  );
  assert.equal(freeEvent.parsed.headId, B);
  const countAfterExit = sseA.events.filter((e) => e.event === 'alarm').length;

  // B ocupa y sale antes del primer umbral: sus alarmas se cancelan
  await post(base, '/api/occupy', { clientId: B, name: 'Beto' });
  await sseA.waitFor(
    (e) => e.event === 'state' && e.parsed.bathroom.occupied && e.parsed.bathroom.occupant.id === B,
    { label: 'B ocupa' }
  );
  await post(base, '/api/exit', { clientId: B });
  await sseA.waitFor(
    (e) => e.event === 'state' && !e.parsed.bathroom.occupied && e.parsed.queue.length === 0,
    { label: 'B sale' }
  );
  const countAfterBExit = sseA.events.filter((e) => e.event === 'alarm').length;
  assert.equal(countAfterBExit, countAfterExit);

  await delay(520);
  assert.equal(
    sseA.events.filter((e) => e.event === 'alarm').length,
    countAfterExit,
    'No deben dispararse alarmas de un turno que ya terminó'
  );

  // C ocupa, A se une y A libera el baño (salida forzada): se cancelan las alarmas de C
  await post(base, '/api/occupy', { clientId: C, name: 'Carla' });
  await post(base, '/api/queue', { clientId: A, name: 'Ana' });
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

  const countAfterForced = sseA.events.filter((e) => e.event === 'alarm').length;
  assert.equal(countAfterForced, countAfterExit);
  await delay(520);
  assert.equal(
    sseA.events.filter((e) => e.event === 'alarm').length,
    countAfterExit,
    'La salida forzada debe cancelar las alarmas del ocupante anterior'
  );

  // A (cabeza) entra y las alarmas vuelven a funcionar para su nuevo turno
  await post(base, '/api/occupy', { clientId: A, name: 'Ana' });
  await sseA.waitFor(
    (e) => e.event === 'alarm' && e.parsed.occupantId === A && e.parsed.level === 21 && e.parsed.startedAt !== startedAt,
    { timeout: 2500, label: 'alarmas del nuevo turno de A' }
  );

  await sseA.close();
  await sseB.close();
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
