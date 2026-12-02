import leftPad from "left-pad";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
console.log(leftPad("esm", 6, "-"), require.resolve("react").includes(".zip/node_modules/react/"), typeof (await import("react")).createElement);
