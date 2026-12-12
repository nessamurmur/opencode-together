package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"

	"golang.org/x/sys/unix"
)

type output struct {
	data bytes.Buffer
	full bool
}

func (w *output) Write(p []byte) (int, error) {
	if w.data.Len()+len(p) > 65536 {
		w.full = true
		return 0, io.ErrShortWrite
	}
	return w.data.Write(p)
}

type request struct {
	Cmd   []string
	Stdin string
	Lang  string
}

func run(q request) map[string]any {
	cmd := exec.Command("/busybox", q.Cmd...)
	var stdout, stderr output
	cmd.Stdin, cmd.Stdout, cmd.Stderr = strings.NewReader(q.Stdin), &stdout, &stderr
	cmd.Env = []string{"LANG=" + q.Lang}
	cmd.Run()
	if stdout.full || stderr.full {
		return map[string]any{"error": "output limit"}
	}
	return map[string]any{"code": cmd.ProcessState.ExitCode(), "stdout": stdout.data.String(), "stderr": stderr.data.String()}
}

func main() {
	if os.Getpid() != 1 {
		panic("guest init must run as PID 1")
	}
	unix.Mount("devtmpfs", "/dev", "devtmpfs", 0, "")
	unix.Mount("proc", "/proc", "proc", 0, "")
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		panic(err)
	}
	if err := unix.Connect(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_HOST, Port: 52}); err != nil {
		panic(err)
	}
	fmt.Println("Bot guest booted")
	host := os.NewFile(uintptr(fd), "vsock")
	in, out := json.NewDecoder(host), json.NewEncoder(host)
	for {
		var q request
		if in.Decode(&q) != nil || out.Encode(run(q)) != nil {
			break
		}
	}
	host.Close()
	unix.Reboot(unix.LINUX_REBOOT_CMD_RESTART)
}
