'use strict';

const content = document.getElementById('content');
const footer = document.getElementById('footer');
const pidTicker = document.getElementById('pid-ticker');
const pidTickerText = document.getElementById('pid-ticker-text');
const REFRESH_MS = 20000;
const LIST_ROWS = 6;
const PID_TICKER_LINGER_MS = 30000;
const AUTO_DVA_CLIP_GAP_SECONDS = 0;
const SPEAKER = '<svg class="speaker" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>';

let stationId = new URLSearchParams(location.search).get('station') || localStorage.getItem('nti-kiosk-station') || '';
let clips = new Map();
let toCity = [];
let fromCity = [];
let screen = 'home';
let current = null;
let playId = 0;
let activeAudio = null;
let autoDvaMode = false;
let autoDvaSource = null;
let autoDvaDeps = [];
let autoDvaDirection = 'northbound';
let autoDvaDirectionChosen = false;
let autoDvaClips = new Map();
let autoDvaQueue = [];
let autoDvaRecent = new Map();
let autoDvaPlaying = false;
let autoDvaGeneration = 0;
let activeDvaAudio = null;
let autoDvaStatus = '';
let pidTickerTimer = null;

async function getJson(url) {
  const response = await fetch(url, { cache: 'no-store' });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function el(tag, className, html) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html !== undefined) node.innerHTML = html;
  return node;
}

function applyDevice(config) {
  deviceVolume = config.volume / 100;
  chirp.volume = deviceVolume;
  if (activeAudio) activeAudio.volume = deviceVolume;
  if (activeDvaAudio) activeDvaAudio.setVolume(deviceVolume);

  if (config.station && config.station !== stationId) {
    localStorage.setItem('nti-kiosk-station', config.station);
    location.replace(`/?station=${encodeURIComponent(config.station)}`);
    return;
  }

  const wasBlocked = blocked;
  blocked = !config.screenOn || config.status === 'out-of-order';
  overlay.hidden = !blocked;
  overlay.className = config.screenOn ? 'overlay out-of-order' : 'overlay off';
  overlay.textContent = config.screenOn ? 'Out of Order' : '';
  if (blocked && !wasBlocked) {
    stopPlayback(false);
    if (autoDvaMode) disconnectAutoDva();
    chirp.pause();
  }
  if (!blocked && wasBlocked) {
    if (stationId) {
      if (autoDvaMode) {
        renderAutoDvaBoard();
        connectAutoDva();
      } else {
        renderHome();
      }
    }
    updateChirp();
  }
}

async function pollDevice() {
  try {
    const config = await getJson(`/api/devices/poll?id=${encodeURIComponent(deviceId)}&station=${encodeURIComponent(stationId)}`);
    applyDevice(config);
    if ((config.commands || []).some(c => c.type === 'message')) showTestMessage();
  } catch { /* keep the last known settings while the server is unreachable */ }
}

function tickClock() {
  const now = new Date();
  const zone = { timeZone: 'Australia/Brisbane' };
  document.getElementById('clock-date').textContent = now.toLocaleDateString('en-AU', { ...zone, day: 'numeric', month: 'long', year: 'numeric' });
  document.getElementById('clock-time').textContent = now.toLocaleTimeString('en-US', { ...zone, hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

function applyColour(node, dep) {
  if (!dep.color) return;
  node.style.setProperty('--bg', '#' + dep.color);
  node.style.color = '#fff';
  node.classList.add('coloured');
}

const routeName = dep => dep.terminal;
const underOneMinute = dep => (dep.secondsUntil ?? dep.minutesUntil * 60) < 60;
function delayStatus(dep) {
  if (!dep.realtime) return '';
  const minutes = Math.floor(Math.abs(dep.delaySeconds || 0) / 60);
  return minutes ? `${minutes} min ${dep.delaySeconds < 0 ? 'early' : 'late'}` : '';
}
const greyPidTerminals = new Set(['bowen hills', 'roma street', 'northgate']);

const chirp = new Audio('/chirp.wav');
chirp.preload = 'auto';
const PLAY_DELAY_MS = 1000;
const HOME_DELAY_MS = 4000;
const POLL_MS = 3000;
let homeTimer = null;
let deviceVolume = 0.25;
let blocked = false;
chirp.loop = true;

const deviceId = (() => {
  let id = localStorage.getItem('nti-device-id');
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    localStorage.setItem('nti-device-id', id);
  }
  return id;
})();
const overlay = el('div', 'overlay');
overlay.hidden = true;
document.body.append(overlay);

let chirpEnabled = localStorage.getItem('nti-chirp') !== 'off';
function updateChirp() {
  if (activeAudio || activeDvaAudio || autoDvaMode || blocked || !chirpEnabled) chirp.pause();
  else chirp.play().catch(() => {});
}

// Browsers block audio until the first interaction.
document.addEventListener('pointerdown', updateChirp, { once: true });

function stopPlayback(resumeChirp = true) {
  clearTimeout(homeTimer);
  playId += 1;
  if (activeAudio) activeAudio.pause();
  activeAudio = null;
  document.querySelector('.announce')?.classList.remove('playing');
  if (resumeChirp) updateChirp();
}

function play(announcement) {
  stopPlayback(false);
  if (blocked || announcement.missing.length || !announcement.playlist.length) { updateChirp(); return; }
  chirp.pause();
  const id = playId;
  let position = 0;
  document.querySelector('.announce')?.classList.add('playing');
  const next = () => {
    if (id !== playId) return;
    if (position >= announcement.playlist.length) {
      stopPlayback();
      homeTimer = setTimeout(() => { if (screen === 'announce') renderHome(); }, HOME_DELAY_MS);
      return;
    }
    const audio = new Audio(AudioCache.url('/audio', announcement.playlist[position]));
    activeAudio = audio;
    audio.volume = deviceVolume;
    audio.addEventListener('ended', () => { position += 1; next(); }, { once: true });
    audio.addEventListener('error', () => { if (id === playId) stopPlayback(); }, { once: true });
    audio.play().catch(() => { if (id === playId) stopPlayback(); });
  };
  setTimeout(next, PLAY_DELAY_MS);
}

function showAnnouncement(dep, options) {
  if (!dep) return;
  stopPlayback(false);
  screen = 'announce';
  document.getElementById('list-btn').style.display = '';
  current = dep;
  const announcement = NTI.buildAnnouncement(dep, clips, options);
  const panel = el('div', 'announce');
  applyColour(panel, dep);
  panel.append(el('div', 'announce-text'), el('div', '', SPEAKER));
  panel.querySelector('.announce-text').textContent = announcement.text;
  panel.addEventListener('click', () => play(announcement));
  content.replaceChildren(panel);
  play(announcement);
}

function showTestMessage() {
  if (autoDvaMode) {
    const file = autoDvaClips.get('this is a test message.wav');
    if (blocked || !stationId || !file) return;
    const chime = autoDvaClips.get('chime3.wav');
    autoDvaQueue.push({
      text: 'This is a Test Message',
      playlist: chime ? [chime, file] : [file],
      mode: 'message',
      tripKey: '',
      queuedAt: Date.now()
    });
    drainAutoDvaQueue();
    return;
  }
  const file = 'This is a test message.wav';
  if (blocked || !stationId || !clips.has(file.toLowerCase())) return;
  stopPlayback(false);
  screen = 'announce';
  document.getElementById('list-btn').style.display = '';
  current = null;
  const announcement = { text: 'This is a Test Message', playlist: [clips.get(file.toLowerCase())], missing: [] };
  const panel = el('div', 'announce');
  panel.append(el('div', 'announce-text', announcement.text), el('div', '', SPEAKER));
  panel.addEventListener('click', () => play(announcement));
  content.replaceChildren(panel);
  play(announcement);
}

function renderAutoDvaBoard() {
  const pid = el('div', 'pid-screen');
  const heading = el('div', 'pid-heading');
  const settings = el('button', 'pid-button', 'Settings');
  settings.type = 'button';
  settings.addEventListener('click', openSettings);
  const title = el('div', 'pid-title');
  title.textContent = `Next Trains ${autoDvaDirection === 'northbound' ? 'North' : 'South'}`;
  const direction = el('button', 'pid-button', `Show ${autoDvaDirection === 'northbound' ? 'Southbound' : 'Northbound'}`);
  direction.type = 'button';
  direction.addEventListener('click', () => {
    autoDvaDirection = autoDvaDirection === 'northbound' ? 'southbound' : 'northbound';
    autoDvaDirectionChosen = true;
    renderAutoDvaBoard();
  });
  heading.append(settings, title, direction);

  const columns = el('div', 'pid-columns');
  columns.append(el('div', '', 'Service'), el('div', '', 'Platform'), el('div', '', 'Departs'));
  const rows = el('div', 'pid-rows');
  const isNorthbound = autoDvaDirection === 'northbound';
  const departures = autoDvaDeps.filter(dep => dep.northbound === isNorthbound).slice(0, 6);
  if (!departures.length) {
    rows.append(el('div', 'pid-empty', `No upcoming ${isNorthbound ? 'northbound' : 'southbound'} trains`));
  } else {
    departures.forEach(dep => {
      const row = el('div', 'pid-row');
      applyColour(row, dep);
      if (greyPidTerminals.has(dep.terminal.trim().toLowerCase())) row.classList.add('pid-row-grey');
      const time = el('div', 'pid-time');
      time.textContent = `${dep.hour % 12 || 12}:${String(dep.minute).padStart(2, '0')}`;
      const name = el('div', 'pid-service');
      name.textContent = routeName(dep);
      const express = el('div', 'pid-express');
      express.textContent = dep.allStations ? '' : 'Exp';
      const platform = el('div', 'pid-platform');
      platform.textContent = dep.platform || '-';
      const due = el('div', 'pid-due');
      due.textContent = `${Math.floor(dep.secondsUntil / 60)} min`;
      row.append(time, name, express, platform, due);
      rows.append(row);
    });
  }
  pid.append(heading, columns, rows);
  if (autoDvaStatus) pid.append(el('div', 'pid-status', autoDvaStatus));
  content.replaceChildren(pid);
}

function setPidTicker(text) {
  clearTimeout(pidTickerTimer);
  pidTickerTimer = null;
  pidTickerText.classList.remove('scrolling');
  pidTickerText.textContent = text;
  if (text) {
    const width = pidTicker.clientWidth;
    if (width > 0) {
      const duration = 12 * (width + pidTickerText.scrollWidth) / width;
      pidTickerText.style.setProperty('--ticker-duration', `${duration}s`);
    }
    // Apply the animation removal before restarting it, even for identical text.
    void pidTickerText.offsetWidth;
    pidTickerText.classList.add('scrolling');
  }
}

function disconnectAutoDva() {
  autoDvaGeneration += 1;
  if (autoDvaSource) autoDvaSource.close();
  autoDvaSource = null;
  autoDvaQueue = [];
  autoDvaPlaying = false;
  if (activeDvaAudio) activeDvaAudio.pause();
  activeDvaAudio = null;
  setPidTicker('');
}

function connectAutoDva() {
  if (!autoDvaMode || blocked || !stationId || autoDvaSource) return;
  autoDvaStatus = 'Connecting to the departure and announcement service...';
  renderAutoDvaBoard();
  autoDvaSource = new EventSource(`/api/cpas/events?station=${encodeURIComponent(stationId)}`);
  autoDvaSource.addEventListener('board', event => {
    autoDvaDeps = JSON.parse(event.data).deps;
    const hasCurrentDirection = autoDvaDeps.some(dep => dep.northbound === (autoDvaDirection === 'northbound'));
    const hasOtherDirection = autoDvaDeps.some(dep => dep.northbound !== (autoDvaDirection === 'northbound'));
    if (!autoDvaDirectionChosen && !hasCurrentDirection && hasOtherDirection) {
      autoDvaDirection = autoDvaDirection === 'northbound' ? 'southbound' : 'northbound';
    }
    autoDvaStatus = '';
    renderAutoDvaBoard();
  });
  autoDvaSource.addEventListener('announce', event => {
    const { dep, mode } = JSON.parse(event.data);
    enqueueAutoDva(dep, mode);
  });
  autoDvaSource.onerror = () => {
    autoDvaStatus = 'Reconnecting to the departure and announcement service...';
    renderAutoDvaBoard();
  };
}

function enqueueAutoDva(dep, mode) {
  if (!autoDvaMode || blocked) return;
  const tripKey = `${dep.tripId}|${dep.hour}:${dep.minute}`;
  const key = `${tripKey}|${mode}`;
  if (autoDvaRecent.has(key) && Date.now() - autoDvaRecent.get(key) < 60000) return;
  autoDvaRecent.set(key, Date.now());
  if (mode === 'arriving') {
    const stale = autoDvaQueue.findIndex(item => item.tripKey === tripKey && item.mode === 'approaching');
    if (stale >= 0) autoDvaQueue.splice(stale, 1);
  }
  const item = CPAS.buildCpasAnnouncement(dep, mode, autoDvaClips);
  if (item.missing.length) {
    autoDvaStatus = `Announcement skipped: missing audio ${item.missing.join(', ')}`;
    renderAutoDvaBoard();
    return;
  }
  Object.assign(item, { tripKey, mode, queuedAt: Date.now() });
  autoDvaQueue.push(item);
  drainAutoDvaQueue();
}

async function drainAutoDvaQueue() {
  if (autoDvaPlaying) return;
  autoDvaPlaying = true;
  const generation = autoDvaGeneration;
  let playbackFailed = false;
  try {
    while (autoDvaQueue.length && autoDvaMode && !blocked && generation === autoDvaGeneration) {
      const item = autoDvaQueue.shift();
      if (Date.now() - item.queuedAt > 45000) continue;
      if (item.mode === 'approaching' && autoDvaQueue.some(queued => queued.mode === 'approaching')) {
        item.playlist = item.playlist.filter(file => !/^Please wait behind/i.test(file));
        item.text = item.text.replace(/\s*Please wait behind the yellow safety line until the train has stopped\.$/, '');
      }
      let handle;
      let playbackSucceeded = false;
      try {
        handle = AudioCache.playSequence('/cpas-audio', item.playlist, deviceVolume, AUTO_DVA_CLIP_GAP_SECONDS);
        activeDvaAudio = handle;
        setPidTicker(item.text);
        await handle.promise;
        playbackSucceeded = true;
      } catch (error) {
        if (generation === autoDvaGeneration) {
          autoDvaStatus = `Announcement audio failed: ${error.message}`;
          playbackFailed = true;
          renderAutoDvaBoard();
        }
      }
      if (activeDvaAudio === handle) activeDvaAudio = null;
      if (generation === autoDvaGeneration) {
        if (playbackSucceeded) pidTickerTimer = setTimeout(() => setPidTicker(''), PID_TICKER_LINGER_MS);
        else setPidTicker('');
      }
    }
  } finally {
    if (generation === autoDvaGeneration) {
      autoDvaPlaying = false;
      if (autoDvaMode && !blocked) {
        if (!playbackFailed) autoDvaStatus = '';
        renderAutoDvaBoard();
      }
    }
  }
}

async function startAutoDva() {
  if (blocked) throw new Error('Auto DVA Mode is unavailable while the device is off or out of order.');
  if (!stationId) throw new Error('Select a station before starting Auto DVA Mode.');
  if (!autoDvaClips.size) {
    const audio = await getJson('/api/cpas-audio');
    autoDvaClips = new Map(audio.clips.map(name => [name.toLowerCase(), name]));
  }
  if (!window.CPAS || !autoDvaClips.size) throw new Error('CPAS announcement audio is unavailable.');
  stopPlayback(false);
  chirp.pause();
  autoDvaMode = true;
  autoDvaDeps = [];
  autoDvaQueue = [];
  autoDvaDirection = 'northbound';
  autoDvaDirectionChosen = false;
  autoDvaStatus = 'Connecting to the departure and announcement service...';
  screen = 'auto-dva';
  document.getElementById('stage').classList.add('auto-dva-mode');
  renderAutoDvaBoard();
  AudioCache.preload('/cpas-audio', [...autoDvaClips.values()]).catch(error => {
    if (autoDvaMode) {
      autoDvaStatus = `CPAS audio cache failed: ${error.message}`;
      renderAutoDvaBoard();
    }
  });
  connectAutoDva();
}

function exitAutoDva() {
  autoDvaMode = false;
  autoDvaStatus = '';
  autoDvaDeps = [];
  disconnectAutoDva();
  document.getElementById('stage').classList.remove('auto-dva-mode');
  renderHome();
}

function renderHome() {
  document.getElementById('stage').classList.remove('auto-dva-mode');
  screen = 'home';
  document.getElementById('list-btn').style.display = '';
  current = null;
  stopPlayback();
  // Only the next train in each direction.
  const departures = [toCity[0], fromCity[0]].filter(Boolean);

  if (!departures.length) {
    content.replaceChildren(el('div', 'message', 'No upcoming trains found for this station.'));
    return;
  }
  const grid = el('div', 'tiles');
  grid.style.gridTemplateColumns = `repeat(${Math.min(2, departures.length)}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${Math.ceil(departures.length / 2)}, 1fr)`;
  departures.forEach(dep => {
    const tile = el('button', 'tile');
    tile.type = 'button';
    applyColour(tile, dep);
    tile.append(el('div', 'tile-dir'), el('div', 'tile-title'), el('div', 'tile-express'), el('div', 'tile-sub'), el('div', 'tile-eta'), el('div', 'tile-delay'), el('div', 'tile-speaker', SPEAKER));
    tile.querySelector('.tile-dir').textContent = toCity.includes(dep) ? 'To Brisbane City' : 'From Brisbane City';
    tile.querySelector('.tile-title').textContent = (dep.cityBound ? 'Brisbane City and ' + dep.terminal : dep.terminal) + ' Train';
    tile.querySelector('.tile-express').textContent = dep.allStations ? '' : '(Express)';
    tile.querySelector('.tile-sub').textContent = dep.platform ? `Platform ${dep.platform}` : 'Platform not listed';
    tile.querySelector('.tile-eta').textContent = dep.nextServiceDay ? 'Next service day' : underOneMinute(dep) ? '0 minutes' : `${dep.minutesUntil} ${dep.minutesUntil === 1 ? 'minute' : 'minutes'}`;
    tile.querySelector('.tile-delay').textContent = [delayStatus(dep), dep.patternChanged ? 'Stops changed' : ''].filter(Boolean).join(' | ');
    tile.addEventListener('click', () => showAnnouncement(dep));
    grid.append(tile);
  });
  content.replaceChildren(grid);
}

function serviceRow(dep) {
  const row = el('button', 'service');
  row.type = 'button';
  applyColour(row, dep);
  const service = el('div', 'service-name');
  const name = el('div', 'service-main');
  name.textContent = routeName(dep);
  const express = el('div', 'service-express');
  express.textContent = [dep.allStations ? '' : 'Express', dep.patternChanged ? 'Stops changed' : '', delayStatus(dep)].filter(Boolean).join(' | ');
  service.append(name, express);
  const platform = el('div', 'service-platform');
  platform.textContent = dep.platform || '-';
  const departs = el('div', 'service-departs');
  departs.textContent = dep.nextServiceDay || dep.minutesUntil >= 60
    ? `${dep.hour % 12 || 12}:${String(dep.minute).padStart(2, '0')} ${dep.hour < 12 ? 'AM' : 'PM'}`
    : underOneMinute(dep)
      ? '0 mins'
      : `${dep.minutesUntil} min${dep.minutesUntil === 1 ? '' : 's'}`;
  row.append(service, platform, departs);
  row.addEventListener('click', () => showAnnouncement(dep, { notNext: dep !== toCity[0] && dep !== fromCity[0] }));
  return row;
}

function renderList() {
  document.getElementById('stage').classList.remove('auto-dva-mode');
  screen = 'list';
  document.getElementById('list-btn').style.display = 'none';
  current = null;
  stopPlayback();
  const hasToCity = toCity.length > 0;
  const hasFromCity = fromCity.length > 0;
  const list = el('div', `list${hasToCity !== hasFromCity ? ' single-direction' : ''}`);
  const section = (title, deps, rows) => {
    const side = el('div', 'list-side');
    side.append(el('div', 'list-heading', title));
    const columns = el('div', 'list-columns');
    columns.append(el('div', '', 'Service'), el('div', '', 'Platform'), el('div', '', 'Departs'));
    side.append(columns);
    deps.slice(0, rows).forEach(dep => side.append(serviceRow(dep)));
    for (let i = deps.length; i < rows; i += 1) {
      const empty = el('div', 'service empty');
      empty.append(el('div', '', 'No service'), el('div', '', ''), el('div', '', ''));
      side.append(empty);
    }
    list.append(side);
  };
  if (hasToCity && !hasFromCity) {
    section('To Brisbane City', toCity, LIST_ROWS);
  } else if (hasFromCity && !hasToCity) {
    section('From Brisbane City', fromCity, LIST_ROWS);
  } else {
    section('To Brisbane City', toCity, LIST_ROWS);
    section('From Brisbane City', fromCity, LIST_ROWS);
  }
  content.replaceChildren(list);
}

function renderStationPicker(stations) {
  footer.style.visibility = 'hidden';
  const box = el('div', 'message');
  const select = document.createElement('select');
  select.append(new Option('Select this NTI\'s station', ''), ...stations.map(s => new Option(s.name, s.id)));
  const button = el('button', '', 'Start');
  button.type = 'button';
  button.addEventListener('click', () => {
    if (!select.value) return;
    localStorage.setItem('nti-kiosk-station', select.value);
    location.search = `?station=${encodeURIComponent(select.value)}`;
  });
  box.append(el('div', '', 'Queensland NTI'), select, button);
  content.replaceChildren(box);
}

async function loadDepartures() {
  const query = direction => `/api/departures?station=${encodeURIComponent(stationId)}&direction=${direction}&limit=12`;
  const [to, from] = await Promise.all([getJson(query('to-city')), getJson(query('from-city'))]);
  toCity = to.departures;
  fromCity = from.departures;
  document.getElementById('from-city-btn').style.display = fromCity.length ? '' : 'none';
}

function render() {
  if (screen === 'list') renderList();
  else if (screen === 'home') renderHome();
}

async function refresh() {
  if (screen === 'announce' || activeAudio || autoDvaMode) return;
  try {
    await loadDepartures();
    render();
  } catch (error) {
    if (screen === 'home' || screen === 'list') content.replaceChildren(el('div', 'message', `Train information unavailable. ${error.message}`));
  }
}

async function init() {
  tickClock();
  setInterval(tickClock, 1000);
  pollDevice();
  setInterval(pollDevice, POLL_MS);
  try {
    for (;;) {
      const health = await getJson('/api/health');
      if (health.error) throw new Error(health.error);
      if (health.ready) break;
      content.replaceChildren(el('div', 'message', `Loading timetableâ€¦ ${health.progress || 0}%`));
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    const [{ stations }, audio] = await Promise.all([getJson('/api/stations'), getJson('/api/audio')]);
    clips = new Map(audio.clips.map(name => [name.toLowerCase(), name]));
    AudioCache.preload('/audio', audio.clips);
    if (!stationId || !stations.some(s => s.id === stationId)) { renderStationPicker(stations); return; }
    await loadDepartures();
    renderHome();
    setInterval(refresh, REFRESH_MS);
  } catch (error) {
    content.replaceChildren(el('div', 'message', `NTI could not start. ${error.message}`));
  }
}

document.getElementById('home-btn').addEventListener('click', () => { if (stationId) renderHome(); });
document.getElementById('list-btn').addEventListener('click', () => { if (stationId) renderList(); });
document.getElementById('from-city-btn').addEventListener('click', () => { if (stationId && fromCity[0]) showAnnouncement(fromCity[0]); });
document.getElementById('city-btn').addEventListener('click', () => { if (stationId) showAnnouncement(toCity[0]); });

init();





// Hidden bottom-right corner hotspot opens a station selector.
const cornerHotspot = el('div', 'corner-hotspot');
document.body.append(cornerHotspot);
async function openSettings() {
  if (document.querySelector('.station-menu')) return;
  let stations;
  try { stations = (await getJson('/api/stations')).stations; } catch { return; }
  const menu = el('div', 'station-menu');
  const box = el('div', 'message');
  const select = document.createElement('select');
  select.append(new Option('Select this NTI\'s station', ''), ...stations.map(s => new Option(s.name, s.id)));
  select.value = stationId;
  const ok = el('button', '', 'Set station');
  ok.type = 'button';
  const cancel = el('button', '', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', () => menu.remove());
  ok.addEventListener('click', async () => {
    if (!select.value) return;
    try {
      await fetch('/api/devices/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: deviceId, station: select.value }) });
    } catch { /* fall through to local change */ }
    localStorage.setItem('nti-kiosk-station', select.value);
    location.replace(`/?station=${encodeURIComponent(select.value)}`);
  });
  const volLabel = el('div', '', `Volume: ${Math.round(deviceVolume * 100)}%`);
  const vol = document.createElement('input');
  vol.type = 'range'; vol.min = 0; vol.max = 100; vol.value = Math.round(deviceVolume * 100);
  vol.addEventListener('input', () => {
    deviceVolume = vol.value / 100;
    chirp.volume = deviceVolume;
    if (activeAudio) activeAudio.volume = deviceVolume;
    if (activeDvaAudio) activeDvaAudio.setVolume(deviceVolume);
    volLabel.textContent = `Volume: ${vol.value}%`;
    fetch('/api/devices/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: deviceId, volume: Number(vol.value) }) }).catch(() => {});
  });
  const chirpLabel = el('label', '');
  const chirpBox = document.createElement('input');
  chirpBox.type = 'checkbox'; chirpBox.checked = chirpEnabled;
  chirpBox.addEventListener('change', () => {
    chirpEnabled = chirpBox.checked;
    localStorage.setItem('nti-chirp', chirpEnabled ? 'on' : 'off');
    updateChirp();
  });
  chirpLabel.append(chirpBox, ' Chirps');
  const modeButton = el('button', '', autoDvaMode ? 'Exit Auto DVA Mode' : 'Auto DVA Mode');
  modeButton.type = 'button';
  modeButton.addEventListener('click', async () => {
    if (autoDvaMode) {
      menu.remove();
      exitAutoDva();
      return;
    }
    modeButton.disabled = true;
    modeButton.textContent = 'Starting Auto DVA Mode...';
    try {
      await startAutoDva();
      menu.remove();
    } catch (error) {
      settingsStatus.textContent = error.message;
      modeButton.disabled = false;
      modeButton.textContent = 'Auto DVA Mode';
    }
  });
  const settingsStatus = el('div', 'settings-status');
  const refreshGtfsButton = el('button', '', 'Refresh GTFS Data');
  refreshGtfsButton.type = 'button';
  refreshGtfsButton.addEventListener('click', async () => {
    refreshGtfsButton.disabled = true;
    refreshGtfsButton.textContent = 'Refreshing GTFS Data...';
    settingsStatus.textContent = '';
    try {
      const response = await fetch('/api/gtfs/refresh', { method: 'POST' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
      settingsStatus.textContent = 'GTFS data refreshed.';
      const selectedStation = select.value;
      try {
        const updated = await getJson('/api/stations');
        select.replaceChildren(new Option('Select this NTI\'s station', ''), ...updated.stations.map(station => new Option(station.name, station.id)));
        select.value = selectedStation;
      } catch (error) {
        settingsStatus.textContent = `GTFS data refreshed, but stations could not be updated: ${error.message}`;
      }
    } catch (error) {
      settingsStatus.textContent = `GTFS refresh failed: ${error.message}`;
    } finally {
      refreshGtfsButton.disabled = false;
      refreshGtfsButton.textContent = 'Refresh GTFS Data';
    }
  });
  box.append(el('div', '', 'Select station'), select, volLabel, vol, chirpLabel, cancel, settingsStatus, ok, modeButton, refreshGtfsButton);
  menu.append(box);
  document.body.append(menu);
}

cornerHotspot.addEventListener('click', openSettings);
document.querySelector('.brand').addEventListener('click', openSettings);