import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { openPilotDatabase } from '../src/runtime/pilot-database.js';
import { seedPilot } from '../src/runtime/pilot-seed.js';

async function journalModule() {
  const file = resolve('src/runtime/attendance-journal.ts');
  assert.ok(await access(file).then(() => true, () => false), 'Edge-owned attendance journal implementation is required');
  return import(pathToFileURL(file).href);
}

const core = (file: string) => import(pathToFileURL(resolve('.runtime/core/src', file)).href);

/** Keep cleanup scoped to this fixture, including slow native shutdown under suite load. */
async function stopJournalFixture(database: Awaited<ReturnType<typeof openPilotDatabase>>, directory: string): Promise<void> {
  const binary = await import('@embedded-postgres/' + (process.platform === 'win32' ? 'windows-' : 'linux-') + process.arch);
  const exec = promisify(execFile);
  const cluster = join(directory, 'postgres');
  const running = () => exec(binary.pg_ctl, ['-D', cluster, 'status'], { windowsHide: true, timeout: 5000 }).then(
    () => true, (error: { code?: number }) => { if (error.code === 3) return false; throw error; });
  try { await database.stop(); }
  catch (error) {
    // The shared helper marks itself stopped before invoking its 15-second native stop.
    // Only recover that specific lifecycle failure, never a query/pool/domain failure.
    if (!String((error as { cmd?: string }).cmd).includes('pg_ctl')) throw error;
    if (await running()) await exec(binary.pg_ctl, ['-D', cluster, '-m', 'fast', '-w', '-t', '60', 'stop'], { windowsHide: true, timeout: 70_000 });
  }
  assert.equal(await running(), false, 'never remove a fixture directory while its PostgreSQL is active');
}

test('Edge attendance journal on isolated PostgreSQL 17', { timeout: 120_000 }, async t => {
  await mkdir(resolve('.data/tmp'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/tmp/attendance-journal-'));
  let database: Awaited<ReturnType<typeof openPilotDatabase>> | undefined;
  try {
    database = await openPilotDatabase({ dataDir: dir, port: 55436, databaseName: 'chefos_edge_test_journal' });
    const db = database;
    const journal = await journalModule();
    let manifest: Awaited<ReturnType<typeof seedPilot>>;
    let privateAccess: any;
    const { AttendanceRepository } = await core('modules/attendance/repository/attendance-repository.ts');
    const attendance = new AttendanceRepository(db.runtimePool);

    await t.test('AFTER INSERT captures real Core punches with a versioned allowlist, not session material', async () => {
      await journal.installAttendanceJournal(db.adminPool);
      const relation = (await db.adminPool.query("SELECT to_regclass('edge_attendance_journal.events')::text AS name")).rows[0];
      assert.equal(relation.name, 'edge_attendance_journal.events', 'install must create the Edge-owned journal');
      manifest = await seedPilot({ adminPool: db.adminPool, runtimePool: db.runtimePool });
      privateAccess = JSON.parse(await readFile(join(dir, 'pilot-access.json'), 'utf8'));
      const punches = (await db.adminPool.query(`SELECT id,store_id,employee_id,action,sequence::text AS sequence,timezone,
        to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at
        FROM core_attendance.punches ORDER BY id`)).rows;
      const events = (await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY punch_id')).rows;
      assert.equal(events.length, 2);
      assert.equal(punches.length, events.length);
      for (let i = 0; i < punches.length; i++) {
        const punch = punches[i];
        const event = events[i];
        assert.equal(event.id, 'attendance.punch.v1:' + punch.id);
        assert.equal(event.version, 1);
        assert.equal(event.event_type, 'attendance.punch.created');
        assert.equal(event.source, 'LIVE');
        assert.equal(event.punch_id, punch.id);
        assert.equal(event.store_id, punch.store_id);
        assert.equal(event.employee_id, punch.employee_id);
        assert.equal(event.action, punch.action);
        assert.equal(event.sequence, punch.sequence);
        assert.deepEqual(event.payload, {
          punchId: punch.id, storeId: punch.store_id, employeeId: punch.employee_id,
          action: punch.action, occurredAt: punch.occurred_at, sequence: punch.sequence, timezone: punch.timezone,
        });
      }
      const text = JSON.stringify(events);
      assert.doesNotMatch(text, /session|token|secret|pin|device|request_key/i);
      // Never print a credential-bearing expected value, including on failure.
      for (const operator of ['pdv', 'kds']) {
        for (const secret of [privateAccess.employees[operator].pin, privateAccess.native[operator].enrollmentSecret, privateAccess.native[operator].operatorToken]) {
          assert.ok(!text.includes(secret), 'private proof is absent from the journal');
        }
        const fixture = privateAccess.native[operator];
        const current = await attendance.current({ secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' });
        assert.equal(current.status, 'WORKING', 'the Core, not the journal, owns attendance transitions');
        assert.equal(current.sequence, 1);
      }
    });

    await t.test('reinstall and a real Core idempotency retry preserve the same journal events', async () => {
      const before = (await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows;
      await journal.installAttendanceJournal(db.adminPool);
      await journal.installAttendanceJournal(db.adminPool);
      const fixture = privateAccess.native.pdv;
      const retry = await attendance.punch({ secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' },
        { action: 'CLOCK_IN', sequence: 0 }, fixture.clockInKey);
      const after = (await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows;
      assert.deepEqual(after, before);
      assert.ok(after.some(event => event.punch_id === retry.id));
      const triggers = (await db.adminPool.query(`SELECT tgtype::int AS type FROM pg_trigger
        WHERE tgrelid='core_attendance.punches'::regclass AND tgname='edge_attendance_journal_capture'`)).rows;
      assert.deepEqual(triggers, [{ type: 5 }], 'one row-level AFTER INSERT trigger');
    });

    await t.test('installation refuses a pre-existing unsafe definer authority without repairing it silently', async () => {
      const before = (await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows;
      await db.adminPool.query('ALTER ROLE chefos_edge_attendance_writer LOGIN');
      try {
        await assert.rejects(journal.installAttendanceJournal(db.adminPool), { message: 'ATTENDANCE_JOURNAL_WRITER_UNSAFE' });
      } finally { await db.adminPool.query('ALTER ROLE chefos_edge_attendance_writer NOLOGIN'); }
      await db.adminPool.query('GRANT chefos_edge_attendance_writer TO chefos_edge_runtime');
      try {
        await assert.rejects(journal.installAttendanceJournal(db.adminPool), { message: 'ATTENDANCE_JOURNAL_WRITER_UNSAFE' });
      } finally { await db.adminPool.query('REVOKE chefos_edge_attendance_writer FROM chefos_edge_runtime'); }
      assert.deepEqual((await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows, before);
    });

    await t.test('runtime cannot read or mutate the journal; the insert-only definer cannot mutate Core', async () => {
      await assert.rejects(journal.installAttendanceJournal(db.runtimePool), { code: '42501' });
      for (const statement of [
        'SELECT payload FROM edge_attendance_journal.events',
        'DELETE FROM edge_attendance_journal.events',
        "UPDATE edge_attendance_journal.events SET source='BACKFILL'",
        'TRUNCATE edge_attendance_journal.events',
        'SELECT edge_attendance_journal.capture_punch()',
        'SET ROLE chefos_edge_attendance_writer',
      ]) await assert.rejects(db.runtimePool.query(statement), { code: '42501' });
      const privilege = (await db.adminPool.query(`SELECT r.rolcanlogin,r.rolinherit,r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,r.rolreplication,
        has_table_privilege(r.oid,'edge_attendance_journal.events','INSERT') AS insert,
        has_table_privilege(r.oid,'edge_attendance_journal.events','SELECT') AS select,
        has_table_privilege(r.oid,'edge_attendance_journal.events','UPDATE,DELETE,TRUNCATE') AS mutate,
        has_table_privilege(r.oid,'core_attendance.punches','INSERT,UPDATE,DELETE,TRUNCATE') AS core_mutate,
        p.prosecdef,p.proconfig,pg_get_userbyid(p.proowner) AS function_owner
        FROM pg_roles r CROSS JOIN pg_proc p WHERE r.rolname='chefos_edge_attendance_writer'
        AND p.oid='edge_attendance_journal.capture_punch()'::regprocedure`)).rows[0];
      for (const key of ['rolcanlogin','rolinherit','rolsuper','rolbypassrls','rolcreatedb','rolcreaterole','rolreplication','select','mutate','core_mutate']) {
        assert.equal(privilege[key], false, key);
      }
      assert.equal(privilege.insert, true);
      assert.equal(privilege.prosecdef, true);
      assert.deepEqual(privilege.proconfig, ['search_path=pg_catalog']);
      assert.equal(privilege.function_owner, 'chefos_edge_attendance_writer');
    });

    await t.test('reinstallation reasserts insert-only writer ACLs instead of retaining accidental grants', async () => {
      await db.adminPool.query(`GRANT ALL ON SCHEMA edge_attendance_journal TO chefos_edge_attendance_writer;
        GRANT ALL ON ALL TABLES IN SCHEMA edge_attendance_journal TO chefos_edge_attendance_writer;
        GRANT ALL ON ALL SEQUENCES IN SCHEMA edge_attendance_journal TO chefos_edge_attendance_writer`);
      await journal.installAttendanceJournal(db.adminPool);
      const acl = (await db.adminPool.query(`SELECT
        has_schema_privilege('chefos_edge_attendance_writer','edge_attendance_journal','CREATE') AS create,
        has_table_privilege('chefos_edge_attendance_writer','edge_attendance_journal.events','INSERT') AS insert,
        has_table_privilege('chefos_edge_attendance_writer','edge_attendance_journal.events','SELECT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS excess,
        has_sequence_privilege('chefos_edge_attendance_writer','edge_attendance_journal.events_journal_sequence_seq','UPDATE') AS reset`)).rows[0];
      assert.deepEqual(acl, { create: false, insert: true, excess: false, reset: false });
    });

    await t.test('installation refuses foreign-owned journal objects rather than adopting runtime authority', async () => {
      const variants = [
        ['ALTER SCHEMA edge_attendance_journal OWNER TO chefos_edge_runtime', 'ALTER SCHEMA edge_attendance_journal OWNER TO chefos_edge_admin'],
        ['ALTER TABLE edge_attendance_journal.events OWNER TO chefos_edge_runtime', 'ALTER TABLE edge_attendance_journal.events OWNER TO chefos_edge_admin'],
        ['ALTER FUNCTION edge_attendance_journal.capture_punch() OWNER TO chefos_edge_runtime', 'ALTER FUNCTION edge_attendance_journal.capture_punch() OWNER TO chefos_edge_attendance_writer'],
      ];
      const before = (await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows;
      for (const [change, restore] of variants) {
        await db.adminPool.query(change!);
        try {
          await assert.rejects(journal.installAttendanceJournal(db.adminPool), { message: 'ATTENDANCE_JOURNAL_SCHEMA_UNSAFE' });
        } finally { await db.adminPool.query(restore!); }
      }
      await journal.installAttendanceJournal(db.adminPool);
      assert.deepEqual((await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows, before);
    });

    await t.test('a journal trigger failure rolls back the real punch, Core state and Core audit', async () => {
      const fixture = privateAccess.native.pdv;
      const proof = { secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' };
      const before = await attendance.current(proof);
      const counts = async () => (await db.adminPool.query(`SELECT
        (SELECT count(*)::int FROM core_attendance.punches) AS punches,
        (SELECT count(*)::int FROM core_attendance.events) AS audit,
        (SELECT count(*)::int FROM edge_attendance_journal.events) AS journal`)).rows[0];
      const previous = await counts();
      const key = randomUUID();
      await db.adminPool.query("ALTER TABLE edge_attendance_journal.events ADD CONSTRAINT fixture_fail_journal CHECK(action<>'BREAK_START') NOT VALID");
      try {
        await assert.rejects(attendance.punch(proof, { action: 'BREAK_START', sequence: before.sequence }, key), { code: 'WORKFORCE_INVALID' });
        const after = await attendance.current(proof);
        for (const field of ['status', 'sequence', 'last_punch_at']) assert.equal(after[field], before[field], field);
        assert.deepEqual(await counts(), previous);
      } finally { await db.adminPool.query('ALTER TABLE edge_attendance_journal.events DROP CONSTRAINT fixture_fail_journal'); }
      const retry = await attendance.punch(proof, { action: 'BREAK_START', sequence: before.sequence }, key);
      assert.equal(retry.status, 'ON_BREAK');
      assert.deepEqual(await counts(), { punches: previous.punches + 1, audit: previous.audit + 1, journal: previous.journal + 1 });
      assert.equal((await db.adminPool.query('SELECT punch_id FROM edge_attendance_journal.events WHERE punch_id=$1', [retry.id])).rowCount, 1);
    });

    await t.test('admin reader pages by lossless bigint cursor and keeps PostgreSQL timestamp precision', async () => {
      assert.equal(typeof journal.readAttendanceJournal, 'function', 'admin reader is required');
      const events = await journal.readAttendanceJournal(db.adminPool);
      const raw = (await db.adminPool.query(`SELECT *,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
        to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded
        FROM edge_attendance_journal.events ORDER BY journal_sequence`)).rows;
      assert.equal(events.length, raw.length);
      for (let i = 0; i < events.length; i++) {
        const row = raw[i];
        assert.deepEqual(events[i], {
          id: row.id, version: 1, type: row.event_type, punchId: row.punch_id, storeId: row.store_id,
          employeeId: row.employee_id, action: row.action, occurredAt: row.at, sequence: row.sequence,
          journalSequence: row.journal_sequence, recordedAt: row.recorded, source: row.source, payload: row.payload,
        });
      }
      const paged = [];
      let cursor = '0';
      for (;;) {
        const page = await journal.readAttendanceJournal(db.adminPool, cursor, 1);
        if (!page.length) break;
        paged.push(page[0]);
        cursor = page[0].journalSequence;
      }
      assert.deepEqual(paged, events);
      await assert.rejects(journal.readAttendanceJournal(db.runtimePool), { code: '42501' });
      for (const after of ['', '01', '-1', '1.5', '9223372036854775808', events[0].id, '0; DROP TABLE events']) {
        await assert.rejects(journal.readAttendanceJournal(db.adminPool, after), { message: 'ATTENDANCE_JOURNAL_CURSOR_INVALID' });
      }
      for (const limit of [0, -1, 1001, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
        await assert.rejects(journal.readAttendanceJournal(db.adminPool, undefined, limit), { message: 'ATTENDANCE_JOURNAL_LIMIT_INVALID' });
      }
    });

    await t.test('concurrent Core transactions cannot publish a later cursor before an earlier event commits', async () => {
      const a = await db.runtimePool.connect();
      const b = await db.runtimePool.connect();
      let pending: Promise<any> | undefined;
      const fixtureProof = (operator: string) => ({ secret: privateAccess.native[operator].enrollmentSecret,
        operator: privateAccess.native[operator].operatorToken, transport: 'NATIVE' });
      try {
        const first = new AttendanceRepository(a as unknown as pg.Pool);
        const second = new AttendanceRepository(b as unknown as pg.Pool);
        const stateA = await first.current(fixtureProof('pdv'));
        const stateB = await second.current(fixtureProof('kds'));
        const pidB = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const initial = await journal.readAttendanceJournal(db.adminPool);
        await a.query('BEGIN');
        const punchA = await first.punch(fixtureProof('pdv'), { action: 'BREAK_END', sequence: stateA.sequence }, randomUUID());
        await b.query('BEGIN');
        let finished = false;
        pending = second.punch(fixtureProof('kds'), { action: 'BREAK_START', sequence: stateB.sequence }, randomUUID()).then((value: unknown) => { finished = true; return value; });
        const deadline = Date.now() + 5000;
        let waitEvent: string | undefined;
        do {
          waitEvent = (await db.adminPool.query('SELECT wait_event FROM pg_stat_activity WHERE pid=$1', [pidB])).rows[0]?.wait_event;
          if (finished || waitEvent === 'advisory') break;
          await delay(10);
        } while (Date.now() < deadline);
        assert.equal(finished, false, 'a higher cursor must not become available while the lower cursor is uncommitted');
        assert.equal(waitEvent, 'advisory', 'the fixture proves database-level serialization, not a timing guess');
        assert.deepEqual(await journal.readAttendanceJournal(db.adminPool), initial, 'uncommitted journal rows remain invisible');
        await a.query('COMMIT');
        const punchB = await pending;
        const visible = await journal.readAttendanceJournal(db.adminPool);
        const eventA = visible.find((event: any) => event.punchId === punchA.id);
        assert.ok(eventA);
        assert.ok(!visible.some((event: any) => event.punchId === punchB.id), 'second transaction is still private');
        await b.query('COMMIT');
        const after = await journal.readAttendanceJournal(db.adminPool, eventA.journalSequence);
        assert.deepEqual(after.map((event: any) => event.punchId), [punchB.id], 'cursor reads cannot skip a late commit');
        assert.ok(BigInt(after[0].journalSequence) > BigInt(eventA.journalSequence));
      } finally {
        await a.query('ROLLBACK');
        await pending?.catch(() => {});
        await b.query('ROLLBACK');
        a.release();
        b.release();
      }
    });

    await t.test('explicit backfill adds only historical punches and never relabels live events', async () => {
      assert.equal(typeof journal.backfillAttendanceJournal, 'function', 'explicit backfill is required');
      const fixture = privateAccess.native.pdv;
      const proof = { secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' };
      const before = await attendance.current(proof);
      await db.adminPool.query('DROP TRIGGER edge_attendance_journal_capture ON core_attendance.punches');
      let historical: any;
      try {
        historical = await attendance.punch(proof, { action: 'CLOCK_OUT', sequence: before.sequence }, randomUUID());
      } finally { await journal.installAttendanceJournal(db.adminPool); }
      assert.ok(!(await journal.readAttendanceJournal(db.adminPool)).some((event: any) => event.punchId === historical.id), 'install has no implicit backfill');
      const current = await attendance.current(proof);
      const live = await attendance.punch(proof, { action: 'CLOCK_IN', sequence: current.sequence }, randomUUID());
      const previous = await journal.readAttendanceJournal(db.adminPool);
      assert.equal(await journal.backfillAttendanceJournal(db.adminPool), 1);
      assert.equal(await journal.backfillAttendanceJournal(db.adminPool), 0);
      const all = await journal.readAttendanceJournal(db.adminPool);
      assert.deepEqual(all.filter((event: any) => event.punchId !== historical.id), previous);
      const filled = all.find((event: any) => event.punchId === historical.id);
      assert.equal(filled.id, 'attendance.punch.v1:' + historical.id);
      assert.equal(filled.source, 'BACKFILL');
      assert.equal(filled.action, 'CLOCK_OUT');
      assert.equal(filled.payload.sequence, String(historical.sequence));
      assert.equal(all.find((event: any) => event.punchId === live.id).source, 'LIVE');
      await assert.rejects(journal.backfillAttendanceJournal(db.runtimePool), { code: '42501' });
      assert.deepEqual(await journal.readAttendanceJournal(db.adminPool), all);
    });

    await t.test('admin local backup is read back with SHA-256 verification, never overwrites, and rejects runtime before writing', async () => {
      assert.equal(typeof journal.backupAttendanceJournal, 'function', 'local journal backup is required');
      assert.equal(typeof journal.verifyAttendanceJournalBackup, 'function', 'backup verification is required');
      const destination = join(dir, 'attendance-backup.json');
      const previous = await journal.readAttendanceJournal(db.adminPool);
      const receipt = await journal.backupAttendanceJournal(db.adminPool, destination);
      const bytes = await readFile(destination, 'utf8');
      const saved = JSON.parse(bytes);
      assert.deepEqual(saved.snapshot.events, previous);
      assert.equal(saved.snapshot.count, previous.length);
      assert.equal(saved.snapshot.lastJournalSequence, previous.at(-1).journalSequence);
      assert.equal(saved.sha256, createHash('sha256').update(JSON.stringify(saved.snapshot)).digest('hex'));
      assert.deepEqual(receipt, { format: 'chefos.edge.attendance-journal', version: 1, count: previous.length,
        lastJournalSequence: saved.snapshot.lastJournalSequence, sha256: saved.sha256 });
      assert.deepEqual(await journal.verifyAttendanceJournalBackup(destination), receipt);
      await assert.rejects(journal.backupAttendanceJournal(db.adminPool, destination), { code: 'EEXIST' });
      assert.equal(await readFile(destination, 'utf8'), bytes, 'existing verified backup is not replaced');
      const forbidden = join(dir, 'runtime-backup.json');
      await assert.rejects(journal.backupAttendanceJournal(db.runtimePool, forbidden), { code: '42501' });
      assert.equal(await access(forbidden).then(() => true, () => false), false);
      assert.ok(!(await readdir(dir)).some(name => name.endsWith('.tmp')), 'failed attempts do not leave partial backup files');
      const corrupt = join(dir, 'corrupt-backup.json');
      saved.snapshot.events[0].action = 'CLOCK_OUT';
      await writeFile(corrupt, JSON.stringify(saved));
      await assert.rejects(journal.verifyAttendanceJournalBackup(corrupt), { message: 'ATTENDANCE_JOURNAL_BACKUP_CHECKSUM_MISMATCH' });
      await writeFile(corrupt, bytes.slice(0, -20));
      await assert.rejects(journal.verifyAttendanceJournalBackup(corrupt), { message: 'ATTENDANCE_JOURNAL_BACKUP_INVALID' });
      if (process.platform === 'win32') {
        const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/icacls.exe');
        const acl = await promisify(execFile)(executable, [destination], { windowsHide: true });
        assert.ok(!acl.stdout.includes('(I)'), 'local backup has an explicit user-only Windows ACL');
      }
      assert.doesNotMatch(bytes, /session|token|secret|pin|device|postgresql|password/i);
    });

    await t.test('verification rejects a recomputed checksum on malformed or secret-bearing event structures', async () => {
      const original = JSON.parse(await readFile(join(dir, 'attendance-backup.json'), 'utf8'));
      const file = join(dir, 'invalid-shape-backup.json');
      const variants: { name: string; change: (backup: any) => void }[] = [
        { name: 'unknown sensitive payload field', change: b => { b.snapshot.events[0].payload.operatorToken = 'PRIVATE_TEST_SENTINEL'; } },
        { name: 'unknown envelope field', change: b => { b.snapshot.events[0].sessionId = randomUUID(); } },
        { name: 'incorrect deterministic id', change: b => { b.snapshot.events[0].id = 'not-the-punch-id'; } },
        { name: 'envelope and payload disagree', change: b => { b.snapshot.events[0].storeId = randomUUID(); } },
        { name: 'noncanonical bigint', change: b => { b.snapshot.events[0].sequence = '01'; } },
        { name: 'bigint overflow', change: b => { b.snapshot.events[0].journalSequence = '9223372036854775808'; } },
        { name: 'invalid timestamp', change: b => { b.snapshot.events[0].occurredAt = 'not-a-time'; } },
        { name: 'duplicate event', change: b => { b.snapshot.events.push(b.snapshot.events.at(-1)); b.snapshot.count++; } },
        { name: 'out-of-order cursors', change: b => { b.snapshot.events.reverse(); b.snapshot.lastJournalSequence = b.snapshot.events.at(-1).journalSequence; } },
      ];
      for (const variant of variants) {
        const changed = structuredClone(original);
        variant.change(changed);
        changed.sha256 = createHash('sha256').update(JSON.stringify(changed.snapshot)).digest('hex');
        await writeFile(file, JSON.stringify(changed));
        await assert.rejects(journal.verifyAttendanceJournalBackup(file), { message: 'ATTENDANCE_JOURNAL_BACKUP_INVALID' }, variant.name);
      }
    });

    await t.test('backup helpers reject relative paths, URLs and explicit remote shares before any filesystem access', async () => {
      for (const path of [relative(resolve(), join(dir, 'relative-backup.json')), '',
        'https://example.invalid/backup.json', '\\\\example.invalid\\share\\backup.json', '//example.invalid/share/backup.json']) {
        await assert.rejects(journal.backupAttendanceJournal(db.adminPool, path), { message: 'ATTENDANCE_JOURNAL_BACKUP_PATH_INVALID' });
        await assert.rejects(journal.verifyAttendanceJournalBackup(path), { message: 'ATTENDANCE_JOURNAL_BACKUP_PATH_INVALID' });
      }
    });

    await t.test('a later Core failure rolls back an already-written journal entry and original Core rejections have no journal effect', async () => {
      const fixture = privateAccess.native.kds;
      const proof = { secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' };
      const state = await attendance.current(proof);
      const before = await journal.readAttendanceJournal(db.adminPool);
      const punches = (await db.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count;
      await db.adminPool.query("ALTER TABLE core_attendance.events ADD CONSTRAINT fixture_fail_after_journal CHECK(action<>'PUNCH_REGISTERED') NOT VALID");
      try {
        await assert.rejects(attendance.punch(proof, { action: 'BREAK_END', sequence: state.sequence }, randomUUID()), { code: 'WORKFORCE_INVALID' });
        assert.deepEqual(await journal.readAttendanceJournal(db.adminPool), before);
        assert.equal((await db.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count, punches);
        const after = await attendance.current(proof);
        for (const field of ['status', 'sequence', 'last_punch_at']) assert.equal(after[field], state[field]);
      } finally { await db.adminPool.query('ALTER TABLE core_attendance.events DROP CONSTRAINT fixture_fail_after_journal'); }
      await assert.rejects(attendance.punch(proof, { action: 'CLOCK_IN', sequence: state.sequence }, randomUUID()), { code: 'ATTENDANCE_TRANSITION_INVALID' });
      await assert.rejects(attendance.punch(proof, { action: 'BREAK_END', sequence: state.sequence + 1 }, randomUUID()), { code: 'ATTENDANCE_CHANGED' });
      assert.deepEqual(await journal.readAttendanceJournal(db.adminPool), before);
    });

    await t.test('a complete backup is not silently truncated at the reader page limit', async () => {
      const fixture = privateAccess.native.pdv;
      const proof = { secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' };
      let state = await attendance.current(proof);
      for (let i = 0; i < 1001; i++) {
        state = await attendance.punch(proof, { action: state.status === 'WORKING' ? 'BREAK_START' : 'BREAK_END', sequence: state.sequence }, randomUUID());
      }
      const expected = (await db.adminPool.query('SELECT count(*)::int AS count FROM edge_attendance_journal.events')).rows[0].count;
      assert.ok(expected > 1000);
      assert.equal((await journal.readAttendanceJournal(db.adminPool)).length, 1000);
      const destination = join(dir, 'complete-attendance-backup.json');
      const receipt = await journal.backupAttendanceJournal(db.adminPool, destination);
      assert.equal(receipt.count, expected);
      const saved = JSON.parse(await readFile(destination, 'utf8'));
      const ids = (await db.adminPool.query('SELECT id FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows.map(row => row.id);
      assert.deepEqual(saved.snapshot.events.map((event: any) => event.id), ids);
      assert.deepEqual(await journal.verifyAttendanceJournalBackup(destination), receipt);
      assert.equal((await db.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count, expected);
    });

    await t.test('journal and verified local backup survive stopping and reopening the same isolated installation', async () => {
      const receipt = await journal.verifyAttendanceJournalBackup(join(dir, 'complete-attendance-backup.json'));
      const before = (await db.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows;
      await stopJournalFixture(database!, dir);
      assert.deepEqual(await journal.verifyAttendanceJournalBackup(join(dir, 'complete-attendance-backup.json')), receipt, 'verification works without PostgreSQL running');
      database = await openPilotDatabase({ dataDir: dir, port: 55436, databaseName: 'chefos_edge_test_journal' });
      await journal.installAttendanceJournal(database.adminPool);
      assert.deepEqual((await database.adminPool.query('SELECT * FROM edge_attendance_journal.events ORDER BY journal_sequence')).rows, before);
    });
  } finally {
    if (database) await stopJournalFixture(database, dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
