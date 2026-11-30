"""Exercise the real runtime assembler without rebuilding the web application."""

import json
import os
import shutil
import subprocess
from pathlib import Path
from urllib.parse import quote

import pytest


RUNTIME_SCRIPT = Path(__file__).resolve().parents[2] / "shogihome/scripts/build-server-runtime.mjs"
NODE_LICENSE = "Node.js is licensed for use as follows:\n\nFixture notice"


@pytest.fixture
def node():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is required to assemble the runtime")
    return node


def test_native_runtime_is_executable_from_an_unrelated_cwd(tmp_path, node):
    project = tmp_path / "portable 日本語"
    (project / "scripts").mkdir(parents=True)
    script = project / "scripts/build-server-runtime.mjs"
    shutil.copy2(RUNTIME_SCRIPT, script)
    bundle = project / "dist/server"
    bundle.mkdir(parents=True)
    (bundle / "server.js").write_text("console.log(JSON.stringify({platform:process.platform, exe:process.execPath}));\n", encoding="utf-8")
    for asset in ("node-worker/worker.js", "ort-wasm/runtime.wasm", "models/fixture.onnx"):
        file = bundle / asset
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"fixture")
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    # Stub only the download fallback; keep executing the real copied Node runtime.
    fetch_stub = f"globalThis.fetch = async () => new Response({json.dumps(NODE_LICENSE)});"
    subprocess.run(
        [node, "--import", f"data:text/javascript,{quote(fetch_stub)}", str(script)],
        cwd=unrelated,
        check=True,
        timeout=45,
    )
    runtime = project / "dist/bin" / ("shogihome-server.exe" if os.name == "nt" else "shogihome-server")
    assert runtime.is_file()
    assert os.access(runtime, os.X_OK)
    assert (runtime.parent / "NODE-LICENSE.txt").read_text(encoding="utf-8").strip()
    result = subprocess.run(
        [str(runtime), str(runtime.parent / "dist/server/server.js")],
        cwd=unrelated,
        check=True,
        capture_output=True,
        text=True,
        # Node writes UTF-8 to pipes on every OS; the Windows console
        # codepage (e.g. cp1252) would mangle non-ASCII paths like 日本語.
        encoding="utf-8",
        timeout=15,
    )
    assert Path(json.loads(result.stdout)["exe"]).resolve() == runtime.resolve()
    for asset in ("node-worker/worker.js", "ort-wasm/runtime.wasm", "models/fixture.onnx"):
        assert (runtime.parent / "dist/server" / asset).read_bytes() == b"fixture"


@pytest.mark.parametrize(
    ("local_notice", "download", "error"),
    [
        (NODE_LICENSE, 'throw new Error("Unexpected download");', None),
        (None, f"return new Response({json.dumps(NODE_LICENSE)});", None),
        ("Unrelated license", "return new Response(null, {status: 404});", "HTTP 404"),
        (None, 'return new Response(" ");', "Invalid Node.js"),
    ],
)
def test_native_runtime_requires_a_node_notice(tmp_path, node, local_notice, download, error):
    script = tmp_path / "scripts" / RUNTIME_SCRIPT.name
    script.parent.mkdir()
    shutil.copy2(RUNTIME_SCRIPT, script)
    bundle = tmp_path / "dist/server/server.js"
    bundle.parent.mkdir(parents=True)
    bundle.touch()
    installation = tmp_path / "node-installation"
    executable = installation / ("node.exe" if os.name == "nt" else "bin/node")
    executable.parent.mkdir(parents=True)
    executable.write_bytes(b"Node executable fixture")
    if local_notice is not None:
        (installation / "LICENSE").write_text(local_notice, encoding="utf-8")
    preload = f"""
        process.execPath = {json.dumps(str(executable))};
        globalThis.fetch = async (url) => {{
            if (url !== `https://raw.githubusercontent.com/nodejs/node/${{process.version}}/LICENSE`) {{
                throw new Error(`Unexpected license URL: ${{url}}`);
            }}
            {download}
        }};
    """
    result = subprocess.run(
        [node, "--import", f"data:text/javascript,{quote(preload)}", str(script)],
        capture_output=True,
        encoding="utf-8",
        timeout=15,
    )
    output = tmp_path / "dist/bin"
    if error is None:
        assert result.returncode == 0, result.stderr
        assert (output / "NODE-LICENSE.txt").read_text(encoding="utf-8") == NODE_LICENSE
    else:
        assert result.returncode == 1
        assert error in result.stderr
        assert not output.exists()
