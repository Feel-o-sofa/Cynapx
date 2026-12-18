"""Stand-in for torch, used only by tests/embedder-script.test.ts.

A "tensor" here is a list of rows. The vector of a text is
[number of characters, 1.0, 0.0], so a test can see which text it came from.
Set EMBEDDER_STUB_NO_TORCH=1 to make the import fail like a missing torch.
"""
import contextlib
import os
import types

if os.environ.get('EMBEDDER_STUB_NO_TORCH') == '1':
    raise ImportError("No module named 'torch' (stub)")


class Tensor:
    def __init__(self, rows):
        self.rows = rows

    def mean(self, dim):
        assert dim == 1
        return Tensor(self.rows)

    def cpu(self):
        return self

    def tolist(self):
        return [list(r) for r in self.rows]


cuda = types.SimpleNamespace(is_available=lambda: False)


def no_grad():
    return contextlib.nullcontext()


def _normalize(t, p, dim):
    assert p == 2 and dim == 1
    return t


nn = types.SimpleNamespace(functional=types.SimpleNamespace(normalize=_normalize))
