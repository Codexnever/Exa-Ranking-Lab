"use client";
import { GitCompareArrows, Loader2 } from "lucide-react";
import type {
  EvaluationRunComparison as Comparison,
  MetricDelta,
} from "@/types/evaluation-comparison";
import type { EvaluationRunSummary } from "@/types/evaluation-runs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DocumentMovementEvidence } from "./DocumentMovementEvidence";

const number = (value: number | null) => (value === null ? "Unavailable" : value.toFixed(3));
const label = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
function DeltaCard({ name, value }: { name: string; value: MetricDelta }) {
  return (
    <Card>
      <CardContent className="p-4">
        <p className="text-xs text-muted-foreground">{name}</p>
        <p className="mt-1 font-medium">
          {number(value.before)} → {number(value.after)}
        </p>
        <p className="text-sm">
          Δ{" "}
          {value.delta === null
            ? "Unavailable"
            : `${value.delta >= 0 ? "+" : ""}${value.delta.toFixed(3)}`}{" "}
          · <strong>{label(value.direction)}</strong>
        </p>
        <p className="text-xs text-muted-foreground">
          {value.contributingQueryCount} common eligible queries
        </p>
      </CardContent>
    </Card>
  );
}
export function EvaluationRunComparison({
  runs,
  beforeId,
  afterId,
  onBefore,
  onAfter,
  onCompare,
  result,
  queryLabels,
  loading,
  error,
}: {
  runs: EvaluationRunSummary[];
  beforeId: string;
  afterId: string;
  onBefore: (id: string) => void;
  onAfter: (id: string) => void;
  onCompare: () => void;
  result?: Comparison;
  queryLabels?: Record<string, string>;
  loading?: boolean;
  error?: string;
}) {
  const queryName = (id: string) => queryLabels?.[id] ?? id;
  return (
    <section className="space-y-4" aria-label="Compare Evaluation Runs">
      <h2 className="flex items-center gap-2 text-xl font-semibold">
        <GitCompareArrows className="h-5 w-5" />
        Compare Evaluation Runs
      </h2>
      <Card>
        <CardContent className="grid gap-4 p-4 md:grid-cols-[1fr_1fr_auto]">
          <div>
            <label className="mb-1 block text-sm font-medium">Before Run</label>
            <Select value={beforeId} onValueChange={onBefore}>
              <SelectTrigger>
                <SelectValue placeholder="Select older run" />
              </SelectTrigger>
              <SelectContent>
                {runs.map(run => (
                  <SelectItem key={run.id} value={run.id}>
                    {new Date(run.createdAt).toLocaleString()} · Policy v{run.metricVersion}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">After Run</label>
            <Select value={afterId} onValueChange={onAfter}>
              <SelectTrigger>
                <SelectValue placeholder="Select newer run" />
              </SelectTrigger>
              <SelectContent>
                {runs.map(run => (
                  <SelectItem key={run.id} value={run.id}>
                    {new Date(run.createdAt).toLocaleString()} · Policy v{run.metricVersion}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            className="self-end"
            onClick={onCompare}
            disabled={loading || !beforeId || !afterId || beforeId === afterId}
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Compare"}
          </Button>
        </CardContent>
      </Card>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>Incompatible comparison: {error}</AlertDescription>
        </Alert>
      )}
      {result && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>
                {label(result.qualitySummary.direction)} · {label(result.qualitySummary.magnitude)}{" "}
                change
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <p>{result.qualitySummary.explanation}</p>
              <p className="text-sm text-muted-foreground">
                Before run {result.beforeRun.id} → After run {result.afterRun.id} · Compatibility:
                Compatible
              </p>
              <p className="text-sm text-muted-foreground">
                Primary metric: {result.qualitySummary.primaryMetric ?? "Unavailable"} · Comparison
                Policy v{result.comparisonVersion} · Dataset version {result.datasetVersionId} ·
                Metric Policy v{result.metricVersion}
              </p>
              <p className="text-sm">
                Common queries: {result.queryCohort.commonCount} / {result.queryCohort.beforeCount}{" "}
                before / {result.queryCohort.afterCount} after
              </p>
            </CardContent>
          </Card>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <DeltaCard name="MRR" value={result.aggregateDeltas.mrr} />
            {result.aggregateDeltas.byCutoff.flatMap(group => (
              <div className="contents" key={group.cutoff}>
                <DeltaCard name={`nDCG@${group.cutoff}`} value={group.ndcg} />
                <DeltaCard
                  name={`Benchmark Recall@${group.cutoff}`}
                  value={group.benchmarkRecall}
                />
                <DeltaCard
                  name={`Judged Precision@${group.cutoff}`}
                  value={group.judgedPrecision}
                />
                <DeltaCard
                  name={`Judgment Coverage@${group.cutoff}`}
                  value={group.judgmentCoverage}
                />
                <DeltaCard name={`Hit@${group.cutoff}`} value={group.hit} />
              </div>
            ))}
          </div>
          {result.warnings.length > 0 && (
            <Alert>
              <AlertDescription>
                <strong>Warnings</strong>
                <ul className="list-disc pl-5">
                  {result.warnings.map(item => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <div className="grid gap-4 md:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Largest relevance losses</CardTitle>
              </CardHeader>
              <CardContent>
                {result.largestLosses.length ? (
                  result.largestLosses.map(item => (
                    <p key={item.evaluationQueryId}>
                      {queryName(item.evaluationQueryId)}: {item.primaryDelta!.toFixed(3)}
                    </p>
                  ))
                ) : (
                  <p className="text-muted-foreground">No comparable losses.</p>
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Largest relevance gains</CardTitle>
              </CardHeader>
              <CardContent>
                {result.largestGains.length ? (
                  result.largestGains.map(item => (
                    <p key={item.evaluationQueryId}>
                      {queryName(item.evaluationQueryId)}: +{item.primaryDelta!.toFixed(3)}
                    </p>
                  ))
                ) : (
                  <p className="text-muted-foreground">No comparable gains.</p>
                )}
              </CardContent>
            </Card>
          </div>
          <DocumentMovementEvidence
            evidence={result.documentEvidence}
            queryLabels={queryLabels}
            queries={result.perQueryComparisons.flatMap(item =>
              item.documentMovement ? [item.documentMovement] : [],
            )}
          />
          {result.driftEvidence.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Aligned ranking drift evidence</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1">
                {result.driftEvidence.map(item => (
                  <p key={item.evaluationQueryId}>
                    {queryName(item.evaluationQueryId)}: drift {item.driftScore.toFixed(1)}/100 ·{" "}
                    {item.newResults} new · {item.droppedResults} dropped ·{" "}
                    {item.decomposition.dominantCause}
                  </p>
                ))}
              </CardContent>
            </Card>
          )}
        </>
      )}
    </section>
  );
}