// The WhatsApp Web version lookup: live first, then the last good one from MongoDB, never
// Baileys' stale built-in one when anything better exists. Throwaway database.
// Run: node --env-file=../atlas-credentials.env --env-file=.env test/version-test.js
process.env.MONGODB_DB = 'wa_test_version';
const assert = require('assert');
const db = require('../db');
const wa = require('../sessions');
const { latestVersion, resetVersion } = wa._test;

const LIVE = [2, 3000, 2222222222];
const BUILT_IN = [2, 3000, 1111111111];
const fake = (live) => ({
  fetchLatestWaWebVersion: async () => (live ? { version: live, isLatest: true } : { version: BUILT_IN, isLatest: false, error: { message: 'blocked' } }),
  fetchLatestBaileysVersion: async () => ({ version: BUILT_IN, isLatest: true }),
});

(async () => {
  await db.init();
  let failed = false;
  try {
    resetVersion();
    assert.deepStrictEqual(await latestVersion(fake(null)), BUILT_IN, 'nothing saved yet: built-in as a last resort');
    console.log('  1. no live version and nothing saved: built-in one, with a warning');

    resetVersion();
    assert.deepStrictEqual(await latestVersion(fake(LIVE)), LIVE);
    console.log('  2. live version is used and saved');

    resetVersion(); // as after a restart
    assert.deepStrictEqual(await latestVersion(fake(null)), LIVE, 'must not take the built-in one');
    console.log('  3. after a restart with web.whatsapp.com unreachable: last good one from MongoDB');

    process.env.WA_VERSION = '2.3000.9';
    assert.deepStrictEqual(await latestVersion(fake(LIVE)), [2, 3000, 9]);
    delete process.env.WA_VERSION;
    console.log('  4. WA_VERSION forces a version');
    console.log('ALL 4 STEPS PASSED');
  } catch (e) {
    failed = true;
    console.error('FAILED:', e);
  } finally {
    const { MongoClient } = require('mongodb');
    const c = await MongoClient.connect(process.env.MONGODB_URI);
    await c.db('wa_test_version').dropDatabase();
    await c.close();
    await db.close();
    process.exit(failed ? 1 : 0);
  }
})();
