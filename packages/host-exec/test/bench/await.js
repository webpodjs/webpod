// Steady state: N rounds of an async function that awaits once inside, awaited by the loop (2 awaits a round).
const N = Number(process.argv[2] ?? 200000);
async function inner(i) { await null; return i; }
(async () => {
  for (let i = 0; i < 2000; i++) await inner(i);
  const t0 = performance.now();
  let s = 0;
  for (let i = 0; i < N; i++) s += await inner(i);
  const ms = performance.now() - t0;
  const then0 = performance.now();
  let p = Promise.resolve(0);
  for (let i = 0; i < N; i++) p = p.then((v) => v + 1);
  await p;
  const thenMs = performance.now() - then0;
  console.log(JSON.stringify({ awaitsPerMs: Math.round((2 * N) / ms * 10) / 10, thensPerMs: Math.round(N / thenMs * 10) / 10 }));
})();
