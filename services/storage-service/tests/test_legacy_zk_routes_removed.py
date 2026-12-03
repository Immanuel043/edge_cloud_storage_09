"""Storage-service no longer stores ZK files; their legacy routes must not be registered.

They read columns dropped by the separate-ZK migration (AttributeError -> 500), and the
share chunk route served ciphertext without counting downloads.
"""

import ast
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "app"


def _paths(module):
    """Route paths from @router.<method>("...") decorators (no import: avoids slowapi stubs)."""
    tree = ast.parse((APP / "routers" / f"{module}.py").read_text())
    return {
        d.args[0].value
        for n in ast.walk(tree)
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
        for d in n.decorator_list
        if isinstance(d, ast.Call)
        and isinstance(d.func, ast.Attribute)
        and isinstance(d.func.value, ast.Name)
        and d.func.value.id == "router"
        and d.args
        and isinstance(d.args[0], ast.Constant)
    }


def test_share_zk_routes_removed():
    paths = _paths("storage")
    assert "/share/{share_token}" in paths  # sanity: parser finds routes
    assert not any(p.endswith("/zk-info") for p in paths)
    assert not any("/share/{share_token}/chunk/" in p for p in paths)


def test_file_zk_routes_removed():
    assert not any("/zk/" in p for p in _paths("files"))


def test_preview_placeholder_helper_defined_before_use():
    """get_file_preview called _return_placeholder before defining it (UnboundLocalError)."""
    tree = ast.parse((APP / "routers" / "files.py").read_text())
    fn = next(
        n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "get_file_preview"
    )
    defined = next(
        n.lineno
        for n in ast.walk(fn)
        if isinstance(n, ast.AsyncFunctionDef) and n.name == "_return_placeholder"
    )
    first_call = min(
        n.lineno
        for n in ast.walk(fn)
        if isinstance(n, ast.Call)
        and isinstance(n.func, ast.Name)
        and n.func.id == "_return_placeholder"
    )
    assert defined < first_call
