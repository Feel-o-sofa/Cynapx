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


class Tensor:
    def __init__(self, data):
        self.data = data
        self.dtype = float32

    def to(self, _device_or_dtype):
        return self

    def sum(self, dim):
        # [batch, tokens] -> [batch]
        assert dim == 1 and not isinstance(self.data[0][0], list)
        return Tensor([sum(row) for row in self.data])

    def __getitem__(self, index):
        # hidden[i, j] on [batch, tokens, hidden] -> [hidden]
        i, j = index
        assert isinstance(i, int) and isinstance(j, int)
        if not 0 <= j < len(self.data[i]):
            raise IndexError(f'token {j} out of range')
        return Tensor(list(self.data[i][j]))

    def cpu(self):
        return self

    def tolist(self):
        return [list(v) if isinstance(v, list) else v for v in self.data]


def stack(tensors):
    return Tensor([t.data for t in tensors])


cuda = types.SimpleNamespace(is_available=lambda: os.environ.get('EMBEDDER_STUB_CUDA') == '1')


def no_grad():
    return contextlib.nullcontext()


def _normalize(t, p, dim):
    assert p == 2 and dim == 1
    return t


nn = types.SimpleNamespace(functional=types.SimpleNamespace(normalize=_normalize))
