import { useState } from "react";
import { trpc } from "@/lib/trpc";
import type { ArkanumSearchResultCard } from "../../../server/pipeline/hybridSearch";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  BookMarked, ChevronRight, Gavel, Loader2, ScrollText, ShieldCheck, Sparkles,
} from "lucide-react";
import { Streamdown } from "streamdown";

// ─── Saved-entry snapshots (persisted in profile.savedEntries / savedGroups) ──

export interface SavedEntrySnapshot {
  id: number;
  title: string;
  gameSystem: string | null;
  documentTitle: string;
  sectionHeading: string | null;
  runningHeader: string | null;
  printedPageLabel: string | null;
  pageNumber: number;
  blockType: string;
  snippet: string;
}

export function cardToSnapshot(card: ArkanumSearchResultCard): SavedEntrySnapshot {
  const content = card.content ?? "";
  return {
    id: card.id,
    title: card.title,
    gameSystem: card.gameSystem ?? null,
    documentTitle: card.documentTitle,
    sectionHeading: card.sectionHeading ?? null,
    runningHeader: card.runningHeader ?? null,
    printedPageLabel: card.printedPageLabel ?? null,
    pageNumber: card.pageNumber,
    blockType: card.blockType,
    snippet: content.length > 220 ? `${content.slice(0, 220).trimEnd()}…` : content,
  };
}

/** Parse a `profile.savedEntries` string — JSON snapshots written by this UI, or legacy raw labels. */
export function parseSavedEntry(raw: string): SavedEntrySnapshot | null {
  if (!raw.startsWith("{")) return null;
  try {
    const obj = JSON.parse(raw);
    if (
      obj && typeof obj === "object" &&
      typeof obj.id === "number" && typeof obj.title === "string" &&
      typeof obj.documentTitle === "string"
    ) {
      return obj as SavedEntrySnapshot;
    }
    return null;
  } catch {
    return null;
  }
}

export function citationLabel(entry: {
  documentTitle?: string;
  runningHeader?: string | null;
  sectionHeading?: string | null;
  printedPageLabel?: string | null;
  pageNumber?: number;
}): string {
  const crumbs = [entry.runningHeader, entry.sectionHeading]
    .map((s) => (s ?? "").toString().trim())
    .filter(Boolean);
  const page = entry.printedPageLabel ?? (entry.pageNumber != null ? String(entry.pageNumber) : null);
  const tail = page ? `p. ${page}` : null;
  return [entry.documentTitle, ...crumbs, tail].filter(Boolean).join(" › ");
}

// ─── Result card ──────────────────────────────────────────────────────────────

const BLOCK_TYPE_STYLES: Record<string, string> = {
  table: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  stat_block: "bg-red-500/15 text-red-400 border-red-500/30",
  spell_block: "bg-sky-500/15 text-sky-400 border-sky-500/30",
  heading: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  rule_term: "bg-violet-500/15 text-violet-400 border-violet-500/30",
};

export function ArkanumResultCard({
  card,
  onSave,
  saveDisabled,
}: {
  card: ArkanumSearchResultCard;
  onSave?: (card: ArkanumSearchResultCard) => void;
  saveDisabled?: boolean;
}) {
  const crumbs = [card.runningHeader, card.sectionHeading].filter((s) => s && s.trim()).map(String);
  const pageLabel = card.printedPageLabel ?? String(card.pageNumber ?? "");
  return (
    <div className="p-4 rounded-md bg-muted/20 border border-border/50 hover:border-primary/50 transition-colors group">
      <div className="flex justify-between items-start gap-3 mb-1.5">
        <h3 className="font-bold text-lg text-primary leading-snug">{card.title}</h3>
        <div className="flex items-center gap-2 shrink-0">
          {card.gameSystem && (
            <span className="text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-secondary text-secondary-foreground">
              {card.gameSystem}
            </span>
          )}
          <span
            className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded border ${
              BLOCK_TYPE_STYLES[card.blockType] ?? "bg-secondary text-secondary-foreground border-transparent"
            }`}
          >
            {card.blockType.replace(/_/g, " ")}
          </span>
          {onSave && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 opacity-0 group-hover:opacity-100 transition-opacity"
              disabled={saveDisabled}
              onClick={() => onSave(card)}
              title="Save to Grimoire"
            >
              <BookMarked className="w-4 h-4 text-primary" />
            </Button>
          )}
        </div>
      </div>

      {/* Source breadcrumb: book › running header › section › printed page */}
      <div className="flex items-center gap-1 flex-wrap text-xs text-muted-foreground mb-2 font-mono">
        <ScrollText className="w-3.5 h-3.5 text-amber-500/70 shrink-0" />
        <span className="text-amber-200/80">{card.documentTitle}</span>
        {crumbs.map((c, i) => (
          <span key={i} className="flex items-center gap-1">
            <ChevronRight className="w-3 h-3 opacity-50" />
            <span>{c}</span>
          </span>
        ))}
        {pageLabel && (
          <>
            <ChevronRight className="w-3 h-3 opacity-50" />
            <span className="px-1.5 py-0.5 rounded bg-background border border-border/50 text-primary">p. {pageLabel}</span>
          </>
        )}
      </div>

      <p className="text-sm text-foreground/90 whitespace-pre-wrap line-clamp-4">{card.content}</p>

      {card.tableData?.caption && (
        <p className="text-xs italic text-muted-foreground mt-2">Table: {card.tableData.caption}</p>
      )}

      <div className="flex items-center justify-between mt-3 text-[11px] text-muted-foreground">
        <span>
          {card.vectorRank != null && card.keywordRank != null
            ? `vector #${card.vectorRank} · keyword #${card.keywordRank}`
            : card.vectorRank != null
              ? `vector #${card.vectorRank}`
              : card.keywordRank != null
                ? `keyword #${card.keywordRank}`
                : "rank merged"}
        </span>
        <span className="font-mono">RRF {card.score.toFixed(4)}</span>
      </div>
    </div>
  );
}

// ─── Empty / error states ─────────────────────────────────────────────────────

export function ArkanumEmptyState({ query }: { query?: string }) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-12 px-6 rounded-md border border-dashed border-border/60 bg-muted/10">
      <Sparkles className="w-8 h-8 text-muted-foreground/50 mb-3" />
      <p className="text-muted-foreground max-w-md">
        {query ? (
          <>
            The Arkanum holds no scroll matching{" "}
            <span className="text-primary font-medium">“{query}”</span>.
          </>
        ) : (
          "The vault is silent."
        )}
      </p>
      <p className="text-xs text-muted-foreground/70 mt-2 max-w-md">
        Ensure documents are ingested, content assembly has run, and embeddings are generated for this
        volume (The Artificers → Corpus Forge).
      </p>
    </div>
  );
}

// ─── Consult The Referee (rules arbitration with citations) ───────────────────

export function ConsultTheReferee({ defaultGameSystem }: { defaultGameSystem?: string }) {
  const [question, setQuestion] = useState("");
  const [gameSystem, setGameSystem] = useState(defaultGameSystem ?? "any");

  const { data: systems } = trpc.gameSystems.list.useQuery();
  const refereeMutation = trpc.arkanum.askReferee.useMutation();
  const result = refereeMutation.data;

  const ask = () => {
    const q = question.trim();
    if (!q || refereeMutation.isPending) return;
    refereeMutation.mutate({
      question: q,
      gameSystem: gameSystem !== "any" ? gameSystem : undefined,
    });
  };

  return (
    <Card className="bg-gradient-to-br from-amber-500/5 to-orange-500/5 border-amber-500/30 backdrop-blur-sm">
      <CardHeader className="pb-3">
        <CardTitle className="text-xl flex items-center gap-2">
          <Gavel className="w-5 h-5 text-amber-400" />
          Consult The Referee
        </CardTitle>
        <CardDescription>
          Pose a rules question — The Referee arbitrates strictly from cited passages of the indexed corpus.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex gap-3 flex-wrap">
          <div className="relative flex-1 min-w-[260px]">
            <Input
              placeholder="e.g., Can a druid cast speak with animals as a bonus action while wild shaped?"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && ask()}
              className="bg-card/50 backdrop-blur-sm border-border/50"
            />
          </div>
          <Select value={gameSystem} onValueChange={setGameSystem}>
            <SelectTrigger className="w-[180px] bg-card/50 border-border/50">
              <SelectValue placeholder="Game system" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">Any system</SelectItem>
              {(systems ?? []).map((s) => (
                <SelectItem key={s.id} value={s.name}>
                  {s.abbreviation || s.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button className="gap-2" onClick={ask} disabled={!question.trim() || refereeMutation.isPending}>
            {refereeMutation.isPending ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <ShieldCheck className="w-4 h-4" />
            )}
            {refereeMutation.isPending ? "Arbitrating..." : "Request Ruling"}
          </Button>
        </div>

        {refereeMutation.isError && (
          <p className="text-destructive text-sm">
            The Referee could not be reached. {refereeMutation.error.message}
          </p>
        )}

        {result && (
          <div className="space-y-4 rounded-md border border-amber-500/20 bg-background/40 p-4">
            <div className="flex items-center gap-3 flex-wrap text-xs text-muted-foreground">
              <Badge variant="outline" className="border-amber-500/40 text-amber-300 font-mono">
                confidence {(result.confidence * 100).toFixed(0)}%
              </Badge>
              {result.gameSystem && (
                <Badge variant="outline" className="font-mono">{result.gameSystem}</Badge>
              )}
              <span>{result.retrievedCount} source passages consulted</span>
              <span className="font-mono opacity-70">{result.model}</span>
            </div>

            <div className="prose prose-invert prose-sm max-w-none">
              <Streamdown>{result.ruling}</Streamdown>
            </div>

            {result.ambiguityNotes && (
              <div className="text-xs text-amber-300/80 border-l-2 border-amber-500/40 pl-3 italic">
                {result.ambiguityNotes}
              </div>
            )}

            {result.citations.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Citations
                </h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {result.citations.map((c, i) => (
                    <div key={i} className="rounded border border-border/50 bg-muted/10 p-2.5 text-xs">
                      <div className="flex items-center gap-1 font-mono text-amber-200/90 mb-1">
                        <ScrollText className="w-3 h-3 shrink-0" />
                        <span className="truncate">{c.source}</span>
                        {c.page && <span className="text-primary shrink-0">· p. {c.page}</span>}
                      </div>
                      {c.section && <div className="text-muted-foreground mb-1">{c.section}</div>}
                      <p className="line-clamp-3 text-foreground/80 italic">“{c.excerpt}”</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
