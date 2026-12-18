"""Run Bombadil against a loopback-only copy of the static site."""

import os
import subprocess
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

here = Path(__file__).resolve().parent
site = Path(os.environ.get("CNS_TEST_SITE", here.parents[1] / "site"))


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


options = sys.argv[1:]
if not any(arg.split("=")[0] == "--reproduce" for arg in options):
    # Bombadil accepts neither of these options during trace replay.
    options += ["--exit-on-violation", "--time-limit", os.environ.get("CNS_TEST_DURATION", "25s")]

with ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(site))) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    result = subprocess.run(
        [
            os.environ.get("BOMBADIL", "bombadil"),
            "browser",
            "test",
            "--headless",
            "--width=393",
            "--height=668",
            *options,
            f"http://127.0.0.1:{server.server_port}/",
            str(here / "mobile.ts"),
        ]
    )
    server.shutdown()
    sys.exit(result.returncode)
