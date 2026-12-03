//: some of the site's storage calls never settle (what WebKit's storage of a site left inconsistent may do), set up
// before the FS Worker's module (test/stall-worker.js): ?hang=getDirectory (the OPFS root), dir:<name> (OPFS
// getDirectoryHandle(<name>)), lock (a Web Lock request that does not wait); and every OPFS call from the message
// { type: "t307-hang" } on.
const hang = new Set((new URL(self.location.href).searchParams.get("hang") ?? "").split(",").filter(Boolean));
const never = () => new Promise(() => {});
let all = false;
self.addEventListener("message", ({ data }) => {
  if (data?.type === "t307-hang") all = true;
});
const patch = (proto, key, when = () => false) => {
  const orig = proto[key];
  proto[key] = function (...args) {
    return all || when(args) ? never() : orig.apply(this, args);
  };
};
patch(StorageManager.prototype, "getDirectory", () => hang.has("getDirectory"));
patch(FileSystemDirectoryHandle.prototype, "getDirectoryHandle", ([name]) => hang.has(`dir:${name}`));
patch(FileSystemDirectoryHandle.prototype, "getFileHandle");
patch(FileSystemDirectoryHandle.prototype, "removeEntry");
patch(FileSystemFileHandle.prototype, "createSyncAccessHandle");
patch(FileSystemFileHandle.prototype, "getFile");
if (typeof FileSystemFileHandle.prototype.createWritable === "function") patch(FileSystemFileHandle.prototype, "createWritable");
if (hang.has("lock")) {
  const orig = LockManager.prototype.request;
  LockManager.prototype.request = function (name, ...rest) {
    return rest.length > 1 && rest[0]?.ifAvailable ? never() : orig.call(this, name, ...rest);
  };
}
