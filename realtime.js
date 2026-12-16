'use strict';

// Translink SEQ GTFS-Realtime trip updates (public feed, no key). Minimal protobuf reader, no dependencies.
const FEED_URL = process.env.NTI_REALTIME_URL || 'https://gtfsrt.api.translink.com.au/api/realtime/SEQ/TripUpdates/Rail';
const VEHICLE_URL = process.env.NTI_VEHICLE_URL || 'https://gtfsrt.api.translink.com.au/api/realtime/SEQ/VehiclePositions/Rail';
const REFRESH_MS = 20000;
const STALE_MS = 120000;

function readVarint(buf, state) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    const byte = buf[state.pos++];
    if (byte === undefined) throw new Error('Truncated protobuf');
    result |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
    shift += 7n;
  }
  return BigInt.asIntN(64, result);
}

// Calls onField(fieldNumber, value) where value is a Number (varint) or a Buffer (length-delimited).
function readMessage(buf, onField) {
  const state = { pos: 0 };
  while (state.pos < buf.length) {
    const key = Number(readVarint(buf, state));
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) onField(field, Number(readVarint(buf, state)));
    else if (wire === 2) {
      const length = Number(readVarint(buf, state));
      onField(field, buf.subarray(state.pos, state.pos + length));
      state.pos += length;
    } else if (wire === 1) state.pos += 8;
    else if (wire === 5) state.pos += 4;
    else throw new Error(`Unsupported wire type ${wire}`);
  }
}

function parseEvent(buf) {
  const event = {};
  readMessage(buf, (f, v) => {
    if (f === 1) event.delay = v;
    else if (f === 2) event.time = v;
  });
  return event;
}

function parseStopUpdate(buf) {
  const update = { skipped: false };
  readMessage(buf, (f, v) => {
    if (f === 1) update.sequence = v;
    else if (f === 2) update.arrival = parseEvent(v);
    else if (f === 3) update.departure = parseEvent(v);
    else if (f === 4) update.stopId = v.toString('utf8');
    else if (f === 5) update.skipped = v === 1;
  });
  return update;
}

function parseTripUpdate(buf) {
  const trip = { cancelled: false, stops: [] };
  readMessage(buf, (f, v) => {
    if (f === 1) {
      readMessage(v, (tf, tv) => {
        if (tf === 1) trip.tripId = tv.toString('utf8');
        else if (tf === 3) trip.startDate = tv.toString('utf8');
        else if (tf === 4) trip.cancelled = tv === 3;
      });
    } else if (f === 2) trip.stops.push(parseStopUpdate(v));
  });
  return trip;
}

function parseFeed(buf) {
  const trips = new Map();
  readMessage(buf, (f, v) => {
    if (f !== 2) return;
    readMessage(v, (ef, ev) => {
      if (ef !== 3) return;
      const trip = parseTripUpdate(ev);
      if (trip.tripId) trips.set(trip.tripId, trip);
    });
  });
  return trips;
}

function parseVehicleFeed(buf) {
  const vehicles = new Map();
  readMessage(buf, (field, value) => {
    if (field !== 2) return;
    readMessage(value, (entityField, entityValue) => {
      if (entityField !== 4) return;
      const vehicle = { currentStatus: 2 };
      readMessage(entityValue, (vehicleField, vehicleValue) => {
        if (vehicleField === 1) {
          readMessage(vehicleValue, (tripField, tripValue) => {
            if (tripField === 1) vehicle.tripId = tripValue.toString('utf8');
            else if (tripField === 3) vehicle.startDate = tripValue.toString('utf8');
          });
        } else if (vehicleField === 3) vehicle.sequence = vehicleValue;
        else if (vehicleField === 4) vehicle.currentStatus = vehicleValue;
        else if (vehicleField === 5) vehicle.timestamp = vehicleValue;
        else if (vehicleField === 7) vehicle.stopId = vehicleValue.toString('utf8');
      });
      if (vehicle.tripId) vehicles.set(vehicle.tripId, vehicle);
    });
  });
  return vehicles;
}

const state = { enabled: true, trips: new Map(), fetchedAt: 0, error: '', vehicles: new Map(), vehiclesFetchedAt: 0, vehicleError: '', timer: null };

async function refresh() {
  try {
    const response = await fetch(FEED_URL, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Feed returned ${response.status}`);
    state.trips = parseFeed(Buffer.from(await response.arrayBuffer()));
    state.fetchedAt = Date.now();
    state.error = '';
  } catch (error) {
    state.error = error.message;
  }
}

async function refreshVehicles() {
  try {
    const response = await fetch(VEHICLE_URL, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Feed returned ${response.status}`);
    state.vehicles = parseVehicleFeed(Buffer.from(await response.arrayBuffer()));
    state.vehiclesFetchedAt = Date.now();
    state.vehicleError = '';
  } catch (error) {
    state.vehicleError = error.message;
  }
}

function start() {
  if (state.timer) return;
  const refreshFeeds = () => { refresh(); refreshVehicles(); };
  refreshFeeds();
  state.timer = setInterval(refreshFeeds, REFRESH_MS);
  state.timer.unref?.();
}

function setEnabled(enabled) {
  state.enabled = Boolean(enabled);
  if (state.enabled) start();
}

const isFresh = () => state.enabled && state.fetchedAt && Date.now() - state.fetchedAt < STALE_MS;

// Realtime info for a trip at one stop: { cancelled } or { delay } (seconds), or null when there is none.
// `stopIds` is the pattern's station ids in order; `stopIndex` is the stop being asked about.
function lookup(tripId, tripStops, stopIndex, stopStation) {
  if (!isFresh()) return null;
  const trip = state.trips.get(tripId);
  if (!trip) return null;
  if (trip.cancelled) return { cancelled: true, startDate: trip.startDate };

  // Delay at the nearest update at or before this stop; GTFS-RT says it carries forward.
  const updates = new Map();
  for (const update of trip.stops) {
    const index = tripStops.findIndex(stop => update.sequence !== undefined && stop.sequence !== undefined
      ? stop.sequence === update.sequence
      : stop.stopId ? stop.stopId === update.stopId : stop.id === stopStation.get(update.stopId));
    if (index >= 0) updates.set(index, update);
  }
  let delay = null;
  for (let i = 0; i <= stopIndex; i += 1) {
    const update = updates.get(i);
    const event = update?.departure?.delay !== undefined ? update.departure : update?.arrival;
    if (event?.delay !== undefined) delay = event.delay;
  }
  const current = updates.get(stopIndex);
  const time = current?.departure?.time ?? current?.arrival?.time;
  const skippedIndexes = [...updates].filter(([, update]) => update.skipped).map(([index]) => index);
  return delay === null && time === undefined && !skippedIndexes.length ? null : { delay, time, skippedIndexes, startDate: trip.startDate };
}

function vehicle(tripId, date, stopStation) {
  if (!state.enabled || !state.vehiclesFetchedAt || Date.now() - state.vehiclesFetchedAt >= STALE_MS) return null;
  const position = state.vehicles.get(tripId);
  if (!position || (position.startDate && position.startDate !== date)) return null;
  if (!position.timestamp || Math.abs(Date.now() - position.timestamp * 1000) >= STALE_MS) return null;
  const station = stopStation.get(position.stopId);
  if (!station || ![0, 1, 2].includes(position.currentStatus)) return null;
  return { station, status: ['incoming', 'stopped', 'in-transit'][position.currentStatus], timestamp: position.timestamp };
}

const status = () => ({ enabled: state.enabled, trips: state.trips.size, fetchedAt: state.fetchedAt, error: state.error, live: Boolean(isFresh()), vehicles: state.vehicles.size, vehiclesFetchedAt: state.vehiclesFetchedAt, vehicleError: state.vehicleError, vehiclesLive: Boolean(state.enabled && state.vehiclesFetchedAt && Date.now() - state.vehiclesFetchedAt < STALE_MS) });

module.exports = { start, setEnabled, lookup, vehicle, status, parseFeed, parseVehicleFeed };
