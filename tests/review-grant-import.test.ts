import test from 'node:test';
import assert from 'node:assert/strict';
import { importAccountBundle } from '../src/cloud/database.js';
import { reviewFixture, until, emptyImport, evidence } from './support/review-grant/fixture.js';

test('initial materialization waits in PostgreSQL; JWT second expiry rolls back every row and receipt', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('import-short');
  const blocker = await f.database.adminPool.connect();
  const key = 30109403;
  try {
    await blocker.query(`CREATE FUNCTION public.review_grant_pause_import() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NEW; END $$;
      CREATE TRIGGER review_grant_pause_import BEFORE INSERT ON core_attendance.policies FOR EACH ROW EXECUTE FUNCTION public.review_grant_pause_import()`);
    await blocker.query('SELECT pg_advisory_lock($1)', [key]);
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const request = await f.account.createRequest(), value = await f.snapshot(request);
    value.offline_until = new Date(Math.floor(Date.now() / 1000) * 1000 + 25900).toISOString();
    const bundle = await f.seal(request, value);
    const imported = importAccountBundle(f.database, f.account, bundle).then(() => ({ rejected: false, code: '' }), error => ({ rejected: true, code: error.code as string }));
    await until(async () => (await blocker.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0].blocked, 'REVIEW_GRANT_IMPORT_WAIT_NOT_OBSERVED');
    await until(async () => (await blocker.query("SELECT clock_timestamp()>=date_trunc('second',$1::timestamptz) AS expired", [value.offline_until])).rows[0].expired, 'REVIEW_GRANT_IMPORT_EXPIRY_NOT_OBSERVED', 45_000);
    const clocks = (await blocker.query('SELECT clock_timestamp()<$1::timestamptz AS import_live,clock_timestamp()<$2::timestamptz AS offline_fraction_live', [value.import_until, value.offline_until])).rows[0];
    assert.equal(clocks.import_live, true);
    assert.equal(clocks.offline_fraction_live, true, 'release at JWT exp, before fractional offline_until');
    await blocker.query('SELECT pg_advisory_unlock($1)', [key]);
    const result = await imported;
    const receiptAbsent = (await f.database.adminPool.query('SELECT NOT EXISTS(SELECT 1 FROM edge_account_private.receipts) AS absent')).rows[0].absent;
    await evidence('import-short-result', { materializationLockWait: true, importDeadlineLiveAtRelease: true, offlineFractionLiveAtRelease: true, jwtExpiryObserved: true, rejected: result.rejected, code: result.code, receiptAbsent });
    assert.equal(result.rejected, true, 'offline JWT expiry during materialization must prevent import COMMIT');
    assert.equal(result.code, 'EDGE_BUNDLE_EXPIRED');
    await emptyImport(f);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock($1)', [key]); blocker.release();
    await f.close();
  }
});
