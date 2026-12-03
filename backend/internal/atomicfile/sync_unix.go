//go:build unix

package atomicfile

import (
	"errors"
	"syscall"
)

// unsupportedSync 报告「这个文件系统不支持目录 fsync」这一类错误。
//
// 为什么要把它们与真正的失败分开：目录 fsync 在 ext4 / xfs / btrfs / tmpfs 上正常，
// 但 NFS 与部分 SMB 实现会回 EINVAL（有的回 EOPNOTSUPP）。这类文件系统上「目录项
// 落盘」这个能力本身不存在，不是我们写错了——把它当失败，等于让用户把
// CCWEB_DATA_DIR 指到网络盘之后**任何设置都保存不了**。
//
// 其余错误（EIO、ENOSPC、权限问题）仍然照常往上抛：那些是真的没写成功，
// 悄悄吞掉会让「界面显示已保存、重启后回到旧值」变成一桩查不出来的怪事。
func unsupportedSync(err error) bool {
	return errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP)
}
