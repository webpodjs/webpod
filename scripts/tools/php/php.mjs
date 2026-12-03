// The php command (@webpodjs/tool-php): PHP's CLI, on php-wasm (php-wasm.mjs).
import { run } from "./php-wasm.mjs";

process.exit(await run(process.argv.slice(2)));
