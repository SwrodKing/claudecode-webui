//go:build unix

package fsapi

import (
	"os"
	"syscall"
)

// preserveOwner 尽力把临时文件的属主改成原文件属主。
//
// 原子写在同目录新建临时文件再 Rename，新 inode 默认归当前进程用户所有；原文件
// 若属于别的用户（共享目录），不保留会把属主换掉。非 root 跨用户 chown 会失败，
// 那时保持当前用户（调用方仍能读写），不把写回判失败；ACL/xattr 不在保留范围内。
func preserveOwner(path string, st os.FileInfo) {
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return
	}
	if int(sys.Uid) == os.Geteuid() && int(sys.Gid) == os.Getegid() {
		return
	}
	_ = os.Chown(path, int(sys.Uid), int(sys.Gid))
}
