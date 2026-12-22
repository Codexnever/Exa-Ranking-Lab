"use client";
import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { evaluationApi } from "@/lib/evaluation-api";
import { StrategyLab } from "@/components/evaluation/StrategyLab";
import type {
  EvaluationStrategy,
  StrategyBenchmark,
  StrategyExecution,
} from "@/types/evaluation-strategy";
import type { EvaluationDatasetDetail } from "@/types/evaluation";
import { Alert, AlertDescription } from "@/components/ui/alert";

export default function StrategyLabPage() {
  const { datasetVersionId } = useParams<{ datasetVersionId: string }>(),
    [detail, setDetail] = useState<EvaluationDatasetDetail>(),
    [strategies, setStrategies] = useState<EvaluationStrategy[]>([]),
    [executions, setExecutions] = useState<StrategyExecution[]>([]),
    [benchmark, setBenchmark] = useState<StrategyBenchmark>(),
    [loadError, setLoadError] = useState(""),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const [d, s, e] = await Promise.all([
      evaluationApi.detail(datasetVersionId),
      evaluationApi.strategies(),
      evaluationApi.strategyExecutions(datasetVersionId),
    ]);
    setDetail(d);
    setStrategies(s.strategies);
    setExecutions(e.executions);
  }, [datasetVersionId]);

  useEffect(() => {
    refresh()
      .catch(e => setLoadError(e instanceof Error ? e.message : "Failed to load Strategy Lab"))
      .finally(() => setLoading(false));
  }, [refresh]);

  const handleLoadSnapshots = useCallback(
    (sourceQueryId: string) => evaluationApi.snapshots(sourceQueryId),
    [],
  );
  const handleWeaviateSearch = useCallback(
    (evaluationQueryId: string, limit: number) =>
      evaluationApi.weaviateSearch(datasetVersionId, evaluationQueryId, limit),
    [datasetVersionId],
  );

  if (loadError)
    return (
      <div className="space-y-4">
        <Link
          href={`/evaluation/${datasetVersionId}`}
          className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="mr-1 h-4 w-4" />
          Evaluation workspace
        </Link>
        <Alert variant="destructive">
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      </div>
    );
  if (!detail) return <p>{loading ? "Loading Strategy Lab…" : "Dataset unavailable"}</p>;

  return (
    <div className="space-y-4">
      <Link
        href={`/evaluation/${datasetVersionId}`}
        className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="mr-1 h-4 w-4" />
        Evaluation workspace
      </Link>
      <StrategyLab
        strategies={strategies}
        queries={detail.queries}
        executions={executions}
        benchmark={benchmark}
        frozen={detail.dataset.status === "frozen"}
        loading={busy}
        onLoadSnapshots={handleLoadSnapshots}
        onWeaviateSearch={handleWeaviateSearch}
        onCreate={async input => {
          setBusy(true);
          try {
            await evaluationApi.createStrategy(input);
            await refresh();
          } finally {
            setBusy(false);
          }
        }}
        onCreateExecution={async input => {
          setBusy(true);
          try {
            await evaluationApi.createStrategyExecution(datasetVersionId, input);
            await refresh();
          } finally {
            setBusy(false);
          }
        }}
        onBenchmark={async input => {
          setBusy(true);
          try {
            setBenchmark(await evaluationApi.runStrategyBenchmark(datasetVersionId, input));
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}
