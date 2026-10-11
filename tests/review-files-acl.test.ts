import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { secureAccountDirectory } from '../src/cloud/private-files.js';
import { securePilotFile } from '../src/runtime/pilot-database.js';
import { fixture, removeFixture, addPublicRead, aclFacts } from './support/review-files/helpers.js';

test('Windows effective DACL removes explicit public ACEs from an existing private file', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const dir = await fixture(), path = join(dir, 'secret.json');
  try {
    await writeFile(path, 'synthetic private bytes\n');
    await addPublicRead(path);
    assert.equal((await aclFacts(path)).serviceOnly, false, 'extra read ACE is real');
    await securePilotFile(path);
    const facts = await aclFacts(path);
    assert.equal(facts.serviceOnly, true, 'effective DACL permits only service SID');
    assert.equal(facts.protected, true, 'private DACL inheritance is blocked');
  } finally { await removeFixture(dir); }
});

test('Windows effective directory DACL removes explicit public ACEs and children inherit only service SID', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const dir = await fixture();
  try {
    await addPublicRead(dir);
    assert.equal((await aclFacts(dir)).serviceOnly, false, 'extra directory read ACE is real');
    await secureAccountDirectory(dir);
    const facts = await aclFacts(dir);
    assert.equal(facts.serviceOnly, true, 'directory DACL permits only service SID');
    assert.equal(facts.protected, true);
    assert.equal(facts.inheritable, true, 'OI and CI give traversal to newly created files and directories');
    const child = join(dir, 'child'); await mkdir(child);
    const file = join(child, 'new-secret.txt'); await writeFile(file, 'synthetic private child\n');
    for (const target of [child, file]) {
      const created = await aclFacts(target);
      assert.equal(created.serviceOnly, true, 'new child has only service SID');
      assert.equal(created.inheritedOnly, true, 'new child inherited restricted directory ACE');
    }
  } finally { await removeFixture(dir); }
});
