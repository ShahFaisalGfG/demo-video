import argparse
import hashlib
import json
import zipfile
from pathlib import Path


# research/ holds review notes for maintainers, not files the skill uses.
EXCLUDED = {".git", "dist", "__pycache__", ".DS_Store", "research"}
SKILL_ID = "demo-video-studio"
# Copies installed before 1.7.1 used this name and read release-manifest.json; their updater installs the legacy
# archive, whose installer moves them to SKILL_ID. Each release publishes both until those copies are gone.
PACKAGES = ((SKILL_ID, "skill-manifest.json"), ("demo-video", "release-manifest.json"))


def included(path: Path) -> bool:
    """Return whether a skill file belongs in a release archive."""
    return not any(part in EXCLUDED for part in path.parts) and not path.name.endswith((".partial", ".pyc"))


def package(skill: Path, output: Path, version: str, files: list[Path], folder: str, manifest_name: str) -> dict:
    """Write one deterministic archive whose files sit under `folder`, its checksum file, and its manifest."""
    archive = output / f"{folder}_{version}_skill.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
        for file in files:
            info = zipfile.ZipInfo(f"{folder}/{file.relative_to(skill).as_posix()}")
            info.date_time = (2026, 1, 1, 0, 0, 0)
            info.external_attr = 0o644 << 16
            bundle.writestr(info, file.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n", encoding="utf-8")
    manifest = {"name": folder, "version": version, "archive": archive.name, "sha256": digest, "files": len(files)}
    manifest_path = output / manifest_name
    # A signature from an earlier run would no longer match; sign_update.py writes the new one.
    manifest_path.with_name(manifest_path.name + ".sig").unlink(missing_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    """Create the deterministic Agent Skill zips, checksum files, and manifests for one release."""
    parser = argparse.ArgumentParser()
    parser.add_argument("skill")
    parser.add_argument("output")
    args = parser.parse_args()
    skill = Path(args.skill).resolve()
    output = Path(args.output).resolve()
    if not (skill / "SKILL.md").exists():
        raise ValueError("Skill root must contain SKILL.md.")
    version = (skill / "VERSION").read_text(encoding="utf-8").strip()
    output.mkdir(parents=True, exist_ok=True)
    files = sorted(path for path in skill.rglob("*") if path.is_file() and included(path.relative_to(skill)))
    for folder, manifest_name in PACKAGES:
        print(json.dumps(package(skill, output, version, files, folder, manifest_name)))


if __name__ == "__main__":
    main()
