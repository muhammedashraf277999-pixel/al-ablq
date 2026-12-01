#!/usr/bin/env node
import { join } from 'node:path';
import { Agent, enroll, restoreBackup } from './agent.js';

const dir = process.env.FOLIO_NODE_DIR ?? join(process.env.ProgramData ?? process.env.HOME ?? '.', 'FolioNode');
const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'enroll' && a.length >= 3) {
  const cfg = await enroll(dir, a[0], a[1], a.slice(2).join(' '));
  console.log(`Enrolled as "${cfg.name}". Ask the account owner to approve this computer.\nFingerprint (first 12): ${cfg.fingerprint.slice(0, 12)}`);
} else if (cmd === 'run') {
  const agent = new Agent(dir); const port = Number(process.env.FOLIO_LAN_PORT ?? 8443);
  console.log('LAN server on port', await agent.listen(port)); await agent.run();
} else if (cmd === 'backups') {
  const agent = new Agent(dir); for (const b of agent.listBackups()) console.log(new Date(b.at).toISOString(), (b.bytes / 1048576).toFixed(1) + ' MB', b.file); console.log(`keeps ${agent.backupDays} days`); agent.close();
} else if (cmd === 'restore' && a.length === 1) {
  console.log('Restored from', restoreBackup(dir, a[0]), '(the previous file was kept as replica.db.before-restore). Stop the service first, then start it again.');
} else { console.log('usage:\n  folio-node enroll <cloud-url> <code> <computer name>\n  folio-node run\n  folio-node backups\n  folio-node restore <backup file>'); process.exit(cmd ? 1 : 0); }
