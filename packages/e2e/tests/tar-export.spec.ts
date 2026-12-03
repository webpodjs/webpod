import { test, expect } from './fixtures';

// exportTar piped into an OPFS file's createWritable reads back as the tar the stream gives: its chunks are
// buffers of their own, which WebKit's FileSystemWritableFileStream.write(view) needs (it writes a view's whole
// buffer). The fixture's file system gives views of one larger buffer.
test('exportTar piped into createWritable', async ({ page, browserName }) => {
  await page.goto('/tar-export/index.html');
  const r = await page.evaluate(() => (window as unknown as { __tarExport: Promise<{ error?: string; refLength: number; gotLength: number; firstDiff: number }> }).__tarExport);
  console.log(browserName, JSON.stringify(r));
  expect(r.error).toBeUndefined();
  expect(r.gotLength).toBe(r.refLength);
  expect(r.firstDiff).toBe(-1);
});
