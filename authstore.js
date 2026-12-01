// WhatsApp logins kept in MongoDB (collection wa_auth) instead of files on disk, so they
// survive restarts on hosts without a permanent disk (Render's free plan, for example).
// Same layout as Baileys' useMultiFileAuthState: one document per file it would have
// written ("creds", "pre-key-12", ...), so an existing login folder can be copied in as is.

const fs = require('fs');
const path = require('path');
const db = require('./db');

// Baileys' own file-name rule, so imported files and new keys use the same names.
const fixName = (name) => name.replace(/\//g, '__').replace(/:/g, '-');

// Per business: writes run one at a time, in order. Clearing a login bumps `gen`, so
// writes still queued from the old connection are dropped instead of bringing it back.
const slots = new Map();
function slot(id) {
  let s = slots.get(id);
  if (!s) slots.set(id, (s = { gen: 0, chain: Promise.resolve() }));
  return s;
}

const linked = new Map(); // business -> true when its saved login is a finished link

// Copy a login folder from disk (older versions) into MongoDB, once.
async function importFolder(id, dir) {
  if (!dir || !fs.existsSync(path.join(dir, 'creds.json'))) return false;
  const items = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ name: f.slice(0, -5), data: fs.readFileSync(path.join(dir, f), 'utf8') }));
  const creds = items.find((i) => i.name === 'creds');
  if (creds) {
    try { const c = JSON.parse(creds.data); creds.linked = !!(c.registered || c.me); } catch {}
  }
  await db.authWrite(id, items);
  console.log(`[${id}] copied the saved WhatsApp login from disk to MongoDB (${items.length} files)`);
  return true;
}

// Drop-in for B.useMultiFileAuthState(dir): returns { state, saveCreds }.
async function useMongoAuthState(id, B, { importFrom } = {}) {
  const s = slot(id);
  const gen = s.gen;
  const parse = (str) => JSON.parse(str, B.BufferJSON.reviver);
  const text = (v) => JSON.stringify(v, B.BufferJSON.replacer);

  let saved = await db.authRead(id, ['creds']);
  if (!saved.creds && (await importFolder(id, importFrom))) saved = await db.authRead(id, ['creds']);
  const creds = saved.creds ? parse(saved.creds) : B.initAuthCreds();
  linked.set(id, !!(creds.registered || creds.me));

  const queue = (write) => {
    s.chain = s.chain
      .then(() => (s.gen === gen ? write() : null))
      .catch((e) => console.error(`[${id}] could not save the WhatsApp login:`, e.message));
    return s.chain;
  };

  const keys = {
    get: async (type, ids) => {
      await s.chain; // read after any pending writes
      const names = ids.map((i) => fixName(`${type}-${i}`));
      const found = await db.authRead(id, names);
      const out = {};
      ids.forEach((i, k) => {
        const str = found[names[k]];
        if (str == null) return;
        let value = parse(str);
        if (type === 'app-state-sync-key' && value) value = B.proto.Message.AppStateSyncKeyData.fromObject(value);
        out[i] = value;
      });
      return out;
    },
    set: (data) => {
      const items = [];
      for (const type of Object.keys(data)) {
        for (const i of Object.keys(data[type])) {
          const value = data[type][i];
          items.push({ name: fixName(`${type}-${i}`), data: value ? text(value) : null });
        }
      }
      return queue(() => db.authWrite(id, items));
    },
  };

  const saveCreds = () => {
    const isLinked = !!(creds.registered || creds.me);
    linked.set(id, isLinked);
    return queue(() => db.authWrite(id, [{ name: 'creds', data: text(creds), linked: isLinked }]));
  };

  return { state: { creds, keys }, saveCreds };
}

// Delete the saved login. Waits for queued writes, and drops any that arrive later.
async function removeLogin(id) {
  const s = slot(id);
  s.gen += 1;
  await s.chain;
  linked.delete(id);
  await db.authDelete(id);
}

// Load which businesses have a finished link (for the start-up log line).
async function loadLinked() {
  for (const id of await db.authLinked()) linked.set(id, true);
}

const isLinked = (id) => linked.get(id) === true;

module.exports = { useMongoAuthState, removeLogin, loadLinked, isLinked, fixName };
