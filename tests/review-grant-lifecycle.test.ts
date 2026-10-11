import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewFixture, evidence } from './support/review-grant/fixture.js';

test('grant clock connection lifecycle preserves repeated database stop', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('clock-stop');
  try {
    await f.database.stop();
    await assert.doesNotReject(() => f.database.stop(), 'the new clock pool must not break repeated stop');
    await evidence('clock-stop-result', { repeatedStopSucceeded: true });
  } finally { await f.close(); }
});
