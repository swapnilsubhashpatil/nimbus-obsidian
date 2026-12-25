import assert from 'node:assert/strict';
import { describe, reasonFor } from '../src/sync/errors';

assert.match(reasonFor(0), /offline/);
assert.match(reasonFor(401), /signed out/);
assert.match(reasonFor(413), /too big/);
assert.match(reasonFor(500), /server had a problem/);
assert.match(reasonFor(500, 'internal error'), /server had a problem/);
assert.equal(reasonFor(400, 'Path is outside the vault folder'), 'Path is outside the vault folder');
assert.match(reasonFor(418), /Resync now/);
assert.match(describe(new Error('net::ERR_INTERNET_DISCONNECTED')), /offline/);
assert.match(describe(new Error('ENOSPC: no space left')), /out of storage/);
assert.match(describe(new Error('boom')), /boom/);
console.log('errors ok');
