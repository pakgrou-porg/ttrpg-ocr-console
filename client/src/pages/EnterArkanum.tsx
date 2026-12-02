import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Search, X, FolderPlus, PlayCircle, BookOpen, Loader2, Trash2, Sparkles, AlertTriangle,
} from "lucide-react";
import { useMemo, useState } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import LibraryShelves from "@/components/LibraryShelves";
import {
  ArkanumResultCard,
  ArkanumEmptyState,
  ConsultTheReferee,
  cardToSnapshot,
  parseSavedEntry,
  type SavedEntrySnapshot,
} from "@/components/ArkanumPanels";
import type { ArkanumSearchResultCard } from "../../../server/pipeline/hybridSearch";

interface SavedGroup {
  id: string;
  name: string;
  entries: string[];
}

function snapshotKey(s: SavedEntrySnapshot | null, raw: string): string {
  return s ? `card:${s.id}` : `raw:${raw}`;
}

export default function EnterArkanum() {
  const [searchQuery, setSearchQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [gameSystem, setGameSystem] = useState("any");
  const [saveTarget, setSaveTarget] = useState<ArkanumSearchResultCard | null>(null);
  const [saveGroupChoice, setSaveGroupChoice] = useState("none");
  const [newGroupName, setNewGroupName] = useState("");
  const [addingGroup, setAddingGroup] = useState(false);
  const [groupNameDraft, setGroupNameDraft] = useState("");

  const { data: systems } = trpc.gameSystems.list.useQuery();
  const { data: profile } = trpc.profile.get.useQuery();
  const utils = trpc.useUtils();

  const profileMutation = trpc.profile.upsert.useMutation({
    onSuccess: () => {
      utils.profile.get.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });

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
      limit: 24,
    },
    { enabled: searchEnabled, placeholderData: keepPreviousData },
  );

  const savedEntries = useMemo(
    () => ((profile?.savedEntries as string[]) ?? []).map((raw) => ({ raw, parsed: parseSavedEntry(raw) })),
    [profile],
  );
  const savedGroups = useMemo<SavedGroup[]>(
    () => (profile?.savedGroups as SavedGroup[] | null) ?? [],
    [profile],
  );

  const runSearch = () => setSubmitted(searchQuery.trim());

  const persist = (entries: string[], groups: SavedGroup[]) =>
    profileMutation.mutate({ savedEntries: entries, savedGroups: groups });

  const handleSave = () => {
    if (!saveTarget) return;
    const snapshot = JSON.stringify(cardToSnapshot(saveTarget));
    const key = `card:${saveTarget.id}`;

    const entries = [...savedEntries.map((e) => e.raw)];
    if (!entries.some((raw) => snapshotKey(parseSavedEntry(raw), raw) === key)) entries.push(snapshot);

    const groups: SavedGroup[] = savedGroups.map((g) => ({ ...g, entries: [...g.entries] }));
    if (saveGroupChoice.startsWith("new:") && newGroupName.trim()) {
      const name = newGroupName.trim();
      let group = groups.find((g) => g.name.toLowerCase() === name.toLowerCase());
      if (!group) {
        group = { id: `grp-${Date.now()}`, name, entries: [] };
        groups.push(group);
      }
      if (!group.entries.includes(snapshot)) group.entries.push(snapshot);
    } else if (saveGroupChoice !== "none") {
      const group = groups.find((g) => g.id === saveGroupChoice);
      if (group && !group.entries.includes(snapshot)) group.entries.push(snapshot);
    }

    persist(entries, groups);
    toast.success(`“${saveTarget.title}” inscribed into your grimoire.`);
    setSaveTarget(null);
    setSaveGroupChoice("none");
    setNewGroupName("");
  };

  const removeEntry = (raw: string) => {
    const key = snapshotKey(parseSavedEntry(raw), raw);
    persist(
      savedEntries.filter((e) => snapshotKey(e.parsed, e.raw) !== key).map((e) => e.raw),
      savedGroups.map((g) => ({ ...g, entries: g.entries.filter((e) => snapshotKey(parseSavedEntry(e), e) !== key) })),
    );
  };

  const createGroup = () => {
    const name = groupNameDraft.trim();
    if (!name) return;
    persist(
      savedEntries.map((e) => e.raw),
      [...savedGroups, { id: `grp-${Date.now()}`, name, entries: [] }],
    );
    setGroupNameDraft("");
    setAddingGroup(false);
    toast.success(`Grimoire “${name}” bound.`);
  };

  const deleteGroup = (id: string) => {
    persist(savedEntries.map((e) => e.raw), savedGroups.filter((g) => g.id !== id));
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-500">
      <div>
        <h1 className="text-4xl font-bold tracking-tight mb-2 flex items-center gap-3">
          <PlayCircle className="w-10 h-10 text-primary" />
          Enter the Arkanum
        </h1>
        <p className="text-lg text-muted-foreground max-w-3xl">
          Consult extracted records mid-session with hybrid semantic + exact-mechanic search, browse the
          library shelves, and organize citations into grimoires for quick reference.
        </p>
      </div>

      <Tabs defaultValue="active-play" className="w-full">
        <TabsList className="bg-card/50 border border-border/50 h-11">
          <TabsTrigger value="active-play" className="gap-2 data-[state=active]:bg-primary/10 data-[state=active]:text-primary">
            <PlayCircle className="w-4 h-4" />
            Active Play
          </TabsTrigger>
          <TabsTrigger value="library" className="gap-2 data-[state=active]:bg-primary/10 data-[state=active]:text-primary">
            <BookOpen className="w-4 h-4" />
            Library Shelves
          </TabsTrigger>
        </TabsList>

        {/* ─── Active Play Tab ───────────────────────────────────────────── */}
        <TabsContent value="active-play" className="mt-6 space-y-8">
          <div className="flex gap-4 flex-wrap">
            <div className="relative flex-1 min-w-[280px] max-w-2xl">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground" />
              <Input
                placeholder="Quick search for active play (e.g., 'Goblin stats', 'Fireball spell')..."
                className="pl-10 h-12 text-lg bg-card/50 backdrop-blur-sm border-border/50"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && runSearch()}
              />
            </div>
            <Button className="h-12 px-8 gap-2" onClick={runSearch} disabled={!searchQuery.trim() || isFetching}>
              {isFetching && searchEnabled ? <Loader2 className="w-5 h-5 animate-spin" /> : <Search className="w-5 h-5" />}
              Search
            </Button>
          </div>

          {/* Game system quick chips */}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs uppercase tracking-wider text-muted-foreground font-medium">System:</span>
            <button
              onClick={() => setGameSystem("any")}
              className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                gameSystem === "any"
                  ? "border-primary/60 bg-primary/10 text-primary"
                  : "border-border/50 bg-background/50 text-muted-foreground hover:border-primary/40"
              }`}
            >
              All
            </button>
            {(systems ?? []).map((s) => (
              <button
                key={s.id}
                onClick={() => setGameSystem(s.name)}
                className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                  gameSystem === s.name
                    ? "border-primary/60 bg-primary/10 text-primary"
                    : "border-border/50 bg-background/50 text-muted-foreground hover:border-primary/40"
                }`}
              >
                {s.abbreviation || s.name}
              </button>
            ))}
          </div>

          {/* ─── Live Search Results ─────────────────────────────────────── */}
          {searchEnabled && (
            <Card className="bg-card/50 backdrop-blur-sm border-border/50">
              <CardHeader className="pb-3">
                <CardTitle className="text-2xl">
                  Results
                  <span className="ml-3 text-sm font-normal text-muted-foreground">
                    for “{submitted}”
                    {gameSystem !== "any" && <Badge variant="outline" className="ml-2 font-mono">{gameSystem}</Badge>}
                  </span>
                </CardTitle>
                <CardDescription>
                  {searching || isFetching
                    ? "Consulting the vault..."
                    : `${results?.length ?? 0} passage${results?.length === 1 ? "" : "s"} recovered by hybrid search (pgvector RRF + keyword)`}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {searching ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {Array.from({ length: 4 }).map((_, i) => (
                      <div key={i} className="h-36 rounded-md bg-muted/20 border border-border/40 animate-pulse" />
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
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {results.map((card) => (
                      <ArkanumResultCard
                        key={`${card.id}-${card.score.toFixed(6)}`}
                        card={card}
                        saveDisabled={profileMutation.isPending}
                        onSave={(c) => {
                          setSaveTarget(c);
                          setSaveGroupChoice("none");
                          setNewGroupName("");
                        }}
                      />
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            {/* Saved Records — live from profile.savedEntries */}
            <Card className="lg:col-span-2 bg-card/50 backdrop-blur-sm border-border/50">
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle className="text-2xl">Universal Memory</CardTitle>
                  <CardDescription>Your pinned entities, spells, and rules for fast access.</CardDescription>
                </div>
                <span className="text-xs font-mono px-2 py-1 rounded bg-secondary text-secondary-foreground">
                  {savedEntries.length} saved
                </span>
              </CardHeader>
              <CardContent>
                {savedEntries.length === 0 ? (
                  <div className="flex flex-col items-center text-center py-8 text-muted-foreground">
                    <Sparkles className="w-6 h-6 mb-2 opacity-50" />
                    <p className="text-sm">Nothing pinned yet.</p>
                    <p className="text-xs text-muted-foreground/70 mt-1">
                      Search above and hit the bookmark icon on any result to inscribe it here.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {savedEntries.map(({ raw, parsed }) =>
                      parsed ? (
                        <div
                          key={raw.slice(0, 48)}
                          className="relative p-4 rounded-md bg-muted/20 border border-border/50 hover:border-primary/50 transition-colors group"
                        >
                          <Button
                            variant="ghost"
                            size="icon"
                            className="absolute top-2 right-2 h-6 w-6 opacity-0 group-hover:opacity-100"
                            onClick={() => removeEntry(raw)}
                            title="Remove"
                          >
                            <Trash2 className="w-3.5 h-3.5 text-destructive" />
                          </Button>
                          <div className="flex justify-between items-start mb-2 pr-6">
                            <h3 className="font-bold text-lg text-primary">{parsed.title}</h3>
                            {parsed.gameSystem && (
                              <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-secondary text-secondary-foreground">
                                {parsed.gameSystem}
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-mono text-muted-foreground mb-2 truncate">
                            {parsed.documentTitle}
                            {parsed.sectionHeading ? ` › ${parsed.sectionHeading}` : ""}
                            {(parsed.printedPageLabel ?? parsed.pageNumber) != null ? ` › p. ${parsed.printedPageLabel ?? parsed.pageNumber}` : ""}
                          </p>
                          <p className="text-sm text-muted-foreground line-clamp-3">{parsed.snippet}</p>
                        </div>
                      ) : (
                        <div key={raw.slice(0, 48)} className="p-3 rounded-md bg-muted/20 border border-border/50 text-sm flex justify-between items-center gap-2">
                          <span className="truncate">{raw}</span>
                          <button onClick={() => removeEntry(raw)} title="Remove">
                            <X className="w-4 h-4 text-destructive shrink-0" />
                          </button>
                        </div>
                      ),
                    )}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Grimoires — live from profile.savedGroups */}
            <Card className="bg-card/50 backdrop-blur-sm border-border/50">
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle className="text-2xl">Grimoires</CardTitle>
                  <CardDescription>Organize records by encounter or session.</CardDescription>
                </div>
                <Button variant="ghost" size="icon" onClick={() => setAddingGroup((v) => !v)} title="Bind new grimoire">
                  <FolderPlus className="w-5 h-5" />
                </Button>
              </CardHeader>
              <CardContent>
                {addingGroup && (
                  <div className="flex gap-2 mb-4">
                    <Input
                      autoFocus
                      placeholder="e.g., Session 12 — Crypt"
                      value={groupNameDraft}
                      onChange={(e) => setGroupNameDraft(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && createGroup()}
                      className="h-9"
                    />
                    <Button size="sm" onClick={createGroup} disabled={!groupNameDraft.trim() || profileMutation.isPending}>
                      Bind
                    </Button>
                  </div>
                )}
                {savedGroups.length === 0 && !addingGroup ? (
                  <div className="flex flex-col items-center text-center py-8 text-muted-foreground">
                    <BookOpen className="w-6 h-6 mb-2 opacity-50" />
                    <p className="text-sm">No grimoires bound yet.</p>
                    <p className="text-xs text-muted-foreground/70 mt-1">
                      Create one, then save search results into it.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {savedGroups.map((g) => (
                      <div
                        key={g.id}
                        className="flex items-center justify-between p-3 rounded-md bg-muted/20 border border-border/50 hover:bg-muted/30 cursor-pointer transition-colors group"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-8 h-8 rounded bg-primary/20 flex items-center justify-center text-primary font-bold shrink-0">
                            {g.name.charAt(0).toUpperCase()}
                          </div>
                          <div className="min-w-0">
                            <p className="font-medium text-sm truncate">{g.name}</p>
                            <p className="text-xs text-muted-foreground">{g.entries.length} records</p>
                          </div>
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 opacity-0 group-hover:opacity-100"
                          onClick={() => deleteGroup(g.id)}
                          title="Burn grimoire"
                        >
                          <Trash2 className="w-3.5 h-3.5 text-destructive" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* ─── Consult The Referee ─────────────────────────────────────── */}
          <ConsultTheReferee defaultGameSystem={gameSystem !== "any" ? gameSystem : undefined} />
        </TabsContent>

        {/* ─── Library Shelves Tab ───────────────────────────────────────── */}
        <TabsContent value="library" className="mt-6">
          <LibraryShelves mode="view" />
        </TabsContent>
      </Tabs>

      {/* ─── Save to Grimoire Dialog ─────────────────────────────────────── */}
      <Dialog open={!!saveTarget} onOpenChange={(open) => !open && setSaveTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Inscribe into your Grimoire</DialogTitle>
            <DialogDescription>
              {saveTarget ? `“${saveTarget.title}” — ${saveTarget.documentTitle}` : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Select value={saveGroupChoice} onValueChange={setSaveGroupChoice}>
              <SelectTrigger>
                <SelectValue placeholder="Choose a grimoire" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Universal Memory only</SelectItem>
                {savedGroups.map((g) => (
                  <SelectItem key={g.id} value={g.id}>{g.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              placeholder="…or bind a new grimoire, then press Inscribe"
              value={saveGroupChoice.startsWith("new:") ? newGroupName : ""}
              onChange={(e) => {
                setSaveGroupChoice("new:");
                setNewGroupName(e.target.value);
              }}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSaveTarget(null)}>Cancel</Button>
            <Button onClick={handleSave} disabled={profileMutation.isPending}>
              {profileMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
              Inscribe
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
