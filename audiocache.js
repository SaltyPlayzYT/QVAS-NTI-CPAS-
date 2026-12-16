// Preloads every clip into memory as a blob URL so playback never waits on the network.
window.AudioCache = (() => {
  const blobs = new Map();
  const state = { total: 0, done: 0 };

  function url(base, name) {
    return blobs.get(`${base}/${name}`) || `${base}/${encodeURIComponent(name)}`;
  }

  async function fetchOne(base, name) {
    const key = `${base}/${name}`;
    if (blobs.has(key)) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(`${base}/${encodeURIComponent(name)}`);
        if (!response.ok) throw new Error(String(response.status));
        blobs.set(key, URL.createObjectURL(await response.blob()));
        return;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
  }

  async function preload(base, names, onProgress) {
    const queue = names.slice();
    state.total += queue.length;
    const worker = async () => {
      while (queue.length) {
        await fetchOne(base, queue.shift());
        state.done += 1;
        if (onProgress) onProgress(state.done, state.total);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
  }

  let ctx = null;
  const decoded = new Map();

  async function decode(base, name) {
    const key = `${base}/${name}`;
    if (decoded.has(key)) return decoded.get(key);
    const response = await fetch(url(base, name));
    if (!response.ok) throw new Error(`Missing audio clip: ${name}`);
    const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
    const trimmed = base === '/cpas-audio' ? buffer : trim(buffer);
    decoded.set(key, trimmed);
    if (decoded.size > 60) decoded.delete(decoded.keys().next().value);
    return trimmed;
  }

  // Removes leading/trailing silence so clips join without audible pauses.
  function trim(buffer) {
    const threshold = 0.008;
    const pad = Math.round(buffer.sampleRate * 0.01);
    let start = buffer.length;
    let end = 0;
    for (let c = 0; c < buffer.numberOfChannels; c += 1) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i += 1) if (Math.abs(data[i]) > threshold) { if (i < start) start = i; break; }
      for (let i = data.length - 1; i >= 0; i -= 1) if (Math.abs(data[i]) > threshold) { if (i > end) end = i; break; }
    }
    if (start >= end) return buffer;
    start = Math.max(0, start - pad);
    end = Math.min(buffer.length, end + pad);
    const out = ctx.createBuffer(buffer.numberOfChannels, end - start, buffer.sampleRate);
    for (let c = 0; c < buffer.numberOfChannels; c += 1) out.copyToChannel(buffer.getChannelData(c).subarray(start, end), c);
    return out;
  }

  // Schedules all clips back to back on the audio clock. Resolves when finished or stopped.
  function playSequence(base, names, volume = 1, gapSeconds = 0) {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    const handle = { gain: null, setVolume(v) { if (handle.gain) handle.gain.gain.value = v; }, stopped: false, sources: [], pause() { handle.stopped = true; handle.sources.forEach(s => { s.onended = null; try { s.stop(); s.disconnect(); } catch {} }); if (handle.finish) handle.finish(); } };
    handle.promise = (async () => {
      if (ctx.state === 'suspended') await ctx.resume();
      const buffers = await Promise.all(names.map(name => decode(base, name)));
      if (handle.stopped) return;
      const gain = ctx.createGain();
      gain.gain.value = volume;
      handle.gain = gain;
      gain.connect(ctx.destination);
      let when = ctx.currentTime + 0.05;
      let last = null;
      for (const buffer of buffers) {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(gain);
        source.start(when);
        handle.sources.push(source);
        when += buffer.duration + gapSeconds;
        last = source;
      }
      if (last && !handle.stopped) {
        await new Promise(resolve => { handle.finish = resolve; last.onended = resolve; });
        if (!handle.stopped) await new Promise(resolve => { handle.finish = resolve; setTimeout(resolve, 150); });
      }
    })();
    return handle;
  }

  return { url, preload, state, playSequence };
})();