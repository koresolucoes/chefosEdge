import type pg from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import { link, open, readFile, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { securePilotFile } from './pilot-database.js';
import { z } from 'zod';

export type AttendanceAction = 'CLOCK_IN' | 'BREAK_START' | 'BREAK_END' | 'CLOCK_OUT';
export interface AttendanceJournalEvent {
  id: string;
  version: 1;
  type: 'attendance.punch.created';
  punchId: string;
  storeId: string;
  employeeId: string;
  action: AttendanceAction;
  /** UTC with the original PostgreSQL microseconds. */
  occurredAt: string;
  /** Core per-employee sequence; bigint values are never JS numbers. */
  sequence: string;
  /** Local journal cursor, distinct from the Core sequence and stable event id. */
  journalSequence: string;
  recordedAt: string;
  source: 'LIVE' | 'BACKFILL';
  payload: {
    punchId: string; storeId: string; employeeId: string; action: AttendanceAction;
    occurredAt: string; sequence: string; timezone: string;
  };
}

export interface AttendanceJournalBackupReceipt {
  format: 'chefos.edge.attendance-journal';
  version: 1;
  count: number;
  lastJournalSequence: string;
  sha256: string;
}

const backupFormat = 'chefos.edge.attendance-journal' as const;
const checksum = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isCursor = (value: string) => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
const cursorSchema = z.string().refine(isCursor);
const sequenceSchema = cursorSchema.refine(value => value !== '0');
const actionSchema = z.enum(['CLOCK_IN', 'BREAK_START', 'BREAK_END', 'CLOCK_OUT']);
const timestampSchema = z.iso.datetime({ precision: 6 });
const payloadSchema = z.object({
  punchId: z.uuid(), storeId: z.uuid(), employeeId: z.uuid(), action: actionSchema,
  occurredAt: timestampSchema, sequence: sequenceSchema, timezone: z.string(),
}).strict();
const eventSchema = z.object({
  id: z.string(), version: z.literal(1), type: z.literal('attendance.punch.created'),
  punchId: z.uuid(), storeId: z.uuid(), employeeId: z.uuid(), action: actionSchema,
  occurredAt: timestampSchema, sequence: sequenceSchema, journalSequence: sequenceSchema,
  recordedAt: timestampSchema, source: z.enum(['LIVE', 'BACKFILL']), payload: payloadSchema,
}).strict().refine(event => event.id === 'attendance.punch.v1:' + event.punchId
  && (['punchId', 'storeId', 'employeeId', 'action', 'occurredAt', 'sequence'] as const).every(key => event[key] === event.payload[key]));
const backupSchema = z.object({
  format: z.literal(backupFormat), version: z.literal(1), sha256: z.string().regex(/^[0-9a-f]{64}$/),
  snapshot: z.object({ createdAt: timestampSchema, count: z.number().int().nonnegative(),
    lastJournalSequence: cursorSchema, events: z.array(eventSchema) }).strict(),
}).strict();

function assertLocalPath(path: string): void {
  if (typeof path !== 'string' || !isAbsolute(path) || /^[\\/]{2}/.test(path)) {
    throw new Error('ATTENDANCE_JOURNAL_BACKUP_PATH_INVALID');
  }
}

/** Journal-only snapshot, not a full Core database backup or a legally signed time record. */
export async function backupAttendanceJournal(adminPool: pg.Pool, destination: string): Promise<AttendanceJournalBackupReceipt> {
  assertLocalPath(destination);
  const snapshot = await transaction(adminPool, async client => {
    const events = (await client.query<AttendanceJournalEvent>(eventProjection + ' ORDER BY journal_sequence')).rows;
    const time = (await client.query(`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`)).rows[0].at;
    return { createdAt: time, count: events.length, lastJournalSequence: events.at(-1)?.journalSequence ?? '0', events };
  }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const file = { format: backupFormat, version: 1, sha256: checksum(snapshot), snapshot };
  const temporary = destination + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await securePilotFile(temporary);
      await handle.writeFile(JSON.stringify(file) + '\n');
      await handle.sync();
    } finally { await handle.close(); }
    await verifyAttendanceJournalBackup(temporary);
    // Same-directory hard link atomically publishes without replacing an existing backup.
    await link(temporary, destination);
    return await verifyAttendanceJournalBackup(destination);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
}

/** Verify persisted bytes locally; no database connection, writes or network calls. */
export async function verifyAttendanceJournalBackup(path: string): Promise<AttendanceJournalBackupReceipt> {
  assertLocalPath(path);
  const text = await readFile(path, 'utf8');
  let file: any;
  try { file = JSON.parse(text); }
  catch { throw new Error('ATTENDANCE_JOURNAL_BACKUP_INVALID'); }
  if (file?.format !== backupFormat || file.version !== 1 || typeof file.sha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(file.sha256) || !Array.isArray(file.snapshot?.events)) {
    throw new Error('ATTENDANCE_JOURNAL_BACKUP_INVALID');
  }
  if (checksum(file.snapshot) !== file.sha256) throw new Error('ATTENDANCE_JOURNAL_BACKUP_CHECKSUM_MISMATCH');
  const parsed = backupSchema.safeParse(file);
  if (!parsed.success) throw new Error('ATTENDANCE_JOURNAL_BACKUP_INVALID');
  const snapshot = parsed.data.snapshot;
  if (snapshot.count !== snapshot.events.length
    || snapshot.lastJournalSequence !== (snapshot.events.at(-1)?.journalSequence ?? '0')) {
    throw new Error('ATTENDANCE_JOURNAL_BACKUP_INVALID');
  }
  let previous = 0n;
  const ids = new Set<string>();
  for (const event of snapshot.events) {
    const sequence = BigInt(event.journalSequence);
    if (sequence <= previous || ids.has(event.id)) throw new Error('ATTENDANCE_JOURNAL_BACKUP_INVALID');
    previous = sequence;
    ids.add(event.id);
  }
  return { format: backupFormat, version: 1, count: snapshot.count, lastJournalSequence: snapshot.lastJournalSequence, sha256: parsed.data.sha256 };
}

const eventProjection = `SELECT id,version,event_type AS type,punch_id AS "punchId",store_id AS "storeId",
  employee_id AS "employeeId",action,sequence::text AS sequence,journal_sequence::text AS "journalSequence",source,payload,
  to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
  to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
  FROM edge_attendance_journal.events`;

/** Local administrative read only. No runtime grants or browser route are added. */
export async function readAttendanceJournal(adminPool: pg.Pool, after = '0', limit = 1000): Promise<AttendanceJournalEvent[]> {
  if (typeof after !== 'string' || !isCursor(after)) {
    throw new Error('ATTENDANCE_JOURNAL_CURSOR_INVALID');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('ATTENDANCE_JOURNAL_LIMIT_INVALID');
  return (await adminPool.query<AttendanceJournalEvent>(eventProjection + ' WHERE journal_sequence>$1::bigint ORDER BY journal_sequence LIMIT $2', [after, limit])).rows;
}

async function transaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>, begin = 'BEGIN'): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { discard = true; });
    throw error;
  } finally { client.release(discard); }
}

/** Explicit optional history import. Existing live events remain byte-for-byte unchanged. */
export async function backfillAttendanceJournal(adminPool: pg.Pool): Promise<number> {
  return transaction(adminPool, async client => {
    await client.query("SET LOCAL lock_timeout='10s'");
    await client.query('SELECT pg_advisory_xact_lock(30103003)');
    const result = await client.query(`INSERT INTO edge_attendance_journal.events
      (id,version,event_type,punch_id,store_id,employee_id,action,occurred_at,sequence,source,payload)
      SELECT 'attendance.punch.v1:' || p.id::text,1,'attendance.punch.created',
        p.id,p.store_id,p.employee_id,p.action,p.occurred_at,p.sequence,'BACKFILL',
        jsonb_build_object('punchId',p.id,'storeId',p.store_id,'employeeId',p.employee_id,
          'action',p.action,'occurredAt',to_char(p.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'sequence',p.sequence::text,'timezone',p.timezone)
      FROM core_attendance.punches p
      WHERE NOT EXISTS(SELECT 1 FROM edge_attendance_journal.events e WHERE e.id='attendance.punch.v1:' || p.id::text)
      ORDER BY p.occurred_at,p.id ON CONFLICT(id) DO NOTHING`);
    return result.rowCount ?? 0;
  });
}

/** Install after the pinned Core migrations; this adds no attendance rules. */
export async function installAttendanceJournal(adminPool: pg.Pool): Promise<void> {
  await transaction(adminPool, async client => {
    await client.query(`
      SET LOCAL lock_timeout='10s';
      LOCK TABLE core_attendance.punches IN SHARE ROW EXCLUSIVE MODE;
      DO $role$ BEGIN
        IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='chefos_edge_attendance_writer') THEN
          CREATE ROLE chefos_edge_attendance_writer NOLOGIN NOINHERIT NOSUPERUSER
            NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        END IF;
        IF EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname='chefos_edge_attendance_writer'
          AND (r.rolcanlogin OR r.rolinherit OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
            OR r.rolreplication OR r.rolbypassrls OR EXISTS(
              SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))) THEN
          RAISE EXCEPTION 'ATTENDANCE_JOURNAL_WRITER_UNSAFE';
        END IF;
        IF EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname='edge_attendance_journal'
            AND n.nspowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user))
          OR EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='edge_attendance_journal'
            AND c.relowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user))
          OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='edge_attendance_journal' AND p.proname='capture_punch' AND p.pronargs=0
            AND p.proowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='chefos_edge_attendance_writer')) THEN
          RAISE EXCEPTION 'ATTENDANCE_JOURNAL_SCHEMA_UNSAFE';
        END IF;
      END $role$;
      CREATE SCHEMA IF NOT EXISTS edge_attendance_journal;
      REVOKE ALL ON SCHEMA edge_attendance_journal FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime,chefos_edge_attendance_writer;
      CREATE TABLE IF NOT EXISTS edge_attendance_journal.events (
        journal_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
        id text PRIMARY KEY,
        version smallint NOT NULL CHECK(version=1),
        event_type text NOT NULL CHECK(event_type='attendance.punch.created'),
        punch_id uuid NOT NULL UNIQUE,
        store_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        action text NOT NULL CHECK(action IN ('CLOCK_IN','BREAK_START','BREAK_END','CLOCK_OUT')),
        occurred_at timestamptz NOT NULL,
        sequence bigint NOT NULL CHECK(sequence>0),
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        source text NOT NULL CHECK(source IN ('LIVE','BACKFILL')),
        payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
        CHECK(id='attendance.punch.v1:' || punch_id::text),
        UNIQUE(store_id,employee_id,sequence)
      );
      ALTER TABLE edge_attendance_journal.events ENABLE ROW LEVEL SECURITY;
      ALTER TABLE edge_attendance_journal.events FORCE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS writer_insert ON edge_attendance_journal.events;
      CREATE POLICY writer_insert ON edge_attendance_journal.events FOR INSERT
        TO chefos_edge_attendance_writer WITH CHECK(source='LIVE');
      REVOKE ALL ON ALL TABLES IN SCHEMA edge_attendance_journal FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime,chefos_edge_attendance_writer;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA edge_attendance_journal FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime,chefos_edge_attendance_writer;
      GRANT USAGE ON SCHEMA edge_attendance_journal TO chefos_edge_attendance_writer;
      GRANT INSERT ON edge_attendance_journal.events TO chefos_edge_attendance_writer;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA edge_attendance_journal TO chefos_edge_attendance_writer;
      CREATE OR REPLACE FUNCTION edge_attendance_journal.capture_punch() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $journal$
      BEGIN
        -- Hold until commit so a numeric cursor cannot skip a late-committing row.
        PERFORM pg_advisory_xact_lock(30103003);
        INSERT INTO edge_attendance_journal.events
          (id,version,event_type,punch_id,store_id,employee_id,action,occurred_at,sequence,source,payload)
        VALUES ('attendance.punch.v1:' || NEW.id::text,1,'attendance.punch.created',
          NEW.id,NEW.store_id,NEW.employee_id,NEW.action,NEW.occurred_at,NEW.sequence,'LIVE',
          jsonb_build_object('punchId',NEW.id,'storeId',NEW.store_id,'employeeId',NEW.employee_id,
            'action',NEW.action,'occurredAt',to_char(NEW.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'sequence',NEW.sequence::text,'timezone',NEW.timezone));
        RETURN NULL;
      END
      $journal$;
      ALTER FUNCTION edge_attendance_journal.capture_punch() OWNER TO chefos_edge_attendance_writer;
      REVOKE ALL ON FUNCTION edge_attendance_journal.capture_punch() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      CREATE OR REPLACE TRIGGER edge_attendance_journal_capture AFTER INSERT ON core_attendance.punches
        FOR EACH ROW EXECUTE FUNCTION edge_attendance_journal.capture_punch();
    `);
  });
}
