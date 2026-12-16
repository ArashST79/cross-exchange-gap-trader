import {fleet} from './runtime/tokyo-comparison/records.mjs';
import {runRemote} from './automation/remote.mjs';
import {createKamatera} from './automation/kamatera.mjs';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
const hash=id=>createHash('sha256').update(String(id)).digest('hex');
const cloud=createKamatera({clientId:process.env.KAMATERA_API_CLIENT_ID,secret:process.env.KAMATERA_API_SECRET});
