'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const vm = require('node:vm');
const realtime = require('../realtime');
const gtfsUpdater = require('../gtfsUpdater');
const { getDepartures } = require('../server');

test('real-time updates apply only to their service date', t => {
  const originalLookup = realtime.lookup;
  t.after(() => { realtime.lookup = originalLookup; });

  const pattern = {
    key: 'pattern', routeId: 'route', terminal: 'Central',
    stops: [
      { id: 'home', name: 'Home', lat: -27.5, lon: 153 },
      { id: 'central', name: 'Central', lat: -27.46, lon: 153 }
    ]
  };
  const data = {
    departuresByStation: new Map([['home', [{ serviceId: 'service', pattern, stopIndex: 0, time: 39600, tripId: 'trip' }]]]),
    patterns: new Map([['pattern', pattern]]),
    calendars: new Map([['service', {
      start_date: '20260101', end_date: '20271231', monday: '1', tuesday: '1', wednesday: '1',
      thursday: '1', friday: '1', saturday: '1', sunday: '1'
    }]]),
    exceptions: new Map(),
    stopStation: new Map()
  };
  const now = new Date('2026-12-16T00:00:00Z');

  realtime.lookup = () => ({ cancelled: true, startDate: '20261217' });
  let departures = getDepartures(data, 'home', 'to-city', now);
  assert.equal(departures.length, 1);
  assert.equal(departures[0].nextServiceDay, false);

  realtime.lookup = () => ({ delay: 120, startDate: '20261217' });
  departures = getDepartures(data, 'home', 'to-city', now);
  assert.equal(departures.length, 2);
  assert.equal(departures[0].realtime, false);
  assert.equal(departures[1].realtime, true);
  assert.equal(departures[1].delaySeconds, 120);

  realtime.lookup = () => ({ cancelled: true });
  departures = getDepartures(data, 'home', 'to-city', now);
  assert.equal(departures.length, 1);
  assert.equal(departures[0].nextServiceDay, true);
});

test('live stop changes and predicted times update departures', t => {
  const originalLookup = realtime.lookup;
  t.after(() => { realtime.lookup = originalLookup; });
  const pattern = {
    key: 'changed-pattern', routeId: 'route', terminal: 'Central',
    stops: [
      { id: 'home', name: 'Home', lat: -27.5, lon: 153 },
      { id: 'middle', name: 'Middle', lat: -27.48, lon: 153 },
      { id: 'central', name: 'Central', lat: -27.46, lon: 153 }
    ]
  };
  const data = {
    departuresByStation: new Map([['home', [{ serviceId: 'service', pattern, stopIndex: 0, time: 39600, tripId: 'trip' }]]]),
    patterns: new Map([['changed-pattern', pattern]]),
    calendars: new Map([['service', {
      start_date: '20260101', end_date: '20271231', monday: '1', tuesday: '1', wednesday: '1',
      thursday: '1', friday: '1', saturday: '1', sunday: '1'
    }]]),
    exceptions: new Map(),
    stopStation: new Map()
  };
  const now = new Date('2026-12-16T00:00:00Z');
  realtime.lookup = () => ({ startDate: '20261216', delay: null, time: now.getTime() / 1000 + 300, skippedIndexes: [1] });
  const departures = getDepartures(data, 'home', 'to-city', now);
  assert.equal(departures[0].minutesUntil, 5);
  assert.equal(departures[0].realtime, true);
  assert.equal(departures[0].patternChanged, true);
  assert.deepEqual(departures[0].remainingStops, ['Central']);
  assert.deepEqual(departures[0].skippedStations, ['Middle']);

  realtime.lookup = () => ({ startDate: '20261216', delay: null, skippedIndexes: [0] });
  assert.equal(getDepartures(data, 'home', 'to-city', now)[0].nextServiceDay, true);

  realtime.lookup = () => ({ startDate: '20261216', delay: null, skippedIndexes: [1, 2] });
  assert.equal(getDepartures(data, 'home', 'to-city', now)[0].nextServiceDay, true);
});

function varint(value) {
  let number = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(number & 127n);
    number >>= 7n;
    if (number) byte |= 128;
    bytes.push(byte);
  } while (number);
  return Buffer.from(bytes);
}

function protobufField(field, value) {
  if (typeof value === 'number') return Buffer.concat([varint(field * 8), varint(value)]);
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

test('concurrent GTFS refreshes share one download and report failures', async t => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  let requests = 0;
  global.fetch = async () => {
    requests += 1;
    await new Promise(resolve => setImmediate(resolve));
    return { ok: false, status: 503 };
  };
  const refreshes = await Promise.allSettled([
    gtfsUpdater.refresh(path.join(__dirname, 'gtfs-test'), () => {}, () => {}),
    gtfsUpdater.refresh(path.join(__dirname, 'gtfs-test'), () => {}, () => {})
  ]);
  assert.equal(requests, 1);
  assert.ok(refreshes.every(result => result.status === 'rejected' && /503/.test(result.reason.message)));
});

test('CPAS clips retain their original silence when scheduled without a gap', async () => {
  const starts = [];
  const samples = new Float32Array(1000);
  samples.fill(0.5, 100, 900);
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 10; this.destination = {}; }
    async decodeAudioData() {
      return { duration: 1, length: samples.length, sampleRate: 1000, numberOfChannels: 1, getChannelData: () => samples };
    }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createBufferSource() {
      return { connect() {}, disconnect() {}, stop() {}, start(when) { starts.push({ when, duration: this.buffer.duration }); } };
    }
  }
  const context = {
    window: { AudioContext: FakeAudioContext },
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }),
    setTimeout
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'audiocache.js'), 'utf8'), context);
  const handle = context.window.AudioCache.playSequence('/cpas-audio', ['first.wav', 'second.wav'], 1, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(starts, [{ when: 10.05, duration: 1 }, { when: 11.05, duration: 1 }]);
  handle.pause();
  await handle.promise;
});

test('decodes trip changes and fresh vehicle reports independently', async t => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  const timestamp = Math.floor(Date.now() / 1000);
  const trip = Buffer.concat([protobufField(1, 'trip'), protobufField(3, '20261216')]);
  const event = Buffer.concat([protobufField(1, 120), protobufField(2, timestamp + 120)]);
  const firstStop = Buffer.concat([protobufField(1, 1), protobufField(3, event), protobufField(4, 'first')]);
  const skippedStop = Buffer.concat([protobufField(1, 2), protobufField(4, 'second'), protobufField(5, 1)]);
  const update = Buffer.concat([protobufField(1, trip), protobufField(2, firstStop), protobufField(2, skippedStop)]);
  const tripFeed = protobufField(2, protobufField(3, update));
  const position = Buffer.concat([protobufField(1, trip), protobufField(3, 1), protobufField(4, 1), protobufField(5, timestamp), protobufField(7, 'first')]);
  const vehicleFeed = protobufField(2, protobufField(4, position));
  global.fetch = async url => ({ ok: true, arrayBuffer: async () => url.includes('VehiclePositions') ? vehicleFeed : tripFeed });
  realtime.start();
  await new Promise(resolve => setImmediate(resolve));

  const stops = [{ id: 'home', stopId: 'first', sequence: 1 }, { id: 'middle', stopId: 'second', sequence: 2 }];
  const stopStation = new Map([['first', 'home'], ['second', 'middle']]);
  assert.deepEqual(realtime.lookup('trip', stops, 0, stopStation), {
    delay: 120, time: timestamp + 120, skippedIndexes: [1], startDate: '20261216'
  });
  assert.deepEqual(realtime.vehicle('trip', '20261216', stopStation), { station: 'home', status: 'stopped', timestamp });
  assert.equal(realtime.vehicle('trip', '20261217', stopStation), null);
  assert.equal(realtime.status().vehiclesLive, true);
});

test('announcements do not claim all stations when stops change', () => {
  const context = { window: {} };
  vm.createContext(context);
  for (const file of ['announcer.js', 'cpasAnnouncer.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  const clipsFor = folder => new Map(fs.readdirSync(path.join(__dirname, '..', folder)).map(name => [name.toLowerCase(), name]));
  const departure = {
    terminal: 'Central', platform: '1', cityBound: false, northbound: false,
    minutesUntil: 2, patternChanged: true, allStations: false, expressSegments: [], remainingStops: ['Central']
  };
  const nti = context.window.NTI.buildAnnouncement(departure, clipsFor('audio'));
  assert.match(nti.text, /stops at Central/i);
  assert.doesNotMatch(nti.text, /all stations/i);
  for (const mode of ['approaching', 'arriving']) {
    const cpas = context.window.CPAS.buildCpasAnnouncement(departure, mode, clipsFor('CPAS'));
    assert.match(cpas.text, /stopping at Central/i);
    assert.doesNotMatch(cpas.text, /all stations/i);
  }
  for (const mode of ['approaching', 'arriving']) {
    const allStations = context.window.CPAS.buildCpasAnnouncement({ ...departure, allStations: true }, mode, clipsFor('CPAS'));
    assert.match(allStations.text, /train, stopping all stations/i);
    assert.doesNotMatch(allStations.text, /stopping at/i);
    assert.ok(allStations.playlist.some(name => /^train stopping all stations/i.test(name)));
    const terminating = context.window.CPAS.buildCpasAnnouncement({ ...departure, allStations: true, remainingStops: [] }, mode, clipsFor('CPAS'));
    assert.match(terminating.text, /terminate at this station/i);
    assert.doesNotMatch(terminating.text, /stopping at\./i);
    assert.ok(terminating.playlist.some(name => /^will terminate at this station/i.test(name)));
    assert.equal(terminating.missing.length, 0);
  }
});

test('NTI announces less than one minute using the departure seconds', () => {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'announcer.js'), 'utf8'), context);
  const clips = new Map(fs.readdirSync(path.join(__dirname, '..', 'audio')).map(name => [name.toLowerCase(), name]));
  const departure = {
    terminal: 'Ferny Grove', platform: '2', cityBound: false, nextServiceDay: false,
    minutesUntil: 1, secondsUntil: 59, allStations: true, remainingStops: ['Alderley', 'Enoggera', 'Ferny Grove'], expressSegments: []
  };
  const imminent = context.window.NTI.buildAnnouncement(departure, clips);
  assert.equal(imminent.text, 'The next Ferny Grove train, will depart from platform 2 in less than 1 minute. This train stops at all stations.');
  assert.equal(imminent.missing.length, 0);
  assert.ok(imminent.playlist.some(name => name.toLowerCase() === 'in less than 1 minute.wav'));
  const oneMinute = context.window.NTI.buildAnnouncement({ ...departure, secondsUntil: 60 }, clips);
  assert.match(oneMinute.text, /in approximately 1 minute/);
  assert.doesNotMatch(oneMinute.text, /less than/);
});

test('NTI names the last one or two stops on all-stations services', () => {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'announcer.js'), 'utf8'), context);
  const clips = new Map(fs.readdirSync(path.join(__dirname, '..', 'audio')).map(name => [name.toLowerCase(), name]));
  const departure = {
    terminal: 'Ferny Grove', platform: '2', cityBound: false, nextServiceDay: false,
    minutesUntil: 2, secondsUntil: 120, allStations: true, expressSegments: []
  };
  for (const [remainingStops, phrase] of [
    [['Ferny Grove'], 'This train stops at Ferny Grove only.'],
    [['Keperra', 'Ferny Grove'], 'This train stops at Keperra and Ferny Grove only.']
  ]) {
    const announcement = context.window.NTI.buildAnnouncement({ ...departure, remainingStops }, clips);
    assert.ok(announcement.text.endsWith(phrase));
    assert.equal(announcement.missing.length, 0);
    assert.ok(announcement.playlist.some(name => name.toLowerCase() === 'only.wav'));
    if (remainingStops.length === 2) assert.ok(announcement.playlist.some(name => name.toLowerCase() === 'and.wav'));
  }
  const longer = context.window.NTI.buildAnnouncement({ ...departure, remainingStops: ['Grovely', 'Keperra', 'Ferny Grove'] }, clips);
  assert.match(longer.text, /This train stops at all stations\./);
});

test('GTFS refresh replaces the timetable and reloads once', async t => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nti-gtfs-test-'));
  const gtfsDir = path.join(directory, 'gtfs');
  await fs.promises.mkdir(gtfsDir);
  const originalFetch = global.fetch;
  t.after(async () => { global.fetch = originalFetch; await fs.promises.rm(directory, { recursive: true, force: true }); });
  const files = ['routes.txt', 'stops.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt'];
  const localRecords = [];
  const directoryRecords = [];
  let offset = 0;
  for (const file of files) {
    await fs.promises.writeFile(path.join(gtfsDir, file), 'old');
    const name = Buffer.from(file);
    const contents = Buffer.from('new');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(contents.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(contents.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    localRecords.push(local, name, contents);
    directoryRecords.push(central, name);
    offset += local.length + name.length + contents.length;
  }
  const centralDirectory = Buffer.concat(directoryRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  const archive = Buffer.concat([...localRecords, centralDirectory, end]);
  let requests = 0;
  let reloads = 0;
  global.fetch = async () => { requests += 1; return { ok: true, body: Readable.from(archive) }; };
  const reload = async () => { reloads += 1; assert.equal(await fs.promises.readFile(path.join(gtfsDir, 'routes.txt'), 'utf8'), 'new'); };
  await Promise.all([gtfsUpdater.refresh(gtfsDir, reload, () => {}), gtfsUpdater.refresh(gtfsDir, reload, () => {})]);
  assert.equal(requests, 1);
  assert.equal(reloads, 1);
  for (const file of files) assert.equal(await fs.promises.readFile(path.join(gtfsDir, file), 'utf8'), 'new');
  assert.ok(fs.existsSync(path.join(gtfsDir, '.downloaded')));
});