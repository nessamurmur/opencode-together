package main

import (
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"

	"golang.org/x/sys/unix"
)

const busybox = "/busybox"
const proxyPort = 54

func vsock(port uint32) (*os.File, error) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err = unix.Connect(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_HOST, Port: port}); err == nil {
		err = unix.SetNonblock(fd, true)
	}
	if err != nil {
		unix.Close(fd)
		return nil, err
	}
	return os.NewFile(uintptr(fd), "vsock"), nil
}

func forward(client net.Conn) {
	defer client.Close()
	host, err := vsock(proxyPort)
	if err != nil {
		return
	}
	defer host.Close()
	stream := struct{ io.ReadWriter }{host}
	go io.Copy(stream, client)
	io.Copy(client, stream)
}

func startProxy() {
	probe, err := vsock(proxyPort)
	if err != nil {
		return
	}
	probe.Close()
	if err := exec.Command(busybox, "ifconfig", "lo", "127.0.0.1", "up").Run(); err != nil {
		panic(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	commandEnv = append(commandEnv, "http_proxy=http://"+listener.Addr().String())
	go func() {
		defer listener.Close()
		for {
			client, err := listener.Accept()
			if err != nil {
				return
			}
			go forward(client)
		}
	}()
}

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
	startProxy()
	host, err := dialGuest(func() (*os.File, error) { return vsock(port) })
	if err != nil {
		panic(err)
	}
	fmt.Println("Bot guest booted")
	serve(host, host)
	host.Close()
	if home {
		unix.Sync()
		unix.Unmount("/home", 0)
	}
	unix.Reboot(unix.LINUX_REBOOT_CMD_RESTART)
}
