// The composer command (@webpodjs/tool-php): Composer's phar (composer.phar, next to this file) run by PHP (php-wasm.mjs).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./php-wasm.mjs";

process.exit(await run([join(dirname(fileURLToPath(import.meta.url)), "composer.phar"), ...process.argv.slice(2)]));
