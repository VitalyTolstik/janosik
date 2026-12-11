/**
 * Filesystem access for attachment and export tools. Access is opt-in. When
 * a root is configured, paths are opened atomically beneath a pinned root
 * using Linux openat2. A path check followed by open is not a sandbox: an
 * attacker can swap a symlink between those operations.
 */

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdtemp,
  open,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { FilesystemWriteError } from "./errors.js";

export interface FsOptions {
  allowFs: boolean;
  fsRoot: string | null;
}

export function assertFsEnabled(options: FsOptions): void {
  if (options.allowFs) return;
  throw new Error(
    "Filesystem access is disabled. Uploading/downloading attachments and " +
      "saving tool output read and write files on the machine running " +
      "this server, so they are opt-in: set JANOSIK_MCP_ALLOW_FS=1 (and " +
      "optionally JANOSIK_MCP_FS_ROOT=/path to confine them to a directory).",
  );
}

function isWithin(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

/*
 * Node has no openat2 binding. This small helper uses libc's syscall from
 * Python's standard library. fd 3 is an already-open root directory; the
 * kernel resolves the entire relative path beneath that same directory in
 * one operation. This also prevents symlink swaps in intermediate paths.
 * Only Linux x64/arm64 is enabled below (openat2 syscall number 437). An
 * unavailable helper or kernel fails closed; there is no realpath fallback.
 */
const OPENAT2_HELPER = String.raw`
import ctypes, errno, os, stat, sys

class OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]

def open_beneath(target, flags):
    how = OpenHow(flags | os.O_CLOEXEC, 0, 0x08 | 0x02)
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.syscall(437, 3, os.fsencode(target), ctypes.byref(how), ctypes.sizeof(how))
    if fd < 0:
        code = ctypes.get_errno()
        if code in (errno.EXDEV, errno.ELOOP):
            raise ValueError("Path is outside the allowed root or contains an unsafe symlink.")
        if code in (errno.ENOSYS, errno.EINVAL):
            raise ValueError("Secure filesystem access requires Linux openat2 support.")
        raise OSError(code, os.strerror(code))
    return fd

def read_file(target, maximum):
    fd = open_beneath(target, os.O_RDONLY | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("Target is not a regular file.")
        if info.st_size > maximum:
            raise ValueError("File is over the %d-byte limit." % maximum)
        remaining = maximum + 1
        chunks = []
        while remaining:
            chunk = os.read(fd, min(remaining, 65536))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        if remaining == 0:
            raise ValueError("File is over the %d-byte limit." % maximum)
        sys.stdout.buffer.write(b"".join(chunks))
    finally:
        os.close(fd)

def write_file(target, preflight):
    parent, name = os.path.split(target)
    parent_fd = open_beneath(parent or ".", os.O_PATH | os.O_DIRECTORY)
    try:
        # Stage on the destination filesystem without exposing a swappable
        # temporary name. Closing the fd discards the inode on failure.
        try:
            fd = os.open(".", os.O_WRONLY | os.O_TMPFILE, 0o600, dir_fd=parent_fd)
        except OSError as error:
            if error.errno in (errno.EOPNOTSUPP, errno.EISDIR, errno.EINVAL):
                raise ValueError("Confined file writes require a filesystem with O_TMPFILE support.") from error
            raise
        try:
            if preflight:
                try:
                    os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
                except FileNotFoundError:
                    return
                raise FileExistsError(name)
            while True:
                chunk = sys.stdin.buffer.read(65536)
                if not chunk:
                    break
                offset = 0
                while offset < len(chunk):
                    offset += os.write(fd, chunk[offset:])
            os.fsync(fd)
            os.link("/proc/self/fd/%d" % fd, name, dst_dir_fd=parent_fd, follow_symlinks=True)
        finally:
            os.close(fd)
    finally:
        os.close(parent_fd)

try:
    operation, target, maximum = sys.argv[1], sys.argv[2], int(sys.argv[3])
    if operation == "read":
        read_file(target, maximum)
    else:
        write_file(target, operation == "check-write")
except FileExistsError:
    print("Target already exists. Choose a new file name; existing files are never overwritten.", file=sys.stderr)
    sys.exit(1)
except Exception as error:
    print(str(error), file=sys.stderr)
    sys.exit(1)
`;

async function rootedOperation(
  target: string,
  rootPath: string,
  operation: "read" | "write" | "check-write",
  maxBytes: number,
  data?: Uint8Array | string,
): Promise<{ path: string; data: Buffer }> {
  if (target.includes("\0")) throw new Error("Path contains a null byte.");
  if (
    process.platform !== "linux" ||
    !["x64", "arm64"].includes(process.arch)
  ) {
    throw new Error(
      "Confined filesystem access requires Linux x64 or arm64 with openat2 and python3. " +
        "Filesystem operations are disabled because this platform cannot enforce FS_ROOT safely.",
    );
  }
  const root = await realpath(rootPath);
  const absolute = path.resolve(root, target);
  if (!isWithin(root, absolute)) {
    throw new Error(`Path is outside the allowed root (${root}).`);
  }
  const relative = path.relative(root, absolute) || ".";
  const rootHandle = await open(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    // Pin the configured directory, not a symlink substituted after realpath.
    if ((await realpath(`/proc/self/fd/${rootHandle.fd}`)) !== root) {
      throw new Error(
        "The configured filesystem root changed while opening it.",
      );
    }
    const result = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(
        "python3",
        ["-I", "-c", OPENAT2_HELPER, operation, relative, String(maxBytes)],
        { stdio: ["pipe", "pipe", "pipe", rootHandle.fd] },
      );
      const chunks: Buffer[] = [];
      const errors: Buffer[] = [];
      child.stdout!.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stderr!.on("data", (chunk: Buffer) => errors.push(chunk));
      // The helper may reject the path before consuming all input.
      child.stdin!.on("error", () => undefined);
      child.on("error", (error) => {
        reject(
          new Error("Secure filesystem access requires python3.", {
            cause: error,
          }),
        );
      });
      child.on("close", (code) => {
        if (code === 0) resolve(Buffer.concat(chunks));
        else
          reject(
            new Error(
              Buffer.concat(errors).toString("utf8").trim() ||
                "Secure filesystem operation failed.",
            ),
          );
      });
      child.stdin!.end(data);
    });
    return { path: absolute, data: result };
  } finally {
    await rootHandle.close();
  }
}

/** Read only a regular file of bounded size. */
export async function readSandboxedFile(
  target: string,
  options: FsOptions,
  maxBytes: number,
): Promise<{ path: string; data: Buffer }> {
  assertFsEnabled(options);
  if (options.fsRoot)
    return rootedOperation(target, options.fsRoot, "read", maxBytes);
  const resolved = await realpath(path.resolve(target));
  const handle = await open(
    resolved,
    constants.O_RDONLY |
      (process.platform === "linux" ? constants.O_NONBLOCK : 0),
  );
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${resolved} is not a regular file.`);
    if (info.size > maxBytes)
      throw new Error(`${resolved} is over the ${maxBytes}-byte limit.`);
    // Bound the read even if a file grows after fstat.
    const chunks: Buffer[] = [];
    let length = 0;
    while (length <= maxBytes) {
      const data = Buffer.alloc(Math.min(65536, maxBytes + 1 - length));
      const { bytesRead } = await handle.read(data, 0, data.length, null);
      if (bytesRead === 0) break;
      chunks.push(data.subarray(0, bytesRead));
      length += bytesRead;
    }
    if (length > maxBytes)
      throw new Error(`${resolved} is over the ${maxBytes}-byte limit.`);
    return { path: resolved, data: Buffer.concat(chunks, length) };
  } finally {
    await handle.close();
  }
}

const TARGET_EXISTS =
  "Target already exists. Choose a new file name; existing files are never overwritten.";

/** Reject a known invalid destination before receiving file contents. */
export async function preflightSandboxedWrite(
  target: string,
  options: FsOptions,
): Promise<void> {
  try {
    assertFsEnabled(options);
    if (options.fsRoot) {
      await rootedOperation(target, options.fsRoot, "check-write", 0);
      return;
    }
    const resolved = path.resolve(target);
    const parent = await realpath(path.dirname(resolved));
    await access(parent, constants.W_OK);
    try {
      await lstat(path.join(parent, path.basename(resolved)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new Error(TARGET_EXISTS);
  } catch (error) {
    throw new FilesystemWriteError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
}

/** Write a new file without overwriting an existing path. */
export async function writeSandboxedFile(
  target: string,
  options: FsOptions,
  data: Uint8Array | string,
): Promise<string> {
  try {
    assertFsEnabled(options);
    if (options.fsRoot) {
      return (await rootedOperation(target, options.fsRoot, "write", 0, data))
        .path;
    }
    const resolved = path.resolve(target);
    const parent = await realpath(path.dirname(resolved));
    const staging = await mkdtemp(path.join(parent, ".janosik-mcp-"));
    const temporary = path.join(staging, "output");
    try {
      await writeFile(temporary, data, {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      await link(temporary, path.join(parent, path.basename(resolved)));
    } finally {
      await rm(temporary, { force: true });
      await rmdir(staging);
    }
    return resolved;
  } catch (error) {
    const message =
      (error as NodeJS.ErrnoException).code === "EEXIST"
        ? TARGET_EXISTS
        : error instanceof Error
          ? error.message
          : String(error);
    throw new FilesystemWriteError(message, { cause: error });
  }
}
