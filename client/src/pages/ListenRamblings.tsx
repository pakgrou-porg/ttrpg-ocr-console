import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Search, Filter, Database, Sparkles, Loader2, AlertTriangle, ScrollText, ChevronDown, ChevronUp,
} from "lucide-react";
import { useState } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { trpc } from "@/lib/trpc";
import { Streamdown } from "streamdown";
import {
  ArkanumResultCard,
  ArkanumEmptyState,
  ConsultTheReferee,
} from "@/components/ArkanumPanels";

const BLOCK_TYPES = [
  { value: "any", label: "Any passage type" },
  { value: "paragraph", label: "Paragraphs & prose" },
  { value: "heading", label: "Headings & entries" },
  { value: "stat_block", label: "Stat blocks" },
  { value: "table", label: "Tables" },
  { value: "rule_term", label: "Rules & terms" },
  { value: "sidebar", label: "Sidebars & callouts" },
  { value: "advertisement", label: "Advertisements" },
] as const;

const DOCUMENT_TYPES = [
  { value: "any", label: "All volumes" },
  { value: "book", label: "Books" },
  { value: "guide", label: "Guides" },
  { value: "periodical", label: "Periodicals" },
  { value: "magazine", label: "Magazines" },
  { value: "supplement", label: "Supplements" },
  { value: "adventure", label: "Adventures" },
] as const;

export default function ListenRamblings() {
  const [searchQuery, setSearchQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [gameSystem, setGameSystem] = useState("any");
  const [documentType, setDocumentType] = useState("any");
  const [blockType, setBlockType] = useState("any");
  const [showFilters, setShowFilters] = useState(true);
  const [showSources, setShowSources] = useState(false);

  const { data: systems } = trpc.gameSystems.list.useQuery();

  const searchEnabled = submitted.trim().length > 0;
  const {
    data: results,
    isLoading: searching,
    isFetching,
    isError,
    error: searchError,
  } = trpc.arkanum.search.useQuery(
    {
      query: submitted.trim(),
      gameSystem: gameSystem !== "any" ? gameSystem : undefined,
      documentType: documentType !== "any" ? documentType : undefined,
      blockType: blockType !== "any" ? blockType : undefined,
      limit: 25,
    },
    { enabled: searchEnabled, placeholderData: keepPreviousData },
  );

  const loreMutation = trpc.arkanum.generateLore.useMutation({
    onError: () => setShowSources(false),
  });

  const lore = loreMutation.data;

  const handleRandomRambling = () => {
    setShowSources(false);
    loreMutation.mutate({
      seedTopic: searchQuery.trim() || undefined,
      gameSystem: gameSystem !== "any" ? gameSystem : undefined,
    });
  };

  const runSearch = () => setSubmitted(searchQuery.trim());

  return (
    <div className="space-y-8 animate-in fade-in duration-500">
      <div>
        <h1 className="text-4xl font-bold tracking-tight mb-2 flex items-center gap-3">
          <Search className="w-10 h-10 text-primary" />
          Listen to Ramblings
        </h1>
        <p className="text-lg text-muted-foreground max-w-3xl">
          Explore the entire structured corpus. Use hybrid natural-language queries with filters, ask
          The Referee for cited rulings, or simply listen to the ramblings of the Arkanum — woven from
          passages it actually found in your library.
        </p>
      </div>

      <div className="flex gap-4 flex-wrap">
        <div className="relative flex-1 min-w-[300px] max-w-3xl">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground" />
          <Input
            placeholder="Ask the Arkanum (e.g., 'oriental dragons', 'initiative surprise rules')..."
            className="pl-10 h-12 text-lg bg-card/50 backdrop-blur-sm border-border/50"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && runSearch()}
          />
        </div>
        <Button className="h-12 px-8 gap-2" onClick={runSearch} disabled={!searchQuery.trim() || isFetching}>
          {isFetching && searchEnabled ? <Loader2 className="w-5 h-5 animate-spin" /> : <Database className="w-5 h-5" />}
          Query the Vault
        </Button>
        <Button
          variant="secondary"
          className="h-12 px-4 gap-2 bg-purple-500/20 text-purple-500 hover:bg-purple-500/30 border border-purple-500/30"
          onClick={handleRandomRambling}
          disabled={loreMutation.isPending}
        >
          {loreMutation.isPending ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : (
            <Sparkles className="w-5 h-5" />
          )}
          {loreMutation.isPending ? "Channeling..." : "Voice of the Arkanum"}
        </Button>
        <Button
          variant="outline"
          className="h-12 px-4 gap-2"
          onClick={() => setShowFilters((v) => !v)}
        >
          <Filter className="w-5 h-5" />
          Filters
        </Button>
      </div>

      {/* Grounded lore output — Voice of the Arkanum */}
      {(lore || loreMutation.isPending || loreMutation.isError) && (
        <Card className="bg-gradient-to-br from-purple-500/5 to-violet-500/5 border-purple-500/30 backdrop-blur-sm">
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-purple-400" />
              Voice of the Arkanum
              {lore && (
                <Badge variant="outline" className="ml-2 font-mono text-xs">{lore.topic}</Badge>
              )}
            </CardTitle>
            <CardDescription>
              Lore woven from {lore ? `${lore.retrievedCount} retrieved passage${lore.retrievedCount === 1 ? "" : "s"}` : "the depths of the vault"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {loreMutation.isPending ? (
              <div className="flex items-center gap-3 text-muted-foreground">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span className="italic">The Arkanum stirs... channeling ancient knowledge...</span>
              </div>
            ) : loreMutation.isError ? (
              <p className="text-destructive text-sm">
                The Arkanum could not be reached. {loreMutation.error.message}
              </p>
            ) : lore ? (
              <>
                <div className="prose prose-invert prose-sm max-w-none">
                  <Streamdown>{lore.loreText}</Streamdown>
                </div>

                {lore.associatedMechanics.length > 0 && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs uppercase tracking-wider text-muted-foreground">Associated mechanics:</span>
                    {lore.associatedMechanics.map((m, i) => (
                      <Badge key={i} variant="outline" className="font-mono text-xs border-purple-500/40 text-purple-300">
                        {m}
                      </Badge>
                    ))}
                  </div>
                )}

                <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                  {lore.gameSystem && <Badge variant="outline" className="font-mono">{lore.gameSystem}</Badge>}
                  <span className="font-mono opacity-70">{lore.model}</span>
                  {lore.retrievedCards.length > 0 && (
                    <button
                      className="flex items-center gap-1 hover:text-purple-300 transition-colors"
                      onClick={() => setShowSources((v) => !v)}
                    >
                      {showSources ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      {showSources ? "Hide" : "Show"} source passages ({lore.retrievedCards.length})
                    </button>
                  )}
                </div>

                {showSources && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {lore.retrievedCards.map((card) => (
                      <ArkanumResultCard key={`${card.id}-${card.score.toFixed(6)}`} card={card} />
                    ))}
                  </div>
                )}
              </>
            ) : null}
          </CardContent>
        </Card>
      )}

      <div className={`grid grid-cols-1 ${showFilters ? "lg:grid-cols-4" : "lg:grid-cols-1"} gap-8`}>
        {/* Filters Sidebar — live values */}
        {showFilters && (
          <Card className="bg-card/50 backdrop-blur-sm border-border/50 h-fit">
            <CardHeader>
              <CardTitle className="text-xl">Filters</CardTitle>
              <CardDescription>Applies to the next vault query.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="space-y-2">
                <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wider">Game System</h3>
                <Select value={gameSystem} onValueChange={setGameSystem}>
                  <SelectTrigger className="bg-background/50 border-border/50">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="any">All systems</SelectItem>
                    {(systems ?? []).map((s) => (
                      <SelectItem key={s.id} value={s.name}>{s.abbreviation || s.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wider">Passage Type</h3>
                <div className="space-y-1.5">
                  {BLOCK_TYPES.map((b) => (
                    <label key={b.value} className="flex items-center gap-2 text-sm cursor-pointer">
                      <input
                        type="radio"
                        name="blockType"
                        checked={blockType === b.value}
                        onChange={() => setBlockType(b.value)}
                        className="border-border/50 bg-background/50 text-primary focus:ring-primary"
                      />
                      {b.label}
                    </label>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wider">Source Material</h3>
                <Select value={documentType} onValueChange={setDocumentType}>
                  <SelectTrigger className="bg-background/50 border-border/50">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {DOCUMENT_TYPES.map((d) => (
                      <SelectItem key={d.value} value={d.value}>{d.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Live Search Results */}
        <Card className={`${showFilters ? "lg:col-span-3" : ""} bg-card/50 backdrop-blur-sm border-border/50`}>
          <CardHeader>
            <CardTitle className="text-2xl">Results</CardTitle>
            <CardDescription>
              {!searchEnabled
                ? "Submit a query to consult the hybrid index (pgvector RRF + keyword)."
                : searching || isFetching
                  ? "Consulting the vault..."
                  : `${results?.length ?? 0} result${results?.length === 1 ? "" : "s"} for “${submitted}”`
              }
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!searchEnabled ? (
              <div className="flex flex-col items-center text-center py-10 text-muted-foreground">
                <ScrollText className="w-8 h-8 mb-3 opacity-40" />
                <p className="text-sm">The shelves await your question.</p>
              </div>
            ) : searching ? (
              <div className="space-y-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="h-28 rounded-md bg-muted/20 border border-border/40 animate-pulse" />
                ))}
              </div>
            ) : isError ? (
              <div className="flex items-center gap-3 text-destructive text-sm py-6">
                <AlertTriangle className="w-5 h-5" />
                The Arkanum could not be reached. {searchError?.message}
              </div>
            ) : !results || results.length === 0 ? (
              <ArkanumEmptyState query={submitted} />
            ) : (
              <div className="space-y-4">
                {results.map((card) => (
                  <ArkanumResultCard key={`${card.id}-${card.score.toFixed(6)}`} card={card} />
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* ─── Consult The Referee ───────────────────────────────────────────── */}
      <ConsultTheReferee defaultGameSystem={gameSystem !== "any" ? gameSystem : undefined} />
    </div>
  );
}
