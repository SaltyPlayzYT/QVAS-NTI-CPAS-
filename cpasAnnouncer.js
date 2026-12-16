'use strict';

// Builds a CPAS platform announcement: mode "approaching" (2 minutes away) or "arriving".
function buildCpasAnnouncement(dep, mode, rawClips) {
  // Some filenames contain double spaces, so match on whitespace-collapsed names too.
  const normalised = new Map([...rawClips].map(([key, name]) => [key.replace(/\s+/g, ' '), name]));
  const clips = { has: key => rawClips.has(key) || normalised.has(key), get: key => rawClips.get(key) || normalised.get(key) };
  const playlist = [];
  const missing = [];
  const words = [];
  const clip = (file, text) => {
    const actual = clips.get(file.toLowerCase()) || normalised.get(file.toLowerCase());
    if (actual) playlist.push(actual); else missing.push(file);
    if (text) words.push(text);
  };
  const station = name => clip(`${name}.wav`, name);
  const list = names => names.forEach((name, i) => {
    if (i > 0 && i === names.length - 1) clip('and.wav', 'and');
    station(name);
  });
  const announceTermination = () => {
    clip('This.wav', 'This');
    clip('train.wav', 'train');
    clip('will terminate at this station.wav', 'will terminate at this station.');
  };

  const arriving = mode === 'arriving';
  const route = dep.cityBound ? `Brisbane City and ${dep.terminal}` : dep.terminal;
  const lead = arriving ? 'is the' : 'The';
  const platform = dep.platform;
  const hasPlatform = /^\d+$/.test(platform) && Number(platform) <= 10;
  if (!hasPlatform) missing.push('platform number (1-10)');

  clip(dep.northbound ? 'CHIME2.wav' : 'CHIME1.wav');

  const terminating = dep.patternChanged && dep.remainingStops.length === 0;
  const changedStops = dep.patternChanged && !dep.allStations && !terminating;
  const express = !dep.patternChanged && !dep.allStations && dep.expressSegments.length > 0;
  const prebaked = `${lead} ${route} train running express from.wav`;
  const usePrebaked = express && clips.has(prebaked.toLowerCase());
  const intro = `The train arriving on platform ${platform} is the.wav`;
  const useIntro = arriving && !usePrebaked && clips.has(intro.toLowerCase());

  if (arriving) {
    if (useIntro) {
      clip(intro, `The train arriving on platform${express ? ',' : ''} ${platform} is the`);
    } else {
      clip('The train arriving on platform.wav', express ? 'The train arriving on platform,' : 'The train arriving on platform');
      clip(`${platform}.wav`, platform);
    }
  }

  if (usePrebaked) {
    clip(prebaked, `${lead} ${route} train, running express from`);
  } else {
    if (!useIntro) {
      if (dep.cityBound) clip(`${lead} Brisbane City and.wav`, `${lead} Brisbane City and`);
      else clip(`${lead}.wav`, lead);
    } else if (dep.cityBound) {
      clip('Brisbane City and.wav', 'Brisbane City and');
    }
    station(dep.terminal);
    if (express) clip('train running express from.wav', 'train, running express from');
  }

  if (terminating) {
    clip('train.wav', arriving ? 'train.' : 'train');
  } else if (changedStops) {
    clip('train.wav', 'train');
    clip('stopping at.wav', 'stopping at');
    list(dep.remainingStops);
  } else if (express) {
    dep.expressSegments.forEach((seg, i) => {
      if (i > 0) clip('then from.wav', 'then from');
      const pair = `${seg.from} to ${seg.to}.wav`;
      if (clips.has(pair.toLowerCase())) {
        clip(pair, `${seg.from} to ${seg.to}`);
      } else {
        station(seg.from);
        clip('to.wav', 'to');
        station(seg.to);
      }
      if (seg.stoppingAt.length) {
        clip('stopping only at.wav', 'stopping only at');
        list(seg.stoppingAt);
      }
    });
  }

  if (arriving) {
    if (!express && !changedStops && !terminating) clip('train stopping all stations..wav', 'train, stopping all stations.');
    if (terminating) announceTermination();
  } else {
    if (!express && !changedStops && !terminating) {
      const combined = `train stopping all stations will arrive on platform ${platform} in approximately 2 minutes.wav`;
      if (clips.has(combined.toLowerCase())) {
        clip(combined, `train, stopping all stations will arrive on platform ${platform} in approximately 2 minutes.`);
      } else {
        clip('train.wav', 'train,');
        clip('stopping all stations.wav', 'stopping all stations');
        clip('will arrive on platform.wav', 'will arrive on platform');
        clip(`${platform}.wav`, platform);
        clip('in approximately 2 minutes.wav', 'in approximately 2 minutes.');
      }
    } else {
      clip('will arrive on platform.wav', 'will arrive on platform,');
      clip(`${platform}.wav`, platform);
      clip('in approximately 2 minutes.wav', 'in approximately 2 minutes.');
    }
    if (terminating) announceTermination();
    clip('Please wait behind the yellow safety line until the train has stopped.wav', 'Please wait behind the yellow safety line until the train has stopped.');
  }
  const text = words.join(' ').replace(/\s+\./g, '.').replace(/\s+/g, ' ');
  return { text: /[.]$/.test(text) ? text : `${text}.`, playlist, missing: [...new Set(missing)] };
}

window.CPAS = { buildCpasAnnouncement };
