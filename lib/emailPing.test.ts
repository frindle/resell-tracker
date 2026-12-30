import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emailPing, onEmailPing } from './emailPing.ts';

test('a ping runs the mailbox check, and only with the hash of the pull token', () => {
  const good = createHash('sha256').update('tok').digest('hex');
  let runs = 0;
  assert.equal(emailPing(`Bearer ${good}`, 'tok'), 404);       // the check has not started
  onEmailPing(() => { runs++; });
  assert.equal(emailPing(`Bearer ${good}`, undefined), 404);   // no worker set up
  for (const bad of [null, '', good, 'Bearer ', 'Bearer tok', `Bearer ${good}0`]) assert.equal(emailPing(bad, 'tok'), 401);
  assert.equal(runs, 0);
  assert.equal(emailPing(`Bearer ${good}`, 'tok'), 204);
  assert.equal(runs, 1);
});
