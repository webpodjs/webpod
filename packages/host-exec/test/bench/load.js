const t = performance.now(); const m = require('./big.cjs'); console.log(JSON.stringify({ loadMs: Math.round(performance.now() - t), fns: m.length }));
