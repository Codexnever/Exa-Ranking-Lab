"use client";
import { useEffect, useMemo, useState } from "react";
import type {
  EvaluationStrategy,
  StrategyBenchmark,
  StrategyExecution,
  StrategyExecutionSource,
  StrategyType,
  StrategyLatencyType,
} from "@/types/evaluation-strategy";
import type { EvaluationQuery } from "@/types/evaluation";
import type { RankingSnapshot } from "@/types/type";
import type { EvaluationWeaviateBenchmarkResult } from "@/app/services/evaluation/evaluation-weaviate-benchmark-service";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
const metric = (value: number | null | undefined) =>
    value === null || value === undefined ? "Unavailable" : value.toFixed(3),
  ms = (value: number | null) => (value === null ? "Unavailable" : `${value.toFixed(1)} ms`);

export interface RankedExecutionResultInput {
  url: string;
  title?: string;
  score?: number;
  scoreType?: string;
}

export interface StrategyExecutionFormValues {
  strategyId: string;
  evaluationQueryId: string;
  source: StrategyExecutionSource;
  rankedUrls: string;
  requestedResultCount: string;
  latencyMs: string;
  providerMetadata: string;
  resultMetadataByUrl?: Record<string, Omit<RankedExecutionResultInput, "url">>;
}

export function parseRankedResultUrls(value: string) {
  return value
    .split(/\r?\n/)
    .map(url => url.trim())
    .filter(Boolean)
    .map(url => ({ url }));
}

export function buildStrategyExecutionInput(values: StrategyExecutionFormValues) {
  const baseResults = parseRankedResultUrls(values.rankedUrls);
  if (!values.strategyId) throw new Error("Choose a strategy");
  if (!values.evaluationQueryId) throw new Error("Choose a frozen benchmark query");
  if (!baseResults.length) throw new Error("Add at least one ranked result URL");

  const results: RankedExecutionResultInput[] = baseResults.map(({ url }) => {
    const meta = values.resultMetadataByUrl?.[url];
    if (!meta) return { url };
    return {
      url,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.score !== undefined && Number.isFinite(meta.score) ? { score: meta.score } : {}),
      ...(meta.scoreType ? { scoreType: meta.scoreType } : {}),
    };
  });

  const requestedResultCount = values.requestedResultCount.trim()
    ? Number(values.requestedResultCount)
    : undefined;
  if (
    requestedResultCount !== undefined &&
    (!Number.isInteger(requestedResultCount) || requestedResultCount < 1)
  ) {
    throw new Error("Requested result count must be a positive integer");
  }
  const latencyMs = values.latencyMs.trim() ? Number(values.latencyMs) : undefined;
  if (latencyMs !== undefined && (!Number.isFinite(latencyMs) || latencyMs < 0)) {
    throw new Error("Latency must be a non-negative number");
  }

  let providerMetadata: Record<string, unknown> | undefined;
  if (values.providerMetadata.trim()) {
    const parsed: unknown = JSON.parse(values.providerMetadata);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Provider metadata must be a JSON object");
    }
    providerMetadata = parsed as Record<string, unknown>;
  }

  return {
    strategyId: values.strategyId,
    evaluationQueryId: values.evaluationQueryId,
    source: values.source,
    results,
    ...(requestedResultCount === undefined ? {} : { requestedResultCount }),
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
  };
}

export async function submitStrategyExecution(
  values: StrategyExecutionFormValues,
  onCreateExecution: (input: unknown) => Promise<void>,
) {
  const input = buildStrategyExecutionInput(values);
  await onCreateExecution(input);
  return input;
}

function executionTimestamp(execution: StrategyExecution) {
  return new Date(execution.createdAt).getTime();
}

export function latestExecution(
  executions: StrategyExecution[],
  strategyId: string,
  evaluationQueryId: string,
) {
  return executions
    .filter(
      execution =>
        execution.strategyId === strategyId &&
        execution.evaluationQueryId === evaluationQueryId,
    )
    .sort((a, b) => executionTimestamp(b) - executionTimestamp(a))[0];
}

export function missingExecutionCoverage(
  executions: StrategyExecution[],
  strategyIds: string[],
  evaluationQueryIds: string[],
) {
  return strategyIds.flatMap(strategyId =>
    evaluationQueryIds
      .filter(queryId => !latestExecution(executions, strategyId, queryId))
      .map(queryId => ({ strategyId, queryId })),
  );
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function StrategyLab({
  strategies,
  queries,
  executions,
  benchmark,
  onCreate,
  onCreateExecution,
  onBenchmark,
  onLoadSnapshots,
  onWeaviateSearch,
  frozen = true,
  loading,
}: {
  strategies: EvaluationStrategy[];
  queries: EvaluationQuery[];
  executions: StrategyExecution[];
  benchmark?: StrategyBenchmark;
  onCreate: (input: unknown) => Promise<void>;
  onCreateExecution: (input: unknown) => Promise<void>;
  onBenchmark: (input: unknown) => Promise<void>;
  onLoadSnapshots?: (sourceQueryId: string) => Promise<RankingSnapshot[]>;
  onWeaviateSearch?: (
    evaluationQueryId: string,
    limit: number,
  ) => Promise<EvaluationWeaviateBenchmarkResult>;
  frozen?: boolean;
  loading?: boolean;
}) {
  const [name, setName] = useState(""),
    [type, setType] = useState<StrategyType>("external"),
    [latencyType, setLatencyType] = useState<StrategyLatencyType>("end_to_end"),
    [provider, setProvider] = useState(""),
    [model, setModel] = useState(""),
    [description, setDescription] = useState(""),
    [strategyError, setStrategyError] = useState(""),
    [strategyNotice, setStrategyNotice] = useState(""),
    [strategyIds, setStrategyIds] = useState<string[]>([]),
    [queryIds, setQueryIds] = useState<string[]>([]),
    [cutoffs, setCutoffs] = useState<number[]>([5, 10, 50]),
    [selectedExecutionByPair, setSelectedExecutionByPair] = useState<Record<string, string>>({}),
    [displayCutoff, setDisplayCutoff] = useState<number>(10),
    [benchmarkError, setBenchmarkError] = useState(""),
    [executionStrategyId, setExecutionStrategyId] = useState(""),
    [executionQueryId, setExecutionQueryId] = useState(""),
    [executionSource, setExecutionSource] = useState<StrategyExecutionSource>("imported"),
    [requestedResultCount, setRequestedResultCount] = useState(""),
    [executionLatencyMs, setExecutionLatencyMs] = useState(""),
    [rankedUrls, setRankedUrls] = useState(""),
    [resultMetadataByUrl, setResultMetadataByUrl] = useState<
      Record<string, Omit<RankedExecutionResultInput, "url">>
    >({}),
    [providerMetadata, setProviderMetadata] = useState(""),
    [executionError, setExecutionError] = useState(""),
    [executionNotice, setExecutionNotice] = useState(""),
    [snapshots, setSnapshots] = useState<RankingSnapshot[]>([]),
    [selectedSnapshotId, setSelectedSnapshotId] = useState(""),
    [loadingSnapshots, setLoadingSnapshots] = useState(false),
    [importingWeaviate, setImportingWeaviate] = useState(false);

  const activeStrategies = strategies.filter(strategy => strategy.status === "active"),
    archivedCount = strategies.length - activeStrategies.length,
    selectedExecutionQuery = queries.find(query => query.id === executionQueryId),
    selectedCoverage = missingExecutionCoverage(executions, strategyIds, queryIds);

  useEffect(() => {
    if (!selectedExecutionQuery || !onLoadSnapshots) {
      setSnapshots([]);
      setSelectedSnapshotId("");
      return;
    }
    let cancelled = false;
    setLoadingSnapshots(true);
    setSelectedSnapshotId("");
    onLoadSnapshots(selectedExecutionQuery.sourceQueryId)
      .then(all => {
        if (cancelled) return;
        const compatible = all.filter(
          snapshot =>
            !snapshot.metadata.configHash ||
            snapshot.metadata.configHash === selectedExecutionQuery.configHash,
        );
        setSnapshots(compatible);
        setSelectedSnapshotId(compatible[0]?.id ?? "");
      })
      .catch(error => {
        if (!cancelled) {
          setSnapshots([]);
          setExecutionError(
            error instanceof Error ? error.message : "Failed to load compatible snapshots",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSnapshots(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedExecutionQuery, onLoadSnapshots]);

  const parsedUrls = useMemo(() => parseRankedResultUrls(rankedUrls), [rankedUrls]);
  const urlStats = useMemo(() => {
    const seen = new Set<string>();
    let duplicates = 0;
    let invalidCount = 0;
    let withMetadata = 0;
    for (const { url } of parsedUrls) {
      if (!isHttpUrl(url)) invalidCount++;
      if (seen.has(url)) duplicates++;
      else seen.add(url);
      if (resultMetadataByUrl[url]) withMetadata++;
    }
    return { total: parsedUrls.length, duplicates, invalidCount, withMetadata };
  }, [parsedUrls, resultMetadataByUrl]);

  const ambiguousExecutions = strategyIds.flatMap(strategyId =>
    queryIds
      .map(queryId => ({
        strategyId,
        queryId,
        matching: executions
          .filter(e => e.strategyId === strategyId && e.evaluationQueryId === queryId)
          .sort((a, b) => executionTimestamp(b) - executionTimestamp(a)),
      }))
      .filter(item => item.matching.length > 1),
  );

  const executionSelections = ambiguousExecutions
    .map(item => {
      const pairKey = `${item.strategyId}:${item.queryId}`;
      const chosenId = selectedExecutionByPair[pairKey];
      const chosen =
        (chosenId ? item.matching.find(execution => execution.id === chosenId) : undefined) ??
        item.matching[0];
      return chosen
        ? {
            strategyId: item.strategyId,
            evaluationQueryId: item.queryId,
            executionId: chosen.id,
          }
        : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const availableBenchmarkCutoffs = benchmark?.cutoffs?.length ? benchmark.cutoffs : [10];
  const activeDisplayCutoff = availableBenchmarkCutoffs.includes(displayCutoff)
    ? displayCutoff
    : availableBenchmarkCutoffs.includes(10)
      ? 10
      : availableBenchmarkCutoffs[0];

  function importFromSnapshot() {
    const snapshot = snapshots.find(item => item.id === selectedSnapshotId);
    if (!snapshot) return;
    setExecutionError("");
    setExecutionNotice("");
    const meta: Record<string, Omit<RankedExecutionResultInput, "url">> = {};
    const urls: string[] = [];
    for (const result of snapshot.results) {
      if (!result?.url) continue;
      urls.push(result.url);
      meta[result.url] = {
        ...(result.title ? { title: result.title.slice(0, 1000) } : {}),
        ...(typeof result.score === "number" && Number.isFinite(result.score)
          ? { score: result.score }
          : {}),
      };
    }
    setRankedUrls(urls.join("\n"));
    setResultMetadataByUrl(meta);
    setExecutionSource("imported");
    setRequestedResultCount(
      String(selectedExecutionQuery?.filters?.numResults || urls.length || ""),
    );
    const responseMs = Number(snapshot.metadata?.responseTime);
    if (Number.isFinite(responseMs) && responseMs > 0) {
      setExecutionLatencyMs(String(responseMs));
    } else {
      setExecutionLatencyMs("");
    }
    setExecutionNotice(
      `Imported ${urls.length} result${urls.length === 1 ? "" : "s"} from snapshot (${new Date(snapshot.timestamp).toLocaleString()}). Review and click Save Execution.`,
    );
  }

  async function importFromWeaviate() {
    if (!selectedExecutionQuery || !onWeaviateSearch) return;
    setExecutionError("");
    setExecutionNotice("");
    setImportingWeaviate(true);
    try {
      const requested = Number(requestedResultCount);
      const rawLimit =
        Number.isInteger(requested) && requested >= 1
          ? requested
          : selectedExecutionQuery.filters?.numResults || 10;
      const limit = Math.min(100, Math.max(1, rawLimit));
      const startedAt = performance.now();
      const response = await onWeaviateSearch(selectedExecutionQuery.id, limit);
      const elapsedMs = Math.round(performance.now() - startedAt);
      const meta: Record<string, Omit<RankedExecutionResultInput, "url">> = {};
      const urls: string[] = [];
      for (const hit of response.results) {
        if (!hit?.url) continue;
        urls.push(hit.url);
        meta[hit.url] = {
          ...(hit.title ? { title: hit.title.slice(0, 1000) } : {}),
          ...(typeof hit.similarity === "number" && Number.isFinite(hit.similarity)
            ? { score: hit.similarity, scoreType: "cosine_similarity" }
            : {}),
        };
      }
      const serverTiming = response.timing;
      const recordedLatencyMs = serverTiming?.searchTotalMs ?? elapsedMs;
      setRankedUrls(urls.join("\n"));
      setResultMetadataByUrl(meta);
      setExecutionSource("native");
      setRequestedResultCount(String(limit));
      setExecutionLatencyMs(String(recordedLatencyMs));
      setProviderMetadata(
        JSON.stringify({
          timingSource: serverTiming ? "server" : "browser_fallback",
          ...(serverTiming
            ? {
                embeddingMs: serverTiming.embeddingMs,
                weaviateSearchMs: serverTiming.weaviateSearchMs,
                searchTotalMs: serverTiming.searchTotalMs,
              }
            : {}),
          browserRoundTripMs: elapsedMs,
          sourceSnapshotCount: response.sourceSnapshotIds.length,
        }),
      );
      setExecutionNotice(
        serverTiming
          ? `Loaded ${urls.length} Weaviate result${urls.length === 1 ? "" : "s"} across ${response.sourceSnapshotIds.length} frozen snapshot${response.sourceSnapshotIds.length === 1 ? "" : "s"} — server search: ${serverTiming.searchTotalMs} ms (embed ${serverTiming.embeddingMs} ms + gRPC ${serverTiming.weaviateSearchMs} ms; browser RTT ${elapsedMs} ms). Review and click Save Execution.`
          : `Loaded ${urls.length} Weaviate result${urls.length === 1 ? "" : "s"} across ${response.sourceSnapshotIds.length} frozen snapshot${response.sourceSnapshotIds.length === 1 ? "" : "s"} (${elapsedMs} ms browser RTT). Review and click Save Execution.`,
      );
    } catch (error) {
      setExecutionError(
        error instanceof Error ? error.message : "Failed to run Weaviate benchmark search",
      );
    } finally {
      setImportingWeaviate(false);
    }
  }

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-3xl font-bold">Strategy Lab</h1>
        <p className="text-muted-foreground">
          Compare quality, latency, hard-negative behavior, and available stage evidence on one
          frozen benchmark. No combined score or universal “best” claim is produced.
        </p>
      </header>
      {!frozen && (
        <Alert variant="destructive">
          <AlertDescription>
            This dataset is still a draft. Freeze it in the Evaluation workspace before saving
            strategy executions or running benchmarks.
          </AlertDescription>
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Register Strategy</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 md:grid-cols-3">
            <Input
              aria-label="Strategy provider"
              value={provider}
              onChange={event => setProvider(event.target.value)}
              placeholder="Provider (optional), e.g. Exa, Weaviate"
            />
            <Input
              aria-label="Strategy model"
              value={model}
              onChange={event => setModel(event.target.value)}
              placeholder="Model (optional), e.g. gemini-embedding-2-preview"
            />
            <Input
              aria-label="Strategy description"
              value={description}
              onChange={event => setDescription(event.target.value)}
              placeholder="Description (optional)"
            />
          </div>
          <div className="grid gap-3 md:grid-cols-4">
            <Input
              aria-label="Strategy name"
              value={name}
              onChange={event => setName(event.target.value)}
              placeholder="Strategy name"
            />
            <Select value={type} onValueChange={value => setType(value as StrategyType)}>
              <SelectTrigger aria-label="Strategy type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["keyword", "dense", "hybrid", "reranked", "external", "custom"].map(value => (
                  <SelectItem value={value} key={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={latencyType}
              onValueChange={value => setLatencyType(value as StrategyLatencyType)}
            >
              <SelectTrigger aria-label="Latency type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["end_to_end", "retrieval_only", "rerank_only", "custom"].map(value => (
                  <SelectItem value={value} key={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              disabled={!name.trim() || loading}
              onClick={async () => {
                setStrategyError("");
                setStrategyNotice("");
                try {
                  await onCreate({
                    name: name.trim(),
                    type,
                    latencyType,
                    ...(provider.trim() ? { provider: provider.trim() } : {}),
                    ...(model.trim() ? { model: model.trim() } : {}),
                    ...(description.trim() ? { description: description.trim() } : {}),
                    configuration: {},
                  });
                  setName("");
                  setProvider("");
                  setModel("");
                  setDescription("");
                  setStrategyNotice("Strategy registered.");
                } catch (error) {
                  setStrategyError(
                    error instanceof Error ? error.message : "Failed to register strategy",
                  );
                }
              }}
            >
              Create Strategy
            </Button>
          </div>
          {strategyError && (
            <Alert variant="destructive">
              <AlertDescription>{strategyError}</AlertDescription>
            </Alert>
          )}
          {strategyNotice && (
            <Alert>
              <AlertDescription>{strategyNotice}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Strategy Executions</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-3 md:grid-cols-2">
            <Select value={executionStrategyId} onValueChange={setExecutionStrategyId}>
              <SelectTrigger aria-label="Execution strategy">
                <SelectValue placeholder="Choose strategy" />
              </SelectTrigger>
              <SelectContent>
                {activeStrategies.map(strategy => (
                  <SelectItem value={strategy.id} key={strategy.id}>
                    {strategy.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={executionQueryId} onValueChange={setExecutionQueryId}>
              <SelectTrigger aria-label="Execution benchmark query">
                <SelectValue placeholder="Choose frozen benchmark query" />
              </SelectTrigger>
              <SelectContent>
                {queries.map(query => (
                  <SelectItem value={query.id} key={query.id}>
                    {query.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={executionSource}
              onValueChange={value => setExecutionSource(value as StrategyExecutionSource)}
            >
              <SelectTrigger aria-label="Execution source">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="imported">Imported</SelectItem>
                <SelectItem value="native">Native</SelectItem>
              </SelectContent>
            </Select>
            <Input
              aria-label="Requested result count"
              type="number"
              min={1}
              value={requestedResultCount}
              onChange={event => setRequestedResultCount(event.target.value)}
              placeholder="Requested result count (optional)"
            />
            <Input
              aria-label="Execution latency in milliseconds"
              type="number"
              min={0}
              step="any"
              value={executionLatencyMs}
              onChange={event => setExecutionLatencyMs(event.target.value)}
              placeholder="Latency in ms (optional)"
            />
            <Input
              aria-label="Provider metadata"
              value={providerMetadata}
              onChange={event => setProviderMetadata(event.target.value)}
              placeholder='Provider metadata JSON (optional), e.g. {"region":"us"}'
            />
          </div>
          {(onLoadSnapshots || onWeaviateSearch) && (
            <div className="space-y-3 rounded-md border bg-muted/30 p-3">
              <p className="text-sm font-medium">Quick import (skip manual URL copy/paste)</p>
              {!selectedExecutionQuery ? (
                <p className="text-xs text-muted-foreground">
                  Choose a frozen benchmark query above to import results from a compatible snapshot
                  or run Weaviate benchmark search.
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  {onLoadSnapshots && (
                    <>
                      <Select
                        value={selectedSnapshotId}
                        onValueChange={setSelectedSnapshotId}
                        disabled={loadingSnapshots || snapshots.length === 0}
                      >
                        <SelectTrigger
                          aria-label="Import from snapshot"
                          className="w-full sm:w-[320px]"
                        >
                          <SelectValue
                            placeholder={
                              loadingSnapshots
                                ? "Loading snapshots..."
                                : snapshots.length === 0
                                  ? "No compatible snapshots"
                                  : "Choose snapshot"
                            }
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {snapshots.map(snapshot => (
                            <SelectItem value={snapshot.id} key={snapshot.id}>
                              {new Date(snapshot.timestamp).toLocaleString()} ·{" "}
                              {snapshot.results.length} results
                              {snapshot.metadata?.configHash ? " · Verified" : ""}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={!selectedSnapshotId || loadingSnapshots || loading}
                        onClick={importFromSnapshot}
                      >
                        Import Snapshot Results
                      </Button>
                    </>
                  )}
                  {onWeaviateSearch && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!frozen || importingWeaviate || loading}
                      onClick={importFromWeaviate}
                    >
                      {importingWeaviate
                        ? "Running Weaviate search..."
                        : "Run Weaviate Benchmark Search"}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          <Textarea
            aria-label="Ranked result URLs"
            value={rankedUrls}
            onChange={event => setRankedUrls(event.target.value)}
            placeholder={"One URL per line, in ranking order\nhttps://example.com/result-1\nhttps://example.com/result-2"}
            rows={8}
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
            <span>
              Line order defines ranking. The server derives ranks, canonical URLs, and document
              identities.
            </span>
            {urlStats.total > 0 && (
              <span className="font-medium text-foreground">
                {urlStats.total} URL{urlStats.total === 1 ? "" : "s"}
                {urlStats.withMetadata > 0 ? ` (${urlStats.withMetadata} with title/score)` : ""}
                {urlStats.duplicates > 0 ? ` · ${urlStats.duplicates} duplicate(s)` : ""}
                {urlStats.invalidCount > 0 ? ` · ${urlStats.invalidCount} invalid URL(s)` : ""}
              </span>
            )}
          </div>
          {executionError && (
            <Alert variant="destructive">
              <AlertDescription>{executionError}</AlertDescription>
            </Alert>
          )}
          {executionNotice && (
            <Alert>
              <AlertDescription>{executionNotice}</AlertDescription>
            </Alert>
          )}
          <Button
            disabled={
              !frozen ||
              loading ||
              !executionStrategyId ||
              !executionQueryId ||
              parsedUrls.length === 0
            }
            onClick={async () => {
              try {
                setExecutionError("");
                setExecutionNotice("");
                await submitStrategyExecution(
                  {
                    strategyId: executionStrategyId,
                    evaluationQueryId: executionQueryId,
                    source: executionSource,
                    rankedUrls,
                    requestedResultCount,
                    latencyMs: executionLatencyMs,
                    providerMetadata,
                    resultMetadataByUrl,
                  },
                  onCreateExecution,
                );
                setRankedUrls("");
                setResultMetadataByUrl({});
                setRequestedResultCount("");
                setExecutionLatencyMs("");
                setProviderMetadata("");
                setExecutionNotice("Strategy execution saved.");
              } catch (error) {
                setExecutionError(
                  error instanceof Error ? error.message : "Strategy execution creation failed",
                );
              }
            }}
          >
            Save Execution
          </Button>
          <div className="space-y-3">
            <strong>Execution coverage</strong>
            {activeStrategies.flatMap(strategy =>
              queries.map(query => {
                const matching = executions.filter(
                    execution =>
                      execution.strategyId === strategy.id &&
                      execution.evaluationQueryId === query.id,
                  ),
                  latest = latestExecution(executions, strategy.id, query.id);
                return (
                  <div className="rounded-md border p-3 text-sm" key={`${strategy.id}-${query.id}`}>
                    <p className="font-medium">
                      {strategy.name} × {query.name}
                    </p>
                    {latest ? (
                      <>
                        <p className="text-green-700">Execution available</p>
                        <p>
                          {matching.length} saved execution{matching.length === 1 ? "" : "s"}
                        </p>
                        <p>
                          Latest: {latest.resultCount} results · {latest.source} ·{" "}
                          {latest.latencyMs === null ? "latency unavailable" : `${latest.latencyMs} ms`}
                        </p>
                      </>
                    ) : (
                      <p className="text-muted-foreground">No execution yet</p>
                    )}
                  </div>
                );
              }),
            )}
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Benchmark Selector</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <strong>Strategies (2–10)</strong>
            {activeStrategies.length === 0 && (
              <p className="text-sm text-muted-foreground">No active strategies registered yet.</p>
            )}
            {activeStrategies.map(strategy => (
              <label className="flex gap-2" key={strategy.id}>
                <Checkbox
                  checked={strategyIds.includes(strategy.id)}
                  onCheckedChange={checked =>
                    setStrategyIds(ids =>
                      checked ? [...ids, strategy.id] : ids.filter(id => id !== strategy.id),
                    )
                  }
                />
                {strategy.name} · {strategy.type}
                {strategy.provider ? ` · ${strategy.provider}` : ""}
                {strategy.model ? ` (${strategy.model})` : ""} · config{" "}
                {strategy.configHash.slice(0, 8)}
              </label>
            ))}
            {archivedCount > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {archivedCount} archived strateg{archivedCount === 1 ? "y is" : "ies are"} hidden
                from benchmarking.
              </p>
            )}
          </div>
          <div>
            <strong>Frozen benchmark queries</strong>
            {queries.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No frozen benchmark queries are available.
              </p>
            )}
            {queries.map(query => (
              <label className="flex gap-2" key={query.id}>
                <Checkbox
                  checked={queryIds.includes(query.id)}
                  onCheckedChange={checked =>
                    setQueryIds(ids =>
                      checked ? [...ids, query.id] : ids.filter(id => id !== query.id),
                    )
                  }
                />
                {query.name}
              </label>
            ))}
          </div>
          <div>
            <strong>Cutoffs</strong>
            <div className="mt-1 flex flex-wrap gap-4">
              {[5, 10, 50].map(k => (
                <label className="flex items-center gap-2 text-sm" key={k}>
                  <Checkbox
                    checked={cutoffs.includes(k)}
                    onCheckedChange={checked =>
                      setCutoffs(current =>
                        checked
                          ? [...new Set([...current, k])].sort((a, b) => a - b)
                          : current.filter(value => value !== k),
                      )
                    }
                  />
                  @{k}
                </label>
              ))}
            </div>
          </div>
          {selectedCoverage.length > 0 && (
            <div className="rounded-md border border-amber-500 p-3 text-sm" role="status">
              <strong>Missing execution:</strong>
              {selectedCoverage.map(item => (
                <p key={`${item.strategyId}-${item.queryId}`}>
                  {strategies.find(strategy => strategy.id === item.strategyId)?.name} ×{" "}
                  {queries.find(query => query.id === item.queryId)?.name}
                </p>
              ))}
            </div>
          )}
          {ambiguousExecutions.length > 0 && (
            <div className="space-y-3 rounded-md border p-3 text-sm" role="status">
              <p className="text-muted-foreground">
                {ambiguousExecutions.length} selected pair
                {ambiguousExecutions.length === 1 ? " has" : "s have"} multiple saved executions —
                choose which execution to benchmark (defaults to latest):
              </p>
              {ambiguousExecutions.map(item => {
                const pairKey = `${item.strategyId}:${item.queryId}`;
                const selectedId = selectedExecutionByPair[pairKey] ?? item.matching[0]?.id ?? "";
                const strategyName =
                  strategies.find(strategy => strategy.id === item.strategyId)?.name ??
                  item.strategyId;
                const queryName =
                  queries.find(query => query.id === item.queryId)?.name ?? item.queryId;
                return (
                  <div
                    key={pairKey}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="font-medium">
                      {strategyName} × {queryName}
                    </span>
                    <Select
                      value={selectedId}
                      onValueChange={value =>
                        setSelectedExecutionByPair(current => ({ ...current, [pairKey]: value }))
                      }
                    >
                      <SelectTrigger
                        aria-label={`Choose execution for ${strategyName} and ${queryName}`}
                        className="w-full sm:w-[340px]"
                      >
                        <SelectValue placeholder="Choose execution" />
                      </SelectTrigger>
                      <SelectContent>
                        {item.matching.map((execution, idx) => (
                          <SelectItem value={execution.id} key={execution.id}>
                            {idx === 0 ? "[Latest] " : ""}
                            {new Date(execution.createdAt).toLocaleString()} ·{" "}
                            {execution.resultCount} results · {execution.source} ·{" "}
                            {execution.latencyMs === null ? "no latency" : `${execution.latencyMs} ms`}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                );
              })}
            </div>
          )}
          {benchmarkError && (
            <Alert variant="destructive">
              <AlertDescription>{benchmarkError}</AlertDescription>
            </Alert>
          )}
          <Button
            disabled={
              !frozen ||
              loading ||
              strategyIds.length < 2 ||
              !queryIds.length ||
              cutoffs.length === 0 ||
              selectedCoverage.length > 0
            }
            onClick={async () => {
              setBenchmarkError("");
              try {
                await onBenchmark({
                  strategyIds,
                  evaluationQueryIds: queryIds,
                  cutoffs,
                  ...(executionSelections.length ? { executionSelections } : {}),
                });
              } catch (error) {
                setBenchmarkError(
                  error instanceof Error ? error.message : "Strategy benchmark failed",
                );
              }
            }}
          >
            Run Strategy Benchmark
          </Button>
        </CardContent>
      </Card>
      {benchmark && (
        <>
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle>{benchmark.leaderboardLabel}</CardTitle>
              {availableBenchmarkCutoffs.length > 1 && (
                <div className="flex items-center gap-1" role="group" aria-label="Leaderboard cutoff">
                  {availableBenchmarkCutoffs.map(k => (
                    <Button
                      key={k}
                      type="button"
                      size="sm"
                      variant={activeDisplayCutoff === k ? "default" : "outline"}
                      onClick={() => setDisplayCutoff(k)}
                    >
                      @{k}
                    </Button>
                  ))}
                </div>
              )}
            </CardHeader>
            <CardContent className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    <th>Strategy</th>
                    <th>nDCG@{activeDisplayCutoff}</th>
                    <th>Recall@{activeDisplayCutoff}</th>
                    <th>MRR</th>
                    <th>Hit@{activeDisplayCutoff}</th>
                    <th>Precision@{activeDisplayCutoff}</th>
                    <th>Coverage@{activeDisplayCutoff}</th>
                    <th>Mean latency</th>
                    <th>p95 latency</th>
                    <th>Hard negatives</th>
                    <th>Stage evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {benchmark.leaderboardStrategyIds.map(id => {
                    const result = benchmark.results.find(item => item.strategy.id === id);
                    if (!result) return null;
                    const atK = result.aggregate.byCutoff.find(
                      item => item.cutoff === activeDisplayCutoff,
                    );
                    return (
                      <tr key={id}>
                        <td>{result.strategy.name}</td>
                        <td>{metric(atK?.meanNdcg.value)}</td>
                        <td>{metric(atK?.meanBenchmarkRecall.value)}</td>
                        <td>{metric(result.aggregate.mrr.value)}</td>
                        <td>{metric(atK?.meanHit.value)}</td>
                        <td>{metric(atK?.meanJudgedPrecision.value)}</td>
                        <td>{metric(atK?.meanJudgmentCoverage.value)}</td>
                        <td>{ms(result.latency.mean)}</td>
                        <td>{ms(result.latency.p95)}</td>
                        <td>{result.errors.hardNegativeCandidateCount}</td>
                        <td>{result.stage.available ? "Available" : "Unavailable"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </CardContent>
          </Card>
          {benchmark.comparisons.map(comparison => (
            <Card key={`${comparison.strategyAId}-${comparison.strategyBId}`}>
              <CardHeader>
                <CardTitle>
                  Pairwise: {strategies.find(s => s.id === comparison.strategyAId)?.name} vs{" "}
                  {strategies.find(s => s.id === comparison.strategyBId)?.name}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p>
                  Wins {comparison.wins} · Losses {comparison.losses} · Ties {comparison.ties} ·
                  Unavailable {comparison.unavailable}
                </p>
                <p>
                  Mean quality delta: {metric(comparison.metricDelta)} · Latency delta:{" "}
                  {ms(comparison.latencyDeltaMs)} · Hard-negative difference:{" "}
                  {comparison.hardNegativeDelta}
                </p>
                {comparison.warnings.map(warning => (
                  <p key={warning}>{warning}</p>
                ))}
                <div className="grid gap-3 md:grid-cols-2">
                  <div>
                    <strong>Biggest wins</strong>
                    {comparison.largestWins.map(item => (
                      <p key={item.evaluationQueryId}>
                        {item.queryText}: {metric(item.before)} → {metric(item.after)} (
                        {item.delta !== null && item.delta >= 0 ? "+" : ""}
                        {metric(item.delta)})
                      </p>
                    ))}
                  </div>
                  <div>
                    <strong>Biggest regressions</strong>
                    {comparison.largestLosses.map(item => (
                      <p key={item.evaluationQueryId}>
                        {item.queryText}: {metric(item.before)} → {metric(item.after)} (
                        {metric(item.delta)})
                      </p>
                    ))}
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </>
      )}
    </div>
  );
}
