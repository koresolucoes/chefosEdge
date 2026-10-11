import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
test('Windows builder rejects unknown flags before preparing or overwriting any payload', async () => {
  const result = await promisify(execFile)(process.execPath, [resolve('scripts/package-windows.mjs'), '--unknown'], { timeout: 10_000 }).then(() => null, (error: any) => error);
  assert.ok(result); assert.match(result.stderr, /EDGE_WINDOWS_BUILD_ARGUMENTS_INVALID/);
});
