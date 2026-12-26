import assert from 'node:assert/strict';
import { dayTime, manualText } from '../src/format';

const now = new Date(2026, 11, 26, 0, 30).getTime();
assert.match(dayTime(now - 60 * 60000, now), /^Yesterday, /);
assert.match(dayTime(now, now), /^Today, /);
assert.match(dayTime(now + 24 * 3600000, now), /^Tomorrow, /);
assert.match(dayTime(new Date(2026, 11, 20, 9, 5).getTime(), now), /2026/);
assert.equal(manualText({ left: 1, limit: 2, nextAt: null }), '1 backup left today.');
assert.equal(manualText({ left: 2, limit: 2, nextAt: null }), '2 backups left today.');
assert.match(manualText({ left: 0, limit: 2, nextAt: Date.now() }), /^You can make the next one today at /);
assert.equal(manualText(undefined), '');
console.log('format ok');
