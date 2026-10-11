import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,writeFile,readFile,unlink,rm,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import pg from 'pg';

const exec = promisify(execFile);
test('real PostgreSQL 17 applies the pinned Core migrations locally', {timeout:120000}, async () => {
  const root=resolve('.data');
  await mkdir(root,{recursive:true});
  const dir=await mkdtemp(join(root,'migration-test-'));
  const data=join(dir,'db');
  const passwordFile=join(dir,'init-password');
  const password=randomBytes(32).toString('hex');
  const platform=process.platform==='win32'?'windows-x64':process.platform==='linux'?'linux-'+process.arch:null;
  assert.ok(platform,'Native PostgreSQL test platform is not supported');
  const binary=await import('@embedded-postgres/'+platform);
  let started=false;
  let databaseProcess: ReturnType<typeof spawn>|undefined;
  let pool:pg.Pool|undefined;
  try {
    await writeFile(passwordFile,password+'\n',{mode:0o600});
    await exec(binary.initdb,['-D',data,'-U','edge_test_admin','--auth=scram-sha-256','--encoding=UTF8','--locale=C','--pwfile='+passwordFile]);
    await unlink(passwordFile);
    console.info('Native PostgreSQL cluster initialized');
    await new Promise<void>((ready,reject)=>{
      databaseProcess=spawn(binary.postgres,['-D',data,'-h','127.0.0.1','-p','55433','-c','fsync=on'],{stdio:['ignore','ignore','pipe'],windowsHide:true});
      const timer=setTimeout(()=>reject(new Error('NATIVE_POSTGRES_START_TIMEOUT')),15000);
      databaseProcess.stderr?.on('data',(chunk:Buffer)=>{
        if(chunk.toString().includes('database system is ready to accept connections')){clearTimeout(timer);ready();}
      });
      databaseProcess.once('error',(error)=>{clearTimeout(timer);reject(error);});
      databaseProcess.once('exit',(code)=>{clearTimeout(timer);if(code)reject(new Error('NATIVE_POSTGRES_EXIT_'+code));});
    });
    started=true;
    console.info('Native PostgreSQL ready on isolated loopback port');
    pool=new pg.Pool({host:'127.0.0.1',port:55433,user:'edge_test_admin',password,database:'postgres',max:1,connectionTimeoutMillis:5000});
    const version=await pool.query('SHOW server_version');
    assert.match(version.rows[0].server_version,/^17\./);
    await pool.query('CREATE DATABASE chefos_edge_test_migrations');
    await pool.end();
    pool=new pg.Pool({host:'127.0.0.1',port:55433,user:'edge_test_admin',password,database:'chefos_edge_test_migrations',max:1,connectionTimeoutMillis:5000});
    const core=resolve('.runtime/core');
    await pool.query(await readFile(join(core,'database/bootstrap-roles.sql'),'utf8'));
    const migrationPassword=randomBytes(32).toString('hex');
    const provisioned=await pool.query("SELECT format('CREATE ROLE edge_test_migrator LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',$1::text) AS statement",[migrationPassword]);
    await pool.query(provisioned.rows[0].statement);
    await pool.query("SELECT set_config('chefos.migration_role','edge_test_migrator',false)");
    await pool.query(await readFile(join(core,'database/provision-migration-role.sql'),'utf8'));
    await pool.end();
    pool=new pg.Pool({host:'127.0.0.1',port:55433,user:'edge_test_migrator',password:migrationPassword,database:'chefos_edge_test_migrations',max:1,connectionTimeoutMillis:5000});
    const {migrate}=await import(pathToFileURL(join(core,'src/db/migrate.ts')).href);
    await migrate(pool);
    const expected=(await readdir(join(core,'database/migrations'))).filter(n=>n.endsWith('.sql')).length;
    const applied=await pool.query('SELECT count(*)::int AS count FROM core_migrations.applied');
    assert.equal(applied.rows[0].count,expected);
    const ready=await pool.query("SELECT to_regnamespace('core_attendance') IS NOT NULL AS attendance, to_regnamespace('core_orders') IS NOT NULL AS orders");
    assert.ok(ready.rows[0].attendance&&ready.rows[0].orders);
    console.info('Verified real PostgreSQL',version.rows[0].server_version,'and',expected,'Core migrations');
  } finally {
    if(pool)await pool.end();
    if(started)await exec(binary.pg_ctl,['-D',data,'-m','fast','-w','stop'],{timeout:15000});
    databaseProcess?.stderr?.destroy();
    await rm(dir,{recursive:true,force:true});
  }
});
