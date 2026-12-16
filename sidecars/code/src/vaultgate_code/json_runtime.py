"""Verify the JSON runtime before serving or accepting a staged installation."""

from __future__ import annotations

import sys
from importlib import import_module, metadata


class JsonRuntimeError(RuntimeError):
    """The unpatched distribution is installed, or its replacement shim is unavailable."""


def verify() -> None:
    """Require the original distribution to be absent and its import to use meteorjson.

    The shim can hide an installed original on import, so module identity alone cannot
    detect a resolving pip install that brought the vulnerable distribution back.
    """
    try:
        metadata.distribution("orjson")
    except metadata.PackageNotFoundError:
        pass
    else:
        raise JsonRuntimeError("the unpatched orjson distribution must not be installed")
    try:
        legacy = import_module("orjson")
        replacement = import_module("meteorjson")
    except ImportError as error:
        raise JsonRuntimeError("the meteorjson compatibility shim is unavailable") from error
    if legacy.__name__ != "meteorjson" or legacy is not replacement:
        raise JsonRuntimeError("orjson must resolve to the meteorjson module")


def main() -> int:
    """Check a freshly installed venv before the installer activates it."""
    try:
        verify()
    except JsonRuntimeError as error:
        sys.stderr.write(f"vaultgate-code: {error}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
