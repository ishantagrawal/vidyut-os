"""PlatformIO post-build script to export the 5-file browser-flasher bundle."""

Import("env")

import hashlib
import json
import os
import re
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path


def _read_firmware_version(project_dir: Path) -> str:
    sketch = project_dir / "classroom_ble_node.ino"
    if sketch.is_file():
        match = re.search(
            r'FIRMWARE_VERSION\s*=\s*"([^"]+)"',
            sketch.read_text(encoding="utf-8"),
        )
        if match:
            return match.group(1)
    return "1.2.0"


def _resolve_commit(project_dir: Path) -> str:
    github_sha = os.environ.get("GITHUB_SHA", "").strip()
    if github_sha:
        return github_sha
    try:
        result = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(project_dir),
            capture_output=True,
            text=True,
            check=True,
        )
        commit = result.stdout.strip()
        if commit:
            return commit
    except (OSError, subprocess.SubprocessError):
        pass
    return "local"


def _find_boot_app0(env) -> Path:
    platform = env.PioPlatform()
    framework_dir = platform.get_package_dir("framework-arduinoespressif32")
    if framework_dir:
        candidate = Path(framework_dir) / "tools" / "partitions" / "boot_app0.bin"
        if candidate.is_file():
            return candidate
        for match in Path(framework_dir).rglob("boot_app0.bin"):
            if match.is_file():
                return match

    for _offset, image_path in env.get("FLASH_EXTRA_IMAGES", []):
        resolved = Path(env.subst(str(image_path)))
        if resolved.name == "boot_app0.bin" and resolved.is_file():
            return resolved

    raise FileNotFoundError(
        "Could not locate boot_app0.bin in the framework-arduinoespressif32 package."
    )


def _bootloader_offset(env) -> str:
    board_config = env.BoardConfig()
    mcu = str(board_config.get("build.mcu", "")).lower()
    pio_env = str(env.subst("$PIOENV")).lower()
    if mcu in {"esp32c3", "esp32s3"} or "esp32c3" in pio_env or "esp32s3" in pio_env:
        return "0x0"
    return "0x1000"


def export_web_bundle(source, target, env) -> None:
    project_dir = Path(env.subst("$PROJECT_DIR")).resolve()
    build_dir = Path(env.subst("$BUILD_DIR")).resolve()
    pio_env = str(env.subst("$PIOENV"))
    bundle_dir = project_dir / "web_bundle" / pio_env
    bundle_dir.mkdir(parents=True, exist_ok=True)

    firmware_src = Path(target[0].get_abspath()).resolve()
    bootloader_src = build_dir / "bootloader.bin"
    partitions_src = build_dir / "partitions.bin"
    boot_app0_src = _find_boot_app0(env)

    images = [
        ("bootloader.bin", bootloader_src, _bootloader_offset(env)),
        ("partitions.bin", partitions_src, "0x8000"),
        ("boot_app0.bin", boot_app0_src, "0xe000"),
        ("firmware.bin", firmware_src, "0x10000"),
    ]

    files_manifest = {}
    for filename, src_path, address in images:
        if not src_path.is_file():
            raise FileNotFoundError(f"Expected firmware image not found: {src_path}")
        dest_path = bundle_dir / filename
        shutil.copy2(src_path, dest_path)
        content = dest_path.read_bytes()
        files_manifest[filename] = {
            "address": address,
            "size_bytes": len(content),
            "sha256": hashlib.sha256(content).hexdigest(),
        }

    board_config = env.BoardConfig()
    manifest = {
        "version": _read_firmware_version(project_dir),
        "board": str(env.subst("$BOARD")),
        "mcu": str(board_config.get("build.mcu", "")),
        "pio_env": str(env.subst("$PIOENV")),
        "partition_scheme": "default",
        "commit": _resolve_commit(project_dir),
        "built_at": datetime.now(timezone.utc).isoformat(),
        "files": files_manifest,
    }

    (bundle_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"[export_web_bundle] Exported 5-file web_bundle for {manifest['pio_env']} -> {bundle_dir}")


env.AddPostAction("$BUILD_DIR/${PROGNAME}.bin", export_web_bundle)
