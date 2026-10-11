import test from 'node:test';
import assert from 'node:assert/strict';

test('pilot refuses a database that is not on loopback', async () => {
  const module = await import('../src/runtime/config.js').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  });
  assert.ok(module, 'Local-only database guard has not been implemented');
  assert.throws(() => module.validateLocalDatabaseUrl('postgresql://db.example.com/chefos_edge_pilot'), /LOCAL_DATABASE_REQUIRED/);
});

test('pilot refuses non-PostgreSQL URLs and unrelated local databases', async () => {
  const {validateLocalDatabaseUrl}=await import('../src/runtime/config.js');
  assert.throws(() => validateLocalDatabaseUrl('https://127.0.0.1/chefos_edge_pilot'), /LOCAL_DATABASE_REQUIRED/);
  assert.throws(() => validateLocalDatabaseUrl('postgresql://127.0.0.1/company_production'), /LOCAL_DATABASE_REQUIRED/);
});

test('pilot refuses query parameters that could override the verified database host',async()=>{
  const {validateLocalDatabaseUrl}=await import('../src/runtime/config.js');
  assert.throws(()=>validateLocalDatabaseUrl('postgresql://127.0.0.1/chefos_edge_pilot?host=untrusted.example'),/LOCAL_DATABASE_REQUIRED/);
  assert.equal(validateLocalDatabaseUrl('postgresql://127.0.0.1:55432/chefos_edge_pilot').hostname,'127.0.0.1');
});
