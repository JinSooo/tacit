import { dlopen } from "bun:ffi";

const GENERIC_READ = 0x80000000;
const FILE_SHARE_READ = 1;
const FILE_SHARE_WRITE = 2;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const INVALID_HANDLE_VALUE = -1n;
const LOCKFILE_FAIL_IMMEDIATELY = 1;
const SQLITE_SHARED_FIRST = 0x40000002;

/**
 * SQLite's Windows VFS uses OPEN_ALWAYS even for a read-only SHM handle.
 * Pin the existing WAL and index without FILE_SHARE_DELETE for the whole
 * read, so SQLite cannot create them if the browser closes its connection.
 */
export function withWindowsHistoryFiles<T>(source: string, walRead: () => T, idleRead: () => T): T {
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
    LockFileEx: { args: ["i64", "u32", "u32", "u32", "u32", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
    CloseHandle: { args: ["i64"], returns: "i32" },
  });
  const { CreateFileW, LockFileEx, GetLastError, CloseHandle } = kernel.symbols;
  const open = (path: string, sharing: number) => CreateFileW(Buffer.from(path + "\0", "utf16le"), GENERIC_READ, sharing,
    null, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, null);
  const failed = (error: number) => {
    const code = error === 32 || error === 33 ? "EBUSY" : error === 5 ? "EACCES" : "EIO";
    return Object.assign(new Error("Could not open an existing history database file"), { code });
  };
  try {
    const shareReadWrite = FILE_SHARE_READ | FILE_SHARE_WRITE;
    const shm = open(source + "-shm", shareReadWrite);
    if (shm !== INVALID_HANDLE_VALUE) {
      try {
        const wal = open(source + "-wal", shareReadWrite);
        if (wal === INVALID_HANDLE_VALUE) {
          const error = GetLastError();
          // A pinned index without a WAL cannot be opened through SQLite's
          // live path. A concurrent reopen can safely be read next time.
          throw failed(error === 2 || error === 3 ? 32 : error);
        }
        try {
          const database = open(source, shareReadWrite);
          if (database === INVALID_HANDLE_VALUE) throw failed(GetLastError());
          try {
            // A second shared lock keeps SQLite from acquiring an exclusive
            // lock to checkpoint on close, even if the browser has exited.
            // OVERLAPPED on 64-bit Windows has a 32-bit Offset at byte 16.
            const lock = Buffer.alloc(32);
            lock.writeUInt32LE(SQLITE_SHARED_FIRST, 16);
            if (!LockFileEx(database, LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, lock)) throw failed(GetLastError());
            return walRead();
          } finally {
            CloseHandle(database);
          }
        } finally {
          CloseHandle(wal);
        }
      } finally {
        CloseHandle(shm);
      }
    }
    const shmError = GetLastError();
    if (shmError !== 2 && shmError !== 3) throw failed(shmError); // FILE_NOT_FOUND / PATH_NOT_FOUND

    // With no WAL index, prevent main-file writes for the guarded idle read.
    // Windows can defer mtime updates until the writer closes its handle.
    const database = open(source, FILE_SHARE_READ);
    if (database === INVALID_HANDLE_VALUE) throw failed(GetLastError());
    try {
      return idleRead();
    } finally {
      CloseHandle(database);
    }
  } finally {
    kernel.close();
  }
}
