#!/usr/bin/env python3
"""Check that the release ZIPs contain their required and staged notice files."""

import argparse
from pathlib import Path
from zipfile import ZipFile


LAUNCHER_NOTICES = (
    "RUST-THIRD-PARTY-NOTICES.txt",
    "UI-THIRD-PARTY.json",
    "webview2-loader-LICENSE.txt",
    "rust-standard-library/COPYRIGHT-library.html",
)
SERVER_NOTICES = (
    "shogihome/NODE-LICENSE.txt",
    "shogihome/dist/server/ort-wasm/LICENSE.txt",
    "shogihome/dist/server/ort-wasm/ThirdPartyNotices.txt",
)


def staged_notices(directory: Path, destination: str) -> dict[str, Path]:
    files = {
        f"{destination}/{file.relative_to(directory).as_posix()}": file
        for file in sorted(directory.rglob("*"))
        if file.is_file()
    }
    if not files:
        raise ValueError(f"No staged notices in {directory}")
    return files


def check_archive(filename: Path, required: dict[str, Path | None]) -> None:
    with ZipFile(filename) as archive:
        for name, staged in required.items():
            try:
                content = archive.read(f"{filename.stem}/{name}")
            except KeyError as error:
                raise ValueError(f"{filename}: missing {name}") from error
            if not content.strip():
                raise ValueError(f"{filename}: empty {name}")
            if staged is not None and content != staged.read_bytes():
                raise ValueError(f"{filename}: {name} differs from {staged}")
    print(f"{filename}: required license files verified")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("full_zip", type=Path)
    parser.add_argument("engine_tools_zip", type=Path)
    parser.add_argument("--launcher-notices", type=Path, required=True)
    parser.add_argument("--web-docs", type=Path, required=True)
    args = parser.parse_args()

    launcher_destination = "engine-wrapper/licenses"
    launcher = {
        f"{launcher_destination}/{name}": args.launcher_notices / name
        for name in LAUNCHER_NOTICES
    }
    shared = {"LICENSE": None} | launcher | staged_notices(
        args.launcher_notices, launcher_destination
    )
    web = {
        "shogihome/docs/webapp/third-party-licenses.html": args.web_docs / "third-party-licenses.html"
    }
    web |= staged_notices(
        args.web_docs / "third-party-licenses", "shogihome/docs/webapp/third-party-licenses"
    )
    check_archive(args.full_zip, shared | dict.fromkeys(SERVER_NOTICES) | web)
    check_archive(args.engine_tools_zip, shared)


if __name__ == "__main__":
    main()
