package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

type request struct {
	Cmd   []string
	Stdin string
	Put   []byte
	Get   bool
}

const project = "project"

var commandEnv = []string{"LANG=C"}

func dialGuest[T io.ReadWriteCloser](dial func() (T, error)) (T, error) {
	const interval = 25 * time.Millisecond
	deadline := time.Now().Add(5 * time.Second)
	for {
		host, err := dial()
		if err == nil || time.Until(deadline) < interval {
			return host, err
		}
		time.Sleep(interval)
	}
}

func run(q request, out *json.Encoder) error {
	cmd := exec.Command(busybox, q.Cmd...)
	cmd.Dir = project
	cmd.Env = commandEnv
	cmd.Stdin = strings.NewReader(q.Stdin)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}

	var mu sync.Mutex
	done := make(chan error, 2)
	stream := func(key string, pipe io.Reader) {
		r := bufio.NewReader(pipe)
		for {
			line, err := r.ReadString('\n')
			if line != "" {
				mu.Lock()
				writeErr := out.Encode(map[string]string{key: line})
				mu.Unlock()
				if writeErr != nil {
					err = writeErr
				}
			}
			if err != nil {
				done <- err
				return
			}
		}
	}
	go stream("stdout", stdout)
	go stream("stderr", stderr)
	for range 2 {
		if err := <-done; err != io.EOF {
			return err
		}
	}
	cmd.Wait()
	return out.Encode(map[string]int{"code": cmd.ProcessState.ExitCode()})
}

func serve(input io.Reader, output io.Writer) {
	if err := os.Mkdir(project, 0700); err != nil {
		return
	}
	in, out := json.NewDecoder(input), json.NewEncoder(output)
	var err error
	for err == nil {
		var q request
		if in.Decode(&q) != nil {
			return
		}
		var data []byte
		switch {
		case len(q.Cmd) != 0:
			err = run(q, out)
			continue
		case q.Get:
			data, err = get(project)
		default:
			err = put(project, q.Put)
		}
		if err != nil {
			err = out.Encode(map[string]string{"error": "Invalid project archive"})
		} else {
			err = out.Encode(map[string][]byte{"tar": data})
		}
	}
}
