"""Stand-in for transformers, used only by tests/embedder-script.test.ts.

from_pretrained refuses to load remote code or an unpinned revision, so the
test fails if the script stops pinning the model. A text equal to
"__raise__" makes the model raise, to test the error reply.

One token per character. Token j of a text has the hidden state
[j + 1, 1, 0], padding has [100, 100, 100]. A correct masked mean of a text
of n characters is therefore [(n + 1) / 2, 1, 0], whatever else is in the
batch; a mean that counts padding comes out far larger.

The model starts as bfloat16 and refuses to run unless the script has made it
float32 on the CPU and left it alone on a GPU.
"""
import torch

EXPECTED_REVISION = '4db235132dafbe56a8b9c5f59b59795ecf58a4a7'


def _check(name, kwargs):
    if name != 'jinaai/jina-code-embeddings-0.5b':
        raise ValueError(f'unexpected model {name}')
    if kwargs.get('trust_remote_code'):
        raise ValueError('trust_remote_code must not be set')
    if kwargs.get('revision') != EXPECTED_REVISION:
        raise ValueError(f"unpinned revision: {kwargs.get('revision')}")


PADDING = [100.0, 100.0, 100.0]


class _Batch(dict):
    def to(self, device):
        return self


class _Tokenizer:
    def __call__(self, texts, **kwargs):
        assert kwargs.get('padding') is True
        width = max(len(t) for t in texts)
        mask = [[1] * len(t) + [0] * (width - len(t)) for t in texts]
        return _Batch(texts=list(texts), attention_mask=torch.Tensor(mask))


class _Model:
    # As transformers 5 loads the published weights.
    dtype = torch.bfloat16
    device = 'cpu'

    def to(self, device):
        self.device = device
        return self

    def float(self):
        self.dtype = torch.float32
        return self

    def eval(self):
        return self

    def __call__(self, texts, attention_mask):
        expected = torch.float32 if self.device == 'cpu' else torch.bfloat16
        if self.dtype != expected:
            raise RuntimeError(f'model runs as {self.dtype} on {self.device}')
        if '__raise__' in texts:
            raise RuntimeError('stub model failure')
        width = len(attention_mask.data[0])
        hidden = [[[float(j + 1), 1.0, 0.0] if j < len(t) else PADDING for j in range(width)]
                  for t in texts]
        out = type('Output', (), {})()
        out.last_hidden_state = torch.Tensor(hidden)
        return out


class AutoTokenizer:
    @staticmethod
    def from_pretrained(name, **kwargs):
        _check(name, kwargs)
        return _Tokenizer()


class AutoModel:
    @staticmethod
    def from_pretrained(name, **kwargs):
        _check(name, kwargs)
        return _Model()
