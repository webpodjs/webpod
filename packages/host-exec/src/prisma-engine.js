// prisma's schema engine for host processes: the program PRISMA_SCHEMA_ENGINE_BINARY names for prisma's CLI
// (compat.js) when no schema-engine binary is installed, a node script (#!/usr/bin/env node, so a host node child) in
// the workspace's cache, one per engines version. prisma makes sure the binary is there before generate, validate,
// format, migrate, db, version and init, and would download it from binaries.prisma.sh otherwise (no CORS headers: it
// fails), though generate, validate and format never run it. The script answers --version as the binary does; the
// commands that run the engine (db, migrate, introspection) get an error.
function prismaSchemaEngine(engines) {
  const args = process.argv.slice(2);
  if (args[0] === "--version" || args[0] === "-V") { process.stdout.write("schema-engine-cli " + engines.hash + "\n"); return; }
  process.stderr.write("webpod: prisma's schema engine " + engines.version + " has no build for host processes: prisma's db, migrate and introspection commands need the native binary\n");
  process.exitCode = 1;
}

/** The engine's script for @prisma/engines-version's { version, hash } (its version and prisma.enginesVersion). */
export const prismaEngineScript = (engines) => "#!/usr/bin/env node\n\"use strict\";\n(" + prismaSchemaEngine.toString() + ")(" + JSON.stringify(engines) + ");\n";
