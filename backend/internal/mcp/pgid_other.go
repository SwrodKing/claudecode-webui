//go:build !unix

package mcp

import "os/exec"

func setPgid(*exec.Cmd) {}

func killGroup(int) {}
