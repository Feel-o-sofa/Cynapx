# Copyright (c) 2026 Cynapx Contributors
# Licensed under the MIT License (MIT).
"""Jina code-embedding sidecar for Cynapx (the `jina-sidecar` provider).

Started by PythonEmbeddingProvider (src/indexer/embedding-manager.ts) with no
arguments. Protocol, one JSON object per line:

  stdout, once:  {"status": "ready", "dim": 896, "device": "cpu"|"cuda", "model": "..."}
                 or {"status": "failed", "error": "..."} and exit code 1
  stdin:         {"id": <number>, "texts": ["...", ...], "task": "query"|"document"}
                 ("text": "..." also accepted; no "task" means "document")
  stdout:        {"id": <same>, "vectors": [[...], ...]} or {"id": <same>, "error": "..."}

"model" names the model and how its vectors are made. The server stores it
with each vector and embeds again when it changes, because vectors made
another way are not comparable.

Texts get the model's nl2code instruction: a search text is a query, the
code it should find is a document.

Every reply carries the id of its request, so the server can drop a late reply
to a request it has already given up on. A line that is not valid JSON gets an
error reply without an id. Log lines go to stderr only.

Requirements: Python 3.9+, torch and transformers>=4.53.0
(pip install -r scripts/requirements-ml.txt). The model is downloaded from
Hugging Face on the first start.
"""
import json
import sys

MODEL_NAME = 'jinaai/jina-code-embeddings-0.5b'
# Pinned so that a change to the model repository cannot change what runs here.
# The model is a stock Qwen2 architecture, so no remote code is loaded.
MODEL_REVISION = '4db235132dafbe56a8b9c5f59b59795ecf58a4a7'
DIMENSIONS = 896
MAX_TOKENS = 512
# Texts per model run. A run is as wide as its longest text, so a request is
# run in small groups of similar length instead of padding all to one width.
RUN_SIZE = {'cpu': 8, 'cuda': 32}
# Stored with every vector. Change it whenever the vectors change.
EMBEDDING_ID = f'{MODEL_NAME}@{MODEL_REVISION[:7]} last-token nl2code'
# The model card's instructions for the nl2code task.
PREFIXES = {
    'query': 'Find the most relevant code snippet given the following query:\n',
    'document': 'Candidate code snippet:\n',
}


def reply(message):
    sys.stdout.write(json.dumps(message) + '\n')
    sys.stdout.flush()


def grouped(texts, size):
    """Indexes of the texts in groups of at most `size`, similar lengths together."""
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
    return [order[i:i + size] for i in range(0, len(order), size)]


def main():
    # The server writes UTF-8; the default on Windows would be the ANSI code page.
    sys.stdin.reconfigure(encoding='utf-8')

    try:
        import torch
        from transformers import AutoModel, AutoTokenizer

        device = 'cuda' if torch.cuda.is_available() else 'cpu'
        print(f'[*] Initializing ML Sidecar on {device}...', file=sys.stderr)
        tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME, revision=MODEL_REVISION)
        # Pooling takes each text's last token. With padding on the right a
        # text keeps the positions it has alone, so its vector does not
        # depend on the other texts in its batch; left padding would shift
        # them, because the model numbers positions from the first column.
        tokenizer.padding_side = 'right'
        model = AutoModel.from_pretrained(MODEL_NAME, revision=MODEL_REVISION).to(device)
        if device == 'cpu':
            # The weights are published as bfloat16 and transformers 5 keeps
            # that type. CPUs without bfloat16 instructions then run so slowly
            # that a batch exceeds the server's request timeout.
            model = model.float()
        model.eval()
    except Exception as e:
        reply({'status': 'failed', 'error': f'{type(e).__name__}: {e}'})
        sys.exit(1)

    reply({'status': 'ready', 'dim': DIMENSIONS, 'device': device, 'model': EMBEDDING_ID})

    while True:
        line = sys.stdin.readline()
        if not line:
            break  # the server closed stdin
        if not line.strip():
            continue

        try:
            request = json.loads(line)
        except ValueError as e:
            reply({'error': f'invalid request: {e}'})
            continue
        request_id = request.get('id') if isinstance(request, dict) else None

        try:
            if not isinstance(request, dict):
                raise ValueError('request must be a JSON object')
            texts = request.get('texts')
            if texts is None and 'text' in request:
                texts = [request['text']]
            if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
                raise ValueError('"texts" must be a list of strings')
            task = request.get('task', 'document')
            if not isinstance(task, str) or task not in PREFIXES:
                raise ValueError(f'"task" must be one of {sorted(PREFIXES)}')
            if not texts:
                reply({'id': request_id, 'vectors': []})
                continue

            vectors = [None] * len(texts)
            with torch.no_grad():
                for group in grouped(texts, RUN_SIZE[device]):
                    inputs = tokenizer([PREFIXES[task] + texts[i] for i in group], padding=True, truncation=True,
                                       return_tensors='pt', max_length=MAX_TOKENS).to(device)
                    hidden = model(**inputs).last_hidden_state
                    # Last-token pooling, as the model was trained: the hidden
                    # state of each text's last real token, then L2-normalised.
                    lengths = inputs['attention_mask'].sum(dim=1).tolist()
                    pooled = torch.stack([hidden[row, max(int(n), 1) - 1] for row, n in enumerate(lengths)])
                    embeddings = torch.nn.functional.normalize(pooled, p=2, dim=1)
                    for i, vector in zip(group, embeddings.cpu().tolist()):
                        vectors[i] = vector

            reply({'id': request_id, 'vectors': vectors})
        except Exception as e:
            reply({'id': request_id, 'error': f'{type(e).__name__}: {e}'})


if __name__ == '__main__':
    main()
