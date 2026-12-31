import test from 'node:test';
import assert from 'node:assert/strict';
import { report, roast } from '../public/report.js';

const people = [{ id: 'd', name: 'Dad' }, { id: 'm', name: 'Mom' }, { id: 'k', name: 'Kid' }];
const ev = (day, kind, who, spot, by) => [0, day, kind, who, spot, spot && spot.toUpperCase(), by, by];
const run = (events, today = '2027-01-10', n = 7, since = '2027-01-01') => report(events, people, today, n, since);
const of = (r, id) => r.board.find((s) => s.id === id);
const job = (day, who, spot, end = 'pass') => [ev(day, 'give', who, spot), ...(end === 'open' ? [] : [ev(day, 'done', who, spot)]), ...(end === 'pass' ? [ev(day, 'pass', who, spot)] : [])];

test('points: a job, a first-try bonus, and closing the night', () => {
  const D = '2027-01-09';
  const r = run([ev(D, 'turn', 'd'), ...job(D, 'm', 'a'), ev(D, 'give', 'k', 'b'), ev(D, 'done', 'k', 'b'), ev(D, 'back', 'k', 'b'), ev(D, 'done', 'k', 'b'), ev(D, 'pass', 'k', 'b'), ev(D, 'close')]);
  assert.deepEqual(r.board.map((s) => [s.id, s.points, s.rank]), [['d', 3, 1], ['m', 3, 1], ['k', 2, 3]].sort((a, b) => a[2] - b[2] || r.board.findIndex((s) => s.id === a[0]) - r.board.findIndex((s) => s.id === b[0])));
  assert.equal(of(r, 'k').first, 0); assert.deepEqual(r.couch, []);
});
test('the couch goes by the share left undone, not by who was given least', () => {
  const D = ['2027-01-07', '2027-01-08', '2027-01-09'];
  const r = run(D.flatMap((d) => [ev(d, 'turn', 'd'), ...job(d, 'm', 'a'), ...job(d, 'm', 'b'), ...job(d, 'd', 'e'), ...job(d, 'k', 'c')]).concat(job('2027-01-09', 'm', 'x', 'open')));
  assert.equal(of(r, 'k').given, 3); assert.equal(of(r, 'm').missed, 1);
  assert.deepEqual(r.couch.map((s) => s.id), ['d'], 'jobs were all in, but the checker never closed any of the three nights');
  assert.match(roast(r.couch[0], '2027-01-10'), /check|look|lights/i);
});
test('a checker is not blamed when someone else leaves a job open', () => {
  const D = '2027-01-09', r = run([ev(D, 'turn', 'd'), ...job(D, 'm', 'a'), ...job(D, 'k', 'b', 'open')]);
  assert.equal(of(r, 'd').turns, 0); assert.equal(of(r, 'k').missed, 1);
});
test('a finished job counts even if the checker never came back for it', () => {
  const r = run(job('2027-01-09', 'k', 'b', 'done')); assert.equal(of(r, 'k').finished, 1); assert.equal(of(r, 'k').missed, 0);
});
test('nights off, setup night and nights nobody did anything count against no one', () => {
  const r = run([...job('2027-01-09', 'm', 'a'), ...job('2027-01-09', 'k', 'b', 'open'), ev('2027-01-09', 'off'), ...job('2027-01-08', 'k', 'b', 'open'), ...job('2027-01-04', 'k', 'z', 'open'), ...job('2027-01-04', 'm', 'y')], '2027-01-10', 7, '2027-01-05');
  for (const s of r.board) assert.deepEqual([s.given, s.points, s.missed], [0, 0, 0]);
});
test('tonight is never counted as left undone, and nobody is picked too early', () => {
  const r = run([ev('2027-01-10', 'turn', 'd'), ...job('2027-01-10', 'm', 'a'), ...job('2027-01-10', 'k', 'b', 'open')]);
  assert.equal(of(r, 'k').missed, 0); assert.equal(of(r, 'd').turns, 0); assert.equal(r.warm, false); assert.deepEqual(r.couch, []);
});
test('undoing and redoing a job cannot farm points', () => {
  const D = '2027-01-09', again = [ev(D, 'undo', 'm', 'a'), ...job(D, 'm', 'a')]; assert.equal(of(run([...job(D, 'm', 'a'), ...again, ...again]), 'm').points, 3);
});
