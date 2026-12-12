package main

import (
	"archive/tar"
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"syscall"
)

const maxTar = 8 << 20
const maxEntries = 1024

var invalidTar = errors.New("invalid project archive")

func validName(name string) bool {
	return name != "" && !path.IsAbs(name) && !strings.ContainsAny(name, "\\:") && !strings.Contains("/"+name+"/", "/../")
}

func put(dir string, data []byte) error {
	if len(data) > maxTar || len(data) < 1024 || len(data)%512 != 0 {
		return invalidTar
	}
	stage, err := os.MkdirTemp(path.Dir(dir), ".project-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	input := bytes.NewBuffer(data)
	tr := tar.NewReader(input)
	seen := make(map[string]bool)
	var size int64
	for i := 0; ; i++ {
		remaining := input.Bytes()
		h, err := tr.Next()
		if err == io.EOF && len(remaining) >= 1024 && len(bytes.Trim(remaining, "\x00")) == 0 {
			break
		}
		if err != nil || i >= maxEntries || !validName(h.Name) || h.Size > maxTar-size {
			return invalidTar
		}
		for base := path.Clean(h.Name); base != "." && !seen[base]; base = path.Dir(base) {
			seen[base] = true
			if len(seen) > maxEntries {
				return invalidTar
			}
		}
		size += h.Size
		name := path.Join(stage, h.Name)
		if h.Typeflag == tar.TypeDir {
			if err := os.MkdirAll(name, 0700); err != nil {
				return err
			}
			continue
		}
		if h.Typeflag != tar.TypeReg || os.MkdirAll(path.Dir(name), 0700) != nil {
			return invalidTar
		}
		content, err := io.ReadAll(tr)
		if err != nil || os.WriteFile(name, content, 0600) != nil {
			return invalidTar
		}
		if err := os.Chmod(name, 0600|os.FileMode(h.Mode)&0111); err != nil {
			return invalidTar
		}
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	return os.Rename(stage, dir)
}

func get(dir string) ([]byte, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	entry, err := os.Lstat(dir)
	opened, statErr := root.Stat(".")
	if err != nil || statErr != nil || !os.SameFile(entry, opened) {
		return nil, invalidTar
	}
	var data bytes.Buffer
	tw := tar.NewWriter(&data)
	count := 0
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || name == "." {
			return err
		}
		count++
		info, err := d.Info()
		if err != nil || count > maxEntries || !validName(name) ||
			!info.IsDir() && (!info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1) {
			return invalidTar
		}
		h := &tar.Header{Name: name, Mode: int64(info.Mode().Perm()), Size: info.Size(), ModTime: info.ModTime()}
		if info.IsDir() {
			h.Typeflag, h.Size = tar.TypeDir, 0
		}
		if tw.WriteHeader(h) != nil || h.Size > int64(maxTar-data.Len()-1024) {
			return invalidTar
		}
		if info.IsDir() {
			return nil
		}
		f, err := root.Open(name)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = io.CopyN(tw, f, h.Size)
		return err
	})
	if err != nil || tw.Close() != nil {
		return nil, invalidTar
	}
	return data.Bytes(), nil
}
