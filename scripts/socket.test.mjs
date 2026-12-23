import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Pulse, SILENT_MS, spread } from '../packages/workspace-ui/src/socket.ts';

function pulse(t) {
  mock.timers.enable({ apis: ['Date', 'setInterval'] });
  let gone = 0;
  const p = new Pulse(() => gone++);
  t.after(() => { p.stop(); mock.timers.reset(); });
  p.begin();
  return { p, gone: () => gone, later: (ms) => mock.timers.tick(ms) };
}

test('a relay that sent beats and stopped is gone, and one that never did is only quiet', (t) => {
  const { p, gone, later } = pulse(t);
  later(10 * 60_000);
  assert.equal(gone(), 0, 'a relay from before beats was taken for gone');
  p.heard(); p.beat();
  for (let i = 0; i < 6; i++) { later(20_000); p.heard(); }
  assert.equal(gone(), 0, 'gone while its beats were coming');
  later(SILENT_MS + 10_000);
  assert(gone() > 0, 'silence was not noticed');
});
test('a large frame on a slow line is waited for, and not for ever', (t) => {
  const { p, gone, later } = pulse(t);
  p.heard(); p.beat();
  p.expect(25 * 1024 * 1024);
  later(6 * 60_000);
  assert.equal(gone(), 0, 'cut off in the middle of it');
  later(3 * 60_000);
  assert(gone() > 0, 'waited for ever');
  // On the next socket nothing is on its way.
  p.expect(25 * 1024 * 1024); p.begin();
  const before = gone();
  later(SILENT_MS + 10_000);
  assert(gone() > before, 'the last socket\'s frame was waited for on this one');
});
test('no two pages come back at the same moment, nor later than they said', () => {
  const waits = Array.from({ length: 200 }, () => spread(1000));
  assert(new Set(waits).size > 100);
  assert(waits.every((w) => w >= 500 && w <= 1000));
});
