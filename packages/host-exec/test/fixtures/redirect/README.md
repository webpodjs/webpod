# Package redirect fixtures

Projects with a package host mode loads as another package of the same version (src/substitutes.js REDIRECT,
src/boot.js redirectPackages): sass-embedded as sass. Each runs with run.mjs --npm --build, its dist/ compared with a
native run's (sha1), where sass-embedded runs its native compiler.

```sh
cd packages/host-exec
F=test/fixtures/redirect
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/sass-embedded --build # its async and sync API from CommonJS
node test/run.mjs --npm $F/vite-sass-embedded --build # vite 8 picks sass-embedded (its own resolver)
```
