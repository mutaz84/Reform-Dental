"""Voice typing endpoint (/api/ai/transcribe) with a stand-in for OpenAI: python tests/test_transcribe.py"""
import base64, os, sys
os.environ["OPENAI_API_KEY"] = "sk-qa-test-not-real"
os.environ["DENTABRAIN_SHARED_SECRET"] = "qa-test-secret"
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import server
from fastapi.testclient import TestClient

calls = []
class FakeTranscriptions:
    def __init__(self, fail_models=()):
        self.fail_models = fail_models
    def create(self, model, file, **kw):
        calls.append({"model": model, "name": file[0], "mime": file[2], "size": len(file[1]), **kw})
        if model in self.fail_models:
            raise RuntimeError(f"model {model} not found")
        return type("R", (), {"text": "  How many patients are booked today?  "})()
class FakeClient:
    def __init__(self, fail_models=()):
        self.audio = type("A", (), {"transcriptions": FakeTranscriptions(fail_models)})()

c = TestClient(server.app)
audio = base64.b64encode(b"\x1aE\xdf\xa3" + b"x" * 5000).decode()
H = {"X-DentaBrain-Key": "qa-test-secret"}
ok = 0
def check(name, cond, info=""):
    global ok
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f" -> {info}"))
    ok += bool(cond)

server.client = FakeClient()
r = c.post("/api/ai/transcribe", json={"audio": audio, "mimeType": "audio/webm;codecs=opus", "language": "en-US"}, headers=H)
check("transcribes and trims", r.status_code == 200 and r.json() == {"text": "How many patients are booked today?"}, r.text)
check("sends webm with the language and a dental hint", calls[-1]["name"] == "speech.webm" and calls[-1]["mime"] == "audio/webm" and calls[-1]["language"] == "en" and "dental" in calls[-1]["prompt"] and calls[-1]["model"] == "gpt-4o-mini-transcribe", calls[-1])
r = c.post("/api/ai/transcribe", json={"audio": audio}, headers={})
check("refuses without the shared secret", r.status_code == 401, r.text)
r = c.post("/api/ai/transcribe", json={"audio": "not base64!!"}, headers=H)
check("bad audio -> 400", r.status_code == 400, r.text)
r = c.post("/api/ai/transcribe", json={"audio": base64.b64encode(b"x" * 50).decode()}, headers=H)
check("empty audio -> 400", r.status_code == 400, r.text)
r = c.post("/api/ai/transcribe", json={"audio": base64.b64encode(b"x" * 1_500_000).decode()}, headers=H)
check("too long -> 413", r.status_code == 413, r.text)
server.client = FakeClient(fail_models=("gpt-4o-mini-transcribe",))
calls.clear()
r = c.post("/api/ai/transcribe", json={"audio": audio, "mimeType": "audio/mp4", "language": "ar"}, headers=H)
check("falls back to whisper-1", r.status_code == 200 and [x["model"] for x in calls] == ["gpt-4o-mini-transcribe", "whisper-1"] and calls[-1]["name"] == "speech.mp4" and calls[-1]["language"] == "ar", calls)
server.client = FakeClient(fail_models=("gpt-4o-mini-transcribe", "whisper-1"))
r = c.post("/api/ai/transcribe", json={"audio": audio}, headers=H)
check("both fail -> 502 with a reason", r.status_code == 502 and "Speech to text failed" in r.json()["detail"], r.text)
h = c.get("/api/ai/health").json()
check("health says transcribe is available", h.get("transcribe") is True and h.get("version") == "2026-12-01.1", h)
print(f"{ok}/9 passed")
