/** Encryption and password-hash tests. */
const test = require('node:test');
const assert = require('node:assert');
const { cipher, hashPassword, verifyPassword } = require('../config');

test('seal/open round-trip; different ciphertext each time', () => {
  const box = cipher('secret');
  const a = box.seal('xai-123'); const b = box.seal('xai-123');
  assert.notEqual(a, b);
  assert.equal(box.open(a), 'xai-123');
});

test('tampered or wrong-key ciphertext is rejected', () => {
  const sealed = cipher('secret').seal('xai-123');
  assert.throws(() => cipher('other').open(sealed));
  const parts = sealed.split('.'); parts[3] = Buffer.from('evil').toString('base64url');
  assert.throws(() => cipher('secret').open(parts.join('.')));
});

test('cipher disabled without a key', () => assert.equal(cipher('').enabled, false));

test('password hash verifies only the right password', () => {
  const h = hashPassword('correct horse');
  assert.ok(verifyPassword('correct horse', h));
  assert.ok(!verifyPassword('wrong', h));
  assert.ok(!verifyPassword('x', 'garbage'));
});
