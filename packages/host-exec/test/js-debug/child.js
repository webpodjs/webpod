function triple(n) {
  const r = n * 3;
  return r;
}
console.log('child', triple(Number(process.argv[2])));
