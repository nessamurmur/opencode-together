package main

import "os"

const busybox = "/usr/bin/env"

func main() {
	serve(os.Stdin, os.Stdout)
}
