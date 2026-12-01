// Checks the MongoDB login store (authstore.js) against real Baileys data types, in a
// throwaway database that is dropped afterwards.
// Run: node --env-file=../atlas-credentials.env --env-file=.env test/authstore-test.js
process.env.MONGODB_DB = 'wa_test_authstore';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const authstore = require('../authstore');

const step = (n, name) => console.log(`  ${n}. ${name}`);

(async () => {
  const B = await import('baileys');
  await db.init();
  let failed = false;
  try {
    const sameBytes = (a, b) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), 'bytes differ');

    step(1, 'a new business starts with fresh, unlinked credentials');
    let a = await authstore.useMongoAuthState('shop', B);
    assert.ok(a.state.creds.noiseKey.private);
    assert.strictEqual(authstore.isLinked('shop'), false);

    step(2, 'keys with binary data round-trip, including app-state-sync keys');
    const pre = { private: Buffer.from('pre-private-key-bytes'), public: Buffer.from('pre-public') };
    const sync = { keyData: Buffer.from('sync-key-data'), timestamp: 1700000000 };
    await a.state.keys.set({ 'pre-key': { 12: pre }, 'app-state-sync-key': { 'AAAA/bb:cc': sync }, session: { '123.0': Buffer.from('sess') } });
    let got = await a.state.keys.get('pre-key', ['12', '13']);
    sameBytes(got['12'].private, pre.private);
    assert.ok(!('13' in got));
    got = await a.state.keys.get('app-state-sync-key', ['AAAA/bb:cc']);
    sameBytes(got['AAAA/bb:cc'].keyData, sync.keyData);
    assert.ok(got['AAAA/bb:cc'] instanceof B.proto.Message.AppStateSyncKeyData);

    step(3, 'saving creds marks the business linked and survives a restart');
    a.state.creds.registered = true;
    a.state.creds.me = { id: '923001234567:5@s.whatsapp.net' };
    await a.saveCreds();
    assert.strictEqual(authstore.isLinked('shop'), true);
    const b = await authstore.useMongoAuthState('shop', B); // as after a restart
    sameBytes(b.state.creds.noiseKey.private, a.state.creds.noiseKey.private);
    assert.strictEqual(b.state.creds.me.id, '923001234567:5@s.whatsapp.net');
    assert.deepStrictEqual(await db.authLinked(), ['shop']);

    step(4, 'setting a key to null deletes it');
    await b.state.keys.set({ 'pre-key': { 12: null } });
    got = await b.state.keys.get('pre-key', ['12']);
    assert.ok(!('12' in got));

    step(5, 'many writes in a row land in order (last value wins)');
    for (let i = 0; i < 30; i++) b.state.keys.set({ session: { x: Buffer.from(`v${i}`) } });
    got = await b.state.keys.get('session', ['x']);
    assert.strictEqual(Buffer.from(got.x).toString(), 'v29');

    step(6, 'clearing a login drops writes still queued from the old connection');
    b.state.keys.set({ session: { late: Buffer.from('late') } });
    b.saveCreds();
    await authstore.removeLogin('shop');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepStrictEqual(await db.authRead('shop', ['creds', 'session-late']), {});
    assert.strictEqual(authstore.isLinked('shop'), false);
    const c = await authstore.useMongoAuthState('shop', B);
    assert.ok(!c.state.creds.registered, 'a fresh login after clearing');

    step(7, 'a login folder from the older version is copied in and works the same');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-auth-import-'));
    const disk = await B.useMultiFileAuthState(dir);
    disk.state.creds.registered = true;
    disk.state.creds.me = { id: '923009999999:2@s.whatsapp.net' };
    await disk.saveCreds();
    await disk.state.keys.set({ 'pre-key': { 7: pre }, 'app-state-sync-key': { 'K/1:2': sync } });
    const m = await authstore.useMongoAuthState('old', B, { importFrom: dir });
    assert.strictEqual(m.state.creds.me.id, '923009999999:2@s.whatsapp.net');
    sameBytes(m.state.creds.noiseKey.private, disk.state.creds.noiseKey.private);
    sameBytes((await m.state.keys.get('pre-key', ['7']))['7'].private, pre.private);
    sameBytes((await m.state.keys.get('app-state-sync-key', ['K/1:2']))['K/1:2'].keyData, sync.keyData);
    assert.strictEqual(authstore.isLinked('old'), true);
    // Once in MongoDB, the folder isn't read again.
    fs.writeFileSync(path.join(dir, 'creds.json'), '{"broken":');
    await authstore.useMongoAuthState('old', B, { importFrom: dir });
    fs.rmSync(dir, { recursive: true, force: true });

    step(8, 'deleting a business removes its saved login');
    await db.deleteBusiness('old');
    assert.deepStrictEqual(await db.authRead('old', ['creds']), {});

    console.log('ALL 8 STEPS PASSED');
  } catch (e) {
    failed = true;
    console.error('FAILED:', e);
  } finally {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    await client.db('wa_test_authstore').dropDatabase();
    await client.close();
    await db.close();
    process.exit(failed ? 1 : 0);
  }
})();
