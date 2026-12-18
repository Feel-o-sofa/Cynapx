"""Stand-in for transformers, used only by tests/embedder-script.test.ts.

from_pretrained refuses to load remote code or an unpinned revision, so the
test fails if the script stops pinning the model. A text equal to
"__raise__" makes the model raise, to test the error reply.

One token per character. Token j of a text has the hidden state
[j + 1, 1, 0], padding has [100, 100, 100]. A correct masked mean of a text
of n characters is therefore [(n + 1) / 2, 1, 0], whatever else is in the
batch; a mean that counts padding comes out far larger.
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
    def to(self, device):
        return self

    def eval(self):
        return self

    def __call__(self, texts, attention_mask):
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
