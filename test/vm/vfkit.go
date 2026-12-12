package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const busybox = "/usr/bin/env"

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func expose(socket string) {
	listener, err := net.Listen("unix", "port52")
	check(err)
	defer listener.Close()
	guest, err := listener.Accept()
	check(err)
	defer guest.Close()
	host, err := net.Dial("unix", socket)
	check(err)
	defer host.Close()
	go io.Copy(host, guest)
	io.Copy(guest, host)
}

func main() {
	exe, err := os.Executable()
	check(err)
	dir := filepath.Dir(exe)
	log, err := os.Create(filepath.Join(dir, "trace"))
	check(err)
	record := json.NewEncoder(log)
	check(record.Encode(os.Args[1:]))
	mode, _ := os.ReadFile(filepath.Join(dir, "mode"))
	if string(mode) == "exit" {
		os.Exit(1)
	}

	var api, socket string
	for i, arg := range os.Args {
		switch arg {
		case "--restful-uri":
			uri, err := url.Parse(os.Args[i+1])
			check(err)
			if uri.Scheme != "unix" || uri.Host != "" {
				panic("expected a Unix socket")
			}
			api = uri.Path
		case "--device":
			if path, ok := strings.CutPrefix(os.Args[i+1], "virtio-vsock,port=52,socketURL="); ok {
				socket = path
			}
		}
	}
	check(os.Chdir(filepath.Dir(api)))
	listener, err := net.Listen("unix", api)
	check(err)
	switch string(mode) {
	case "no-agent", "exit-once":
	case "late-vsock":
		launches, err := os.OpenFile(filepath.Join(dir, "launches"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		check(err)
		check(json.NewEncoder(launches).Encode(os.Getpid()))
		check(launches.Close())
		go func() {
			var timer *time.Timer
			guest, err := dialGuest(func() (net.Conn, error) {
				conn, err := net.Dial("unix", "port52")
				if timer == nil {
					timer = time.AfterFunc(40*time.Millisecond, func() { expose(socket) })
				}
				return conn, err
			})
			if err == nil {
				serve(guest, guest)
			}
		}()
	default:
		guest, err := net.Dial("unix", socket)
		check(err)
		go serve(guest, guest)
	}

	mux := http.NewServeMux()
	state := "VirtualMachineStateStarting"
	mux.HandleFunc("GET /vm/state", func(w http.ResponseWriter, r *http.Request) {
		check(record.Encode(state))
		check(json.NewEncoder(w).Encode(map[string]string{"state": state}))
		if string(mode) == "exit-once" && state == "VirtualMachineStateRunning" {
			check(os.Rename(log.Name(), filepath.Join(dir, "missed")))
			check(os.Remove(filepath.Join(dir, "mode")))
			w.(http.Flusher).Flush()
			listener.Close()
			return
		}
		state = "VirtualMachineStateRunning"
		if string(mode) == "error" {
			state = "VirtualMachineStateError"
		}
	})
	mux.HandleFunc("POST /vm/state", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ State string }
		check(json.NewDecoder(r.Body).Decode(&body))
		check(record.Encode(body.State))
		if body.State == "Stop" {
			w.WriteHeader(http.StatusAccepted)
			w.(http.Flusher).Flush()
			if string(mode) != "ignore-stop" {
				listener.Close()
			}
		}
	})
	http.Serve(listener, mux)
}
