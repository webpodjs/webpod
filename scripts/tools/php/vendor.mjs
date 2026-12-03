// What php-wasm's vendored release (scripts/tools/php/build.sh: lib/node_modules) needs changed here, each change on
// text that must be there exactly once (a new release that moved it fails the build):
//   node vendor.mjs <lib/node_modules>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
const patch = (file, from, to) => {
  const f = join(root, file), s = readFileSync(f, "utf8");
  if (s.split(from).length !== 2) { console.error("php: " + file + " is not as expected: " + from.split("\n")[0]); process.exit(1); }
  writeFileSync(f, s.replace(from, to));
};
const glue = "@php-wasm/node-8-4/asyncify/php_8_4.js";

// The asyncify variant wherever JSPI is too (only it is here: every node and browser runs it, JSPI needs a flag on the
// guest's node 22).
patch("@php-wasm/node/index.js", 'const phpWasmAsyncMode = await jspi() ? "jspi" : "asyncify";', 'const phpWasmAsyncMode = "asyncify";');
patch("@php-wasm/node-8-4/index.js", "async function getPHPLoaderModule() {\n  if (await jspi()) {", "async function getPHPLoaderModule() {\n  if (false) {");
// @php-wasm/cli-util (and its XML and JSONC parsers) for one constant, xdebug's IDE key.
patch("@php-wasm/node/index.js", 'import { DEFAULT_IDE_KEY } from "@php-wasm/cli-util";', 'const DEFAULT_IDE_KEY = "PHPWASMCLI";');
// popen()'s output in php-wasm's own file system, not the real /tmp (where every PHP process wrote the same file).
patch(glue, "const outputPath = '/tmp/popen_output';", "const outputPath = '/internal/popen_output';");
// pclose() finds no process for a popen()'s stream (popen runs the command to its end first), so exec(), system() and
// passthru() always said 1: the exit codes of the commands popen ran, in their order, for the pcloses that look for them.
patch(glue, "\t\t\t\tFS.writeFile(outputPath, outBytes);\n\t\t\t\tHEAPU8[exitCodePtr] = exitCode;\n",
  "\t\t\t\tFS.writeFile(outputPath, outBytes);\n\t\t\t\tHEAPU8[exitCodePtr] = exitCode;\n\t\t\t\t(PHPWASM.popenExits ??= []).push(exitCode ?? 128);\n");
patch(glue, "\t\t\t\treturn PHPWASM.processTable[pid].pid;\n\t\t\t}\n\t\t}\n\t\treturn -1;\n\t}\n\n\tfunction _js_popen_set_pid_for_fd",
  "\t\t\t\treturn PHPWASM.processTable[pid].pid;\n\t\t\t}\n\t\t}\n" +
  "\t\tconst exitCode = PHPWASM.popenExits?.shift();\n" +
  "\t\tif (exitCode !== undefined) {\n" +
  "\t\t\tconst pid = 2000000000 + (PHPWASM.popenPids = (PHPWASM.popenPids ?? 0) + 1);\n" +
  "\t\t\tPHPWASM.processTable[pid] = { pid, exited: true, exitCode, fd };\n" +
  "\t\t\treturn pid;\n" +
  "\t\t}\n" +
  "\t\treturn -1;\n\t}\n\n\tfunction _js_popen_set_pid_for_fd");
// accept() with no connection waiting is EAGAIN, as on a non-blocking socket (it was EINVAL: php -S logged "Failed to
// accept a client" and "Failed to poll event" around every request).
patch(glue, "\t\t\t\tif (!listensock.server || !listensock.pending.length) {\n\t\t\t\t\tthrow new FS.ErrnoError(28);\n\t\t\t\t}",
  "\t\t\t\tif (!listensock.server) {\n\t\t\t\t\tthrow new FS.ErrnoError(28);\n\t\t\t\t}\n\t\t\t\tif (!listensock.pending.length) {\n\t\t\t\t\tthrow new FS.ErrnoError(6);\n\t\t\t\t}");
// connect() as the asyncify build has it wherever JSPI is too: its asynchronous one is for the JSPI build only (the
// asyncify build cannot suspend in it: a connection in a browser's host process trapped, "unreachable").
patch(glue, "\t\t */ if (!('Suspending' in WebAssembly)) {", "\t\t */ if (true) {");
// A connection to php -S that closes before php-wasm's proxy has its WebSocket to PHP open (a port check, a browser's
// preconnect) closed that WebSocket while connecting, whose "closed before the connection was established" error
// nothing listened for: the server process died. Now the error ends the connection only.
patch("@php-wasm/node/index.js", '    wsTarget.binaryType = "arraybuffer";\n', '    wsTarget.binaryType = "arraybuffer";\n    wsTarget.on("error", () => tcpSource.destroy());\n');
// ... and php -S's accept() of such a connection, whose socket node has already destroyed (no remoteAddress), took
// its peer's address as undefined (lookup_name: "Cannot read properties of undefined"): the server died. The address
// is 0.0.0.0 then; PHP reads the connection's end.
patch(glue, "\t\t\t\t\t\taddr = ws._socket.remoteAddress;\n\t\t\t\t\t\tport = ws._socket.remotePort;\n",
  "\t\t\t\t\t\taddr = ws._socket.remoteAddress ?? '0.0.0.0';\n\t\t\t\t\t\tport = ws._socket.remotePort ?? 0;\n");
// A command that cannot start (no such program: Symfony's Terminal runs stty to measure the terminal) is proc_open's
// false and PHP's warning, as natively: not also the spawn's error and stack on stderr.
patch(glue, "\t\t\t\t// needs to know about the pid and clean up the resources.\n\t\t\t\tconsole.error(e);\n\t\t\t\tcloseChildPipes();",
  "\t\t\t\t// needs to know about the pid and clean up the resources.\n\t\t\t\tif (!e?.code) console.error(e);\n\t\t\t\tcloseChildPipes();");
// proc_open's array form tells the spawn handler that it is one (php-wasm.mjs runs it without a shell): an array of the
// program alone came as a command line does, (command, no arguments), and ran through the shell.
patch(glue, "\t\t\t\tconst options = {};\n\t\t\t\tif (cwdstr !== null) {", "\t\t\t\tconst options = { argvForm: argsPtr !== 0 };\n\t\t\t\tif (cwdstr !== null) {");
