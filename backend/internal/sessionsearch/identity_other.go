//go:build !linux

package sessionsearch

import "os"

func fileIdentity(info os.FileInfo) (inode uint64, ctime int64) {
	return 0, 0
}
