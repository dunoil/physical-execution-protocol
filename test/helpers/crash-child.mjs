// Opens a transaction, writes, then dies before COMMIT (crash during persistence).
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('BEGIN IMMEDIATE');
db.prepare("UPDATE channels SET highest_units='999' WHERE channel_id='CCHAN'").run();
process.kill(process.pid, 'SIGKILL');
