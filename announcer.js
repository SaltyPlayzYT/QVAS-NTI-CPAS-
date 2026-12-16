'use strict';

// Builds the spoken announcement as an ordered list of clip filenames plus a transcript.
function buildAnnouncement(dep, clips, options = {}) {
  const playlist = [];
  const missing = [];
  const words = [];
  const clip = (file, text) => {
    const actual = clips.get(file.toLowerCase());
    if (actual) playlist.push(actual); else missing.push(file);
    if (text) words.push(text);
  };
  const station = name => clip(`${name}.wav`, name);
  const list = names => names.forEach((name, i) => {
    if (i > 0 && i === names.length - 1) clip('and.wav', 'and');
    station(name);
  });

  const route = dep.cityBound ? `Brisbane City and ${dep.terminal}` : dep.terminal;
  const platform = dep.platform;
  const underOneMinute = (dep.secondsUntil ?? dep.minutesUntil * 60) < 60;

  if (dep.lastTrainDeparted) {
    const dirText = dep.toCity ?? dep.cityBound ? 'to' : 'from';
    clip(`The last train ${dirText} Brisbane City has departed.wav`, `The last train ${dirText} Brisbane City has departed.`);
  }

  if (options.notNext) {
    // Not the next service, so open with "The" instead of "The next".
    if (dep.cityBound) {
      clip('The Brisbane City and.wav', 'The Brisbane City and');
    } else {
      const the = ['The.wav', 'The`.wav', 'The-.wav'].find(name => clips.has(name.toLowerCase()));
      if (the) clip(the, 'The'); else words.push('The');
    }
    station(dep.terminal);
    clip('train.wav', 'train');
  } else if (clips.has(`The next ${route} train.wav`.toLowerCase())) {
    clip(`The next ${route} train.wav`, `The next ${route} train`);
  } else {
    // No pre-recorded opener for this terminal, so piece it together from parts.
    clip('The next.wav', 'The next');
    if (dep.cityBound) clip('Brisbane City and.wav', 'Brisbane City and');
    station(dep.terminal);
    clip('train.wav', 'train');
  }

  const hasPlatform = /^\d+$/.test(platform);
  if (!hasPlatform) {
    missing.push('platform number');
    words.push('will depart');
  } else if (!dep.nextServiceDay && underOneMinute) {
    words[words.length - 1] += ',';
    clip('will depart from platform.wav', 'will depart from platform');
    clip(`${platform}.wav`, platform);
    clip('in less than 1 minute.wav', 'in less than 1 minute.');
  } else if (!dep.nextServiceDay && dep.minutesUntil >= 1 && dep.minutesUntil <= 60 && Number(platform) <= 10) {
    const exactTony = `will depart from platform ${platform} in approximately.wav`;
    const exactRoss = `will depart from Platform ${platform}, in approximately.wav`;
    if (clips.has(exactTony.toLowerCase())) {
      clip(exactTony, `will depart from platform ${platform} in approximately`);
    } else if (clips.has(exactRoss.toLowerCase())) {
      clip(exactRoss, `will depart from platform ${platform} in approximately`);
    } else {
      clip('will depart from platform.wav', 'will depart from platform');
      clip(`${platform}.wav`, platform);
      clip('in approximately.wav', 'in approximately');
    }
    clip(`${dep.minutesUntil}.wav`, String(dep.minutesUntil));
    clip(dep.minutesUntil === 1 ? 'minute.wav' : 'minutes.wav', dep.minutesUntil === 1 ? 'minute.' : 'minutes.');
  } else {
    clip('will depart from platform.wav', 'will depart from platform');
    clip(`${platform}.wav`, platform);
    clip('at.wav', 'at');
    const hour12 = dep.hour % 12 || 12;
    clip(`${hour12}.wav`, `${hour12}:${String(dep.minute).padStart(2, '0')}`);
    if (dep.minute > 0) {
      if (dep.minute < 10) clip('O.wav');
      clip(`${dep.minute}.wav`);
    }
    clip(dep.hour < 12 ? 'AM.wav' : 'PM.wav', dep.hour < 12 ? 'AM.' : 'PM.');
  }

  if (dep.allStations && dep.remainingStops.length > 0 && dep.remainingStops.length <= 2) {
    clip('This train stops at.wav', 'This train stops at');
    list(dep.remainingStops);
    clip('only.wav', 'only.');
  } else if (dep.patternChanged) {
    clip('This train stops at.wav', 'This train stops at');
    list(dep.remainingStops);
  } else if (dep.skippedStations?.length === 2) {
    clip('This train stops at all stations.wav', 'This train stops at all stations');
    clip('except.wav', 'except');
    list(dep.skippedStations);
  } else if (dep.allStations) {
    clip('This train stops at all stations.wav', 'This train stops at all stations.');
  } else if (dep.remainingStops.length > 0 && dep.remainingStops.length <= 2) {
    clip('This train stops at.wav', 'This train stops at');
    list(dep.remainingStops);
    clip('only.wav', 'only.');
  } else {
    // Each spoken run covers at most one intermediate stop, e.g. "Petrie to Eagle Junction stopping only at Northgate, then from Eagle Junction to Bowen Hills".
    const runs = [];
    for (const seg of dep.expressSegments) {
      const points = [seg.from, ...seg.stoppingAt, seg.to];
      for (let start = 0; start < points.length - 1;) {
        const end = Math.min(start + 2, points.length - 1);
        runs.push({ from: points[start], to: points[end], stoppingAt: end - start === 2 ? [points[start + 1]] : [] });
        start = end;
      }
    }
    runs.forEach((seg, i) => {
      if (i === 0) clip('This train runs express from.wav', 'This train runs express from');
      else clip('then from.wav', 'then from');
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

  if (words.length && !/[.]$/.test(words[words.length - 1])) words[words.length - 1] += '.';
  return { text: words.join(' ').replace(/\s+\./g, '.'), playlist, missing: [...new Set(missing)] };
}

window.NTI = { buildAnnouncement };

