#!/usr/local/bin/python
"""Stands in for git, pio, ssh-agent and ssh-add, and notes what each could see."""
import glob, json, os, sys

KEY = "line-one-of-the-key"
name, args = os.path.basename(sys.argv[0]), sys.argv[1:]


def holds(path):
    try:
        with open(path, "rb") as f:
            return KEY.encode() in f.read()
    except OSError:
        return False


def on_disk():
    for start in ("/workspace", "/root", "/tmp", "/var/tmp", "/run", "/home", "/dev/shm", "/etc"):
        for folder, _, files in os.walk(start):
            for file in files:
                path = os.path.join(folder, file)
                if path != "/tmp/seen.jsonl" and holds(path):
                    yield path


seen = {
    "ran": " ".join([name, *args]),
    "disk": list(on_disk()),
    "processes": [p for p in glob.glob("/proc/[0-9]*/cmdline") + glob.glob("/proc/[0-9]*/environ") if holds(p)],
    "agent": os.environ.get("SSH_AUTH_SOCK"),
    "home": sorted(os.listdir(os.path.expanduser("~"))),
}
if name == "ssh-agent" and "-k" not in args:
    print("SSH_AUTH_SOCK=/tmp/agent.1; export SSH_AUTH_SOCK;\nSSH_AGENT_PID=77; export SSH_AGENT_PID;\necho Agent pid 77;")
if name == "ssh-add":
    seen["given"] = sys.stdin.read()
if name == "git" and args[0] == "clone":
    os.makedirs(args[-1])
fails = " ".join(args[:3]) == os.environ.get("FAILS")
if name == "pio" and args[0] == "run" and not fails:
    os.makedirs(".pio/build/board", exist_ok=True)
    open(".pio/build/board/firmware.bin", "w").write("firmware")
with open("/tmp/seen.jsonl", "a") as f:
    f.write(json.dumps(seen) + "\n")
if name == "pio" and args[:2] == ["pkg", "install"] and os.path.exists("/tmp/no-libraries"):
    sys.exit(1)
if name == "pio" and fails:
    sys.exit(1)
