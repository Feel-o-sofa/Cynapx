"""Stand-in for transformers, used only by tests/embedder-script.test.ts.

from_pretrained refuses to load remote code or an unpinned revision, so the
test fails if the script stops pinning the model. A text equal to
"__raise__" makes the model raise, to test the error reply.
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


class _Batch(dict):
    def to(self, device):
        return self


class _Tokenizer:
    def __call__(self, texts, **kwargs):
        return _Batch(texts=list(texts))


class _Model:
    def to(self, device):
        return self

    def eval(self):
        return self

    def __call__(self, texts):
        if '__raise__' in texts:
            raise RuntimeError('stub model failure')
        out = type('Output', (), {})()
        out.last_hidden_state = torch.Tensor([[float(len(t)), 1.0, 0.0] for t in texts])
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
