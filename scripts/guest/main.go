package main

import (
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

const busybox = "/busybox"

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
	serve(host, host)
	host.Close()
	unix.Reboot(unix.LINUX_REBOOT_CMD_RESTART)
}
