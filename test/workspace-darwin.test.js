import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const script = fileURLToPath(new URL("../src/core/workspace-darwin.py", import.meta.url))
function python(...args) {
  const result = spawnSync("python3", ["-I", "-S", ...args], { encoding: "utf8", timeout: 5_000 })
  assert.ifError(result.error)
  return result
}

function expectOutput(result, stdout) {
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
  assert.equal(result.stdout, stdout)
}

test("Darwin probe compiles and can be imported without loading ctypes or emitting a verdict", () => {
  expectOutput(python("-c", `
import pathlib, runpy, sys
compile(pathlib.Path(sys.argv[1]).read_bytes(), sys.argv[1], 'exec')
sys.modules['ctypes'] = None
runpy.run_path(sys.argv[1])
`, script), "")
})

test("Darwin probe emits one unknown per unverified argument", () => {
  expectOutput(python(script, "relative path", "/./", "/../"), "unknown\nunknown\nunknown\n")
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    expectOutput(python(script, "/"), "unknown\n")
  }
  expectOutput(python("-c", `
import os, runpy, sys
sys.platform = 'darwin'
os.uname = lambda: type('Uname', (), {'machine': 'arm64'})()
sys.modules['ctypes'] = None
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
`, script, "/", "/absolute path"), "unknown\nunknown\n")
})

test("Darwin accepts the provenance tag alone on files, directories and symlinks", () => {
  expectOutput(python("-c", `
import ctypes as c, errno, os, runpy, stat, sys, types
helper = runpy.run_path(sys.argv[1])
abi = helper['Darwin'].__new__(helper['Darwin'])
info = types.SimpleNamespace(st_dev=1, st_ino=2, st_mode=stat.S_IFDIR | 0o700,
                             st_uid=3, st_gid=4, st_flags=0)
class Stat(c.Structure):
    _fields_ = [(x, c.c_int) for x in ('dev', 'ino', 'mode', 'uid', 'gid', 'flags')]
def fstatx(fd, ptr, sec):
    ptr._obj.dev, ptr._obj.ino, ptr._obj.mode = 1, 2, info.st_mode
    ptr._obj.uid, ptr._obj.gid = 3, 4
    c.set_errno(leftover)
    return 0
def query(sec, prop, out):
    out._obj.value = acl
    return 0
abi.c, abi.Stat = c, Stat
abi.mount = lambda fd: (1,)
abi.sec_init, abi.sec_free = lambda: 1, lambda sec: None
abi.fstatx, abi.sec_query = fstatx, query
def listxattr(fd, buf, size, options):
    if buf is not None:
        buf.raw = names
    return len(names)
abi.listxattr = listxattr
os.fpathconf = lambda *args: 1
provenance = b'com.apple.provenance\\0'
for kind in (stat.S_IFDIR, stat.S_IFREG, stat.S_IFLNK):
    info.st_mode = kind | 0o700
    for names, leftover, acl, expected in (
        (b'', errno.EINVAL, 0, 'plain'),
        (provenance, 0, 0, 'plain'),
        (provenance + b'user.attribute\\0', 0, 0, 'special'),
        (b'user.different.xattr\\0', 0, 0, 'special'),
        (provenance, 0, 1, 'special'),
        (provenance, errno.ENOMEM, 0, 'unknown'),
    ):
        assert abi.access(7, info) == expected, (kind, names, leftover, acl, expected)
`, script), "")
})

test("Darwin probe does not follow a symbolic-link parent", () => {
  expectOutput(python("-c", `
import os, pathlib, runpy, sys, tempfile
helper = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    real = root / 'real'
    real.mkdir()
    file = real / 'entry'
    file.touch()
    link = root / 'link'
    link.symlink_to(real, target_is_directory=True)
    class ABI:
        def access(self, fd, info):
            assert os.fstat(fd) == info == file.stat()
            return 'plain'
    assert helper['probe'](ABI(), str(file)) == 'plain'
    assert helper['probe'](ABI(), str(link / 'entry')) == 'unknown'
`, script), "")
})

test("on macOS arm64, probes dangling symlinks and detects real APFS ACLs and xattrs", {
  skip: process.platform !== "darwin" || process.arch !== "arm64",
}, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "relay darwin "))
  try {
    const directory = join(root, "directory")
    const link = join(directory, "dangling link")
    const file = join(directory, "ordinary file")
    await mkdir(directory)
    await symlink("missing target", link)
    await writeFile(file, "fixture")
    expectOutput(python(script, root, directory, link, file), "plain\nplain\nplain\nplain\n")
    const before = await lstat(directory)
    execFileSync("/bin/chmod", ["+a", "everyone allow readattr", directory])
    try {
      const after = await lstat(directory)
      assert.deepEqual([after.mode, after.uid, after.gid], [before.mode, before.uid, before.gid])
      execFileSync("xattr", ["-w", "user.relay-test", "keep", file])
      expectOutput(python(script, directory, file), "special\nspecial\n")
    } finally {
      execFileSync("/bin/chmod", ["-N", directory])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
