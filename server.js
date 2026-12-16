'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');
const realtime = require('./realtime');
const gtfsUpdater = require('./gtfsUpdater');

const PROJECT_DIR = __dirname;
const GTFS_DIR = path.resolve(process.env.QVAS_GTFS_DIR || path.join(PROJECT_DIR, 'SEQ_GTFS'));
const AUDIO_DIR = path.join(PROJECT_DIR, 'audio');
const CPAS_DIR = path.join(PROJECT_DIR, 'CPAS');
const PORT = Number(process.env.NTI_PORT) || 4178;
const HOST = process.env.NTI_HOST || '0.0.0.0';
const MAX_DEPARTURES = 8;
const MAX_DEPARTURE_LIMIT = 60;

const status = { ready: false, phase: 'Starting', progress: 0, error: '' };
let index = null;
let loadPromise = null;

function parseCsvRow(line) {
  const values = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i += 1; } else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      values.push(value);
      value = '';
    } else {
      value += ch;
    }
  }
  values.push(value);
  return values;
}

// `accept` receives the raw line first so large files can skip rows cheaply.
async function readCsv(file, onRecord, { accept = null, onProgress = null } = {}) {
  const filePath = path.join(GTFS_DIR, file);
  if (!fs.existsSync(filePath)) throw new Error(`GTFS file is missing: ${filePath}`);
  const size = fs.statSync(filePath).size;
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let headers = null;
  let count = 0;
  for await (const rawLine of lines) {
    const line = headers ? rawLine : rawLine.replace(/^\uFEFF/, '');
    if (!headers) { headers = parseCsvRow(line).map(h => h.trim()); continue; }
    if (!line || (accept && !accept(line))) continue;
    const values = parseCsvRow(line);
    const record = {};
    headers.forEach((h, i) => { record[h] = (values[i] || '').trim(); });
    onRecord(record);
    count += 1;
    if (onProgress && count % 50000 === 0) onProgress(Math.min(99, Math.floor((input.bytesRead / size) * 100)));
  }
}

const cleanStation = name => String(name || '').trim().replace(/\s+station$/i, '');
const stationKey = name => cleanStation(name).toLowerCase().replace(/\s+/g, ' ');

function stopInfo(stop) {
  const name = cleanStation(stop.stop_name.replace(/,\s*(?:platform|stop)\s+\S+.*$/i, '').replace(/\s+station\s*$/i, ''));
  return { id: stationKey(name), name, platform: stop.platform_code || '', lat: Number(stop.stop_lat), lon: Number(stop.stop_lon) };
}

function parseTime(value) {
  const m = /^(\d{1,3}):(\d{2}):(\d{2})$/.exec(value);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

function brisbaneNow(date = new Date()) {
  const f = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Brisbane', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map(p => [p.type, p.value]));
  return { date: `${f.year}${f.month}${f.day}`, seconds: Number(f.hour) * 3600 + Number(f.minute) * 60 + Number(f.second) };
}

function addDays(dateString, days) {
  const d = new Date(Date.UTC(+dateString.slice(0, 4), +dateString.slice(4, 6) - 1, +dateString.slice(6, 8) + days));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

function serviceRuns(serviceId, dateString, calendars, exceptions) {
  const exception = exceptions.get(serviceId)?.get(dateString);
  if (exception === 1) return true;
  if (exception === 2) return false;
  const cal = calendars.get(serviceId);
  if (!cal || dateString < cal.start_date || dateString > cal.end_date) return false;
  const day = new Date(Date.UTC(+dateString.slice(0, 4), +dateString.slice(4, 6) - 1, +dateString.slice(6, 8))).getUTCDay();
  return cal[['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][day]] === '1';
}

async function loadGtfs() {
  status.phase = 'Loading routes';
  const railRoutes = new Map();
  await readCsv('routes.txt', r => { if (r.route_type === '2') railRoutes.set(r.route_id, { color: r.route_color, textColor: r.route_text_color }); });

  status.phase = 'Loading stops';
  const stops = new Map();
  await readCsv('stops.txt', r => stops.set(r.stop_id, stopInfo(r)));

  status.phase = 'Loading trips';
  const trips = new Map();
  await readCsv('trips.txt', r => {
    if (railRoutes.has(r.route_id)) trips.set(r.trip_id, { serviceId: r.service_id, routeId: r.route_id });
  });

  const calendars = new Map();
  await readCsv('calendar.txt', r => calendars.set(r.service_id, r));
  const exceptions = new Map();
  await readCsv('calendar_dates.txt', r => {
    if (!exceptions.has(r.service_id)) exceptions.set(r.service_id, new Map());
    exceptions.get(r.service_id).set(r.date, Number(r.exception_type));
  });

  status.phase = 'Indexing train stop times';
  const rowsByTrip = new Map();
  await readCsv('stop_times.txt', r => {
    let rows = rowsByTrip.get(r.trip_id);
    if (!rows) rowsByTrip.set(r.trip_id, rows = []);
    rows.push(r);
  }, {
    accept: line => {
      const comma = line.indexOf(',');
      return trips.has(line.slice(0, comma).replace(/^"|"$/g, ''));
    },
    onProgress: p => { status.progress = p; }
  });

  status.phase = 'Building patterns';
  const patterns = new Map();
  const departuresByStation = new Map();
  const stationNames = new Map();

  for (const [tripId, rows] of rowsByTrip) {
    const trip = trips.get(tripId);
    rows.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    const seq = [];
    for (const row of rows) {
      const info = stops.get(row.stop_id);
      const time = parseTime(row.departure_time) ?? parseTime(row.arrival_time);
      if (!info || time === null) continue;
      if (seq.length && seq.at(-1).id === info.id) continue;
      seq.push({ ...info, time, stopId: row.stop_id, sequence: Number(row.stop_sequence), pickup: row.pickup_type !== '1' });
    }
    if (seq.length < 2) continue;

    const key = `${trip.routeId}|${seq.map(s => s.id).join('>')}`;
    let pattern = patterns.get(key);
    if (!pattern) {
      pattern = { key, routeId: trip.routeId, ...railRoutes.get(trip.routeId), stops: seq.map(s => ({ id: s.id, name: s.name, lat: s.lat, lon: s.lon })), terminal: seq.at(-1).name };
      patterns.set(key, pattern);
    }
    seq.forEach((s, i) => {
      stationNames.set(s.id, s.name);
      if (i === seq.length - 1 || !s.pickup) return;
      let list = departuresByStation.get(s.id);
      if (!list) departuresByStation.set(s.id, list = []);
      list.push({ serviceId: trip.serviceId, pattern, tripStops: seq, stopIndex: i, time: s.time, platform: s.platform, tripId });
    });
  }
  rowsByTrip.clear();

  const stations = [...departuresByStation.keys()]
    .map(id => ({ id, name: stationNames.get(id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const stopStation = new Map([...stops].map(([stopId, info]) => [stopId, info.id]));
  return { stations, stationNames, departuresByStation, patterns, calendars, exceptions, stopStation };
}

function loadGtfsIndex() {
  if (!loadPromise) {
    status.phase = 'Checking timetable';
    loadPromise = gtfsUpdater.ensure(GTFS_DIR, m => console.log('[Queensland NTI]', m)).then(loadGtfs).then(result => {
      index = result;
      status.phase = 'Ready';
      status.progress = 100;
      status.ready = true;
      gtfsUpdater.watch(GTFS_DIR, reloadIndex, m => console.log('[Queensland NTI]', m));
      return result;
    }).catch(error => {
      status.error = error.message;
      status.phase = 'Failed';
      console.error('[Queensland NTI] GTFS load failed:', error);
      throw error;
    });
  }
  return loadPromise;
}

// Rebuilds the timetable after a refresh; the old index keeps serving until the new one is ready.
async function reloadIndex() {
  const fresh = await loadGtfs();
  index = fresh;
  baselineCache.clear();
  status.phase = 'Ready';
  status.progress = 100;
  console.log('[Queensland NTI] Timetable reloaded.');
}

const isCityBound = (pattern, stopIndex) => pattern.stops.slice(stopIndex + 1).some(s => s.id === 'central');

// Direction of travel: towards Brisbane City even when the service doesn't stop there.
const CENTRAL = { lat: -27.4659, lon: 153.0261 };
const distToCentral = s => Math.hypot(s.lat - CENTRAL.lat, (s.lon - CENTRAL.lon) * 0.89);
function isTowardsCity(pattern, stopIndex) {
  if (isCityBound(pattern, stopIndex)) return true;
  const here = pattern.stops[stopIndex];
  const end = pattern.stops.at(-1);
  if (![here.lat, here.lon, end.lat, end.lon].every(Number.isFinite)) return false;
  return distToCentral(end) < distToCentral(here);
}

const baselineCache = new Map();
function baselineFor(pattern, stationId, stopIndex, data) {
  const cacheKey = `${pattern.key}|${stationId}`;
  if (baselineCache.has(cacheKey)) return baselineCache.get(cacheKey);
  const cityBound = isCityBound(pattern, stopIndex);
  let best = pattern;
  for (const candidate of data.patterns.values()) {
    if (candidate.routeId !== pattern.routeId || candidate.terminal !== pattern.terminal) continue;
    const at = candidate.stops.findIndex(s => s.id === stationId);
    if (at < 0 || isCityBound(candidate, at) !== cityBound) continue;
    if (candidate.stops.length - at > best.stops.length - stopIndex) best = candidate;
  }
  const merged = applyCorridors(best, data);
  baselineCache.set(cacheKey, merged);
  return merged;
}

// Track shared by several routes; every stop on it counts as "normal" for all of them.
const SHARED_CORRIDORS = [
  ['bowen hills', 'petrie'],
  ['bowen hills', 'northgate'],
  ['bowen hills', 'eagle junction'],
  ['bowen hills', 'caboolture'],
  ['boggo road', 'beenleigh'],
  ['roma street', 'darra']
];

// Longest all-stops run between the two endpoints across every pattern that covers both.
function corridorStops(data, [a, b]) {
  data.corridors ||= new Map();
  const key = `${a}|${b}`;
  if (data.corridors.has(key)) return data.corridors.get(key);
  let best = null;
  for (const pattern of data.patterns.values()) {
    const ia = pattern.stops.findIndex(s => s.id === a);
    const ib = pattern.stops.findIndex(s => s.id === b);
    if (ia < 0 || ib < 0) continue;
    const slice = ia < ib ? pattern.stops.slice(ia, ib + 1) : pattern.stops.slice(ib, ia + 1).reverse();
    if (!best || slice.length > best.length) best = slice;
  }
  data.corridors.set(key, best);
  return best;
}

function applyCorridors(pattern, data) {
  let stops = pattern.stops;
  for (const corridor of SHARED_CORRIDORS) {
    const section = corridorStops(data, corridor);
    if (!section) continue;
    const position = new Map(section.map((s, i) => [s.id, i]));
    const inside = stops.map((s, i) => (position.has(s.id) ? i : -1)).filter(i => i >= 0);
    if (inside.length < 2) continue;
    const first = inside[0];
    const last = inside.at(-1);
    const from = position.get(stops[first].id);
    const to = position.get(stops[last].id);
    const piece = from <= to ? section.slice(from, to + 1) : section.slice(to, from + 1).reverse();
    stops = [...stops.slice(0, first), ...piece, ...stops.slice(last + 1)];
  }
  return stops === pattern.stops ? pattern : { ...pattern, stops };
}

// Compares the stops actually served with the full pattern and describes the skipped runs.
function expressSegments(pattern, stopIndex, baseline, stationId) {
  const actual = pattern.stops.slice(stopIndex);
  const base = baseline.stops.slice(baseline.stops.findIndex(s => s.id === stationId));
  const actualPos = new Map(actual.map((s, i) => [s.id, i]));
  const segments = [];
  let i = 1;
  while (i < base.length - 1) {
    if (actualPos.has(base[i].id)) { i += 1; continue; }
    const from = base[i - 1];
    let j = i + 1;
    while (j < base.length && !actualPos.has(base[j].id)) j += 1;
    if (j >= base.length) break;
    const to = base[j];
    const a = actualPos.get(from.id);
    const b = actualPos.get(to.id);
    if (a !== undefined && b > a) {
      const stoppingAt = actual.slice(a + 1, b).map(s => s.name);
      const previous = segments.at(-1);
      // Chain back-to-back skips into one run, e.g. "Petrie to Eagle Junction stopping only at Northgate".
      if (previous && previous.to === from.name) {
        previous.stoppingAt.push(from.name, ...stoppingAt);
        previous.to = to.name;
      } else {
        segments.push({ from: from.name, to: to.name, stoppingAt });
      }
    }
    i = j + 1;
  }
  return segments;
}

function skippedStations(pattern, stopIndex, baseline, stationId) {
  const start = baseline.stops.findIndex(s => s.id === stationId);
  if (start < 0) return [];
  const actualIds = new Set(pattern.stops.slice(stopIndex).map(s => s.id));
  return baseline.stops.slice(start + 1, -1)
    .filter(s => !actualIds.has(s.id))
    .map(s => s.name);
}

function getDepartures(data, stationId, direction, now = new Date(), limit = MAX_DEPARTURES) {
  const list = data.departuresByStation.get(stationId) || [];
  const clock = brisbaneNow(now);
  // Services after midnight belong to the previous GTFS service day until 3 AM.
  const base = clock.seconds < 3 * 3600
    ? { date: addDays(clock.date, -1), seconds: clock.seconds + 86400 }
    : clock;
  const wantCity = direction === 'to-city';
  const upcoming = [];
  let earlierToday = false;

  for (let offset = 0; offset <= 1; offset += 1) {
    const date = addDays(base.date, offset);
    for (const d of list) {
      if (isTowardsCity(d.pattern, d.stopIndex) !== wantCity) continue;
      if (!serviceRuns(d.serviceId, date, data.calendars, data.exceptions)) continue;
      let absolute = offset * 86400 + d.time;
      let live = null;
      const info = realtime.lookup(d.tripId, d.tripStops || d.pattern.stops, d.stopIndex, data.stopStation);
      if (info && (info.startDate ? info.startDate === date : offset === 0)) {
        if (info.cancelled || info.skippedIndexes?.includes(d.stopIndex)) continue;
        if (info.skippedIndexes && d.pattern.stops.slice(d.stopIndex + 1).every((stop, index) => info.skippedIndexes.includes(d.stopIndex + index + 1))) continue;
        live = info;
        if (info.time !== undefined) absolute = base.seconds + info.time - Math.floor(now.getTime() / 1000);
        else if (info.delay !== null && info.delay !== undefined) absolute += info.delay;
      }
      if (absolute >= base.seconds) upcoming.push({ d, offset, absolute, live, date });
      else if (offset === 0) earlierToday = true;
    }
  }
  upcoming.sort((a, b) => a.absolute - b.absolute);

  return upcoming.slice(0, limit).map(({ d, offset, absolute, live, date }, position) => {
    const scheduledPattern = d.pattern;
    const removed = new Set((live?.skippedIndexes || []).filter(index => index > d.stopIndex));
    const pattern = removed.size ? { ...scheduledPattern, stops: scheduledPattern.stops.filter((stop, index) => !removed.has(index)) } : scheduledPattern;
    const stopIndex = pattern.stops.findIndex(stop => stop.id === stationId);
    const baseline = baselineFor(scheduledPattern, stationId, d.stopIndex, data);
    const segments = expressSegments(pattern, stopIndex, baseline, stationId);
    const skipped = skippedStations(pattern, stopIndex, baseline, stationId);
    const remaining = pattern.stops.slice(stopIndex + 1).map(s => s.name);
    const stoppingPattern = scheduledPattern.stops.slice(d.stopIndex + 1).map((stop, index) => ({
      name: stop.name,
      skipped: removed.has(d.stopIndex + 1 + index)
    }));
    const vehicle = offset === 0 || live?.startDate === date ? realtime.vehicle(d.tripId, date, data.stopStation) : null;
    if (vehicle) vehicle.station = data.stationNames?.get(vehicle.station) || vehicle.station;
    const shown = absolute - offset * 86400;
    const hour = Math.floor(shown / 3600) % 24;
    return {
      tripId: d.tripId,
      serviceDate: date,
      terminal: pattern.stops.at(-1).name,
      color: pattern.color || '',
      textColor: pattern.textColor || '',
      cityBound: isCityBound(pattern, stopIndex),
      toCity: wantCity,
      platform: d.platform,
      minutesUntil: Math.max(0, Math.ceil((absolute - base.seconds) / 60)),
      secondsUntil: Math.max(0, absolute - base.seconds),
      northbound: pattern.stops.at(-1).lat > pattern.stops[stopIndex].lat,
      hour,
      minute: Math.floor((shown % 3600) / 60),
      delaySeconds: live?.time !== undefined ? absolute - (offset * 86400 + d.time) : live?.delay ?? 0,
      realtime: live?.delay != null || live?.time !== undefined,
      patternChanged: removed.size > 0,
      vehicle,
      nextServiceDay: offset > 0,
      lastTrainDeparted: position === 0 && offset > 0 && earlierToday,
      allStations: segments.length === 0,
      remainingStops: remaining,
      stoppingPattern,
      skippedStations: skipped,
      expressSegments: segments
    };
  });
}

function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const DEVICES_FILE = process.env.NTI_DEVICES_FILE || path.join(PROJECT_DIR, 'devices.json');
const ONLINE_MS = 10000;
const devices = new Map();

try {
  for (const d of JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'))) devices.set(d.id, { ...d, lastSeen: 0 });
} catch { /* no saved devices yet */ }

function saveDevices() {
  const data = [...devices.values()].map(({ lastSeen, pending, ...rest }) => rest);
  fs.promises.writeFile(DEVICES_FILE, JSON.stringify(data, null, 2))
    .catch(error => console.error('[Queensland NTI] Could not save devices:', error));
}

const publicDevice = ({ pending, ...d }) => ({ ...d, type: d.type || 'nti', online: Date.now() - d.lastSeen < ONLINE_MS });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 10000) { reject(new Error('Body too large.')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { reject(new Error('Invalid JSON.')); } });
    req.on('error', reject);
  });
}

async function handleDeviceApi(req, res, route, url) {
  const validId = id => typeof id === 'string' && /^[\w-]{4,64}$/.test(id);

  if (req.method === 'GET' && route === '/api/devices') {
    return sendJson(res, 200, { devices: [...devices.values()].map(publicDevice) });
  }

  if (req.method === 'GET' && route === '/api/devices/poll') {
    const id = url.searchParams.get('id');
    if (!validId(id)) return sendJson(res, 400, { error: 'Bad device id.' });
    let device = devices.get(id);
    if (!device) {
      const reported = url.searchParams.get('station') || '';
      const type = url.searchParams.get('type') === 'cpas' ? 'cpas' : 'nti';
      const prefix = type === 'cpas' ? 'CPAS' : 'NTI';
      device = {
        id,
        type,
        name: `${prefix} ${Math.max(0, ...[...devices.values()].map(d => Number(new RegExp(`^${prefix} (\\d+)$`).exec(d.name)?.[1]) || 0)) + 1}`,
        station: index && index.departuresByStation.has(reported) ? reported : '',
        volume: 25,
        screenOn: true,
        status: 'active',
        lastSeen: 0
      };
      devices.set(id, device);
      saveDevices();
    }
    device.lastSeen = Date.now();
    const commands = device.pending || [];
    device.pending = [];
    return sendJson(res, 200, { ...publicDevice(device), commands });
  }

  if (req.method === 'POST' && route === '/api/devices/test-all') {
    let sent = 0;
    for (const device of devices.values()) {
      if (Date.now() - device.lastSeen >= ONLINE_MS) continue;
      (device.pending ||= []).push({ type: 'message' });
      sent += 1;
    }
    return sendJson(res, 200, { sent });
  }

  if (req.method === 'POST' && (route === '/api/devices/update' || route === '/api/devices/remove')) {
    let body;
    try { body = await readBody(req); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    const device = validId(body.id) ? devices.get(body.id) : null;
    if (!device) return sendJson(res, 404, { error: 'Unknown device.' });
    if (route === '/api/devices/remove') {
      devices.delete(device.id);
      saveDevices();
      return sendJson(res, 200, { ok: true });
    }
    if ('name' in body) {
      const name = String(body.name).trim().slice(0, 40);
      if (!name) return sendJson(res, 400, { error: 'Name cannot be empty.' });
      device.name = name;
    }
    if ('station' in body) {
      if (body.station !== '' && !(index && index.departuresByStation.has(body.station))) return sendJson(res, 400, { error: 'Unknown station.' });
      device.station = body.station;
    }
    if ('volume' in body) {
      const volume = Number(body.volume);
      if (!Number.isFinite(volume)) return sendJson(res, 400, { error: 'Bad volume.' });
      device.volume = Math.min(100, Math.max(0, Math.round(volume)));
    }
    if ('screenOn' in body) device.screenOn = Boolean(body.screenOn);
    if ('test' in body) {
      if (body.test === 'message') (device.pending ||= []).push({ type: 'message' });
      else if (!['approaching', 'arriving'].includes(body.test)) return sendJson(res, 400, { error: 'Bad test mode.' });
      else (device.pending ||= []).push({ type: 'test', mode: body.test });
    }
    if ('status' in body) {
      if (!['active', 'out-of-order'].includes(body.status)) return sendJson(res, 400, { error: 'Bad status.' });
      device.status = body.status;
    }
    saveDevices();
    return sendJson(res, 200, publicDevice(device));
  }

  return sendJson(res, 404, { error: 'Not found.' });
}

const CPAS_TICK_MS = 5000;
const CPAS_APPROACH_SECONDS = 120;
const CPAS_ARRIVE_SECONDS = 60;
const cpasClients = new Map();
const cpasAnnounced = new Set();

function cpasBoard(station) {
  const now = new Date();
  return [...getDepartures(index, station, 'to-city', now, 8), ...getDepartures(index, station, 'from-city', now, 8)]
    .filter(d => !d.nextServiceDay)
    .sort((a, b) => a.secondsUntil - b.secondsUntil);
}

function cpasSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function cpasTick() {
  if (!index) return;
  const day = new Date().toDateString();
  for (const [station, clients] of cpasClients) {
    if (!clients.size) continue;
    let deps;
    try { deps = cpasBoard(station); } catch { continue; }
    const commands = [];
    for (const dep of deps) {
      const base = `${day}|${station}|${dep.tripId}|${dep.hour}:${dep.minute}`;
      if (dep.secondsUntil < CPAS_ARRIVE_SECONDS) {
        if (!cpasAnnounced.has(`${base}|arriving`)) {
          cpasAnnounced.add(`${base}|approaching`);
          cpasAnnounced.add(`${base}|arriving`);
          commands.push({ mode: 'arriving', dep });
        }
      } else if (dep.secondsUntil <= CPAS_APPROACH_SECONDS && !cpasAnnounced.has(`${base}|approaching`)) {
        cpasAnnounced.add(`${base}|approaching`);
        commands.push({ mode: 'approaching', dep });
      }
    }
    for (const res of clients) {
      cpasSend(res, 'board', { deps });
      commands.forEach(c => cpasSend(res, 'announce', c));
    }
  }
}
setInterval(cpasTick, CPAS_TICK_MS).unref();

function handleCpasApi(req, res, route, url) {
  if (!index) return sendJson(res, 503, { error: 'Timetable is still loading.' });
  if (route === '/api/cpas/events' && req.method === 'GET') {
    const station = url.searchParams.get('station') || '';
    if (!index.departuresByStation.has(station)) return sendJson(res, 400, { error: 'Unknown station.' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    if (!cpasClients.has(station)) cpasClients.set(station, new Set());
    cpasClients.get(station).add(res);
    req.on('close', () => cpasClients.get(station)?.delete(res));
    cpasSend(res, 'board', { deps: cpasBoard(station) });
    return;
  }
  // POST /api/cpas/announce?station=ID&mode=approaching|arriving&index=0 pushes an announcement for a listed train.
  if (route === '/api/cpas/announce' && req.method === 'POST') {
    const station = url.searchParams.get('station') || '';
    const mode = url.searchParams.get('mode') === 'arriving' ? 'arriving' : 'approaching';
    if (!index.departuresByStation.has(station)) return sendJson(res, 400, { error: 'Unknown station.' });
    const dep = cpasBoard(station)[Number(url.searchParams.get('index')) || 0];
    if (!dep) return sendJson(res, 404, { error: 'No upcoming train.' });
    const clients = cpasClients.get(station) || new Set();
    clients.forEach(c => cpasSend(c, 'announce', { mode, dep }));
    return sendJson(res, 200, { sentTo: clients.size, mode, train: dep.terminal });
  }
  return sendJson(res, 404, { error: 'Not found.' });
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/devices.js': ['devices.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/announcer.js': ['announcer.js', 'text/javascript; charset=utf-8'],
  '/cpas.js': ['cpas.js', 'text/javascript; charset=utf-8'],
  '/cpasAnnouncer.js': ['cpasAnnouncer.js', 'text/javascript; charset=utf-8'],
  '/kiosk': ['index.html', 'text/html; charset=utf-8'],
  '/kiosk.js': ['kiosk.js', 'text/javascript; charset=utf-8'],
  '/audiocache.js': ['audiocache.js', 'text/javascript; charset=utf-8'],
  '/kiosk.css': ['kiosk.css', 'text/css; charset=utf-8'],
  '/chirp.wav': ['chirp.wav', 'audio/wav'],
  '/helvetica-neue-bold-italic.otf': ['helvetica-neue-bold-italic.otf', 'font/otf']
};

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    if (route === '/api/gtfs/refresh') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
      if (!status.ready) return sendJson(res, 503, { error: 'Timetable is not ready.' });
      try {
        await gtfsUpdater.refresh(GTFS_DIR, reloadIndex, message => console.log('[Queensland NTI]', message));
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendJson(res, 500, { error: error.message });
      }
    }
    if (route.startsWith('/api/devices')) return handleDeviceApi(req, res, route, url);
    if (route.startsWith('/api/cpas/')) return handleCpasApi(req, res, route, url);
    if (route === '/api/realtime') {
      if (req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch (error) { return sendJson(res, 400, { error: error.message }); }
        realtime.setEnabled(body.enabled);
      }
      return sendJson(res, 200, realtime.status());
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });

    if (route === '/api/health') return sendJson(res, 200, status);

    if (route === '/api/audio' || route === '/api/cpas-audio') {
      try {
        const names = (await fs.promises.readdir(route === '/api/audio' ? AUDIO_DIR : CPAS_DIR)).filter(n => /\.wav$/i.test(n)).sort();
        return sendJson(res, 200, { clips: names });
      } catch (error) {
        return sendJson(res, 500, { error: `Could not read audio folder: ${error.message}` });
      }
    }

    if (route === '/api/stations' || route === '/api/departures') {
      if (status.error) return sendJson(res, 500, { error: status.error });
      if (!index) return sendJson(res, 503, { error: 'Timetable is still loading.' });
      if (route === '/api/stations') return sendJson(res, 200, { stations: index.stations });
      const station = url.searchParams.get('station') || '';
      const direction = url.searchParams.get('direction') || '';
      const limit = Math.min(MAX_DEPARTURE_LIMIT, Math.max(1, Number(url.searchParams.get('limit')) || MAX_DEPARTURES));
      if (!index.departuresByStation.has(station)) return sendJson(res, 400, { error: 'Unknown station.' });
      if (!['to-city', 'from-city'].includes(direction)) return sendJson(res, 400, { error: 'Direction must be to-city or from-city.' });
      return sendJson(res, 200, { departures: getDepartures(index, station, direction, new Date(), limit) });
    }

    if (route.startsWith('/audio/') || route.startsWith('/cpas-audio/')) {
      const dir = route.startsWith('/audio/') ? AUDIO_DIR : CPAS_DIR;
      let name;
      try { name = decodeURIComponent(route.slice(route.indexOf('/', 1) + 1)); } catch { return sendJson(res, 400, { error: 'Bad path.' }); }
      const file = path.join(dir, name);
      if (name !== path.basename(name) || !/\.wav$/i.test(name) || !fs.existsSync(file)) {
        return sendJson(res, 404, { error: 'Audio clip not found.' });
      }
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(file).pipe(res);
    }

    const entry = STATIC[route];
    if (!entry) return sendJson(res, 404, { error: 'Not found.' });
    try {
      const content = await fs.promises.readFile(path.join(PROJECT_DIR, entry[0]));
      res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-store' });
      res.end(content);
    } catch (error) {
      sendJson(res, 500, { error: error.message });
    }
  });
}

function startServer({ port = PORT, host = HOST } = {}) {
  const server = createServer();
  server.on('error', error => { console.error('[Queensland NTI] Server error:', error.message); process.exitCode = 1; });
  server.listen(port, host, () => {
    const listeningPort = server.address().port;
    console.log(`[Queensland NTI] Web app: http://127.0.0.1:${listeningPort}`);
    for (const list of Object.values(require('os').networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`[Queensland NTI] From other devices: http://${a.address}:${listeningPort}/`);
    }
    realtime.start();
loadGtfsIndex().then(() => console.log('[Queensland NTI] Timetable ready.')).catch(() => {});
  });
  return server;
}

if (require.main === module) startServer();

module.exports = { createServer, getDepartures, loadGtfsIndex, startServer };
