import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  formatEmbeddingBreadcrumbText,
  formatBlockForEmbedding,
  formatSummaryForEmbedding,
  buildEmbeddingsEndpointUrl,
  normalizeEmbeddingDimension,
  toPgVectorLiteral,
  generateEmbeddings,
  embedDocumentContent,
  findSectionHeadingForPage,
  DEFAULT_EMBEDDING_DIMENSIONS,
} from "./embeddings";
import {
  reciprocalRankFusion,
  hybridArkanumSearch,
  askTheReferee,
  generateVoiceOfArkanumLore,
  type RankedSearchCandidate,
} from "./hybridSearch";
import * as db from "../db";
import * as invoke from "./invoke";

describe("Phase 3 Embeddings Client (embeddings.ts)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("formats hierarchy + page-envelope breadcrumbs exactly as [Game: ...] [Book: ...] [Section: ...] [Header: ...] [Page: ...] <content>", () => {
    const formatted = formatEmbeddingBreadcrumbText({
      gameSystem: "AD&D 2nd Edition",
      documentTitle: "Monstrous Manual",
      sectionHeading: "Beholder & Eye Tyrants",
      runningHeader: "BEHOLDER",
      printedPageLabel: "21",
      content: "The central eye emits an anti-magic ray in a 140-yard cone.",
    });

    expect(formatted).toBe(
      "[Game: AD&D 2nd Edition] [Book: Monstrous Manual] [Section: Beholder & Eye Tyrants] [Header: BEHOLDER] [Page: 21] The central eye emits an anti-magic ray in a 140-yard cone.",
    );
  });

  it("formats document_content_blocks and content_summaries with breadcrumbs and magazine pageSegments", () => {
    const blockText = formatBlockForEmbedding(
      {
        blockType: "stat_block",
        content: "AC 0/2/7; MV Fl 3 (B); HD 45-75 hp; THAC0 5",
        tableData: {
          caption: "Beholder Eye Rays",
          headers: ["d10", "Effect"],
          rows: [["1", "Charm Person"], ["2", "Charm Monster"]],
        },
        startPageNumber: 23,
        endPageNumber: 23,
        metadata: {
          runningHeader: "DRAGON #12 | Ecology of the Beholder",
          printedPageLabel: "18",
          term: "Anti-Magic Cone",
        },
      },
      {
        doc: { title: "Dragon Magazine #12", filename: "dragon12.pdf", gameSystem: "AD&D 1e" },
        sectionHeading: "The Ecology of the Beholder",
        page: null,
      },
    );

    expect(blockText).toContain("[Game: AD&D 1e]");
    expect(blockText).toContain("[Book: Dragon Magazine #12]");
    expect(blockText).toContain("[Section: The Ecology of the Beholder]");
    expect(blockText).toContain("[Header: DRAGON #12 | Ecology of the Beholder]");
    expect(blockText).toContain("[Page: 18]");
    expect(blockText).toContain("Rule Term: Anti-Magic Cone");
    expect(blockText).toContain("Table: Beholder Eye Rays");

    const summaryText = formatSummaryForEmbedding(
      {
        levelType: "section",
        headingText: "The Ecology of the Beholder",
        shortSummary: "Detailed breakdown of beholder anatomy and eye rays.",
        longSummary: "Covers the anti-magic central eye and ten stalk rays across pages 18 and 74.",
        keyTerms: ["AC", "THAC0", "Anti-Magic Ray"],
        keyEntities: ["Beholder", "Eye Tyrant"],
        startPageNumber: 20,
        endPageNumber: 76,
        pageSegments: [
          { startPageNumber: 20, endPageNumber: 20, printedStart: "18", printedEnd: "18" },
          { startPageNumber: 76, endPageNumber: 76, printedStart: "74", printedEnd: "74" },
        ],
      },
      {
        doc: { title: "Dragon Magazine #12", filename: "dragon12.pdf", gameSystem: "AD&D 1e" },
        runningHeader: "DRAGON #12",
      },
    );

    expect(summaryText).toContain("[Page: 18, 74]");
    expect(summaryText).toContain("Key Terms: AC, THAC0, Anti-Magic Ray");
    expect(summaryText).toContain("Key Entities: Beholder, Eye Tyrant");
  });

  it("resolves section headings across contiguous ranges and magazine pageSegments", () => {
    const summaries = [
      {
        levelType: "chapter",
        headingText: "Chapter 1: Monsters",
        startPageNumber: 1,
        endPageNumber: 100,
        pageSegments: null,
      },
      {
        levelType: "section",
        headingText: "Ecology of the Beholder",
        startPageNumber: 18,
        endPageNumber: 74,
        pageSegments: [
          { startPageNumber: 18, endPageNumber: 18 },
          { startPageNumber: 74, endPageNumber: 75 },
        ],
      },
    ];

    expect(findSectionHeadingForPage(18, summaries)).toBe("Ecology of the Beholder");
    expect(findSectionHeadingForPage(74, summaries)).toBe("Ecology of the Beholder");
    // Intervening page 30 is NOT in the jumped section's pageSegments, so it falls back to Chapter 1
    expect(findSectionHeadingForPage(30, summaries)).toBe("Chapter 1: Monsters");
  });

  it("builds OpenAI-compatible and Google Gemini /v1beta/openai/embeddings URLs cleanly", () => {
    expect(
      buildEmbeddingsEndpointUrl({
        baseUrl: "http://10.116.2.145",
        port: 1234,
        apiPrefix: "/v1",
        providerType: "lm_studio",
      }),
    ).toBe("http://10.116.2.145:1234/v1/embeddings");

    expect(
      buildEmbeddingsEndpointUrl({
        baseUrl: "https://generativelanguage.googleapis.com",
        apiPrefix: "/v1beta/openai",
        providerType: "google",
      }),
    ).toBe("https://generativelanguage.googleapis.com/v1beta/openai/embeddings");
  });

  it("normalizes vectors to 768 dimensions (Matryoshka slicing + L2 renormalization) and formats pgvector literals", () => {
    const wide = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));
    const sliced = normalizeEmbeddingDimension(wide, 768);
    expect(sliced).toHaveLength(768);
    expect(sliced[0]).toBeCloseTo(0.6, 5);
    expect(sliced[1]).toBeCloseTo(0.8, 5);

    const literal = toPgVectorLiteral(sliced, 768);
    expect(literal.startsWith("[0.6,0.8,0,")).toBe(true);
    expect(literal.endsWith("]")).toBe(true);
  });

  it("calls OpenAI-compatible /embeddings with dimensions: 768 and returns normalized 768d vectors", async () => {
    const fakeVector = Array.from({ length: DEFAULT_EMBEDDING_DIMENSIONS }, (_, i) =>
      Number((Math.sin(i) * 0.1).toFixed(4)),
    );
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        model: "gemini-embedding-001",
        data: [{ index: 0, embedding: fakeVector }],
        usage: { total_tokens: 42 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await generateEmbeddings(["[Game: D&D 5e] [Book: PHB] Fireball"], {
      endpointConfig: {
        providerName: "google-gemini-embedding",
        providerType: "google",
        endpointUrl: "https://generativelanguage.googleapis.com/v1beta/openai/embeddings",
        model: "gemini-embedding-001",
        dimensions: 768,
        bearerToken: "test-key",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai/embeddings");
    const parsedBody = JSON.parse(calledInit.body);
    expect(parsedBody.model).toBe("gemini-embedding-001");
    expect(parsedBody.dimensions).toBe(768);
    expect(res.vectors).toHaveLength(1);
    expect(res.vectors[0]).toHaveLength(768);
  });

  it("embeds pending content_summaries and document_content_blocks via embedDocumentContent", async () => {
    const fakeExecute = vi.fn().mockResolvedValue([]);
    vi.spyOn(db, "getDb").mockResolvedValue({ execute: fakeExecute } as any);
    vi.spyOn(db, "getDocumentById").mockResolvedValue({
      id: 7,
      title: "Player's Handbook",
      filename: "phb.pdf",
      gameSystem: "D&D 5e",
    } as any);
    vi.spyOn(db, "getPagesByDocumentId").mockResolvedValue([
      {
        id: 70,
        documentId: 7,
        pageNumber: 241,
        partIndex: 0,
        printedPageLabel: "241",
        layoutMetadata: { running_header: "CHAPTER 11 | SPELLS" },
      } as any,
    ]);
    vi.spyOn(db, "getContentSummariesByDocument").mockResolvedValue([
      {
        id: 501,
        documentId: 7,
        levelType: "section",
        headingText: "Spell Descriptions (F)",
        startPageId: 70,
        startPageNumber: 241,
        endPageNumber: 245,
        shortSummary: "Evocation and conjuration spells beginning with F.",
        longSummary: "Includes Fireball (3rd-level evocation).",
        keyTerms: ["Fireball", "8d6 fire"],
        keyEntities: [],
        embeddingStatus: "pending",
      } as any,
    ]);
    vi.spyOn(db, "getContentBlocksByDocument").mockResolvedValue([
      {
        id: 901,
        documentId: 7,
        sequence: 1,
        blockType: "paragraph",
        content: "Fireball: 3rd-level evocation. Each creature in a 20-foot-radius sphere must make a Dexterity saving throw, taking 8d6 fire damage on a failed save.",
        tableData: null,
        startPageId: 70,
        startPageNumber: 241,
        endPageNumber: 241,
        metadata: { runningHeader: "CHAPTER 11 | SPELLS", printedPageLabel: "241" },
      } as any,
    ]);

    const fakeVec = Array.from({ length: 768 }, () => 0.01);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          model: "text-embedding-nomic-embed-text-v1.5",
          data: [{ index: 0, embedding: fakeVec }],
          usage: { total_tokens: 30 },
        }),
      }),
    );

    const result = await embedDocumentContent(7, {
      endpointConfig: {
        providerName: "pipboy-nomic-embed",
        providerType: "lm_studio",
        endpointUrl: "http://10.116.2.145:1234/v1/embeddings",
        model: "text-embedding-nomic-embed-text-v1.5",
        dimensions: 768,
      },
    });

    expect(result.documentId).toBe(7);
    expect(result.summariesEmbedded).toBe(1);
    expect(result.blocksEmbedded).toBe(1);
    expect(result.summariesFailed).toBe(0);
    expect(result.blocksFailed).toBe(0);
    expect(fakeExecute).toHaveBeenCalledTimes(2);
  });
});

describe("Reciprocal Rank Fusion & Hybrid Search Engine (hybridSearch.ts)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("computes Reciprocal Rank Fusion (k = 60) and ranks overlapping hits above single-leg hits", () => {
    const vectorHits: RankedSearchCandidate[] = [
      { id: 10, title: "Fireball", content: "3rd-level evocation spell", score: 0.92 },
      { id: 20, title: "Delayed Blast Fireball", content: "7th-level evocation spell", score: 0.88 },
      { id: 30, title: "Flame Strike", content: "5th-level evocation spell", score: 0.81 },
    ];
    const keywordHits: RankedSearchCandidate[] = [
      { id: 20, title: "Delayed Blast Fireball", runningHeader: "PHB Spells", printedPageLabel: "230", score: 1.4 },
      { id: 10, title: "Fireball", runningHeader: "PHB Spells", printedPageLabel: "241", score: 1.2 },
      { id: 40, title: "Wall of Fire", runningHeader: "PHB Spells", printedPageLabel: "285", score: 0.9 },
    ];

    const fused = reciprocalRankFusion(vectorHits, keywordHits, 60);

    // Both id 10 (vec #1 + kw #2) and id 20 (vec #2 + kw #1) have RRF score = 1/61 + 1/62 = 0.032522
    expect(fused).toHaveLength(4);
    expect([fused[0].id, fused[1].id].sort()).toEqual([10, 20]);
    const expectedTopScore = Number((1 / 61 + 1 / 62).toFixed(6));
    expect(fused[0].score).toBeCloseTo(expectedTopScore, 6);
    expect(fused[1].score).toBeCloseTo(expectedTopScore, 6);

    // Verify metadata from keywordHits was merged into id 10 and id 20
    const fireball = fused.find(item => item.id === 10)!;
    expect(fireball.vectorRank).toBe(1);
    expect(fireball.keywordRank).toBe(2);
    expect(fireball.printedPageLabel).toBe("241");
    expect(fireball.runningHeader).toBe("PHB Spells");

    // Single-leg hits (id 30 at rank 3 -> 1/63; id 40 at rank 3 -> 1/63) rank below dual-leg hits
    expect(fused[2].score).toBeCloseTo(1 / 63, 5);
    expect(fused[3].score).toBeCloseTo(1 / 63, 5);
  });

  it("hybridArkanumSearch returns rich result cards using keyword/tsvector + JSONB filters even when embeddings are offline", async () => {
    const fakeExecute = vi.fn().mockResolvedValue([
      {
        id: 42,
        document_id: 3,
        block_type: "stat_block",
        content: "Goblin — Small humanoid (goblinoid), neutral evil. AC 15 (leather armor, shield), HP 7 (2d6), Speed 30 ft.",
        table_data: {
          caption: "Goblin",
          headers: ["AC", "HP", "Speed"],
          rows: [["15", "7 (2d6)", "30 ft."]],
        },
        start_page_number: 166,
        end_page_number: 166,
        metadata: {
          term: "Goblin",
          runningHeader: "MONSTER MANUAL | GOBLINS",
          printedPageLabel: "166",
        },
        document_title: "Monster Manual",
        filename: "monster_manual.pdf",
        game_system: "D&D 5e",
        document_type: "book",
        printed_page_label: "166",
        page_layout_metadata: { running_header: "MONSTER MANUAL | GOBLINS" },
        section_heading: "Goblins",
        section_summary: "Goblins are small, black-hearted, selfish humanoids that lair in caves and dungeons.",
        rank_score: 1.35,
      },
    ]);
    vi.spyOn(db, "getDb").mockResolvedValue({ execute: fakeExecute } as any);

    // Simulate embedding endpoint unreachable so hybridArkanumSearch falls back gracefully to keyword results
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED 10.116.2.145:1234")));

    const cards = await hybridArkanumSearch({
      query: "Goblin AC 15",
      gameSystem: "D&D 5e",
      documentType: "book",
      blockType: "stat_block",
      limit: 10,
    });

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: 42,
      title: "Goblin",
      gameSystem: "D&D 5e",
      documentTitle: "Monster Manual",
      sectionHeading: "Goblins",
      runningHeader: "MONSTER MANUAL | GOBLINS",
      printedPageLabel: "166",
      pageNumber: 166,
      blockType: "stat_block",
    });
    expect(cards[0].tableData?.headers).toEqual(["AC", "HP", "Speed"]);
    expect(cards[0].score).toBeCloseTo(1.35, 4);
  });

  it("hybridArkanumSearch fuses pgvector cosine similarity hits with keyword hits via RRF when embeddings are active", async () => {
    const fakeExecute = vi
      .fn()
      // 1st call: keyword query leg
      .mockResolvedValueOnce([
        {
          id: 101,
          document_id: 1,
          block_type: "rule_term",
          content: "THAC0: To Hit Armor Class 0. Roll 1d20 >= THAC0 - target AC.",
          table_data: null,
          start_page_number: 91,
          end_page_number: 91,
          metadata: { term: "THAC0", runningHeader: "CHAPTER 9: COMBAT", printedPageLabel: "89" },
          document_title: "AD&D 2e Player's Handbook",
          game_system: "AD&D 2e",
          section_heading: "Calculating To-Hit Rolls",
          rank_score: 1.5,
        },
      ])
      // 2nd call: pgvector <=> query leg
      .mockResolvedValueOnce([
        {
          id: 102,
          document_id: 1,
          block_type: "table",
          content: "Calculated THAC0 by Class and Level",
          table_data: { caption: "Table 53: Calculated THAC0s", headers: ["Class", "1-3", "4-6"], rows: [["Warrior", "20", "17"]] },
          start_page_number: 93,
          end_page_number: 93,
          metadata: { runningHeader: "CHAPTER 9: COMBAT", printedPageLabel: "91" },
          document_title: "AD&D 2e Player's Handbook",
          game_system: "AD&D 2e",
          section_heading: "Combat Matrices",
          rank_score: 0.91,
        },
        {
          id: 101,
          document_id: 1,
          block_type: "rule_term",
          content: "THAC0: To Hit Armor Class 0. Roll 1d20 >= THAC0 - target AC.",
          table_data: null,
          start_page_number: 91,
          end_page_number: 91,
          metadata: { term: "THAC0", runningHeader: "CHAPTER 9: COMBAT", printedPageLabel: "89" },
          document_title: "AD&D 2e Player's Handbook",
          game_system: "AD&D 2e",
          section_heading: "Calculating To-Hit Rolls",
          rank_score: 0.87,
        },
      ]);

    vi.spyOn(db, "getDb").mockResolvedValue({ execute: fakeExecute } as any);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          model: "text-embedding-nomic-embed-text-v1.5",
          data: [{ index: 0, embedding: Array.from({ length: 768 }, () => 0.02) }],
          usage: { total_tokens: 12 },
        }),
      }),
    );

    const results = await hybridArkanumSearch({ query: "How does THAC0 work?", gameSystem: "AD&D 2e" });
    expect(results).toHaveLength(2);
    // id 101 matched BOTH keyword (#1) and vector (#2), so it wins RRF over id 102 (vector #1 only)
    expect(results[0].id).toBe(101);
    expect(results[0].keywordRank).toBe(1);
    expect(results[0].vectorRank).toBe(2);
    expect(results[1].id).toBe(102);
  });

  it("askTheReferee invokes stage 'referee' with retrieved context and returns structured ruling + citations", async () => {
    vi.spyOn(db, "getDb").mockResolvedValue({
      execute: vi.fn().mockResolvedValue([
        {
          id: 301,
          document_id: 5,
          block_type: "paragraph",
          content: "Grappling: When you want to grab a creature or wrestle with it, you can use the Attack action to make a special melee attack, a grapple.",
          table_data: null,
          start_page_number: 195,
          end_page_number: 195,
          metadata: { runningHeader: "CHAPTER 9 | COMBAT", printedPageLabel: "195" },
          document_title: "Player's Handbook (5e)",
          game_system: "D&D 5e",
          section_heading: "Grappling",
          rank_score: 1.2,
        },
      ]),
    } as any);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const invokeSpy = vi.spyOn(invoke, "invokeStage").mockResolvedValue({
      content: JSON.stringify({
        ruling: "To initiate a grapple in D&D 5e, take the Attack action and replace one attack with a Strength (Athletics) check contested by the target's Strength (Athletics) or Dexterity (Acrobatics).",
        citations: [
          {
            source: "Player's Handbook (5e)",
            section: "Grappling",
            page: "195",
            excerpt: "When you want to grab a creature or wrestle with it, you can use the Attack action to make a special melee attack, a grapple.",
          },
        ],
        ambiguity_notes: "Requires at least one free hand and target no more than one size larger.",
        confidence: 96,
      }),
      model: "qwopus3.6-27b-v2-mtp",
      tokensUsed: 320,
      providerId: 5,
      durationMs: 410,
    });

    const res = await askTheReferee({
      question: "How do I grapple a creature in 5e?",
      gameSystem: "D&D 5e",
    });

    expect(invokeSpy).toHaveBeenCalledTimes(1);
    expect(invokeSpy.mock.calls[0][0]).toBe("referee");
    expect(res.ruling).toContain("Strength (Athletics)");
    expect(res.citations).toHaveLength(1);
    expect(res.citations[0]).toEqual({
      source: "Player's Handbook (5e)",
      section: "Grappling",
      page: "195",
      excerpt: "When you want to grab a creature or wrestle with it, you can use the Attack action to make a special melee attack, a grapple.",
    });
    expect(res.ambiguityNotes).toContain("free hand");
    expect(res.confidence).toBe(96);
    expect(res.model).toBe("qwopus3.6-27b-v2-mtp");
  });

  it("generateVoiceOfArkanumLore invokes stage 'voice_of_arkanum' backed by retrieved lore passages", async () => {
    vi.spyOn(db, "getDb").mockResolvedValue({
      execute: vi.fn().mockResolvedValue([
        {
          id: 401,
          document_id: 9,
          block_type: "paragraph",
          content: "Lung Wang, the Sovereign of the Sea Dragons, demands tribute from coastal fleets before calming typhoons.",
          table_data: null,
          start_page_number: 142,
          end_page_number: 142,
          metadata: { runningHeader: "ORIENTAL ADVENTURES | DRAGONS", printedPageLabel: "142" },
          document_title: "Oriental Adventures",
          game_system: "AD&D 1e",
          section_heading: "Lung Wang (Sea Dragon)",
          rank_score: 1.1,
        },
      ]),
    } as any);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const invokeSpy = vi.spyOn(invoke, "invokeStage").mockResolvedValue({
      content: JSON.stringify({
        topic: "The Court of Lung Wang",
        lore_text: "Beneath thejade-green troughs of the Celestial Sea, Lung Wang coils around coral pillars...",
        associated_mechanics: ["CR 15", "Steam Breath Weapon", "Water Breathing Aura"],
      }),
      model: "qwopus3.6-27b-v2-mtp",
      tokensUsed: 280,
      providerId: 5,
      durationMs: 390,
    });

    const lore = await generateVoiceOfArkanumLore({
      gameSystem: "AD&D 1e",
      seedTopic: "oriental sea dragons",
    });

    expect(invokeSpy).toHaveBeenCalledTimes(1);
    expect(invokeSpy.mock.calls[0][0]).toBe("voice_of_arkanum");
    expect(lore.topic).toBe("The Court of Lung Wang");
    expect(lore.loreText).toContain("Lung Wang");
    expect(lore.associatedMechanics).toEqual(["CR 15", "Steam Breath Weapon", "Water Breathing Aura"]);
    expect(lore.retrievedCount).toBe(1);
  });
});
