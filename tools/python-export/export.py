"""Export a Python AgentO instance's Chroma memory for `agento migrate import --memory-export`.

Node cannot read Chroma, so this runs with the Python instance's own venv (ADR 0028 decision 6):

    <python-agento>/.venv/bin/python -I tools/python-export/export.py --root <python instance root> --out memory.jsonl

It copies the Chroma folder to a temporary directory first (opening a store can migrate it, and
the original must stay as it is), then writes one JSON line per record of the memory collections
(`*_history`, `*_facts`): {"collection", "id", "text", "metadata"}. Knowledge-base collections
are left out: Node re-indexes those from their files. Vectors are not exported; Node embeds the
text again with its own model.
"""

import argparse
import json
import os
import platform
import shutil
import sys
import tempfile
from pathlib import Path


def default_persist_dir() -> Path:
    """Python AgentO's OS-wide default (core/memory/memory_rag.py)."""
    system = platform.system()
    if system == "Darwin":
        return Path.home() / "Library" / "Application Support" / "agent_rag" / "vector_store"
    if system == "Windows":
        return Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "agent_rag" / "vector_store"
    return Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / "agent_rag" / "vector_store"


def persist_dir_of(root: Path) -> tuple[Path, str]:
    """memory.rag.persist_dir from config.yaml (./ = relative to the root), else the default."""
    config = root / "config.yaml"
    collection = "agent_memory"
    if config.exists():
        import yaml

        data = yaml.safe_load(config.read_text(encoding="utf-8")) or {}
        rag = ((data.get("memory") or {}).get("rag") or {})
        collection = str(rag.get("default_collection") or collection)
        value = str(rag.get("persist_dir") or "").strip()
        if value:
            path = Path(value).expanduser()
            return (path if path.is_absolute() else (root / path)).resolve(), collection
    return default_persist_dir(), collection


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--root", required=True, help="the Python instance root (the folder with config.yaml)")
    parser.add_argument("--out", required=True, help="the JSON lines file to write")
    parser.add_argument("--persist-dir", help="the Chroma folder, if not the one config.yaml names")
    parser.add_argument("--all-collections", action="store_true", help="every memory collection in the folder, not only this instance's")
    args = parser.parse_args()

    root = Path(args.root).expanduser().resolve()
    persist, prefix = persist_dir_of(root)
    if args.persist_dir:
        persist = Path(args.persist_dir).expanduser().resolve()
    if not persist.exists():
        print(f"No Chroma folder at {persist}: nothing to export.", file=sys.stderr)
        return 1

    import chromadb
    from chromadb.config import Settings

    wanted = {f"{prefix}_history", f"{prefix}_facts"}
    written = 0
    with tempfile.TemporaryDirectory(prefix="agento-export-") as tmp:
        copy = Path(tmp) / "store"
        shutil.copytree(persist, copy)
        client = chromadb.PersistentClient(path=str(copy), settings=Settings(anonymized_telemetry=False))
        with open(args.out, "w", encoding="utf-8") as out:
            for listed in client.list_collections():
                name = listed if isinstance(listed, str) else listed.name
                if not (name.endswith("_history") or name.endswith("_facts")) or name.endswith("__reindex"):
                    continue
                if not args.all_collections and name not in wanted:
                    print(f"skipped {name} (another instance's; --all-collections to include it)", file=sys.stderr)
                    continue
                col = client.get_collection(name)
                total = col.count()
                for offset in range(0, total, 500):
                    batch = col.get(limit=500, offset=offset, include=["documents", "metadatas"])
                    for rid, text, meta in zip(batch["ids"], batch["documents"], batch["metadatas"]):
                        out.write(json.dumps({"collection": name, "id": rid, "text": text or "", "metadata": meta or {}}, ensure_ascii=False) + "\n")
                        written += 1
                print(f"{name}: {total} record(s)", file=sys.stderr)
    print(f"Wrote {written} record(s) to {args.out}. Import them with: agento migrate import --from {root} --memory-export {args.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
