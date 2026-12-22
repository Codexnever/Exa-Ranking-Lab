"use client";
import { useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RelevanceGradeControl, gradeLabel } from "./RelevanceGradeControl";
import type { RelevanceGrade, RelevanceJudgment } from "@/types/evaluation";
import type { SearchResult } from "@/types/type";
import { canonicalizeDocumentUrl } from "@/utils/canonicalize-url-policy";

function safeCanonicalUrl(url: string): string {
  try {
    return canonicalizeDocumentUrl(url);
  } catch {
    return url.trim();
  }
}

export function JudgmentResultList({
  results,
  judgments,
  drafts,
  onDraft,
  disabled,
}: {
  results: SearchResult[];
  judgments: RelevanceJudgment[];
  drafts: Record<string, RelevanceGrade>;
  onDraft: (url: string, grade: RelevanceGrade) => void;
  disabled: boolean;
}) {
  const [unjudgedOnly, setUnjudgedOnly] = useState(false);

  const judgmentByUrl = useMemo(() => {
    const map = new Map<string, RelevanceJudgment>();
    for (const item of judgments) {
      map.set(item.canonicalUrl, item);
    }
    return map;
  }, [judgments]);

  const entries = useMemo(
    () =>
      results.map((result, index) => ({
        result,
        index,
        judgment: judgmentByUrl.get(safeCanonicalUrl(result.url)),
      })),
    [results, judgmentByUrl],
  );

  const judgedCount = entries.filter(item => Boolean(item.judgment)).length;
  const unjudgedCount = entries.length - judgedCount;
  const draftCount = entries.filter(item => drafts[item.result.url] !== undefined).length;
  const progressPct = entries.length > 0 ? Math.round((judgedCount / entries.length) * 100) : 0;
  const visibleEntries = unjudgedOnly ? entries.filter(item => !item.judgment) : entries;

  return (
    <div className="space-y-3">
      {entries.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/30 px-3 py-2">
          <div className="flex flex-1 items-center gap-3 min-w-[200px]">
            <div className="h-2 flex-1 max-w-xs overflow-hidden rounded-full bg-muted">
              <div
                className="h-full bg-blue-600 transition-all"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <span className="text-xs text-muted-foreground whitespace-nowrap">
              {judgedCount}/{entries.length} judged ({progressPct}%)
              {draftCount > 0 ? ` · ${draftCount} unsaved` : ""}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant={!unjudgedOnly ? "default" : "outline"}
              onClick={() => setUnjudgedOnly(false)}
            >
              All ({entries.length})
            </Button>
            <Button
              type="button"
              size="sm"
              variant={unjudgedOnly ? "default" : "outline"}
              onClick={() => setUnjudgedOnly(true)}
            >
              Unjudged ({unjudgedCount})
            </Button>
          </div>
        </div>
      )}
      {unjudgedOnly && visibleEntries.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            All results in this snapshot already have judgments.
          </CardContent>
        </Card>
      ) : (
        visibleEntries.map(({ result, index, judgment }) => {
          const draftGrade = drafts[result.url];
          const hasDraft = draftGrade !== undefined;
          const willConflict =
            hasDraft &&
            judgment?.status === "accepted" &&
            judgment.relevanceGrade !== null &&
            judgment.relevanceGrade !== draftGrade;
          return (
            <Card
              key={`${result.url}-${index}`}
              className={
                hasDraft
                  ? willConflict
                    ? "border-amber-400 bg-amber-50/40 dark:bg-amber-950/20"
                    : "border-blue-400 bg-blue-50/40 dark:bg-blue-950/20"
                  : undefined
              }
            >
              <CardContent className="pt-5">
                <div className="flex gap-4">
                  <div className="text-xl font-semibold text-muted-foreground w-8">
                    {result.position ?? index + 1}
                  </div>
                  <div className="min-w-0 flex-1 space-y-3">
                    <div>
                      <a
                        href={result.url}
                        target="_blank"
                        rel="noreferrer"
                        className="font-medium text-blue-700 hover:underline"
                      >
                        {result.title || result.url}
                      </a>
                      <p className="text-xs text-muted-foreground break-all">{result.url}</p>
                      <p className="mt-1 text-sm text-muted-foreground line-clamp-3">
                        {result.snippet}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {!judgment ? (
                        <Badge variant="outline">Unjudged</Badge>
                      ) : judgment.status === "conflicted" ? (
                        <>
                          <Badge variant="destructive">Conflict</Badge>
                          <span className="text-sm">No authoritative grade — needs adjudication</span>
                        </>
                      ) : (
                        <>
                          <Badge>Accepted</Badge>
                          <span className="text-sm">
                            Grade: {judgment.relevanceGrade} — {gradeLabel(judgment.relevanceGrade!)}
                          </span>
                        </>
                      )}
                      {hasDraft && <Badge variant="secondary">Unsaved</Badge>}
                    </div>
                    {willConflict && (
                      <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
                        Different from the accepted grade — saving this will create a conflict that
                        must be adjudicated below.
                      </p>
                    )}
                    <RelevanceGradeControl
                      value={draftGrade}
                      onChange={grade => onDraft(result.url, grade)}
                      disabled={disabled}
                    />
                  </div>
                </div>
              </CardContent>
            </Card>
          );
        })
      )}
    </div>
  );
}
