# Phase 41 — the Jina sidecar embeds the way the model was trained (A2)

Approved by the owner as inbox #33 (2026-12-21). Follow-up of inbox #12 (b).

## Why

The sidecar pooled by mean and gave no instruction. The model card (revision `4db2351`) pools by the last token
and gives each nl2code task its own instruction. #12 measured, on 80 description-code pairs of this repository:
mean 0.739, last token 0.770, last token with instructions 0.782 (MRR). The sample was small.

## Change

- `scripts/cynapx_embedder.py`: a request may carry `"task": "query" | "document"` (none means document). Each text
  gets the card's instruction ("Find the most relevant code snippet given the following query:\n" or
  "Candidate code snippet:\n"). The vector is the hidden state of the text's last real token, L2-normalised.
  The tokenizer pads on the right, so a text keeps its positions whatever else is in its batch. The ready message
  names the method: `jinaai/jina-code-embeddings-0.5b@4db2351 last-token nl2code`.
- `src/indexer/embedding-manager.ts`: `EmbeddingRequestOptions.task`, sent to the sidecar; indexing asks for
  `document`. `getModelName()` returns the name the sidecar gave (the old name for a sidecar that gives none).
  A vector is stale when its checksum **or its model name** differs, so a change of method, or of OpenAI/Ollama
  model at the same dimension, embeds again. Before, only the checksum counted and old vectors stayed for good.
- `src/server/tools/search-symbols.ts`: the query is embedded as `query`. A caller's `query_embedding` is used as
  given; the tool description says it must come from the index's model and method.
- OpenAI and Ollama ignore `task`. Not touched: `update-pipeline.ts`, the schema (`embedding_metadata.model_name`
  exists), IPC.

## Compatibility

Script and server ship together. An old server reading a new index still searches (with lower quality) and does
not compare model names, so the two do not embed each other's vectors back and forth. `embedding-manager.ts` is
under `src/indexer`, so an install with sources rebuilds each index once (as in A1). No index measured had stored
vectors (PA, LocalTranslator, Pixlato: 0 rows of `embedding_metadata`): the default `frontier` profile embeds
nothing.

## Verification (2026-12-21)

- Stub model (`tests/fixtures/embedder-stub`): one token per character, token j has state [j+1, 1, 0], padding
  [100, 100, 100], the tokenizer pads left until told otherwise. A text of n characters (instruction included)
  must give [n, 1, 0] alone and in a batch. Tests check each task's instruction, the default and refusal of an
  unknown task.
- TS: search sends `query`, indexing `document`; a real SQLite index embeds again only the vectors of another
  model name or none (both tests fail against the old rule).
- Real model through the sidecar protocol, CPU, a new sample of 80 JSDoc-sentence/function pairs from `src`
  (the #12 sample was not kept): mean 0.911 (69 first), last token with instructions **0.944** (72 first).
  This sample is easier than #12's; both agree on the direction. One 50-text batch: 74.6 s (57.4 s before), under
  the 120 s limit. A text gives the same vector alone and next to a long one (cosine 1.0).
- The pinned tokenizer appends no end-of-text token (checked: the last unmasked id of a short text and of a text cut
  at 512 tokens is a word, not `<|endoftext|>`). The card's own transformers example (`last_token_pool`) does not
  append one either and pools the last unmasked position, as here; its sentence-transformers config sets
  `pooling_mode_lasttoken: true`, `include_prompt: true`.

## Known limits

- A 50-text batch on a slow CPU now has about 45 s of headroom before the 120 s limit.
- Index snippets are signatures and docstrings, not whole functions as in the measurement.
