import assert from 'node:assert/strict';
import { expiredBackups, localDay } from '../src/retention';

const names = ['2026-09-20.json', '2026-09-24.json', '2026-09-25-pre-restore-101500.json', '2026-09-26.json', 'notes.txt'];
assert.deepEqual(expiredBackups(names, '2026-09-26', 3), ['2026-09-20.json'], 'keeps today and the two days before');
assert.deepEqual(expiredBackups(names, '2026-09-26', 1).sort(), ['2026-09-20.json', '2026-09-24.json', '2026-09-25-pre-restore-101500.json']);
assert.deepEqual(expiredBackups(['2026-01-01.json'], '2026-09-26', 7), [], 'the newest backup survives however old it is');
assert.deepEqual(expiredBackups(['2026-03-01.json', '2026-02-28.json'], '2026-03-01', 1), ['2026-02-28.json'], 'month boundary');
assert.equal(localDay(new Date(2026, 0, 5)), '2026-01-05');

console.log('retention checks passed');
