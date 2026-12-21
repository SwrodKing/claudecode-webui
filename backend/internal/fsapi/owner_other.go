//go:build !unix

package fsapi

import "os"

func preserveOwner(string, os.FileInfo) {}
