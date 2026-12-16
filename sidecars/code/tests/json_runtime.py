"""Probe the installed JSON shim in a fresh interpreter, before any sidecar import."""

from __future__ import annotations

import importlib
import json
import sys
from dataclasses import dataclass
from importlib.metadata import PackageNotFoundError, distribution

import numpy as np


@dataclass
class Chunk:
    """The dataclass, Unicode text and NumPy values the index serializers accept."""

    file_path: str
    content: str


def main() -> None:
    """Check both import orders and the native-extension alias, without sidecar setup."""
    importlib.import_module(sys.argv[1])
    original = importlib.import_module("orjson")
    replacement = importlib.import_module("meteorjson")
    extension = importlib.import_module("orjson.orjson")
    assert original is replacement
    assert extension.dumps is replacement.dumps
    for module in ("semble.index.index", "semble.index.bm25"):
        assert importlib.import_module(module).orjson is replacement
    try:
        distribution("orjson")
    except PackageNotFoundError:
        pass
    else:
        raise AssertionError("the unpatched orjson distribution is installed")
    chunk = Chunk("src/café.py", 'def greet():\n    return "☕"')
    payload = {
        "chunk": chunk,
        "vectors": np.array([[0.25, 0.5]], dtype=np.float32),
        "manifest": {"src/café.py": {"hash": "abc", "size": 42}},
    }
    encoded = original.dumps(payload, option=original.OPT_SERIALIZE_NUMPY)
    decoded = original.loads(encoded)
    assert decoded == json.loads(encoded)
    assert decoded["chunk"]["file_path"] == "src/café.py"
    assert decoded["chunk"]["content"] == chunk.content
    assert decoded["vectors"] == [[0.25, 0.5]]
    sys.stdout.write(json.dumps({"module": original.__name__, "version": original.__version__}))


if __name__ == "__main__":
    main()
