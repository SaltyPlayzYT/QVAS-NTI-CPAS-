'use strict';

// Keeps the SEQ GTFS folder present and fresh: downloads when missing, re-downloads every few days.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

const GTFS_URL = process.env.NTI_GTFS_URL || 'https://gtfsrt.api.translink.com.au/GTFS/SEQ_GTFS.zip';
const MAX_AGE_MS = (Number(process.env.NTI_GTFS_REFRESH_DAYS) || 3) * 86400000;
const CHECK_MS = 3600000;
const REQUIRED = ['routes.txt', 'stops.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt'];
const STAMP = '.downloaded';
const refreshes = new Map();

const isComplete = dir => REQUIRED.every(f => fs.existsSync(path.join(dir, f)));

function ageMs(dir) {
  try { return Date.now() - fs.statSync(path.join(dir, STAMP)).mtimeMs; } catch { /* no stamp yet */ }
  try { return Date.now() - fs.statSync(path.join(dir, 'stop_times.txt')).mtimeMs; } catch { return Infinity; }
}

// Minimal zip reader (central directory + deflate/stored); enough for the Translink feed.
async function extractZip(zipPath, destDir) {
  const fd = await fs.promises.open(zipPath, 'r');
  try {
    const { size } = await fd.stat();
    const tailLength = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLength);
    await fd.read(tail, 0, tailLength, size - tailLength);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error('Not a zip file.');
    const count = tail.readUInt16LE(eocd + 10);
    const dirSize = tail.readUInt32LE(eocd + 12);
    const dirOffset = tail.readUInt32LE(eocd + 16);
    const dir = Buffer.alloc(dirSize);
    await fd.read(dir, 0, dirSize, dirOffset);

    let pos = 0;
    for (let i = 0; i < count; i += 1) {
      if (dir.readUInt32LE(pos) !== 0x02014b50) throw new Error('Bad zip directory.');
      const method = dir.readUInt16LE(pos + 10);
      const compressed = dir.readUInt32LE(pos + 20);
      const nameLength = dir.readUInt16LE(pos + 28);
      const extraLength = dir.readUInt16LE(pos + 30);
      const commentLength = dir.readUInt16LE(pos + 32);
      const localOffset = dir.readUInt32LE(pos + 42);
      const name = dir.toString('utf8', pos + 46, pos + 46 + nameLength);
      pos += 46 + nameLength + extraLength + commentLength;
      if (name.endsWith('/')) continue;

      const base = path.basename(name);
      if (!/^[\w.-]+$/.test(base)) continue;
      const local = Buffer.alloc(30);
      await fd.read(local, 0, 30, localOffset);
      const dataStart = localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      const source = fs.createReadStream(zipPath, { start: dataStart, end: dataStart + compressed - 1 });
      const out = fs.createWriteStream(path.join(destDir, base));
      if (method === 8) await pipeline(source, zlib.createInflateRaw(), out);
      else if (method === 0) await pipeline(source, out);
      else throw new Error(`Unsupported zip method ${method} for ${name}.`);
    }
  } finally {
    await fd.close();
  }
}

async function download(dir, log) {
  const parent = path.dirname(dir);
  const zipPath = path.join(parent, `.gtfs-download-${process.pid}.zip`);
  const staging = path.join(parent, `.gtfs-staging-${process.pid}`);
  try {
    log('Downloading GTFS timetable...');
    const response = await fetch(GTFS_URL, { signal: AbortSignal.timeout(10 * 60000) });
    if (!response.ok) throw new Error(`GTFS download returned ${response.status}`);
    await pipeline(response.body, fs.createWriteStream(zipPath));

    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging, { recursive: true });
    await extractZip(zipPath, staging);
    if (!isComplete(staging)) throw new Error('Downloaded GTFS is missing required files.');
    await fs.promises.writeFile(path.join(staging, STAMP), new Date().toISOString());

    // Swap in the new folder only once it is complete, keeping the old one until then.
    const old = `${dir}.old`;
    await fs.promises.rm(old, { recursive: true, force: true });
    if (fs.existsSync(dir)) await fs.promises.rename(dir, old);
    await fs.promises.rename(staging, dir);
    await fs.promises.rm(old, { recursive: true, force: true });
    log('GTFS timetable updated.');
  } finally {
    await fs.promises.rm(zipPath, { force: true });
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

// Ensures the folder exists before the first load. A failed refresh keeps the existing data.
async function ensure(dir, log = console.log) {
  if (isComplete(dir) && ageMs(dir) < MAX_AGE_MS) return;
  try {
    await download(dir, log);
  } catch (error) {
    log(`GTFS download failed: ${error.message}`);
    if (!isComplete(dir)) throw new Error(`GTFS data is missing and could not be downloaded (${error.message}).`);
  }
}

async function refresh(dir, onUpdated, log = console.log) {
  if (refreshes.has(dir)) return refreshes.get(dir);
  const operation = (async () => {
    await download(dir, log);
    await onUpdated();
  })();
  refreshes.set(dir, operation);
  try {
    return await operation;
  } finally {
    refreshes.delete(dir);
  }
}

// Calls onUpdated() after a fresh download so the caller can rebuild its index.
function watch(dir, onUpdated, log = console.log) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || (isComplete(dir) && ageMs(dir) < MAX_AGE_MS)) return;
    busy = true;
    try {
      await refresh(dir, onUpdated, log);
    } catch (error) {
      log(`GTFS refresh failed: ${error.message}`);
    } finally {
      busy = false;
    }
  }, CHECK_MS);
  timer.unref?.();
}

module.exports = { ensure, refresh, watch };
