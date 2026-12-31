// The scoreboard. Works everything out from the log of what happened, so any number can be
// traced to a line in it. An event is [time, day, kind, who, spot, spotName, by, phoneOf].
//   turn  who is the checker      give  who got a spot       done  who says it's finished
//   back  sent back               pass  passed the check     fine  nothing to do there
//   undo  to be looked at again   close / reopen             off / on  the night doesn't count
import { shift, dayNumber } from './house.js';

export const POINTS = { job: 2, first: 1, night: 3 };
const NEED = 3; // chances someone must have had before the couch can pick them

/** Replays one night's events. */
export function replay(events) {
  const n = { jobs: new Map(), looked: false, turn: null, closed: false, off: false };
  for (const [, , kind, who, spot, name] of events) {
    const j = n.jobs.get(spot);
    if (kind === 'turn') n.turn = who;
    else if (kind === 'off') n.off = true;
    else if (kind === 'on') n.off = false;
    else if (kind === 'close') n.closed = true;
    else if (kind === 'reopen') n.closed = false;
    else if (kind === 'undo') n.jobs.delete(spot);
    else if (kind === 'fine') { n.looked = true; n.jobs.delete(spot); }
    else if (kind === 'give') { n.looked = true; n.jobs.set(spot, { who, name, s: 'open', backs: 0 }); }
    else if (kind === 'done') { n.looked = true; n.jobs.set(spot, { who, name, s: 'done', backs: j?.who === who ? j.backs : 0 }); }
    else if (kind === 'back' && j) { j.s = 'open'; j.backs++; }
    else if (kind === 'pass' && j) j.s = 'pass';
  }
  return n;
}

/** The scoreboard for the `length` nights ending `today`. `since` is the first night that counts. */
export function report(events, people, today, length, since) {
  const byDay = new Map();
  for (const ev of events) { if (!byDay.has(ev[1])) byDay.set(ev[1], []); byDay.get(ev[1]).push(ev); }
  const score = new Map(people.map((p) => [p.id, { id: p.id, name: p.name, points: 0, given: 0, finished: 0, first: 0, missed: 0, turns: 0, kept: 0, last: '' }]));
  const nights = [];
  for (let i = length - 1; i >= 0; i--) {
    const day = shift(today, -i), list = byDay.get(day) || [], n = replay(list), over = day < today;
    const jobs = [...n.jobs.values()], per = Object.fromEntries(people.map((p) => [p.id, { finished: 0, missed: 0 }]));
    const counts = day >= since && !n.off;
    const worked = jobs.some((j) => j.s !== 'open'); // a night nobody did anything is a night off, not evidence
    if (counts) {
      for (const j of jobs) {
        const s = score.get(j.who); if (!s) continue;
        if (j.s !== 'open') { s.given++; s.finished++; s.points += POINTS.job; per[j.who].finished++; if (!j.backs && j.s === 'pass') { s.first++; s.points += POINTS.first; } }
        else if (over && worked) { s.given++; s.missed++; per[j.who].missed++; s.last = j.name; }
      }
      const boss = score.get(n.turn);
      // A checker is only on the hook for what was theirs: looking round, and closing once the jobs were in.
      const slipped = over && !n.closed && (!n.looked || jobs.every((j) => j.s !== 'open'));
      if (boss && n.closed) { boss.turns++; boss.kept++; boss.points += POINTS.night; } else if (boss && slipped) boss.turns++;
    }
    nights.push({ day, counts, off: n.off, closed: n.closed, turn: n.turn, per, events: list });
  }
  const board = [...score.values()].sort((a, b) => b.points - a.points || (b.finished / (b.given || 1)) - (a.finished / (a.given || 1)));
  board.forEach((s, i) => { s.rank = i && board[i - 1].points === s.points ? board[i - 1].rank : i + 1; });
  const slips = (s) => s.missed + s.turns - s.kept, rate = (s) => slips(s) / (s.given + s.turns);
  const ready = board.filter((s) => s.given + s.turns >= NEED);
  const worst = ready.filter(slips).sort((a, b) => rate(b) - rate(a) || slips(b) - slips(a))[0];
  return {
    nights, board,
    warm: ready.length > 0,
    top: board[0]?.points ? board.filter((s) => s.rank === 1) : [],
    couch: worst ? ready.filter((s) => slips(s) && rate(s) === rate(worst) && slips(s) === slips(worst)) : [],
  };
}

/** The teasing. It is about the jobs and the couch, and every line is true. */
export function roast(s, day) {
  const jobs = `${s.missed} of ${s.given} job${s.given === 1 ? '' : 's'}`, nights = s.turns - s.kept;
  const lines = s.missed ? [
    `Left ${jobs} for the elves. There are no elves.`,
    `Wanted. Last seen walking away from “${s.last}”.`,
    `“${s.last}” is still waiting. It has started writing letters.`,
    `Skipped ${jobs}. The couch was asked for comment and just sighed.`,
    `Can sense a chore from two rooms away, and leaves by the third.`,
    `${jobs[0].toUpperCase() + jobs.slice(1)} undone. The couch has filed for joint custody.`,
  ] : [
    `Was the checker. The house remains unchecked${nights > 1 ? `, ${nights} times` : ''}.`,
    'Had one job, and the job was to look at things.',
    'The house waited up all night for someone to turn out the lights.',
  ];
  return lines[(dayNumber(day) + s.id.length + s.id.charCodeAt(s.id.length - 1)) % lines.length];
}
