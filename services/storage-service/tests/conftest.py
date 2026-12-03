"""Make ``import app`` work for every test, whatever order files are collected in.

Some test files insert the service directory into sys.path themselves; the
rest relied on one of those being collected first.
"""

import os
import sys

_SERVICE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _SERVICE_DIR not in sys.path:
    sys.path.insert(0, _SERVICE_DIR)
