"""Local-only bridge from Ubuntu WSL to the Windows Ollama loopback service."""
import json
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class Handler(BaseHTTPRequestHandler):
    def run_request(self):
        get_routes = {"/api/version", "/api/tags", "/v1/models"}
        post_routes = {"/api/chat", "/api/show", "/api/generate", "/v1/chat/completions"}
        allowed = get_routes if self.command == "GET" else post_routes
        if self.path not in allowed:
            self.send_error(404)
            return
        try:
            payload = None
            if self.command == "POST":
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 262144:
                    self.send_error(413)
                    return
                data = json.loads(self.rfile.read(size))
                if self.path in {"/api/chat", "/api/generate"}:
                    data.setdefault("think", False)
                payload = json.dumps(data).encode()
            args = ["curl.exe", "-sS", "--noproxy", "*", "--max-time", "105",
                    "-w", "\n%{http_code}", "http://127.0.0.1:11434" + self.path]
            if payload is not None:
                args += ["-H", "Content-Type: application/json", "--data-binary", "@-"]
            result = subprocess.run(args, input=payload, capture_output=True, timeout=110, check=True)
            body, code = result.stdout.rsplit(b"\n", 1)
            status = int(code)
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ValueError, subprocess.SubprocessError, OSError):
            self.send_error(502, "Ollama is not responding")

    do_GET = do_POST = run_request

ThreadingHTTPServer(("127.0.0.1", 11435), Handler).serve_forever()
