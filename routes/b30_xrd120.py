"""Backward-compatible module alias; implementation lives in tools.b30_xrd120."""
import sys
import tools.b30_xrd120 as _mod

sys.modules[__name__] = _mod
if "routes" in sys.modules:
    setattr(sys.modules["routes"], "b30_xrd120", _mod)
