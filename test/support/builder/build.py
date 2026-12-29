"""Runs one build of build-system/hyphen/server.py, with stand-ins around it."""
import asyncio, json, os, shutil, sys, types


class App:
    def post(self, _path):
        return lambda function: function


class Answer:
    content = b"certificate"

    def raise_for_status(self):
        pass


sys.modules["uvicorn"] = types.ModuleType("uvicorn")
sys.modules["fastapi"] = types.SimpleNamespace(FastAPI=App, Request=object)
sys.modules["requests"] = types.SimpleNamespace(get=lambda *a, **k: Answer())

os.makedirs("/stand-ins")
for name in ("git", "pio", "ssh-agent", "ssh-add"):
    shutil.copy("/test/look.py", f"/stand-ins/{name}")
    os.chmod(f"/stand-ins/{name}", 0o755)
os.environ["PATH"] = "/stand-ins:" + os.environ["PATH"]
order = json.load(sys.stdin)
if order.pop("noLibraries", False):
    open("/tmp/no-libraries", "w").close()
os.environ["FAILS"] = order.pop("fails", "")

sys.path.insert(0, "/server")
import server


class Request:
    async def json(self):
        return order


answer = asyncio.run(server.build(Request()))
seen = [json.loads(line) for line in open("/tmp/seen.jsonl")]
import zipfile

made = "/workspace/build/station-1.zip"
print("RESULT" + json.dumps({"seen": seen, "status": answer["status"], "files": zipfile.ZipFile(made).namelist() if os.path.exists(made) else None}))
