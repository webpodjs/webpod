// Exercises the webpod 9P2000.L server with an independent client implementation
// (github.com/hugelgupf/p9). Run via ./run.sh.
package main

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"sort"
	"strings"

	"github.com/hugelgupf/p9/linux"
	"github.com/hugelgupf/p9/p9"
)

var failures int

func check(name string, ok bool, detail ...any) {
	if ok {
		fmt.Printf("ok   %s\n", name)
		return
	}
	failures++
	fmt.Printf("FAIL %s %v\n", name, detail)
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func readdir(f p9.File) []string {
	var names []string
	var off uint64
	for {
		ents := must(f.Readdir(off, 512))
		if len(ents) == 0 {
			break
		}
		for _, e := range ents {
			names = append(names, e.Name)
			off = e.Offset
		}
	}
	return names
}

func main() {
	conn := must(net.Dial("unix", os.Args[1]))
	c := must(p9.NewClient(conn, p9.WithMessageSize(256*1024)))
	root := must(c.Attach("/"))

	// Create, write, read back, with a write larger than one message.
	_, dir := must2(root.Walk(nil))
	f, _, _, err := dir.Create("big.bin", p9.WriteOnly, 0o640, 1000, 1000)
	check("create", err == nil, err)
	data := bytes.Repeat([]byte("0123456789abcdef"), 64*1024) // 1 MiB
	off := 0
	for off < len(data) {
		n, err := f.WriteAt(data[off:min(off+200*1024, len(data))], int64(off))
		if err != nil {
			panic(err)
		}
		off += n
	}
	check("fsync", f.FSync() == nil)
	f.Close()
	_, rf := must2(root.Walk([]string{"big.bin"}))
	must2(rf.Open(p9.ReadOnly))
	got := make([]byte, 0, len(data))
	buf := make([]byte, 100*1024)
	for {
		n, err := rf.ReadAt(buf, int64(len(got)))
		got = append(got, buf[:n]...)
		if n == 0 || err != nil {
			break
		}
	}
	check("read back 1 MiB", bytes.Equal(got, data), len(got))
	_, mask, attr, err := rf.GetAttr(p9.AttrMaskAll)
	// Attach sent no uid and plain 9P2000.L Tlcreate carries NoGID from this client:
	// both are inherited from the parent directory (root:root).
	check("getattr", err == nil && attr.Size == uint64(len(data)) && attr.Mode.Permissions() == 0o640 &&
		attr.UID == 0 && attr.GID == 0 && attr.NLink == 1 && mask.Size, attr)
	rf.Close()

	// Directories, symlinks, hard links, device nodes.
	must(root.Mkdir("src", 0o755, 0, 0))
	_, src := must2(root.Walk([]string{"src"}))
	for i := 0; i < 300; i++ {
		_, h := must2(src.Walk(nil))
		_, _, _, err := h.Create(fmt.Sprintf("f%03d.txt", i), p9.ReadWrite, 0o644, 0, 0)
		if err != nil {
			panic(err)
		}
		h.Close()
	}
	_, sd := must2(root.Walk([]string{"src"}))
	must2(sd.Open(p9.ReadOnly))
	names := readdir(sd)
	sort.Strings(names)
	check("readdir 300 entries + dots", len(names) == 302 && names[0] == "." && names[1] == ".." && names[2] == "f000.txt", len(names))
	sd.Close()

	must(root.Symlink("src/f001.txt", "link", 0, 0))
	_, l := must2(root.Walk([]string{"link"}))
	check("readlink", must(l.Readlink()) == "src/f001.txt")
	_, target := must2(src.Walk([]string{"f001.txt"}))
	check("hard link", root.Link(target, "hard") == nil)
	_, _, a := must3(target.GetAttr(p9.AttrMaskAll))
	check("nlink 2", a.NLink == 2, a.NLink)
	_, err = root.Mknod("fifo", p9.ModeNamedPipe|0o600, 0, 0, 0, 0)
	check("mknod fifo", err == nil, err)

	// Rename: across directories, over an existing file, errors.
	check("renameat", root.RenameAt("hard", src, "renamed") == nil)
	check("rename over existing", src.RenameAt("f002.txt", src, "f003.txt") == nil)
	// A walk failing after the first element is a partial Rwalk, not an error.
	qids, _, err := root.Walk([]string{"src", "f002.txt"})
	check("old name gone (partial walk)", err != nil || len(qids) == 1, len(qids), err)
	_, _, err = src.Walk([]string{"f002.txt"})
	check("old name gone", errors.Is(err, linux.ENOENT), err)
	must(root.Mkdir("empty", 0o755, 0, 0))
	err = root.RenameAt("src", root, "empty")
	check("dir over empty dir", err == nil, err)
	_, src2 := must2(root.Walk([]string{"empty"}))
	err = root.RenameAt("empty", src2, "loop")
	check("rename into own subtree -> EINVAL", errors.Is(err, linux.EINVAL), err)

	// setattr: chmod, chown, truncate.
	_, t := must2(root.Walk([]string{"big.bin"}))
	err = t.SetAttr(p9.SetAttrMask{Permissions: true, UID: true, GID: true, Size: true},
		p9.SetAttr{Permissions: 0o755, UID: 1, GID: 2, Size: 10})
	check("setattr", err == nil, err)
	_, _, a = must3(t.GetAttr(p9.AttrMaskAll))
	check("setattr applied", a.Mode.Permissions() == 0o755 && a.UID == 1 && a.GID == 2 && a.Size == 10, a)

	// Unlink: file, non-empty dir, rmdir.
	err = root.UnlinkAt("empty", 0x200)
	check("rmdir non-empty -> ENOTEMPTY", errors.Is(err, linux.ENOTEMPTY), err)
	check("unlink file", root.UnlinkAt("big.bin", 0) == nil)
	must(root.Mkdir("gone", 0o755, 0, 0))
	check("rmdir", root.UnlinkAt("gone", 0x200) == nil)

	// xattrs (set through the store; this client only reads them).
	_, x := must2(root.Walk([]string{"empty", "f000.txt"}))
	_, err = x.GetXattr("user.none")
	check("getxattr missing -> ENODATA", errors.Is(err, linux.ENODATA), err)
	lst, err := x.ListXattrs()
	check("listxattr empty", err == nil && len(lst) == 0, lst, err)

	st, err := root.StatFS()
	check("statfs", err == nil && st.Type == 0x01021997 && st.BlockSize == 4096, st)
	// Not testing Lock: this client version sends Tlock without a fid.

	root.Close()
	c.Close()
	if failures > 0 {
		fmt.Printf("%d failures\n", failures)
		os.Exit(1)
	}
	fmt.Println(strings.Repeat("-", 20), "all passed")
}

func must2[A, B any](a A, b B, err error) (A, B) {
	if err != nil {
		panic(err)
	}
	return a, b
}

func must3[A, B, C any](a A, b B, c C, err error) (A, B, C) {
	if err != nil {
		panic(err)
	}
	return a, b, c
}
