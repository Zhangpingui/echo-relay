import Darwin
import Foundation

// Keep this descriptor open until process exit, including after sudden death
// of the Node owner. Another helper must fail before it touches Accessibility.
func acquireAxLease(_ home: String) -> Int32? {
    let dir = (home as NSString).appendingPathComponent(".echorelay-wecom")
    guard mkdir(dir, 0o700) == 0 || errno == EEXIST else { return nil }
    let root = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard root >= 0 else { return nil }
    defer { close(root) }
    var info = stat()
    guard fstat(root, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { return nil }
    let fd = openat(root, "native.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return nil }
    guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o077 == 0,
          info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
          flock(fd, LOCK_EX | LOCK_NB) == 0 else {
        close(fd)
        return nil
    }
    return fd
}
