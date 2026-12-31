import test from 'node:test';
import assert from 'node:assert/strict';
import { view, clean, houseDay, nextAt, shift } from '../public/house.js';

const LA = 'America/Los_Angeles';
const make = (extra = {}) => {
  const docs = { 'home/main': { people: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C', kid: true }], anchor: '2026-12-30', tz: LA }, ...extra };
  const spots = [{ id: 's1', name: 'One', order: 0 }, { id: 's2', name: 'Two', order: 1, adult: true }, { id: 's3', name: 'Off', on: false, order: 2 }];
  return (day) => view((p) => docs[p], spots, day);
};

test('the night runs until 4 am', () => {
  assert.equal(houseDay(Date.parse('2026-12-31T11:59:00Z'), LA), '2026-12-30');
  assert.equal(houseDay(Date.parse('2026-12-31T12:00:00Z'), LA), '2026-12-31');
});
test('reminder time follows the clock through daylight saving', () => {
  const at = (iso) => new Date(nextAt(Date.parse(iso), '19:30', LA)).toISOString();
  assert.equal(at('2026-12-31T00:00:00Z'), '2026-12-31T03:30:00.000Z');
  assert.equal(at('2026-12-31T03:30:00Z'), '2027-01-01T03:30:00.000Z');
  assert.equal(at('2027-03-14T04:00:00Z'), '2027-03-15T02:30:00.000Z');
  assert.equal(at('2026-11-01T03:00:00Z'), '2026-11-02T03:30:00.000Z');
});
test('the checker takes turns, across year end too', () => {
  const v = make()('2026-12-30');
  assert.deepEqual([0, 1, 2, 3, -1].map((n) => v.checker(shift('2026-12-30', n)).id), ['a', 'b', 'c', 'a', 'c']);
});
test('someone away is skipped, and a chosen checker wins', () => {
  assert.equal(make({ 'nights/2026-12-30': { away: ['a'] } })('2026-12-30').checker().id, 'b');
  assert.equal(make({ 'nights/2026-12-30': { checker: 'c', away: [] } })('2026-12-30').checker().id, 'c');
});
test('kids are not offered grown-up spots, and the fewest jobs comes first', () => {
  const v = make({ 'nights/2026-12-30/items/s1': { s: 'todo', who: 'b' } })('2026-12-30');
  assert.deepEqual(v.fair(v.active[1]).map((p) => p.id), ['a', 'b']);
});
test('a job left with someone who is away needs handing out again', () => {
  const v = make({ 'nights/2026-12-30': { away: ['b'] }, 'nights/2026-12-30/items/s1': { s: 'todo', who: 'b' } })('2026-12-30');
  assert.deepEqual(v.toLook.map((s) => s.id), ['s1', 's2']);
});
test('bad documents are refused', () => {
  for (const [p, v] of [['home/main', null], ['logins/x', {}], ['spots/a/b', {}], ['nights/2026-02-31', {}], ['nights/2026-12-30/items/s1', { s: 'todo' }], ['spots/x', { name: 'n'.repeat(99), done: '' }], ['home/main', { people: [{ id: 'a', name: 'A' }], anchor: '2026-12-30', tz: 'Mars/Base' }]]) assert.throws(() => clean(p, v), undefined, p);
  assert.deepEqual(clean('nights/2026-12-30/items/s1', { s: 'todo', who: 'b', k: [1, 1, 'x'], extra: 1 }), { s: 'todo', who: 'b', k: [1] });
});
