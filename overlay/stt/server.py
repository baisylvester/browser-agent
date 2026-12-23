"""Local speech-to-text for the agent server: POST /v1/audio/transcriptions, OpenAI style.

Audio never leaves this computer. The Whisper model is downloaded on first start.
  WHISPER_MODEL  default "small"; "base" is faster, "medium" is more accurate
"""
import io
import json
import os
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, HTTPServer

from faster_whisper import WhisperModel

PORT = 8788
MAX_BYTES = 8 * 1024 * 1024
model = WhisperModel(os.environ.get("WHISPER_MODEL") or "small", device="cpu", compute_type="int8")


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        # Browsers send Origin; only the agent server may use this, not web pages.
        if self.headers.get("Origin") or self.path != "/v1/audio/transcriptions":
            return self.reply(404, {"error": "Not found"})
        size = int(self.headers.get("Content-Length") or 0)
        if not 0 < size <= MAX_BYTES:
            return self.reply(413, {"error": "Audio is missing or too large"})
        head = f"Content-Type: {self.headers.get('Content-Type')}\r\n\r\n".encode()
        form = BytesParser().parsebytes(head + self.rfile.read(size))
        fields = {
            part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
            for part in (form.get_payload() if form.is_multipart() else [])
        }
        if not fields.get("file"):
            return self.reply(400, {"error": "No audio file"})
        try:
            language = fields.get("language", b"").decode() or None
            segments, _ = model.transcribe(io.BytesIO(fields["file"]), language=language, vad_filter=True)
            text = " ".join(s.text.strip() for s in segments)
        except Exception as error:  # bad audio must not stop the server
            return self.reply(400, {"error": f"Could not transcribe: {error}"})
        self.reply(200, {"text": text})

    def log_message(self, *args):
        pass


HTTPServer.allow_reuse_address = False  # on Windows, reuse would let two copies share the port
# shortcut: one request at a time, fine for one person; use ThreadingHTTPServer for several.
server = HTTPServer(("127.0.0.1", PORT), Handler)
print(f"Speech-to-text on http://127.0.0.1:{PORT}/v1", flush=True)
server.serve_forever()
