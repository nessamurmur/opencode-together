"""Prepare a cached Firecracker binary, Linux kernel and deterministic initramfs."""
import gzip
import hashlib
import io
import os
import platform
import subprocess
import tarfile
import tempfile
import urllib.request
from pathlib import Path

cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "opencode-together" / "vm"
cache.mkdir(parents=True, exist_ok=True, mode=0o700)


def download(url, sha):
    file = cache / sha
    data = file.read_bytes() if file.exists() else urllib.request.urlopen(url, timeout=60).read()
    if hashlib.sha256(data).hexdigest() != sha:
        raise SystemExit(f"Checksum failed for {url}")
    if not file.exists():
        file.write_bytes(data)
    return data


def entry(name, data=b"", mode=0o100755, major=0, minor=0):
    def pad(b):
        return b + b"\0" * (-len(b) % 4)
    fields = (1, mode, 0, 0, 1, 0, len(data), 0, 0, major, minor, len(name) + 1, 0)
    header = "070701" + "".join(f"{n:08x}" for n in fields)
    return pad((header + name).encode() + b"\0") + pad(data)


if platform.machine() != "x86_64" or platform.system() != "Linux":
    raise SystemExit("This guest requires x86-64 Linux")
archive = download("https://github.com/firecracker-microvm/firecracker/releases/download/v1.18.0/firecracker-v1.18.0-x86_64.tgz",
                   "1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd")
kernel = download("https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/20261209-90f750c9a2cf-0/x86_64/vmlinux-6.1.188",
                  "0ed783f139dd83c27807d35bf5c3817f96cbd9724c2aa3feee998975fb8a9910")
apk = download("https://dl-cdn.alpinelinux.org/alpine/v3.22/main/x86_64/busybox-static-1.37.0-r21.apk",
               "e2a8dd5f0d83411b35cb0d6940e160d43060e8687379757ef9f7ad610955f99b")
with tempfile.TemporaryDirectory(dir=cache) as work:
    tmp = Path(work)
    with tarfile.open(fileobj=io.BytesIO(archive)) as fc:
        (tmp / "firecracker").write_bytes(fc.extractfile("release-v1.18.0-x86_64/firecracker-v1.18.0-x86_64").read())
        (tmp / "firecracker").chmod(0o700)
    with tarfile.open(fileobj=io.BytesIO(gzip.decompress(apk)), ignore_zeros=True) as busybox:
        box = busybox.extractfile("bin/busybox.static").read()
    subprocess.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", tmp / "init", "."],
                   env=dict(os.environ, CGO_ENABLED="0", GOOS="linux"), cwd=Path(__file__).parent / "guest", check=True)
    root = entry("dev", mode=0o40755) + entry("dev/console", mode=0o20600, major=5, minor=1) + entry("proc", mode=0o40555)
    root += entry("init", (tmp / "init").read_bytes()) + entry("busybox", box) + entry("TRAILER!!!", mode=0)
    (tmp / "initrd").write_bytes(root)
    (tmp / "kernel").write_bytes(kernel)
    for name in ("firecracker", "kernel", "initrd"):
        (tmp / name).replace(cache / name)
