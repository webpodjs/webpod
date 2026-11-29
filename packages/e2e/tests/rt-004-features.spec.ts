// RT-004: feature probe report, consistent with the SDK's detectFeatures().
import { mkdir, writeFile } from 'node:fs/promises';
import { expect, runProbe, test, type Probe } from './fixtures';

// Hard requirements for the QEMU-Wasm / SAB-ring architecture in iso mode.
// Everything else is recorded in the capability matrix without assertions.
const REQUIRED = [
  'crossOriginIsolated',
  'sharedArrayBuffer',
  'atomicsWaitAsync',
  'wasmThreads',
  'wasmSharedMemory',
  'workerAtomicsWait',
  'opfs',
  'opfsSyncAccessHandle',
  'webLocks',
  'indexedDB',
  'responseBodyStream',
] as const;

// SDK Features key -> probe key.
const SDK_KEYS: Record<string, string> = {
  secureContext: 'isSecureContext',
  crossOriginIsolated: 'crossOriginIsolated',
  sharedArrayBuffer: 'sharedArrayBuffer',
  atomicsWaitAsync: 'atomicsWaitAsync',
  wasmThreads: 'wasmThreads',
  memory64: 'wasmMemory64',
  jspi: 'jspi',
  serviceWorker: 'serviceWorker',
  opfs: 'opfs',
  opfsSyncAccessHandle: 'opfsSyncAccessHandle',
  webLocks: 'webLocks',
  compressionStreams: 'compressionStream',
};

function sdkMismatches(result: Probe): string[] {
  expect(result.sdk, 'SDK not served: run npm run build first').not.toBeNull();
  return Object.entries(SDK_KEYS)
    .filter(([sdkKey, probeKey]) => result.sdk![sdkKey] !== result[probeKey])
    .map(([sdkKey, probeKey]) => `${sdkKey}: sdk=${result.sdk![sdkKey]} probe=${result[probeKey]}`);
}

test('RT-004 iso: required features present and SDK report matches', async ({ page, browserName }, testInfo) => {
  const result = await runProbe(page, '/probe.html');
  await testInfo.attach('probe.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  const label = browserName + (process.env.WEBPOD_PROBE_SUFFIX ?? '');
  await mkdir('test-results/probe', { recursive: true });
  await writeFile(`test-results/probe/${label}.json`, JSON.stringify({ browser: label, ...result }, null, 2));

  expect(REQUIRED.filter((k) => result[k] !== true), 'missing required features').toEqual([]);
  expect(sdkMismatches(result), 'SDK detectFeatures() disagrees with the probe').toEqual([]);
});

test('RT-004 noiso: SDK reports degraded capabilities', async ({ page }) => {
  const result = await runProbe(page, '/noiso/probe.html');
  expect(result.crossOriginIsolated).toBe(false);
  expect(result.wasmSharedMemory).toBe(false);
  expect(sdkMismatches(result)).toEqual([]);
});

test('RT-004 ephemeral profile (private browsing): SDK report matches', async ({ ephemeralPage, browserName }) => {
  test.fail(
    browserName === 'webkit',
    'WebKit ephemeral stores reject OPFS writes, but detectFeatures() only checks that createSyncAccessHandle exists',
  );
  const result = await runProbe(ephemeralPage, '/probe.html');
  expect(sdkMismatches(result)).toEqual([]);
});

test('probe report endpoint round-trip', async ({ page, request }) => {
  const id = `pw-${test.info().project.name}-${Date.now()}`;
  await runProbe(page, `/probe.html?report=${id}`);
  const res = await request.get(`/__report/${id}`);
  expect(res.status()).toBe(200);
  expect((await res.json()).crossOriginIsolated).toBe(true);
});
