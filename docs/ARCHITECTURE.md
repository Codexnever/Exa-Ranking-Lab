# Architecture Overview

Exa Ranking Lab is a search-quality observability and evaluation workspace. It tracks ranking change, measures judged relevance on frozen benchmarks, diagnoses document movement across recorded retrieval stages, and compares search strategies. The core rule is that these signals stay separate: ranking drift is an operational signal, not proof that search quality changed.

## Signal flow

```text
search / strategy outputs
  -> immutable snapshots and stage traces
  -> canonical document identity
  -> frozen human benchmark (accepted 0/1/2 judgments)
  -> Metric Policy v1 (nDCG, benchmark Recall, MRR, Hit, Judged Precision, Judgment Coverage)
  -> immutable evaluation runs and run comparison
  -> document movement, stage diagnosis, hard-negative analysis
  -> strategy benchmarking (quality, latency, errors, stage profiles)

ranking drift / algorithm detector runs as parallel operational evidence
```

The system does not combine these signals into a synthetic score or make unsupported causal claims.

## Key concepts

- **Document identity:** which document is compared across snapshots. Canonical identity normalises URL variants such as tracking parameters, fragments, host/protocol differences, and trailing slashes.
- **Content identity:** what result representation was observed at the time, tracked separately from document identity.
- **Position:** where the document ranked, measured independently of identity and content.
- **Drift decomposition:** overall drift is described through content drift, result-set turnover, and rerank drift (positional reordering among content-stable documents). A dominant-cause label describes the strongest observed signal; it is not a root-cause diagnosis.
- **Frozen benchmarks:** accepted human judgments (`0` not relevant, `1` relevant, `2` highly relevant) are frozen so runs stay comparable. Unjudged is not irrelevant.
- **Stage traces:** generic candidate, retrieval, fusion, rerank, and final stages are recorded as observed. Missing stages are not inferred, and diagnosis is descriptive, not causal.
- **Hard negatives:** accepted grade-0 documents with high-prominence, persistence, outranking, or stage-survival evidence. They are candidates for analysis, not automatically training data.

## Storage and providers

- Appwrite stores authentication and persisted application data, including evaluation datasets, judgments, runs, stage traces, and strategies in versioned collections. Provisioning is additive only; see the README.
- Exa provides search. Credentials are normally per user through Settings; `EXA_API_KEY` is an optional deployment default.
- Optional Weaviate storage supports historical analytics and benchmark retrieval. Optional Upstash Redis supports the embedding cache. Optional Gemini, OpenAI, and Cohere credentials enable only their embedding or reranking paths.

## Security boundaries

Evaluation APIs are owner-scoped and reject foreign datasets, runs, traces, and strategies, plus unsupported client authority fields. Canonical keys, metric values, evidence reasons, and severities are calculated on the server. Payloads and list endpoints are bounded, and server API keys remain server-only. See [SECURITY.md](../SECURITY.md).

## Limitations

- A live Appwrite project is required for authenticated runtime and infrastructure smoke tests.
- Strategy outputs may be imported instead of executed natively.
- Comparisons are descriptive and do not claim statistical significance.
- Optional semantic, vector, and notification paths depend on external provider availability.
