//go:build !unix

package atomicfile

// unsupportedSync 在非 unix 平台恒为 false。
//
// 与 sync_unix.go 成对：那些平台上的目录 fsync 本来就是另一套语义（Windows 不能
// fsync 目录），这里不做特判，真正的错误照常往上抛。
func unsupportedSync(error) bool { return false }
