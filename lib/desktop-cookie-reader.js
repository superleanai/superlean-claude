// Private child-process protocol: stdout is consumed only by desktop-cloud-auth.
// Do not run this helper directly: its output contains the Desktop session.
import { DatabaseSync } from 'node:sqlite';
const database = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  const version = Number(database.prepare("SELECT value FROM meta WHERE key='version'").get()?.value);
  const rows = database.prepare(`SELECT host_key,name,value,encrypted_value FROM cookies
    WHERE host_key IN ('claude.ai','.claude.ai') AND name IN ('sessionKey','lastActiveOrg','cf_clearance','__cf_bm')`).all();
  process.stdout.write(JSON.stringify({ version, rows: rows.map(row => ({ host: row.host_key, name: row.name,
    value: row.value, encrypted: Buffer.from(row.encrypted_value).toString('base64') })) }));
} finally { database.close(); }
