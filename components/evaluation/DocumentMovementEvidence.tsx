import type {
  AggregateDocumentEvidence,
  JudgedDocumentMovement,
  QueryDocumentMovementEvidence,
} from "@/types/evaluation-document-movement";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
const rank = (value: number | null) => (value === null ? "Not present" : `#${value}`);
const transition = (value: string) =>
  value.replaceAll("_", " ").replace(/^./, letter => letter.toUpperCase());
function Movement({ item }: { item: JudgedDocumentMovement }) {
  return (
    <article className="space-y-1 rounded border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{item.title}</strong>
        <span>
          Grade {item.relevanceGrade} — {item.relevanceMeaning}
        </span>
      </div>
      <p className="text-sm">
        {rank(item.beforeRank)} → {rank(item.afterRank)}
        {item.rankDelta !== null
          ? ` · Δ ${item.rankDelta >= 0 ? "+" : ""}${item.rankDelta}`
          : ""} · {transition(item.movementType)}
      </p>
      <p className="text-xs text-muted-foreground">
        {item.domain} · {item.canonicalUrl}
      </p>
      <p className="text-xs">
        {item.topKTransitions
          .map(value => `Top ${value.cutoff}: ${transition(value.transition)}`)
          .join(" · ")}
        {item.contentChanged === true ? " · Content changed" : ""}
      </p>
    </article>
  );
}
function List({
  title,
  items,
  empty,
}: {
  title: string;
  items: JudgedDocumentMovement[];
  empty: string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {items.length ? (
          items.map(item => (
            <Movement key={`${item.evaluationQueryId}-${item.documentKey}`} item={item} />
          ))
        ) : (
          <p className="text-sm text-muted-foreground">{empty}</p>
        )}
      </CardContent>
    </Card>
  );
}
export function DocumentMovementEvidence({
  evidence,
  queries,
  queryLabels,
}: {
  evidence: AggregateDocumentEvidence;
  queries: QueryDocumentMovementEvidence[];
  queryLabels?: Record<string, string>;
}) {
  const highly = evidence.largestDocumentLosses.filter(item => item.relevanceGrade === 2),
    relevant = evidence.largestDocumentGains.filter(item => item.relevanceGrade >= 1);
  return (
    <section className="space-y-4" aria-label="What moved?">
      <div>
        <h3 className="text-lg font-semibold">What moved?</h3>
        <p className="text-sm text-muted-foreground">
          Document Movement Policy v{evidence.policyVersion} · accepted judgments only · canonical
          identity
        </p>
        <p>{evidence.explanation}</p>
        {evidence.diagnosticPatterns.length > 0 && (
          <p className="text-sm">Patterns: {evidence.diagnosticPatterns.join(", ")}</p>
        )}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <List title="Highly Relevant Losses" items={highly} empty="No highly relevant losses." />
        <List title="Relevant Gains" items={relevant} empty="No relevant gains." />
        <List
          title="Irrelevant Promotions"
          items={evidence.judgedIrrelevantPromotions}
          empty="No judged-irrelevant promotions."
        />
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Query movement drilldown</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {queries.length ? (
            queries.map(query => (
              <details key={query.evaluationQueryId} className="rounded border p-3">
                <summary className="cursor-pointer font-medium">
                  Query {queryLabels?.[query.evaluationQueryId] ?? query.evaluationQueryId} · {query.summary.judgedDocumentsConsidered} judged
                  · {query.summary.presentBefore} present before / {query.summary.presentAfter}{" "}
                  after
                </summary>
                <p className="my-2 text-xs text-muted-foreground">
                  Coverage@10:{" "}
                  {query.summary.beforeCoverageAt10 === null
                    ? "Unavailable"
                    : query.summary.beforeCoverageAt10.toFixed(2)}{" "}
                  →{" "}
                  {query.summary.afterCoverageAt10 === null
                    ? "Unavailable"
                    : query.summary.afterCoverageAt10.toFixed(2)}{" "}
                  · Canonical duplicates ignored: {query.summary.canonicalDuplicatesIgnored}
                </p>
                <div className="space-y-2">
                  {query.movements.length ? (
                    query.movements.map(item => <Movement key={item.documentKey} item={item} />)
                  ) : (
                    <p>No judged document movement.</p>
                  )}
                </div>
              </details>
            ))
          ) : (
            <p className="text-muted-foreground">No judged document movement.</p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}