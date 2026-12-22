"use client";

import {
  useState,
  useMemo,
  useEffect,
  useCallback,
} from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Play,
  Pause,
  RotateCcw,
  Download,
  TrendingUp,
  TrendingDown,
  Target,
} from "lucide-react";

type TSnapResult = {
  url: string;
  position: number;
  title?: string;
  domain?: string;
};

type TSnap = {
  timestamp: string | Date;
  results: TSnapResult[];
  queryId?: string;
};

type JourneyStep = {
  url: string;
  title: string;
  domain: string;
  position: number;
  changes: number;
  timestamp: Date;
  step: number;
};

type JourneyData = {
  url: string;
  domain: string;
  title: string;
  journey: JourneyStep[];
  totalMovement: number;
  finalPosition: number;
  trend: "up" | "down" | "stable";
  volatility: number;
};

const TREND_THRESHOLD = 2;
const PLAYBACK_SPEED = 1200;
const TOP_PADDING = 20;
const LEFT_PADDING = 80;
const TARGET_CHART_HEIGHT = 300;
const WIDTH_AVAILABLE = 800;

function toDate(ts: string | Date): Date {
  return ts instanceof Date ? ts : new Date(ts);
}

function posToY(
  position: number,
  pxPerRank: number,
  topPadding: number,
): number {
  return (
    topPadding +
    (position - 1) * pxPerRank
  );
}

/**
 * Returns the maximum valid observed SERP rank.
 *
 * Avoids Math.max(...largeArray), which can exceed
 * JavaScript's argument count limit for large datasets.
 */
function getMaxRank(
  snapshots: TSnap[],
): number {
  let maxRank = 10;

  for (const snapshot of snapshots) {
    for (const result of snapshot.results ?? []) {
      if (
        typeof result.position === "number" &&
        Number.isFinite(result.position)
      ) {
        maxRank = Math.max(
          maxRank,
          result.position,
        );
      }
    }
  }

  return maxRank;
}

/**
 * Safe hostname extraction.
 * A malformed URL must never crash the entire component.
 */
function safeDomain(
  url: string,
  fallback?: string,
): string {
  if (fallback) return fallback;

  try {
    return new URL(url)
      .hostname
      .replace(/^www\./, "");
  } catch {
    return "unknown";
  }
}

/**
 * RFC-style CSV escaping for fields containing
 * commas, quotes, or line breaks.
 */
function csvEscape(
  value: unknown,
): string {
  const str =
    value === null ||
    value === undefined
      ? ""
      : String(value);

  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

interface SERPJourneyFlowProps {
  snapshots: TSnap[];
  maxJourneys?: number;
  onExport?: () => void;
}

export function SERPJourneyFlow({
  snapshots,
  maxJourneys = 8,
  onExport,
}: SERPJourneyFlowProps) {
  const [playbackIndex, setPlaybackIndex] =
    useState(0);

  const [isPlaying, setIsPlaying] =
    useState(false);

  const [pxPerRank, setPxPerRank] =
    useState(18);

  const [selectedTrend, setSelectedTrend] =
    useState<
      "all" | "up" | "down" | "stable"
    >("all");

  /**
   * Normalize and sort snapshots once.
   */
  const sortedSnapshots = useMemo(() => {
    return (snapshots ?? [])
      .filter(
        (snapshot) =>
          Array.isArray(snapshot.results),
      )
      .map((snapshot) => ({
        ...snapshot,
        timestamp: toDate(
          snapshot.timestamp,
        ),
      }))
      .sort(
        (a, b) =>
          a.timestamp.getTime() -
          b.timestamp.getTime(),
      );
  }, [snapshots]);

  /**
   * Keep playback state valid when the underlying
   * snapshot dataset changes.
   *
   * Do not blindly reset every render. Only reset when
   * the current playback index is no longer valid.
   */
  useEffect(() => {
    if (sortedSnapshots.length === 0) {
      setPlaybackIndex(0);
      setIsPlaying(false);
      return;
    }

    setPlaybackIndex((currentIndex) => {
      if (
        currentIndex >=
        sortedSnapshots.length
      ) {
        return (
          sortedSnapshots.length - 1
        );
      }

      return currentIndex;
    });
  }, [sortedSnapshots.length]);

  /**
   * Shared URL → journey map.
   *
   * This is intentionally calculated only once and then
   * reused by journeyData and trendCounts.
   */
  const allUrlJourneys = useMemo(() => {
    const urlJourneys =
      new Map<string, JourneyStep[]>();

    for (const snapshot of sortedSnapshots) {
      for (const result of snapshot.results ?? []) {
        if (
          !result?.url ||
          typeof result.position !== "number" ||
          !Number.isFinite(result.position)
        ) {
          continue;
        }

        if (!urlJourneys.has(result.url)) {
          urlJourneys.set(result.url, []);
        }

        const steps =
          urlJourneys.get(result.url)!;

        const previousStep =
          steps[steps.length - 1];

        const change = previousStep
          ? result.position -
            previousStep.position
          : 0;

        steps.push({
          url: result.url,
          title: result.title || "",
          domain: safeDomain(
            result.url,
            result.domain,
          ),
          position: result.position,
          changes: change,
          timestamp:
            snapshot.timestamp as Date,
          step: steps.length,
        });
      }
    }

    return urlJourneys;
  }, [sortedSnapshots]);

  /**
   * Build the journey data from the shared URL map.
   */
  const journeyData: JourneyData[] =
    useMemo(() => {
      if (!allUrlJourneys.size) {
        return [];
      }

      const journeys: JourneyData[] =
        Array.from(
          allUrlJourJourneysEntries(
            allUrlJourneys,
          ),
        ).map(([url, steps]) => {
          if (steps.length < 2) {
            return {
              url,
              domain:
                steps[0]?.domain || "",
              title:
                steps[0]?.title || url,
              journey: steps,
              totalMovement: 0,
              finalPosition:
                steps[0]?.position || 0,
              trend: "stable" as const,
              volatility: 0,
            };
          }

          const positions =
            steps.map(
              (step) => step.position,
            );

          const totalMovement =
            steps.reduce(
              (sum, step) =>
                sum +
                Math.abs(step.changes),
              0,
            );

          const firstPosition =
            steps[0]?.position ?? 0;

          const lastPosition =
            steps[steps.length - 1]
              ?.position ?? 0;

          const mean =
            positions.reduce(
              (sum, position) =>
                sum + position,
              0,
            ) /
            positions.length;

          const variance =
            positions.reduce(
              (sum, position) =>
                sum +
                Math.pow(
                  position - mean,
                  2,
                ),
              0,
            ) /
            positions.length;

          const volatility =
            Math.sqrt(variance);

          let trend: JourneyData["trend"] =
            "stable";

          const positionDiff =
            firstPosition -
            lastPosition;

          if (
            positionDiff >
            TREND_THRESHOLD
          ) {
            trend = "up";
          } else if (
            positionDiff <
            -TREND_THRESHOLD
          ) {
            trend = "down";
          }

          return {
            url,
            domain:
              steps[0]?.domain || "",
            title:
              steps[0]?.title || url,
            journey: steps,
            totalMovement,
            finalPosition: lastPosition,
            trend,
            volatility,
          };
        });

      let filtered = journeys.filter(
        (journey) =>
          journey.journey.length > 1,
      );

      if (selectedTrend !== "all") {
        filtered = filtered.filter(
          (journey) =>
            journey.trend ===
            selectedTrend,
        );
      }

      return filtered
        .sort((a, b) => {
          if (
            b.totalMovement !==
            a.totalMovement
          ) {
            return (
              b.totalMovement -
              a.totalMovement
            );
          }

          return (
            a.finalPosition -
            b.finalPosition
          );
        })
        .slice(0, maxJourneys);
    }, [
      allUrlJourneys,
      selectedTrend,
      maxJourneys,
    ]);

  /**
   * Trend counts derived from the same shared
   * allUrlJourneys map.
   */
  const trendCounts = useMemo(() => {
    const counts = {
      all: 0,
      up: 0,
      down: 0,
      stable: 0,
    };

    for (const steps of allUrlJourneys.values()) {
      if (steps.length < 2) {
        continue;
      }

      const firstPosition =
        steps[0]?.position ?? 0;

      const lastPosition =
        steps[steps.length - 1]
          ?.position ?? 0;

      const positionDiff =
        firstPosition -
        lastPosition;

      counts.all++;

      if (
        positionDiff >
        TREND_THRESHOLD
      ) {
        counts.up++;
      } else if (
        positionDiff <
        -TREND_THRESHOLD
      ) {
        counts.down++;
      } else {
        counts.stable++;
      }
    }

    return counts;
  }, [allUrlJourneys]);

  /**
   * Adapt rank spacing to the observed maximum rank.
   */
  useEffect(() => {
    const maxRank =
      getMaxRank(sortedSnapshots);

    const calculated =
      Math.max(
        8,
        Math.min(
          25,
          Math.floor(
            TARGET_CHART_HEIGHT /
              maxRank,
          ),
        ),
      );

    setPxPerRank(calculated);
  }, [sortedSnapshots]);

  /**
   * Playback timer.
   */
  useEffect(() => {
    if (
      !isPlaying ||
      sortedSnapshots.length === 0
    ) {
      return;
    }

    const timer = setInterval(() => {
      setPlaybackIndex(
        (previousIndex) => {
          if (
            previousIndex <
            sortedSnapshots.length - 1
          ) {
            return previousIndex + 1;
          }

          return 0;
        },
      );
    }, PLAYBACK_SPEED);

    return () =>
      clearInterval(timer);
  }, [
    isPlaying,
    sortedSnapshots.length,
  ]);

  /**
   * Current playback timestamp is used as the
   * authoritative marker for every individual journey.
   */
  const currentPlaybackTimestamp =
    sortedSnapshots[
      playbackIndex
    ]?.timestamp.getTime();

  const visibleCutoffTime =
    currentPlaybackTimestamp ??
    Infinity;

  const maxRank = useMemo(
    () => getMaxRank(sortedSnapshots),
    [sortedSnapshots],
  );

  const chartHeight = useMemo(() => {
    return (
      TOP_PADDING +
      maxRank * pxPerRank +
      40
    );
  }, [
    maxRank,
    pxPerRank,
  ]);

  const makePathD = useCallback(
    (
      steps: JourneyStep[],
      stepSpacing: number,
    ) => {
      const points = steps.map(
        (step, index) => {
          const x =
            LEFT_PADDING +
            index * stepSpacing;

          const y = posToY(
            step.position,
            pxPerRank,
            TOP_PADDING,
          );

          return `${
            index === 0 ? "M" : "L"
          } ${x},${y}`;
        },
      );

      return points.join(" ");
    },
    [pxPerRank],
  );

  const xStep = useMemo(() => {
    const maxSteps = Math.max(
      2,
      ...journeyData.map(
        (journey) =>
          journey.journey.length,
      ),
    );

    return Math.max(
      50,
      Math.floor(
        (WIDTH_AVAILABLE -
          LEFT_PADDING -
          40) /
          (maxSteps - 1),
      ),
    );
  }, [journeyData]);

  const xWidth = useMemo(() => {
    const maxSteps = Math.max(
      2,
      ...journeyData.map(
        (journey) =>
          journey.journey.length,
      ),
    );

    return (
      LEFT_PADDING +
      (maxSteps - 1) * xStep +
      60
    );
  }, [
    journeyData,
    xStep,
  ]);

  /**
   * Export displayed journey data as CSV.
   */
  const handleExport = useCallback(() => {
    if (onExport) {
      onExport();
      return;
    }

    const headers = [
      "URL",
      "Title",
      "Domain",
      "Trend",
      "Total Movement",
      "Volatility",
      "Final Position",
      "Journey Points",
    ].join(",");

    const rows = journeyData
      .map((site) => {
        const journeyPoints =
          site.journey
            .map(
              (step) =>
                `${step.timestamp
                  .toISOString()
                  .split("T")[0]}:${step.position}`,
            )
            .join(";");

        return [
          site.url,
          site.title,
          site.domain,
          site.trend,
          site.totalMovement,
          site.volatility.toFixed(2),
          site.finalPosition,
          journeyPoints,
        ]
          .map(csvEscape)
          .join(",");
      })
      .join("\n");

    const csv =
      `${headers}\n${rows}`;

    const blob = new Blob(
      [csv],
      {
        type: "text/csv;charset=utf-8;",
      },
    );

    const objectUrl =
      URL.createObjectURL(blob);

    const link =
      document.createElement("a");

    link.href = objectUrl;

    link.download =
      `serp_journey_${
        new Date()
          .toISOString()
          .split("T")[0]
      }.csv`;

    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    URL.revokeObjectURL(objectUrl);
  }, [
    journeyData,
    onExport,
  ]);

  if (!journeyData.length) {
    return (
      <Card className="border-l-4 border-l-blue-500">
        <CardHeader>
          <CardTitle>
            SERP Journey Flow
          </CardTitle>
        </CardHeader>

        <CardContent>
          <div className="text-center py-12 text-gray-500">
            <Target className="h-16 w-16 mx-auto mb-4 text-gray-400" />

            <h3 className="text-xl font-semibold mb-2">
              No Journey Data
            </h3>

            <p className="text-gray-600 mb-4">
              {selectedTrend === "all"
                ? "Add more snapshots to visualize rank changes over time."
                : `No ${selectedTrend} trends found. Try selecting a different filter.`}
            </p>

            {selectedTrend !== "all" && (
              <Button
                variant="outline"
                onClick={() =>
                  setSelectedTrend("all")
                }
              >
                Show All Trends
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-l-4 border-l-blue-500">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span>
            SERP Journey Flow
          </span>

          <Badge
            variant="secondary"
            className="bg-blue-100 text-blue-700"
          >
            {journeyData.length} journeys
            {" "}tracked
          </Badge>
        </CardTitle>

        <div className="flex items-center justify-between mt-4">
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() =>
                setIsPlaying(
                  (previous) =>
                    !previous,
                )
              }
            >
              {isPlaying ? (
                <Pause size={16} />
              ) : (
                <Play size={16} />
              )}

              {isPlaying
                ? " Pause"
                : " Play"}
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setPlaybackIndex(0);
                setIsPlaying(false);
              }}
            >
              <RotateCcw size={16} />
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={handleExport}
            >
              <Download size={16} />
              Export
            </Button>
          </div>

          <div className="flex gap-1">
            {(
              [
                "all",
                "up",
                "down",
                "stable",
              ] as const
            ).map((trend) => {
              const count =
                trendCounts[trend];

              const Icon =
                trend === "up"
                  ? TrendingUp
                  : trend === "down"
                    ? TrendingDown
                    : Target;

              return (
                <Button
                  key={trend}
                  size="sm"
                  variant={
                    selectedTrend ===
                    trend
                      ? "default"
                      : "ghost"
                  }
                  onClick={() =>
                    setSelectedTrend(
                      trend,
                    )
                  }
                  className="text-xs gap-1"
                >
                  <Icon size={12} />

                  {trend
                    .charAt(0)
                    .toUpperCase() +
                    trend.slice(1)}

                  <Badge
                    variant="secondary"
                    className="ml-1 text-xs"
                  >
                    {count}
                  </Badge>
                </Button>
              );
            })}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
        {isPlaying && (
          <div className="mb-4">
            <div className="flex justify-between text-sm text-gray-600 mb-1">
              <span>
                Playback Progress
              </span>

              <span>
                {playbackIndex + 1} of{" "}
                {sortedSnapshots.length}
              </span>
            </div>

            <div className="w-full bg-gray-200 rounded-full h-2">
              <div
                className="bg-blue-600 h-2 rounded-full transition-all duration-300"
                style={{
                  width: `${
                    ((playbackIndex + 1) /
                      sortedSnapshots.length) *
                    100
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {journeyData.map(
          (site, idx) => {
            const visibleSteps =
              site.journey.filter(
                (step) =>
                  step.timestamp.getTime() <=
                  visibleCutoffTime,
              );

            if (
              visibleSteps.length < 2
            ) {
              return null;
            }

            return (
              <div
                key={`${site.url}-${idx}`}
                className="bg-white rounded-lg shadow-sm border p-4"
              >
                <div className="flex items-center justify-between mb-3">
                  <div className="flex-1 min-w-0">
                    <h3 className="font-semibold text-gray-800 truncate">
                      {site.title ||
                        site.url}
                    </h3>

                    <p className="text-xs text-gray-500 truncate">
                      {site.url}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <Badge
                      variant="outline"
                      className="text-xs"
                      title={
                        visibleSteps.length <
                        4
                          ? `Based on only ${visibleSteps.length} snapshots — low confidence`
                          : `Based on ${visibleSteps.length} snapshots`
                      }
                    >
                      Volatility:{" "}
                      {site.volatility.toFixed(
                        1,
                      )}

                      {visibleSteps.length <
                        4 && "*"}
                    </Badge>

                    <Badge
                      className={`text-xs ${
                        site.trend === "up"
                          ? "bg-green-100 text-green-700 border-green-200"
                          : site.trend ===
                              "down"
                            ? "bg-red-100 text-red-700 border-red-200"
                            : "bg-gray-100 text-gray-700 border-gray-200"
                      }`}
                    >
                      {site.trend ===
                      "up" ? (
                        <>
                          <TrendingUp
                            size={12}
                            className="mr-1"
                          />
                          Improving
                        </>
                      ) : site.trend ===
                        "down" ? (
                        <>
                          <TrendingDown
                            size={12}
                            className="mr-1"
                          />
                          Declining
                        </>
                      ) : (
                        <>
                          <Target
                            size={12}
                            className="mr-1"
                          />
                          Stable
                        </>
                      )}
                    </Badge>
                  </div>
                </div>

                <svg
                  viewBox={`0 0 ${xWidth} ${chartHeight}`}
                  preserveAspectRatio="xMinYMin meet"
                  className="w-full h-[280px] border border-gray-100 rounded"
                >
                  {[1, 5, 10, 20, 30, 50].map(
                    (rank) => {
                      const y = posToY(
                        rank,
                        pxPerRank,
                        TOP_PADDING,
                      );

                      if (
                        y >
                        chartHeight - 20
                      ) {
                        return null;
                      }

                      return (
                        <g key={rank}>
                          <line
                            x1={
                              LEFT_PADDING -
                              8
                            }
                            y1={y}
                            x2={xWidth - 20}
                            y2={y}
                            stroke="#f1f5f9"
                            strokeWidth={1}
                          />

                          <text
                            x={
                              LEFT_PADDING -
                              12
                            }
                            y={y + 3}
                            textAnchor="end"
                            fontSize={9}
                            fill="#64748b"
                          >
                            #{rank}
                          </text>
                        </g>
                      );
                    },
                  )}

                  {visibleSteps.map(
                    (step, stepIndex) => {
                      const x =
                        LEFT_PADDING +
                        stepIndex *
                          xStep;

                      return (
                        <g
                          key={`${step.timestamp.getTime()}-${stepIndex}`}
                        >
                          <line
                            x1={x}
                            y1={
                              TOP_PADDING -
                              8
                            }
                            x2={x}
                            y2={
                              chartHeight -
                              25
                            }
                            stroke="#f8fafc"
                            strokeWidth={1}
                          />

                          <text
                            x={x}
                            y={
                              chartHeight -
                              8
                            }
                            textAnchor="middle"
                            fontSize={8}
                            fill="#64748b"
                          >
                            {step.timestamp.toLocaleDateString(
                              "en-US",
                              {
                                month:
                                  "short",
                                day:
                                  "numeric",
                              },
                            )}
                          </text>
                        </g>
                      );
                    },
                  )}

                  <defs>
                    <linearGradient
                      id={`gradient-${idx}`}
                      x1="0%"
                      y1="0%"
                      x2="100%"
                      y2="0%"
                    >
                      <stop
                        offset="0%"
                        stopColor={
                          site.trend ===
                          "up"
                            ? "#16a34a"
                            : site.trend ===
                                "down"
                              ? "#dc2626"
                              : "#6b7280"
                        }
                        stopOpacity="0.8"
                      />

                      <stop
                        offset="100%"
                        stopColor={
                          site.trend ===
                          "up"
                            ? "#16a34a"
                            : site.trend ===
                                "down"
                              ? "#dc2626"
                              : "#6b7280"
                        }
                        stopOpacity="0.3"
                      />
                    </linearGradient>
                  </defs>

                  <path
                    d={makePathD(
                      visibleSteps,
                      xStep,
                    )}
                    fill="none"
                    stroke={`url(#gradient-${idx})`}
                    strokeWidth={2.5}
                    strokeLinecap="round"
                  />

                  {visibleSteps.map(
                    (point, pointIndex) => {
                      const cx =
                        LEFT_PADDING +
                        pointIndex *
                          xStep;

                      const cy =
                        posToY(
                          point.position,
                          pxPerRank,
                          TOP_PADDING,
                        );

                      /**
                       * Playback is based on the global snapshot
                       * timestamp, not the URL journey's local array index.
                       */
                      const isCurrent =
                        currentPlaybackTimestamp !==
                          undefined &&
                        point.timestamp.getTime() ===
                          currentPlaybackTimestamp;

                      const isFirst =
                        pointIndex === 0;

                      const isLast =
                        pointIndex ===
                        visibleSteps.length -
                          1;

                      return (
                        <g
                          key={`${point.timestamp.getTime()}-${pointIndex}`}
                        >
                          <circle
                            cx={cx}
                            cy={cy}
                            r={
                              isCurrent
                                ? 6
                                : isFirst ||
                                    isLast
                                  ? 5
                                  : 3.5
                            }
                            fill={
                              isCurrent
                                ? "#3b82f6"
                                : isFirst
                                  ? "#16a34a"
                                  : isLast
                                    ? "#dc2626"
                                    : "#94a3b8"
                            }
                            stroke="white"
                            strokeWidth={2}
                          />

                          {(isCurrent ||
                            isFirst ||
                            isLast) && (
                            <text
                              x={cx}
                              y={cy - 12}
                              textAnchor="middle"
                              fontSize={10}
                              fontWeight="600"
                              fill={
                                isCurrent
                                  ? "#3b82f6"
                                  : isFirst
                                    ? "#16a34a"
                                    : "#dc2626"
                              }
                            >
                              #
                              {
                                point.position
                              }
                            </text>
                          )}
                        </g>
                      );
                    },
                  )}
                </svg>

                <div className="mt-3 flex justify-between text-sm text-gray-600">
                  <div>
                    Movement:{" "}
                    {site.totalMovement}{" "}
                    positions
                  </div>

                  <div>
                    Steps:{" "}
                    {site.journey.length}
                  </div>

                  <div>
                    Final: #
                    {
                      site.finalPosition
                    }
                  </div>
                </div>
              </div>
            );
          },
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Keeps the journey mapping expression readable without
 * rebuilding the underlying Map.
 */
function allUrlJourJourneysEntries(
  journeys: Map<
    string,
    JourneyStep[]
  >,
): IterableIterator<
  [string, JourneyStep[]]
> {
  return journeys.entries();
}