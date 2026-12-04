# hackage.py <plan.json> <01-index.tar>: hackage.txt's lines, the Hackage packages of a cabal build plan, each with its
# sdist's sha256 and the revision of its .cabal file the plan took (above 0: a .cabal of Hackage's, not the sdist's).
# The plan: in the pandoc tree as build.sh makes it (.webpod-deps/, cabal.project.webpod), with a cabal configuration
# of Hackage's (ghc-wasm-meta's cabal.th.config) and its index (wasm32-wasi-cabal update),
#   wasm32-wasi-cabal build --dry-run --project-file=cabal.project.webpod --index-state=<time> pandoc-cli
# writes dist-newstyle/cache/plan.json; 01-index.tar is that index (its packages/hackage.haskell.org/).
import hashlib, json, sys, tarfile

plan = json.load(open(sys.argv[1]))
want = {}
for u in plan["install-plan"]:
    if u.get("pkg-src", {}).get("type") == "repo-tar":
        want[(u["pkg-name"], u["pkg-version"])] = (u["pkg-src-sha256"], u.get("pkg-cabal-sha256"))
# each package's .cabal revisions in the index's order (revision 0 the sdist's)
revs = {}
with tarfile.open(sys.argv[2]) as t:
    for m in t:
        parts = m.name.split("/")
        if len(parts) == 3 and parts[2] == parts[0] + ".cabal" and (parts[0], parts[1]) in want:
            revs.setdefault((parts[0], parts[1]), []).append(hashlib.sha256(t.extractfile(m).read()).hexdigest())
out = []
for (n, v), (src, cab) in sorted(want.items(), key=lambda kv: (kv[0][0].lower(), kv[0][0], kv[0][1])):
    rs = revs.get((n, v), [])
    if cab not in rs:
        sys.exit(f"{n}-{v}: its .cabal {cab} is not in the index ({len(rs)} revisions)")
    r = rs.index(cab)
    out.append(f"{n} {v} {src}" + (f" {r} {cab}" if r else ""))
print("\n".join(out))
