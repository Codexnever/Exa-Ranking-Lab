"use client";
import { useCallback, useEffect, useRef, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, BarChart3, Copy, Loader2, Lock, Save, Plus } from "lucide-react";
import Link from "next/link";
import { evaluationApi } from "@/lib/evaluation-api";
import type {
  EvaluationDatasetDetail,
  EvaluationQueryJudgments,
  RelevanceGrade,
} from "@/types/evaluation";
import type { QueryConfig, RankingSnapshot } from "@/types/type";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FreezeReadiness } from "@/components/evaluation/FreezeReadiness";
import { JudgmentResultList } from "@/components/evaluation/JudgmentResultList";
import { ConflictReview } from "@/components/evaluation/ConflictReview";
import { EvaluationMetricsPanel } from "@/components/evaluation/EvaluationMetricsPanel";
import type { EvaluationMetricsResponse } from "@/app/services/evaluation/metrics/types";
import type { EvaluationRun, EvaluationRunSummary } from "@/types/evaluation-runs";
import { EvaluationHistory } from "@/components/evaluation/EvaluationHistory";
import { EvaluationRunComparison } from "@/components/evaluation/EvaluationRunComparison";
import type { EvaluationRunComparison as RunComparison } from "@/types/evaluation-comparison";
import { canonicalizeDocumentUrl } from "@/utils/canonicalize-url-policy";
import { StageTraceInspector } from "@/components/evaluation/StageTraceInspector";
import type {
  EvaluationExecutionTrace,
  EvaluationStageTraceSummary,
} from "@/types/evaluation-stage-trace";
import type { StageDiagnosisResult } from "@/types/evaluation-stage-diagnosis";
import type { HardNegativeAnalysis as HardNegativeResult } from "@/types/evaluation-hard-negatives";
import { HardNegativeAnalysis } from "@/components/evaluation/HardNegativeAnalysis";

export default function EvaluationWorkspace() {
  const { datasetVersionId: id } = useParams<{ datasetVersionId: string }>();
  const router = useRouter();
  const [detail, setDetail] = useState<EvaluationDatasetDetail>();
  const [operational, setOperational] = useState<QueryConfig[]>([]);
  const [selectedOps, setSelectedOps] = useState<string[]>([]);
  const [selectedQueryId, setSelectedQueryId] = useState("");
  const [snapshots, setSnapshots] = useState<RankingSnapshot[]>([]);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState("");
  const [metricSelections, setMetricSelections] = useState<Record<string, string>>({});
  const [metricResult, setMetricResult] = useState<EvaluationMetricsResponse>();
  const [runHistory, setRunHistory] = useState<EvaluationRunSummary[]>([]);
  const [selectedRun, setSelectedRun] = useState<EvaluationRun>();
  const [beforeRunId, setBeforeRunId] = useState("");
  const [afterRunId, setAfterRunId] = useState("");
  const [comparison, setComparison] = useState<RunComparison>();
  const [comparisonError, setComparisonError] = useState("");
  const [stageTraces, setStageTraces] = useState<EvaluationStageTraceSummary[]>([]);
  const [selectedTrace, setSelectedTrace] = useState<EvaluationExecutionTrace>();
  const [stageDiagnosis, setStageDiagnosis] = useState<StageDiagnosisResult>();
  const [hardNegatives, setHardNegatives] = useState<HardNegativeResult>();
  const [judgmentData, setJudgmentData] = useState<EvaluationQueryJudgments>();
 
  const [queryProgress, setQueryProgress] = useState<
    Record<string, { accepted: number; conflicted: number }>
  >({});
  const [drafts, setDrafts] = useState<Record<string, RelevanceGrade>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [viewingBusy, setViewingBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const selectedQuery = detail?.queries.find(q => q.id === selectedQueryId);
  const selectedSourceQueryId = selectedQuery?.sourceQueryId;
  const selectedConfigHash = selectedQuery?.configHash;
  const selectedSnapshot = snapshots.find(s => s.id === selectedSnapshotId);
  const frozen = detail?.dataset.status === "frozen";
  const metricSelectionsRef = useRef(metricSelections);
  metricSelectionsRef.current = metricSelections;

  // FIX (double-fetch on mount):
  // Previously `refresh` had `selectedQueryId` in its dependency array, and read it
  // to decide whether to set the initial selection. On first mount, `selectedQueryId`
  // was "" → refresh() ran → it set `selectedQueryId` for the first time → that state
  // change gave `refresh` a brand-new function identity (since it depended on
  // `selectedQueryId`) → the `useEffect([refresh])` below saw a new `refresh` and
  // fired a second time → the whole detail + judgments fetch ran twice on every
  // mount. Using a functional state update (`current => current || ...`) means we
  // never need to *read* `selectedQueryId` inside `refresh`, so `refresh` now only
  // depends on `id` and its identity is stable across the initial selection being set.
  const refresh = useCallback(
    async (isStale?: () => boolean) => {
      setError("");
      try {
        const value = await evaluationApi.detail(id);
        // FIX (stale-response race): if the user has already navigated to a
        // different dataset (or this effect was cleaned up) while this request was
        // in flight, bail out instead of applying an out-of-date response.
        if (isStale?.()) return;
        setDetail(value);
        if (value.queryProgress) {
          setQueryProgress(value.queryProgress);
        } else {
          const summaries = await Promise.all(
            value.queries.map(async q => (await evaluationApi.judgments(id, q.id)).summary),
          );
          if (isStale?.()) return;
          setQueryProgress(
            Object.fromEntries(
              value.queries.map((q, index) => [
                q.id,
                { accepted: summaries[index].accepted, conflicted: summaries[index].conflicted },
              ]),
            ),
          );
        }
        setSelectedQueryId(current => current || value.queries[0]?.id || "");
      } catch (e) {
        if (!isStale?.()) setError(message(e));
      } finally {
        if (!isStale?.()) setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    // `cancelled` is flipped true by the cleanup function below if `id` changes
    // (i.e. the user navigated to a different dataset) before this fetch finishes.
    // We pass a getter into `refresh` so it can check this without needing
    // `cancelled` in its own dependency array.
    let cancelled = false;
    refresh(() => cancelled);
    evaluationApi
      .queries()
      .then(list => {
        if (!cancelled) setOperational(list);
      })
      .catch(e => {
        if (!cancelled) setError(message(e));
      });
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  useEffect(() => {
    if (!selectedQueryId || !selectedSourceQueryId) return;
    // Guard against stale responses when switching benchmark queries quickly.
    // Read metricSelections via ref so selecting a snapshot does NOT re-run
    // this effect, wipe unsaved drafts, or re-fetch snapshots/judgments.
    let cancelled = false;
    setSelectedSnapshotId(metricSelectionsRef.current[selectedQueryId] ?? "");
    setDrafts({});
    Promise.all([
      evaluationApi.snapshots(selectedSourceQueryId),
      evaluationApi.judgments(id, selectedQueryId),
    ])
      .then(([all, j]) => {
        if (cancelled) return;
        setSnapshots(
          all.filter(
            s => !s.metadata.configHash || s.metadata.configHash === selectedConfigHash,
          ),
        );
        setJudgmentData(j);
      })
      .catch(e => {
        if (!cancelled) setError(message(e));
      });
    return () => {
      cancelled = true;
    };
  }, [id, selectedQueryId, selectedSourceQueryId, selectedConfigHash]);

  useEffect(() => {
    if (!frozen) return;
    // FIX (stale-response race): same issue as above — guard the three parallel
    // fetches here so a slow response arriving after the user has navigated away
    // (or the dataset un-froze somehow) doesn't overwrite fresher state.
    let cancelled = false;
    evaluationApi
      .runs(id)
      .then(result => {
        if (!cancelled) setRunHistory(result.runs);
      })
      .catch(e => {
        if (!cancelled) setError(message(e));
      });
    evaluationApi
      .stageTraces({ datasetVersionId: id })
      .then(result => {
        if (!cancelled) setStageTraces(result.traces);
      })
      .catch(e => {
        if (!cancelled) setError(message(e));
      });
    evaluationApi
      .hardNegatives(id)
      .then(result => {
        if (!cancelled) setHardNegatives(result);
      })
      .catch(e => {
        if (!cancelled) setError(message(e));
      });
    return () => {
      cancelled = true;
    };
  }, [frozen, id]);

  const addedSourceIds = useMemo(
    () => new Set(detail?.queries.map(q => q.sourceQueryId)),
    [detail],
  );
  const queryLabels = useMemo(
    () => Object.fromEntries((detail?.queries ?? []).map(q => [q.id, q.name])),
    [detail],
  );
  const judgedDisplayed =
    selectedSnapshot?.results.filter(result => {
      let canonical: string;
      try {
        canonical = canonicalizeDocumentUrl(result.url);
      } catch {
        canonical = result.url.trim();
      }
      return judgmentData?.judgments.some(j => j.canonicalUrl === canonical);
    }).length ?? 0;

  async function selectLatestSnapshotsForAll() {
    if (!detail?.queries.length) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const results = await Promise.all(
        detail.queries.map(async q => {
          const all = await evaluationApi.snapshots(q.sourceQueryId);
          const compatible = all
            .filter(s => !s.metadata.configHash || s.metadata.configHash === q.configHash)
            .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
          return { queryId: q.id, latest: compatible[0] ?? null };
        }),
      );
      const next: Record<string, string> = {};
      for (const item of results) {
        if (item.latest) next[item.queryId] = item.latest.id;
      }
      const matched = Object.keys(next).length;
      setMetricSelections(current => ({ ...current, ...next }));
      if (selectedQueryId && next[selectedQueryId]) {
        setSelectedSnapshotId(next[selectedQueryId]);
      }
      setNotice(
        matched > 0
          ? `Selected latest compatible snapshot for ${matched}/${detail.queries.length} quer${detail.queries.length === 1 ? "y" : "ies"}.`
          : "No compatible snapshots found for any benchmark query.",
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  async function addQueries() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await evaluationApi.addQueries(id, selectedOps);
      setSelectedOps([]);
      setNotice("Benchmark queries added.");
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (!selectedQuery || !selectedSnapshot) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await evaluationApi.saveJudgments(
        id,
        selectedQuery.id,
        selectedSnapshot.id,
        Object.entries(drafts).map(([resultUrl, grade]) => ({ resultUrl, grade })),
      );
      setDrafts({});
      setNotice("Judgments saved.");
      setJudgmentData(await evaluationApi.judgments(id, selectedQuery.id));
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function adjudicate(judgmentId: string, grade: RelevanceGrade, rationale: string) {
    setError("");
    setNotice("");
    try {
      await evaluationApi.adjudicate(id, judgmentId, grade, rationale);
      setNotice("Conflict resolved.");
      if (selectedQuery) setJudgmentData(await evaluationApi.judgments(id, selectedQuery.id));
      await refresh();
    } catch (e) {
      setError(message(e));
      throw e;
    }
  }
  async function freeze() {
    if (
      !window.confirm(
        "Freeze this dataset version? Benchmark queries and judgments will become immutable. Future changes require cloning a new version.",
      )
    )
      return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setDetail(await evaluationApi.freeze(id));
      setNotice("Dataset version frozen.");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function clone() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await evaluationApi.clone(id);
      router.push(`/evaluation/${next.dataset.id}`);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function calculateMetrics() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setMetricResult(
        await evaluationApi.metrics(
          id,
          Object.entries(metricSelections).map(([evaluationQueryId, snapshotId]) => ({
            evaluationQueryId,
            snapshotId,
          })),
        ),
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function saveRun() {
    if (!metricResult) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const selections = Object.entries(metricResult.snapshotSelections).map(
        ([evaluationQueryId, snapshotId]) => ({ evaluationQueryId, snapshotId }),
      );
      const cutoffs = metricResult.aggregate.byCutoff.map(item => item.cutoff);
      const saved = await evaluationApi.saveRun(id, selections, cutoffs);
      setSelectedRun(saved);
      setRunHistory((await evaluationApi.runs(id)).runs);
      setNotice("Evaluation run saved as immutable history.");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function openRun(runId: string) {
    setViewingBusy(true);
    setError("");
    try {
      setSelectedRun(await evaluationApi.runDetail(id, runId));
    } catch (e) {
      setError(message(e));
    } finally {
      setViewingBusy(false);
    }
  }
  async function openTrace(traceId: string) {
    setViewingBusy(true);
    setError("");
    setStageDiagnosis(undefined);
    try {
      const trace = await evaluationApi.stageTrace(traceId);
      setSelectedTrace(trace);
      if (trace.datasetVersionId && trace.evaluationQueryId)
        setStageDiagnosis(await evaluationApi.stageDiagnosis(traceId));
    } catch (e) {
      setError(message(e));
    } finally {
      setViewingBusy(false);
    }
  }
  async function compareRuns() {
    const before = runHistory.find(run => run.id === beforeRunId),
      after = runHistory.find(run => run.id === afterRunId);
    if (!before || !after) return;
    if (new Date(after.createdAt).getTime() <= new Date(before.createdAt).getTime()) {
      setComparisonError("After Run must be newer than Before Run.");
      return;
    }
    setBusy(true);
    setComparisonError("");
    try {
      setComparison(await evaluationApi.compareRuns(id, beforeRunId, afterRunId));
    } catch (e) {
      setComparisonError(message(e));
    } finally {
      setBusy(false);
    }
  }
  if (loading)
    return (
      <div className="flex justify-center py-20">
        <Loader2 className="h-8 w-8 animate-spin" />
      </div>
    );
  if (!detail)
    return (
      <Alert variant="destructive">
        <AlertDescription>{error || "Dataset not found"}</AlertDescription>
      </Alert>
    );
  const setupAndJudgeSection = (
    <div className="space-y-6">
      <FreezeReadiness readiness={detail.readiness} />
      {!frozen && (
        <Card>
          <CardHeader>
            <CardTitle>Add operational queries</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-2 md:grid-cols-2">
              {operational.map(q => {
                const added = addedSourceIds.has(q.id);
                return (
                  <label key={q.id} className="flex items-start gap-2 rounded border p-3">
                    <Checkbox
                      checked={added || selectedOps.includes(q.id)}
                      disabled={added}
                      onCheckedChange={checked =>
                        setSelectedOps(values =>
                          checked ? [...values, q.id] : values.filter(id => id !== q.id),
                        )
                      }
                    />
                    <span>
                      <strong>{q.name}</strong>
                      <span className="block text-xs text-muted-foreground">{q.query}</span>
                      {added && <Badge variant="outline">Already added</Badge>}
                    </span>
                  </label>
                );
              })}
            </div>
            {operational.length === 0 && (
              <p className="text-sm text-muted-foreground">No operational queries are available.</p>
            )}
            <Button onClick={addQueries} disabled={busy || selectedOps.length === 0}>
              <Plus className="mr-2 h-4 w-4" />
              Add selected queries
            </Button>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle>Benchmark query and snapshot</CardTitle>
          {detail.queries.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={selectLatestSnapshotsForAll}
              disabled={busy}
            >
              {busy ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : null}
              Select latest snapshot for all queries
            </Button>
          )}
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm font-medium">Benchmark query</label>
            <Select value={selectedQueryId} onValueChange={setSelectedQueryId}>
              <SelectTrigger>
                <SelectValue placeholder="Select benchmark query" />
              </SelectTrigger>
              <SelectContent>
                {detail.queries.map(q => (
                  <SelectItem key={q.id} value={q.id}>
                    {q.name} · {q.category} · {q.filters.numResults} results ·{" "}
                    {queryProgress[q.id]?.accepted ?? 0} accepted
                    {queryProgress[q.id]?.conflicted
                      ? ` · ${queryProgress[q.id].conflicted} conflicts`
                      : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selectedQuery && (
              <p className="mt-2 text-xs text-muted-foreground">
                {selectedQuery.queryText}
              </p>
            )}
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Compatible snapshot</label>
            <Select
              value={selectedSnapshotId}
              onValueChange={value => {
                setSelectedSnapshotId(value);
                if (selectedQuery)
                  setMetricSelections(current => ({ ...current, [selectedQuery.id]: value }));
              }}
              disabled={!selectedQuery}
            >
              <SelectTrigger>
                <SelectValue placeholder="Select snapshot" />
              </SelectTrigger>
              <SelectContent>
                {snapshots.map(s => (
                  <SelectItem key={s.id} value={s.id}>
                    {new Date(s.timestamp).toLocaleString()} · {s.results.length} results ·{" "}
                    {s.metadata.configHash ? "Verified" : "Compatibility not verifiable"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selectedQuery && snapshots.length === 0 && (
              <p className="mt-2 text-sm text-muted-foreground">
                No compatible snapshots. Known config mismatches are excluded.
              </p>
            )}
            {frozen && (
              <p className="mt-2 text-xs text-muted-foreground">
                {Object.keys(metricSelections).length}/{detail.queries.length} quer
                {detail.queries.length === 1 ? "y has" : "ies have"} a snapshot selected for
                evaluation.
              </p>
            )}
          </div>
        </CardContent>
      </Card>
      {selectedSnapshot && judgmentData && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              {judgedDisplayed} judged · {selectedSnapshot.results.length - judgedDisplayed}{" "}
              unjudged in displayed snapshot
            </p>
            <Button onClick={save} disabled={frozen || busy || Object.keys(drafts).length === 0}>
              {busy ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Save className="mr-2 h-4 w-4" />
              )}
              Save {Object.keys(drafts).length} judgment
              {Object.keys(drafts).length === 1 ? "" : "s"}
            </Button>
          </div>
          <JudgmentResultList
            results={selectedSnapshot.results}
            judgments={judgmentData.judgments}
            drafts={drafts}
            onDraft={(url, grade) => setDrafts(d => ({ ...d, [url]: grade }))}
            disabled={Boolean(frozen) || busy}
          />
        </>
      )}
      {judgmentData && (
        <ConflictReview
          judgments={judgmentData.judgments}
          disabled={Boolean(frozen) || busy}
          onAdjudicate={adjudicate}
        />
      )}
    </div>
  );

  return (
    <div className="space-y-6">
      <Link
        href="/evaluation"
        className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="mr-1 h-4 w-4" />
        All datasets
      </Link>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-3xl font-bold">{detail.dataset.name}</h1>
            <Badge>{detail.dataset.status}</Badge>
          </div>
          <p className="text-muted-foreground">
            Version {detail.dataset.version} · {detail.dataset.queryCount} queries ·{" "}
            {detail.dataset.judgmentCount} accepted · {detail.dataset.conflictCount} conflicts
          </p>
          {frozen && detail.dataset.frozenAt && (
            <p className="text-sm text-muted-foreground">
              Frozen {new Date(detail.dataset.frozenAt).toLocaleString()}
            </p>
          )}
        </div>
        {frozen ? (
          <div className="flex gap-2">
            <Button asChild variant="outline">
              <Link href={`/evaluation/${id}/strategies`}>Strategy Lab</Link>
            </Button>
            <Button onClick={clone} disabled={busy}>
              <Copy className="mr-2 h-4 w-4" />
              Create New Version
            </Button>
          </div>
        ) : (
          <Button
            variant="destructive"
            onClick={freeze}
            disabled={busy || !detail.readiness.fullEvaluationFreezeReady}
          >
            <Lock className="mr-2 h-4 w-4" />
            Freeze Dataset Version
          </Button>
        )}
      </header>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      {frozen ? (
        <Tabs defaultValue="evaluate" className="space-y-4">
          <TabsList>
            <TabsTrigger value="setup">Setup &amp; Judge</TabsTrigger>
            <TabsTrigger value="evaluate">
              Evaluate &amp; Runs ({runHistory.length})
            </TabsTrigger>
            <TabsTrigger value="diagnostics">
              Diagnostics
              {hardNegatives?.candidateCount ? ` (${hardNegatives.candidateCount})` : ""}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="setup">{setupAndJudgeSection}</TabsContent>
          <TabsContent value="evaluate" className="space-y-6">
            <Card>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle>Run authoritative evaluation</CardTitle>
                {detail.queries.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={selectLatestSnapshotsForAll}
                    disabled={busy}
                  >
                    {busy ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : null}
                    Select latest snapshot for all queries
                  </Button>
                )}
              </CardHeader>
              <CardContent className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  Metrics use accepted judgments and explicit snapshots at cutoffs 5 and 10. Preview
                  remains on demand; saving causes a fresh authoritative server calculation.
                </p>
                <p className="text-xs text-muted-foreground">
                  {Object.keys(metricSelections).length}/{detail.queries.length} quer
                  {detail.queries.length === 1 ? "y" : "ies"} selected. Use{" "}
                  <strong>Select latest snapshot for all queries</strong> above or pick per query in{" "}
                  <strong>Setup &amp; Judge</strong>.
                </p>
                <Button
                  onClick={calculateMetrics}
                  disabled={busy || Object.keys(metricSelections).length === 0}
                >
                  <BarChart3 className="mr-2 h-4 w-4" />
                  Run Evaluation for {Object.keys(metricSelections).length} quer
                  {Object.keys(metricSelections).length === 1 ? "y" : "ies"}
                </Button>
              </CardContent>
            </Card>
            {metricResult && (
              <>
                <EvaluationMetricsPanel result={metricResult} />
                <Button onClick={saveRun} disabled={busy}>
                  <Save className="mr-2 h-4 w-4" />
                  Save This Run
                </Button>
              </>
            )}
            <EvaluationHistory
              runs={runHistory}
              selected={selectedRun}
              loading={viewingBusy}
              onSelect={openRun}
            />
            {runHistory.length >= 2 && (
              <EvaluationRunComparison
                runs={runHistory}
                beforeId={beforeRunId}
                afterId={afterRunId}
                onBefore={setBeforeRunId}
                onAfter={setAfterRunId}
                onCompare={compareRuns}
                result={comparison}
                queryLabels={queryLabels}
                loading={busy}
                error={comparisonError}
              />
            )}
          </TabsContent>
          <TabsContent value="diagnostics" className="space-y-6">
            {hardNegatives && (
              <HardNegativeAnalysis analysis={hardNegatives} queryLabels={queryLabels} />
            )}
            <StageTraceInspector
              traces={stageTraces}
              trace={selectedTrace}
              diagnosis={stageDiagnosis}
              onOpen={openTrace}
            />
          </TabsContent>
        </Tabs>
      ) : (
        setupAndJudgeSection
      )}
    </div>
  );
}
function message(error: unknown) {
  return error instanceof Error ? error.message : "Evaluation operation failed";
}