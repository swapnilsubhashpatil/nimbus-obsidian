import assert from 'node:assert/strict';
import { DmpCtor, applyPatch, merge3 } from '../src/sync/merge';

const base = 'Title\n\nline one\nline two\nline three\n';
const mine = 'Title\n\nline one edited locally\nline two\nline three\n';
const theirs = 'Title\n\nline one\nline two\nline three\nline four from the AI\n';

const merged = merge3(base, mine, theirs);
assert.ok(merged.clean, 'non-overlapping edits merge cleanly');
assert.equal(merged.text, 'Title\n\nline one edited locally\nline two\nline three\nline four from the AI\n');

assert.deepEqual(merge3(base, base, theirs), { clean: true, text: theirs });
assert.deepEqual(merge3(base, mine, base), { clean: true, text: mine });
assert.deepEqual(merge3(base, mine, mine), { clean: true, text: mine });

const overlapMine = 'Title\n\nline one changed here\nline two\nline three\n';
const overlapTheirs = 'Title\n\nline one changed there\nline two\nline three\n';
assert.equal(merge3(base, overlapMine, overlapTheirs).clean, false, 'same line edited both sides is a conflict');

const dmp = new DmpCtor();
const patchText = dmp.patch_toText(dmp.patch_make('hello world', 'hello World!'));
const patched = applyPatch('hello world', patchText);
assert.ok(patched.ok);
assert.equal(patched.text, 'hello World!');
assert.equal(applyPatch('completely different text', patchText).ok, false, 'patch against the wrong base reports failure');

console.log('merge checks passed');

const fresh = merge3('', 'local notes\n', 'server notes\n');
assert.equal(fresh.clean, false, 'a device with no recorded base and differing text asks instead of overwriting');
assert.deepEqual(merge3('', 'same\n', 'same\n'), { clean: true, text: 'same\n' });
console.log('fresh-device checks passed');
