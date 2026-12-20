# Copyright (c) 2026 Cynapx Contributors
# Licensed under the MIT License (MIT).
"""Jina code-embedding sidecar for Cynapx (the `jina-sidecar` provider).

Started by PythonEmbeddingProvider (src/indexer/embedding-manager.ts) with no
arguments. Protocol, one JSON object per line:

  stdout, once:  {"status": "ready", "dim": 896, "device": "cpu"|"cuda"}
                 or {"status": "failed", "error": "..."} and exit code 1
  stdin:         {"id": <number>, "texts": ["...", ...]}  ("text": "..." also accepted)
  stdout:        {"id": <same>, "vectors": [[...], ...]} or {"id": <same>, "error": "..."}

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


def reply(message):
    sys.stdout.write(json.dumps(message) + '\n')
    sys.stdout.flush()


def main():
    # The server writes UTF-8; the default on Windows would be the ANSI code page.
    sys.stdin.reconfigure(encoding='utf-8')

    try:
        import torch
        from transformers import AutoModel, AutoTokenizer

        device = 'cuda' if torch.cuda.is_available() else 'cpu'
        print(f'[*] Initializing ML Sidecar on {device}...', file=sys.stderr)
        tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME, revision=MODEL_REVISION)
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

    reply({'status': 'ready', 'dim': DIMENSIONS, 'device': device})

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
            if not texts:
                reply({'id': request_id, 'vectors': []})
                continue

            with torch.no_grad():
                inputs = tokenizer(texts, padding=True, truncation=True,
                                   return_tensors='pt', max_length=MAX_TOKENS).to(device)
                hidden = model(**inputs).last_hidden_state
                # Mean over the text's own tokens, then L2-normalised. Padding
                # is left out, so a vector does not depend on the other texts
                # in its batch.
                mask = inputs['attention_mask'].unsqueeze(-1).to(hidden.dtype)
                summed = (hidden * mask).sum(dim=1)
                counts = mask.sum(dim=1).clamp(min=1e-9)
                embeddings = torch.nn.functional.normalize(summed / counts, p=2, dim=1)
                vectors = embeddings.cpu().tolist()

            reply({'id': request_id, 'vectors': vectors})
        except Exception as e:
            reply({'id': request_id, 'error': f'{type(e).__name__}: {e}'})


if __name__ == '__main__':
    main()
