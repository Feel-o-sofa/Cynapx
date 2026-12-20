"""Stand-in for torch, used only by tests/embedder-script.test.ts.

Tensor holds nested lists and implements only the operations the sidecar
uses, for the shapes it uses them on: [batch, tokens] masks and
[batch, tokens, hidden] hidden states. normalize is the identity, so a test
can read the pooled values directly.
Set EMBEDDER_STUB_NO_TORCH=1 to make the import fail like a missing torch, and
EMBEDDER_STUB_CUDA=1 to report a GPU.
"""
import contextlib
import os
import types

if os.environ.get('EMBEDDER_STUB_NO_TORCH') == '1':
    raise ImportError("No module named 'torch' (stub)")

float32 = 'float32'
bfloat16 = 'bfloat16'


def _map2(a, b, op):
    """Element-wise op on equal-depth nested lists, broadcasting length-1 lists."""
    if not isinstance(a, list):
        return op(a, b)
    if len(a) == 1 and len(b) != 1:
        a = a * len(b)
    if len(b) == 1 and len(a) != 1:
        b = b * len(a)
    return [_map2(x, y, op) for x, y in zip(a, b)]


class Tensor:
    def __init__(self, data):
        self.data = data
        self.dtype = float32

    def to(self, _device_or_dtype):
        return self

    def unsqueeze(self, dim):
        assert dim == -1
        return Tensor([[[float(v)] for v in row] for row in self.data])

    def __mul__(self, other):
        return Tensor(_map2(self.data, other.data, lambda x, y: x * y))

    def __truediv__(self, other):
        return Tensor(_map2(self.data, other.data, lambda x, y: x / y))

    def sum(self, dim):
        assert dim == 1
        # [batch, tokens, hidden] -> [batch, hidden]
        return Tensor([[sum(col) for col in zip(*rows)] for rows in self.data])

    def clamp(self, min):
        return Tensor([[max(v, min) for v in row] for row in self.data])

    def cpu(self):
        return self

    def tolist(self):
        return [list(row) for row in self.data]


cuda = types.SimpleNamespace(is_available=lambda: os.environ.get('EMBEDDER_STUB_CUDA') == '1')


def no_grad():
    return contextlib.nullcontext()


def _normalize(t, p, dim):
    assert p == 2 and dim == 1
    return t


nn = types.SimpleNamespace(functional=types.SimpleNamespace(normalize=_normalize))
