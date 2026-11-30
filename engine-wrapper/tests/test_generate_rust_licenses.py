"""Regression test for generate_rust_licenses.py.

cargo-about 0.9.2 `overview[].indices` point into `licenses`, not `crates`,
and `overview[].text` is only the first body of that SPDX id. The renderer
must therefore enumerate `data["licenses"]` with each `used_by[].crate`.
"""

import importlib.util
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "generate_rust_licenses.py"


def _load():
    spec = importlib.util.spec_from_file_location("generate_rust_licenses", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules["generate_rust_licenses"] = module
    spec.loader.exec_module(module)
    return module


def _sample_data():
    # licenses sorted by id (as cargo-about emits): Apache first, then the two
    # distinct MIT bodies. overview indices therefore refer to licenses order.
    return {
        "crates": [
            {"package": {"name": "aaa", "version": "1.0.0"}, "license": "MIT"},
            {"package": {"name": "bbb", "version": "2.0.0"}, "license": "MIT"},
            {"package": {"name": "ccc", "version": "3.0.0"}, "license": "Apache-2.0"},
        ],
        "overview": [
            {
                "id": "Apache-2.0",
                "name": "Apache License 2.0",
                "count": 1,
                "indices": [0],
                "text": "APACHE BODY",
            },
            {
                "id": "MIT",
                "name": "MIT License",
                "count": 2,
                "indices": [1, 2],
                "text": "MIT BODY A (Copyright Holder A)",
            },
        ],
        "licenses": [
            {
                "id": "Apache-2.0",
                "name": "Apache License 2.0",
                "text": "APACHE BODY",
                "used_by": [{"crate": {"name": "ccc", "version": "3.0.0"}}],
            },
            {
                "id": "MIT",
                "name": "MIT License",
                "text": "MIT BODY A (Copyright Holder A)",
                "used_by": [{"crate": {"name": "aaa", "version": "1.0.0"}}],
            },
            {
                "id": "MIT",
                "name": "MIT License",
                "text": "MIT BODY B (Copyright Holder B)",
                "used_by": [{"crate": {"name": "bbb", "version": "2.0.0"}}],
            },
        ],
    }


def test_same_spdx_id_keeps_both_bodies_with_correct_crates():
    mod = _load()
    text, count = mod.render_section("Rust workspace", _sample_data())
    assert count == 3
    # Both distinct MIT bodies must be present (overview only keeps the first).
    assert "MIT BODY A (Copyright Holder A)" in text
    assert "MIT BODY B (Copyright Holder B)" in text
    assert "APACHE BODY" in text
    # Each body must be paired with exactly its own crate(s).
    sections = text.split("### ")
    mit_a = next(s for s in sections if "MIT BODY A" in s)
    mit_b = next(s for s in sections if "MIT BODY B" in s)
    apache = next(s for s in sections if "APACHE BODY" in s)
    assert "- aaa 1.0.0" in mit_a and "- bbb 2.0.0" not in mit_a
    assert "- bbb 2.0.0" in mit_b and "- aaa 1.0.0" not in mit_b
    assert "- ccc 3.0.0" in apache
    # The old overview-based rendering would map MIT indices [1, 2] into
    # crates[1..2] = bbb + ccc and drop MIT BODY B entirely.
    assert "MIT BODY B" not in mit_a


@pytest.mark.parametrize(
    ("package_type", "notice", "contents", "error"),
    [
        (None, None, None, None),
        ("full", "shogihome/NODE-LICENSE.txt", None, "missing"),
        ("full", "shogihome/dist/server/ort-wasm/LICENSE.txt", " ", "empty"),
        ("full", "shogihome/docs/webapp/third-party-licenses/0.txt", None, "missing"),
        ("tools", "engine-wrapper/licenses/tauri-plugins/LICENSE-MIT.txt", None, "missing"),
        (
            "tools",
            "engine-wrapper/licenses/rolldown/Rolldown-THIRD-PARTY-LICENSE.txt",
            "Unexpected text",
            "differs from",
        ),
        (
            "full",
            "engine-wrapper/licenses/rust-standard-library/COPYRIGHT-library.html",
            None,
            "missing",
        ),
    ],
)
def test_release_zip_checks_staged_notices(tmp_path, package_type, notice, contents, error):
    launcher = tmp_path / "launcher"
    web = tmp_path / "docs"
    launcher_notices = {
        "webview2-loader-LICENSE.txt": "WebView2 Loader license",
        "RUST-THIRD-PARTY-NOTICES.txt": "Cargo dependency notices",
        "UI-THIRD-PARTY.json": '{"fixture":{"licenses":"MIT"}}',
        "tauri-plugins/LICENSE-MIT.txt": "Tauri plugin notice",
        "rolldown/Rolldown-THIRD-PARTY-LICENSE.txt": "Rolldown third-party notices",
        "rust-standard-library/COPYRIGHT-library.html": "<html>Rust std notices</html>",
        "rust-standard-library/licenses/MIT.txt": "MIT license",
    }
    web_notices = {
        "third-party-licenses.html": '<a href="third-party-licenses/0.txt">MIT</a>',
        "third-party-licenses/0.txt": "MIT npm notice",
    }
    for directory, files in [(launcher, launcher_notices), (web, web_notices)]:
        for name, text in files.items():
            file = directory / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(text, encoding="utf-8")
    shared = {"LICENSE": "Project license"} | {
        f"engine-wrapper/licenses/{name}": text for name, text in launcher_notices.items()
    }
    full = shared | {
        "shogihome/NODE-LICENSE.txt": "Node.js license",
        "shogihome/dist/server/ort-wasm/LICENSE.txt": "ONNX Runtime license",
        "shogihome/dist/server/ort-wasm/ThirdPartyNotices.txt": "ONNX Runtime notices",
    } | {f"shogihome/docs/webapp/{name}": text for name, text in web_notices.items()}
    for name, files in [("full", full), ("tools", shared)]:
        if name == package_type:
            if contents is None:
                del files[notice]
            else:
                files[notice] = contents
        with ZipFile(tmp_path / f"{name}.zip", "w") as package:
            for file, text in files.items():
                package.writestr(f"{name}/{file}", text)

    result = subprocess.run(
        [
            sys.executable, str(SCRIPT.with_name("check_release_licenses.py")),
            str(tmp_path / "full.zip"), str(tmp_path / "tools.zip"),
            "--launcher-notices", str(launcher), "--web-docs", str(web),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if error is None:
        assert result.returncode == 0, result.stderr
    else:
        assert result.returncode == 1
        assert f"{package_type}.zip:" in result.stderr
        assert notice in result.stderr
        assert error in result.stderr
