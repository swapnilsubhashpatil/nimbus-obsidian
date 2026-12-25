import assert from 'node:assert/strict';
import { decide, isSyncedSettingsName } from '../src/settingsSync';

const r = (hash: string, updatedAt = 0) => ({ hash, updatedAt });
assert.equal(decide('a', r('a'), undefined, 0), 'same');
assert.equal(decide('a', undefined, undefined, 0), 'push', 'new local file uploads');
assert.equal(decide(null, r('b'), undefined, 0), 'pull', 'new remote file downloads');
assert.equal(decide('a', r('b'), 'a', 0), 'pull', 'only remote changed');
assert.equal(decide('c', r('a'), 'a', 0), 'push', 'only local changed');
assert.equal(decide('c', r('b', 200), 'a', 100), 'pull', 'both changed, remote newer');
assert.equal(decide('c', r('b', 100), 'a', 200), 'push', 'both changed, local newer');
assert.equal(decide('a', undefined, 'a', 0), 'none');
assert.ok(isSyncedSettingsName('hotkeys.json'));
assert.ok(isSyncedSettingsName('snippets/wide.css'));
assert.ok(!isSyncedSettingsName('plugins/x/data.json'));
assert.ok(!isSyncedSettingsName('snippets/../workspace.css'));
assert.ok(!isSyncedSettingsName('workspace.json'));

console.log('settings sync checks passed');
