//go:build unix

package atomicfile

import (
	"errors"
	"syscall"
	"testing"
)

// TestUnsupportedSyncRecognizesEINVAL 钉住「不支持 ≠ 失败」这张名单。
//
// 这两个 errno 是 NFS / 部分 SMB 对目录 fsync 的实际答复。把它们当成真失败的话，
// 用户把 CCWEB_DATA_DIR 指到网络盘之后**任何设置都保存不了**——这条分支没有别的
// 办法在单测里触发（本机全是本地 fs），所以直接测判定函数。
func TestUnsupportedSyncRecognizesEINVAL(t *testing.T) {
	for _, err := range []error{syscall.EINVAL, syscall.ENOTSUP} {
		if !unsupportedSync(err) {
			t.Fatalf("%v 应当被认成「文件系统不支持」，否则网络盘上所有保存都会失败", err)
		}
	}
}

// TestUnsupportedSyncRejectsRealFailures：真正的失败必须照常往上抛。
func TestUnsupportedSyncRejectsRealFailures(t *testing.T) {
	for _, err := range []error{
		nil,
		syscall.EIO,
		syscall.ENOSPC,
		syscall.EACCES,
		errors.New("随便一个别的错误"),
	} {
		if unsupportedSync(err) {
			t.Fatalf("%v 不该被当成「不支持」——吞掉它会让界面显示已保存、重启后回到旧值", err)
		}
	}
}
