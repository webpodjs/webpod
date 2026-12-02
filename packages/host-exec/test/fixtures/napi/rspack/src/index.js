// Every module of ./many, a context module: rspack lists the directory (in a wasm thread, through its WASI).
const ctx = require.context('./many', false, /\.js$/);
const sum = ctx.keys().reduce((s, k) => s + ctx(k).default, 0);
const f = (a = 1, ...rest) => ({ ...rest, a, sum });
export default f;
