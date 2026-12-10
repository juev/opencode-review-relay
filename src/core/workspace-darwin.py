"""Read-only no-follow access metadata probe for Apple Silicon APFS."""

import errno
import os
import stat
import sys
from contextlib import contextmanager


# Apple XNU: sys/fcntl.h, sys/unistd.h, sys/xattr.h, sys/mount.h.
O_SYMLINK = 0x00200000
PC_EXTENDED_SECURITY = 13
FILESEC_ACL = 5
XATTR_SHOWCOMPRESSION = 0x0020
MNT_LOCAL = 0x00001000
MNT_UNSUPPORTED = 0x00000001 | 0x00000020 | 0x00200000 | 0x01000000 | 0x40000000
#                 RDONLY      UNION        IGNORE_OWNERSHIP  NOUSERXATTR SNAPSHOT
UNSUPPORTED = {errno.ENOTSUP, errno.EOPNOTSUPP}
ORDINARY = {stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK}
PROVENANCE_XATTR = b"com.apple.provenance\0"


class Darwin:
    def __init__(self):
        # XNU sys/{cdefs,stat,mount}.h: macOS arm64 uses unsuffixed INODE64
        # symbols. Libc sys/statx_np.c calls __fstat64_extended on this ABI.
        import ctypes as c

        class Stat(c.Structure):
            _fields_ = [
                ("dev", c.c_int32), ("mode", c.c_uint16), ("nlink", c.c_uint16),
                ("ino", c.c_uint64), ("uid", c.c_uint32), ("gid", c.c_uint32),
                ("rdev", c.c_int32), ("times", c.c_int64 * 8),
                ("size", c.c_int64), ("blocks", c.c_int64), ("blksize", c.c_int32),
                ("flags", c.c_uint32), ("gen", c.c_uint32), ("spare", c.c_int32),
                ("qspare", c.c_int64 * 2),
            ]

        class StatFS(c.Structure):
            _fields_ = [
                ("bsize", c.c_uint32), ("iosize", c.c_int32), ("counts", c.c_uint64 * 5),
                ("fsid", c.c_int32 * 2), ("owner", c.c_uint32), ("type", c.c_uint32),
                ("flags", c.c_uint32), ("subtype", c.c_uint32), ("fstype", c.c_char * 16),
                ("mount_names", c.c_char * 2048), ("tail", c.c_uint32 * 8),
            ]

        if (c.sizeof(c.c_void_p), c.sizeof(Stat), Stat.flags.offset,
                c.sizeof(StatFS), StatFS.flags.offset, StatFS.fstype.offset) != (8, 144, 116, 2168, 64, 72):
            raise OSError("unsupported ABI layout")

        self.c, self.Stat, self.StatFS = c, Stat, StatFS
        self.lib = c.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        self.fstatfs = self.bind("fstatfs", c.c_int, c.c_int, c.POINTER(StatFS))
        self.fstatx = self.bind("fstatx_np", c.c_int, c.c_int, c.POINTER(Stat), c.c_void_p)
        self.sec_init = self.bind("filesec_init", c.c_void_p)
        self.sec_free = self.bind("filesec_free", None, c.c_void_p)
        self.sec_query = self.bind("filesec_query_property", c.c_int, c.c_void_p, c.c_int, c.POINTER(c.c_int))
        self.listxattr = self.bind("flistxattr", c.c_ssize_t, c.c_int, c.c_void_p, c.c_size_t, c.c_int)

    def bind(self, name, result, *args):
        fn = getattr(self.lib, name)
        fn.restype, fn.argtypes = result, args
        return fn

    def mount(self, fd):
        info = self.StatFS()
        if self.fstatfs(fd, self.c.byref(info)) != 0 or not info.bsize or not info.fstype:
            raise OSError("cannot verify mount")
        if info.fstype != b"apfs" or not info.flags & MNT_LOCAL or info.flags & MNT_UNSUPPORTED:
            return None
        return tuple(info.fsid)

    def access(self, fd, info, scratch=False):
        if info.st_flags or info.st_mode & 0o7000:
            return "special"
        if self.mount(fd) is None:
            return "special"
        extsec = os.fpathconf(fd, PC_EXTENDED_SECURITY)
        if extsec != 1:
            return "special" if extsec == 0 else "unknown"
        c = self.c
        sec = self.sec_init()
        if not sec:
            return "unknown"
        try:
            native, has_acl = self.Stat(), c.c_int(-1)
            # Libc statx1 can return 0 but set ENOMEM on failed ACL buffer growth.
            c.set_errno(0)
            if self.fstatx(fd, c.byref(native), sec) != 0 or c.get_errno() == errno.ENOMEM:
                return "unknown"
            if (native.dev, native.ino, native.mode, native.uid, native.gid, native.flags) != (
                    info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid, info.st_flags):
                return "unknown"
            # Libc gen/filesec.c: successful query writes validity, not an errno.
            if self.sec_query(sec, FILESEC_ACL, c.byref(has_acl)) != 0 or has_acl.value < 0:
                return "unknown"
            if has_acl.value:
                return "special"
        finally:
            self.sec_free(sec)
        # XNU listxattr.2: NULL/0 asks only for the byte count of visible names.
        size = self.listxattr(fd, None, 0, XATTR_SHOWCOMPRESSION)
        if size < 0:
            return "special" if c.get_errno() in UNSUPPORTED else "unknown"
        if size == 0:
            return "plain"
        # macOS can tag a newly created scratch directory. The source probe
        # stays strict because Git can replace existing inodes during apply.
        if scratch and stat.S_ISDIR(info.st_mode) and size == len(PROVENANCE_XATTR):
            names = c.create_string_buffer(size)
            if self.listxattr(fd, names, size, XATTR_SHOWCOMPRESSION) != size:
                return "unknown"
            if names.raw == PROVENANCE_XATTR:
                return "plain"
        return "special"


def components(path):
    if path == "/":
        return []
    parts = path[1:].split("/")
    if not path.startswith("/") or "\0" in path or any(p in ("", ".", "..") for p in parts):
        raise ValueError("expected a canonical absolute path")
    return parts


@contextmanager
def directory(parts):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for part in parts:
            child = os.open(part, flags, dir_fd=fd)
            previous, fd = fd, child
            os.close(previous)
        yield fd
    finally:
        os.close(fd)


def identity(info):
    return info.st_dev, info.st_ino


@contextmanager
def open_leaf(parent, leaf, kind):
    flags = O_SYMLINK if kind == stat.S_IFLNK else os.O_NOFOLLOW
    if kind == stat.S_IFDIR:
        flags |= os.O_DIRECTORY
    fd = os.open(leaf, flags | os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def probe(abi, path, scratch=False):
    try:
        parts = components(path)
        with directory(parts[:-1]) as parent:
            if not parts:
                return abi.access(parent, os.fstat(parent), scratch)
            leaf = parts[-1]
            before = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
            kind = stat.S_IFMT(before.st_mode)
            if kind not in ORDINARY:
                return "special"
            with open_leaf(parent, leaf, kind) as fd:
                info = os.fstat(fd)
                if identity(before) != identity(info) or stat.S_IFMT(info.st_mode) != kind:
                    return "unknown"
                result = abi.access(fd, info, scratch)
                if result == "plain":
                    after = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                    if identity(after) != identity(info) or after.st_ctime_ns != info.st_ctime_ns:
                        return "unknown"
                return result
    except (OSError, ValueError, OverflowError):
        return "unknown"


def load_abi():
    if sys.platform != "darwin" or os.uname().machine != "arm64":
        return None
    try:
        return Darwin()
    except (ImportError, AttributeError, OSError, ValueError):
        return None


def main(args):
    abi = load_abi()
    scratch = args[:1] == ["--scratch"]
    for path in args[1:] if scratch else args:
        print(probe(abi, path, scratch) if abi is not None else "unknown")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
