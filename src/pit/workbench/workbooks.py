"""Workbooks: named sets of worksheets, kept on the pit so every screen shares them.

A workbook is one JSON document: a name and a list of worksheets, each a
docked layout and the view its panels share. The page owns the meaning of
a worksheet; this module only stores the document and checks its outline.

Workbooks come from two directories. The shipped ones are part of the
package (``workbooks/`` beside this file) and cannot be changed or deleted
from the page, so there is always a known starting point. Saved ones live
in the service's data directory, one file per workbook, named by its id.
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

FORMAT = 1
MAX_BYTES = 512 * 1024
MAX_SHEETS = 40
MAX_NAME = 80
SHIPPED_DIR = Path(__file__).parent / "workbooks"
_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")


class WorkbookError(ValueError):
    """A request the store refuses; the message is shown on the page."""


class WorkbookStore:
    """Shipped (read-only) and saved workbooks, by id."""

    def __init__(self, data_dir: Path, shipped_dir: Path = SHIPPED_DIR) -> None:
        self.data_dir = data_dir
        self.shipped_dir = shipped_dir

    def _path(self, directory: Path, workbook_id: str) -> Path:
        if not _ID.fullmatch(workbook_id):
            raise WorkbookError("a workbook id is lower-case letters, digits and hyphens")
        return directory / f"{workbook_id}.json"

    def _shipped(self, workbook_id: str) -> bool:
        return self._path(self.shipped_dir, workbook_id).is_file()

    def list(self) -> list[dict[str, object]]:
        """Every workbook's id and name: shipped ones first, then saved ones by name."""
        found: dict[str, dict[str, object]] = {}
        for readonly, directory in ((True, self.shipped_dir), (False, self.data_dir)):
            if not directory.is_dir():
                continue
            for path in sorted(directory.glob("*.json")):
                if path.stem in found or not _ID.fullmatch(path.stem):
                    continue
                try:
                    name = str(json.loads(path.read_text(encoding="utf-8"))["name"])
                except (OSError, ValueError, KeyError, TypeError):
                    continue
                found[path.stem] = {"id": path.stem, "name": name, "readonly": readonly}
        return sorted(found.values(), key=lambda item: (not item["readonly"], str(item["name"])))

    def load(self, workbook_id: str) -> dict[str, object] | None:
        """One workbook with its ``id`` and ``readonly`` filled in, or None."""
        for readonly, directory in ((True, self.shipped_dir), (False, self.data_dir)):
            path = self._path(directory, workbook_id)
            if not path.is_file():
                continue
            try:
                document = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None
            if not isinstance(document, dict):
                return None
            return {**document, "id": workbook_id, "readonly": readonly}
        return None

    def save(self, workbook_id: str, document: object) -> None:
        """Write a workbook, replacing any saved one of the same id."""
        path = self._path(self.data_dir, workbook_id)
        if self._shipped(workbook_id):
            raise WorkbookError("a shipped workbook cannot be changed; save it under a new name")
        if not isinstance(document, dict):
            raise WorkbookError("a workbook is a JSON object")
        name = document.get("name")
        sheets = document.get("sheets")
        if not isinstance(name, str) or not name.strip() or len(name) > MAX_NAME:
            raise WorkbookError(f"a workbook needs a name of at most {MAX_NAME} characters")
        if not isinstance(sheets, list) or not 1 <= len(sheets) <= MAX_SHEETS:
            raise WorkbookError(f"a workbook holds 1 to {MAX_SHEETS} worksheets")
        if not all(
            isinstance(sheet, dict) and isinstance(sheet.get("id"), str) for sheet in sheets
        ):
            raise WorkbookError("every worksheet needs an id")
        stored = {
            "format": FORMAT,
            "name": name.strip(),
            "active": document.get("active"),
            "modified_ms": time.time() * 1000.0,
            "sheets": sheets,
        }
        text = json.dumps(stored, indent=1)
        if len(text.encode()) > MAX_BYTES:
            raise WorkbookError("the workbook is too large to save")
        self.data_dir.mkdir(parents=True, exist_ok=True)
        # Written beside the target and moved into place, so a reader never
        # sees half a file.
        scratch = path.with_suffix(".json.tmp")
        scratch.write_text(text, encoding="utf-8")
        os.replace(scratch, path)

    def delete(self, workbook_id: str) -> None:
        """Remove a saved workbook."""
        path = self._path(self.data_dir, workbook_id)
        if self._shipped(workbook_id):
            raise WorkbookError("a shipped workbook cannot be deleted")
        if not path.is_file():
            raise WorkbookError("no such workbook")
        path.unlink()
