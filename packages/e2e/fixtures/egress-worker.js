import { runEgress } from './egress.js';

self.onmessage = async (e) => {
  self.postMessage(await runEgress(e.data));
};
