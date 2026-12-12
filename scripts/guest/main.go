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
	home := os.Getenv("bot_home") == "1"
	port := uint32(52)
	if home {
		port = 53
		if err := os.Mkdir("/home", 0700); err != nil {
			panic(err)
		}
		if err := unix.Mount("/dev/vda", "/home", "ext4", unix.MS_SYNCHRONOUS, ""); err != nil {
			panic(err)
		}
		commandEnv = append(commandEnv, "HOME=/home")
	}
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		panic(err)
	}
	if err := unix.Connect(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_HOST, Port: port}); err != nil {
		panic(err)
	}
	fmt.Println("Bot guest booted")
	host := os.NewFile(uintptr(fd), "vsock")
	serve(host, host)
	host.Close()
	if home {
		unix.Sync()
		unix.Unmount("/home", 0)
	}
	unix.Reboot(unix.LINUX_REBOOT_CMD_RESTART)
}
