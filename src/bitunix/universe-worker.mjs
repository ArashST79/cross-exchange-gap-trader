import { parentPort, workerData } from 'node:worker_threads';
import { validateUniverse } from './market.mjs';

const { requested, options } = workerData;
parentPort.postMessage(await validateUniverse(requested, options));
