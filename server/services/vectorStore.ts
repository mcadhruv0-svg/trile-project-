import { config } from '../config';
import { DocumentChunk, RetrievalResult } from '../db/models';
import { db, isValidEntityId } from '../db/database';
import { formatVectorLiteral, isLocalInMemoryMode, pgQuery, validateEmbeddingVector } from '../db/supabaseClient';
import { inMemoryDb } from '../db/inMemoryDatabase';
import {
  LocalSemanticEmbeddingService,
  embeddingService,
  getParaphraseExpansions,
  stemAcademicToken,
  stripQueryMetaFraming,
  tokenizeAcademicText,
} from './embeddingService';

export interface SearchOptions {
  userId: string;
  documentId?: string;
  notebookId?: string;
  queryText?: string;
  topK?: number;
  threshold?: number;
  balanceAcrossDocuments?: boolean;
  candidateDocumentIds?: string[];
}

export interface RawCandidateRow {
  chunk: DocumentChunk;
  pgvectorCosine: number;
}

function dotProduct(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0;
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    if (!Number.isFinite(va) || !Number.isFinite(vb)) continue;
    sum += va * vb;
  }
  return Number.isFinite(sum) ? sum : 0;
}

const GENERIC_CLAUSE_WORDS = new Set([
  'main', 'key', 'major', 'minor', 'primary', 'secondary', 'important',
  'advantage', 'advantages', 'disadvantage', 'disadvantages',
  'benefit', 'benefits', 'drawback', 'drawbacks', 'pro', 'pros', 'con', 'cons',
  'similarity', 'similarities', 'difference', 'differences',
  'feature', 'features', 'property', 'properties', 'type', 'types',
  'example', 'examples', 'overview', 'summary', 'role', 'purpose',
]);

function splitQueryClauses(cleanedQuery: string): string[] {
  const rawParts = (cleanedQuery || '')
    .split(/[?;]+|\s*,\s*(?:and|or|also|plus)\s+|\s+\band\s+(?=(?:who|what|when|where|why|how|which|explain|describe|define|list|compare|show|find|summarize)\b)/i)
    .map((p) => p.trim())
    .filter((p) => tokenizeAcademicText(p).length >= 1);

  if (rawParts.length > 1) {
    return rawParts.slice(0, 3);
  }

  // Also split compound two-part requests ("Show X code and Y complexity" or "Compare A vs B")
  // only when each side carries standalone domain substance.
  const vsParts = (cleanedQuery || '')
    .split(/\s+(?:vs\.?|versus)\s+/i)
    .map((p) => p.trim())
    .filter((p) => tokenizeAcademicText(p).length >= 1);
  if (vsParts.length >= 2) {
    return vsParts.slice(0, 3);
  }

  const balancedAndParts = (cleanedQuery || '')
    .split(/\s+\band\s+/i)
    .map((p) => p.trim())
    .filter((p) => {
      const toks = tokenizeAcademicText(p);
      return toks.length >= 2 && toks.some((t) => !GENERIC_CLAUSE_WORDS.has(t));
    });
  if (balancedAndParts.length >= 2 && (cleanedQuery || '').split(/\s+\band\s+/i).length === balancedAndParts.length) {
    return balancedAndParts.slice(0, 3);
  }

  return [];
}

interface QueryTermProfile {
  rawTokens: string[];
  queryTerms: Set<string>;
  synonymTerms: Set<string>;
  cleanPhrase: string;
  queryVec?: number[];
}

function buildQueryTermProfile(text: string, queryVec?: number[]): QueryTermProfile {
  const rawTokens = tokenizeAcademicText(text);
  const queryTerms = new Set<string>();
  const addTokenAndStem = (tok: string) => {
    if (!tok || tok.length < 2) return;
    queryTerms.add(tok);
    const stem = stemAcademicToken(tok);
    if (stem.length >= 3 && stem !== tok) {
      queryTerms.add(stem);
    }
  };

  for (const token of rawTokens) {
    addTokenAndStem(token);
    if (token.includes('-')) {
      for (const part of token.split('-')) {
        addTokenAndStem(part);
      }
    }
  }

  const synonymTerms = new Set<string>();
  for (const exp of getParaphraseExpansions(rawTokens)) {
    if (!queryTerms.has(exp)) {
      synonymTerms.add(exp);
      const expStem = stemAcademicToken(exp);
      if (expStem.length >= 3 && !queryTerms.has(expStem)) {
        synonymTerms.add(expStem);
      }
    }
  }

  return {
    rawTokens,
    queryTerms,
    synonymTerms,
    cleanPhrase: rawTokens.slice(0, 6).join(' '),
    queryVec,
  };
}

/**
 * Pure domain-neutral hybrid BM25 + zero-mean semantic scorer & reranker.
 * Preserves threshold protections and never performs blind Top-K fallback.
 */
export function scoreRetrievedCandidates(
  queryVector: number[],
  queryText: string,
  candidates: RawCandidateRow[],
  options: { topK?: number; threshold?: number } = {}
): RetrievalResult[] {
  if (candidates.length === 0) {
    return [];
  }

  const topK = options.topK ?? config.TOP_K;
  const threshold = options.threshold ?? config.SIMILARITY_THRESHOLD;

  const effectiveQuery = stripQueryMetaFraming(queryText);
  const fullProfile = buildQueryTermProfile(effectiveQuery, queryVector);

  const localEmbedder =
    embeddingService instanceof LocalSemanticEmbeddingService ? embeddingService : null;

  const clauseStrings = splitQueryClauses(effectiveQuery);
  const clauseProfiles: QueryTermProfile[] = clauseStrings.map((c) =>
    buildQueryTermProfile(
      c,
      localEmbedder ? localEmbedder.computeVectorSync(c, true) : undefined
    )
  );

  // Build corpus-local BM25 statistics across candidate chunks
  const N = candidates.length;
  const docStats = candidates.map((cand) => {
    const bodyRaw = tokenizeAcademicText(cand.chunk.text || '');
    const bodyExpanded: string[] = [];
    for (const w of bodyRaw) {
      bodyExpanded.push(w);
      const st = stemAcademicToken(w);
      if (st.length >= 3 && st !== w) {
        bodyExpanded.push(st);
      }
    }

    const headRaw = tokenizeAcademicText(`${cand.chunk.heading || ''} ${cand.chunk.section || ''}`);
    const headExpanded: string[] = [];
    for (const w of headRaw) {
      headExpanded.push(w);
      const st = stemAcademicToken(w);
      if (st.length >= 3 && st !== w) {
        headExpanded.push(st);
      }
    }

    const tfMap = new Map<string, number>();
    for (const w of bodyExpanded) {
      tfMap.set(w, (tfMap.get(w) || 0) + 1);
    }
    for (const w of headExpanded) {
      tfMap.set(w, (tfMap.get(w) || 0) + 2.0);
    }

    return {
      cand,
      bodyLen: Math.max(1, bodyExpanded.length),
      uniqueTokens: new Set([...bodyExpanded, ...headExpanded]),
      tfMap,
    };
  });

  const avgDl = docStats.reduce((sum, d) => sum + d.bodyLen, 0) / Math.max(1, N);
  const df = new Map<string, number>();
  const allTrackedTerms = new Set<string>([
    ...fullProfile.queryTerms,
    ...fullProfile.synonymTerms,
    ...clauseProfiles.flatMap((p) => [...p.queryTerms, ...p.synonymTerms]),
  ]);

  for (const ds of docStats) {
    for (const term of allTrackedTerms) {
      if (ds.uniqueTokens.has(term)) {
        df.set(term, (df.get(term) || 0) + 1);
      } else if (term.length >= 5) {
        for (const ut of ds.uniqueTokens) {
          if (ut.startsWith(term) || term.startsWith(ut)) {
            df.set(term, (df.get(term) || 0) + 1);
            break;
          }
        }
      }
    }
  }

  const k1 = 1.5;
  const b = 0.65;
  const maxIdfFloor = Math.log(N + 1) * 0.45;

  const computeProfileBm25 = (
    ds: (typeof docStats)[number],
    profile: QueryTermProfile
  ): { bm25Score: number; hasLexicalEvidence: boolean } => {
    if (profile.queryTerms.size === 0) {
      return { bm25Score: 0, hasLexicalEvidence: false };
    }

    let rawBm25 = 0;
    let maxPossible = 0;
    let exactOrStemMatches = 0;

    const termRawIdfs = new Map<string, number>();
    let maxQueryRawIdf = 0;
    for (const term of profile.queryTerms) {
      const docFreq = df.get(term) || 0;
      const rawIdf = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
      termRawIdfs.set(term, rawIdf);
      if (rawIdf > maxQueryRawIdf) {
        maxQueryRawIdf = rawIdf;
      }
    }

    // Only apply the uniform-topic IDF floor when candidate pools are small or every query
    // term is equally ubiquitous; when rare discriminating terms exist, preserve IDF contrast
    // so generic distractors cannot saturate prelimRank and displace exact-answer chunks.
    const hasDiscriminatingTerms = N > 8 && maxQueryRawIdf >= maxIdfFloor * 0.75;

    for (const term of profile.queryTerms) {
      const rawIdf = termRawIdfs.get(term) ?? 0;
      const effectiveIdf = hasDiscriminatingTerms
        ? Math.max(rawIdf, 0.22)
        : Math.max(rawIdf, maxIdfFloor * 0.65);
      let tf = ds.tfMap.get(term) || 0;
      if (tf === 0 && term.length >= 5) {
        for (const [docTok, cnt] of ds.tfMap.entries()) {
          if (docTok.length >= 5 && (docTok.startsWith(term) || term.startsWith(docTok))) {
            tf += cnt * 0.7;
          }
        }
      }
      if (tf > 0) {
        exactOrStemMatches++;
      }

      const denom = tf + k1 * (1 - b + b * (ds.bodyLen / avgDl));
      rawBm25 += effectiveIdf * ((tf * (k1 + 1)) / (denom || 1));
      maxPossible += Math.max(effectiveIdf, hasDiscriminatingTerms ? 0.22 : maxIdfFloor) * (k1 + 1);
    }

    let synonymMatches = 0;
    for (const syn of profile.synonymTerms) {
      if ((ds.tfMap.get(syn) || 0) > 0) {
        synonymMatches++;
      }
    }

    const normalizedBm25 = maxPossible > 0 ? rawBm25 / (maxPossible * 0.56) : 0;
    const synonymBoost = Math.min(0.28, synonymMatches * 0.11);
    const phraseBonus =
      profile.cleanPhrase.length >= 8 &&
      (ds.cand.chunk.text || '').toLowerCase().includes(profile.cleanPhrase)
        ? 0.2
        : 0;

    return {
      bm25Score: Math.min(1, normalizedBm25 + synonymBoost + phraseBonus),
      hasLexicalEvidence: exactOrStemMatches > 0 || synonymMatches > 0,
    };
  };

  const prelimScored = docStats.map((ds) => {
    const fullBm25 = computeProfileBm25(ds, fullProfile);
    const clauseBm25s = clauseProfiles.map((cp) => computeProfileBm25(ds, cp));
    const maxClauseBm25 = clauseBm25s.reduce((m, c) => Math.max(m, c.bm25Score), 0);

    return {
      chunk: ds.cand.chunk,
      fullBm25,
      clauseBm25s,
      prelimRank: Math.max(fullBm25.bm25Score, 0.88 * maxClauseBm25),
    };
  });

  // Bound symmetric zero-mean vector rerank calculations to top MAX_CANDIDATE_RERANK (25) lexical candidates.
  // Never sort prelimRank by incompatible legacy pgvector cosine.
  prelimScored.sort((a, b) => b.prelimRank - a.prelimRank);
  const rerankLimit = Math.min(prelimScored.length, config.MAX_CANDIDATE_RERANK);

  const finalCandidates: Array<{ chunk: DocumentChunk; score: number }> = [];

  const combineHybrid = (
    sem: number,
    bm25: number,
    hasLex: boolean,
    hasQueryTerms: boolean
  ): number => {
    if (!hasQueryTerms) return sem;
    if (!hasLex && sem < 0.58) {
      return 0.45 * sem;
    }
    return 0.45 * sem + 0.55 * bm25;
  };

  const computeLexicalOnlyFallback = (bm25: number, hasLex: boolean): number => {
    if (!hasLex || bm25 <= 0) return 0;
    return Math.min(1, 0.65 * bm25);
  };

  for (let i = 0; i < prelimScored.length; i++) {
    const item = prelimScored[i];
    const canSemanticRerank =
      i < rerankLimit &&
      Boolean(localEmbedder) &&
      queryVector.length === config.DEFAULT_EMBEDDING_DIM;

    let finalScore: number;

    if (canSemanticRerank && localEmbedder) {
      const symVec = localEmbedder.computeVectorSync(item.chunk.text || '', false);
      const semanticScore = Math.max(0, Math.min(1, dotProduct(queryVector, symVec)));

      finalScore = combineHybrid(
        semanticScore,
        item.fullBm25.bm25Score,
        item.fullBm25.hasLexicalEvidence,
        fullProfile.queryTerms.size > 0
      );

      if (clauseProfiles.length >= 2) {
        for (let cIdx = 0; cIdx < clauseProfiles.length; cIdx++) {
          const cp = clauseProfiles[cIdx];
          const cBm25 = item.clauseBm25s[cIdx];
          const cSem = cp.queryVec
            ? Math.max(0, Math.min(1, dotProduct(cp.queryVec, symVec)))
            : semanticScore;
          const clauseScore = combineHybrid(
            cSem,
            cBm25.bm25Score,
            cBm25.hasLexicalEvidence,
            cp.queryTerms.size > 0
          );
          finalScore = Math.max(finalScore, 0.88 * clauseScore);
        }
      }
    } else {
      // Outside the bounded semantic reranking limit: never fall back to legacy pgvector cosine.
      // Score strictly using the compatibility-independent lexical-only score.
      finalScore = computeLexicalOnlyFallback(
        item.fullBm25.bm25Score,
        item.fullBm25.hasLexicalEvidence
      );

      if (clauseProfiles.length >= 2) {
        for (let cIdx = 0; cIdx < clauseProfiles.length; cIdx++) {
          const cBm25 = item.clauseBm25s[cIdx];
          const clauseLex = computeLexicalOnlyFallback(
            cBm25.bm25Score,
            cBm25.hasLexicalEvidence
          );
          finalScore = Math.max(finalScore, 0.88 * clauseLex);
        }
      }
    }

    finalCandidates.push({
      chunk: item.chunk,
      score: finalScore,
    });
  }

  finalCandidates.sort((a, b) => b.score - a.score);
  const filtered = finalCandidates.filter((c) => c.score >= threshold).slice(0, topK);

  if (filtered.length === 0) {
    return [];
  }

  return filtered.map((c) => ({
    chunk: c.chunk,
    score: Math.round(c.score * 100) / 100,
  }));
}

export class VectorStore {
  /**
   * Idempotently upsert chunks with their 128-dim embeddings into PostgreSQL + pgvector
   * inside a single ACID transaction.
   */
  async upsertChunks(chunks: DocumentChunk[], vectors: number[][]): Promise<void> {
    if (chunks.length === 0) return;
    const validatedVectors = vectors.map((vec, idx) =>
      validateEmbeddingVector(vec, `embedding vector at index ${idx}`)
    );
    const { documentId, userId, notebookId } = chunks[0];
    await db.saveDocumentChunksAndVectors(documentId, userId, notebookId, chunks, validatedVectors);
  }

  /**
   * Complete vector cleanup when a document is deleted or reprocessed.
   */
  async deleteByDocumentId(documentId: string, userId?: string): Promise<number> {
    return db.deleteVectorsByDocumentId(documentId, userId);
  }

  /**
   * Compatibility-independent hybrid search:
   * 1) Retrieves bounded lexical candidates from PostgreSQL (independent of legacy vector space).
   * 2) Optionally merges bounded deduplicated pgvector candidates (without trusting legacy cosine scores).
   * 3) Reranks top MAX_CANDIDATE_RERANK (25) with symmetric zero-mean semantic cosine + BM25,
   *    and scores any remaining candidates strictly with a compatible lexical-only score.
   * Never falls back blindly to Top-K or crosses user/notebook isolation boundaries.
   */
  async similaritySearch(queryVector: number[], options: SearchOptions): Promise<RetrievalResult[]> {
    const {
      userId,
      documentId,
      notebookId,
      queryText = '',
      topK = config.TOP_K,
      threshold = config.SIMILARITY_THRESHOLD,
    } = options;

    if (!isValidEntityId(userId) || (!isValidEntityId(notebookId) && !isValidEntityId(documentId))) {
      return [];
    }

    let effectiveNotebookId = notebookId;
    if (!effectiveNotebookId && documentId) {
      const doc = await db.getDocument(documentId, userId);
      if (!doc) return [];
      effectiveNotebookId = doc.notebookId;
    }

    if (!effectiveNotebookId) {
      return [];
    }

    const effectiveQuery = stripQueryMetaFraming(queryText);
    const queryProfile = buildQueryTermProfile(effectiveQuery, queryVector);
    const coreLexicalTerms = Array.from(
      new Set([...queryProfile.rawTokens, ...queryProfile.queryTerms])
    ).slice(0, 24);
    const synLexicalTerms = Array.from(queryProfile.synonymTerms).slice(0, 20);

    const pgSupplementLimit = Math.min(config.MAX_CANDIDATE_RERANK, Math.max(topK * 5, 25));

    const seenChunkIds = new Set<string>();
    const rawCandidates: RawCandidateRow[] = [];

    if (isLocalInMemoryMode()) {
      const [lexicalChunks, vecMatches] = await Promise.all([
        db.searchNotebookChunksLexical({
          userId,
          notebookId: effectiveNotebookId,
          documentId,
          terms: coreLexicalTerms,
          synonymTerms: synLexicalTerms,
          limit: config.MAX_LEXICAL_CANDIDATES,
        }),
        inMemoryDb.searchVectorEmbeddings({
          userId,
          notebookId: effectiveNotebookId,
          documentId,
          queryVector,
          limit: pgSupplementLimit,
        }),
      ]);

      for (const chunk of lexicalChunks) {
        if (chunk.userId !== userId || chunk.notebookId !== effectiveNotebookId || seenChunkIds.has(chunk.id)) {
          continue;
        }
        seenChunkIds.add(chunk.id);
        rawCandidates.push({ chunk, pgvectorCosine: 0 });
      }

      const maxCombinedPool = config.MAX_LEXICAL_CANDIDATES + pgSupplementLimit;
      for (const match of vecMatches) {
        if (rawCandidates.length >= maxCombinedPool) break;
        const c = match.chunk;
        if (c.userId !== userId || c.notebookId !== effectiveNotebookId || seenChunkIds.has(c.id)) {
          continue;
        }
        seenChunkIds.add(c.id);
        rawCandidates.push({ chunk: c, pgvectorCosine: 0 });
      }
    } else {
      const vecLiteral = formatVectorLiteral(queryVector);
      const [lexicalChunks, pgRes] = await Promise.all([
        db.searchNotebookChunksLexical({
          userId,
          notebookId: effectiveNotebookId,
          documentId,
          terms: coreLexicalTerms,
          synonymTerms: synLexicalTerms,
          limit: config.MAX_LEXICAL_CANDIDATES,
        }),
        pgQuery<{
          chunk_id: string;
          document_id: string;
          user_id: string;
          notebook_id: string;
          chunk_index: number;
          page_start: number;
          page_end: number;
          section: string;
          heading: string;
          text: string;
          token_estimate: number;
          extraction_method: string;
          source_doc_name: string;
          cosine_similarity: number;
        }>(
          `SELECT * FROM public.match_document_embeddings($1::uuid, $2::text, $3::text, $4::vector, $5::int)`,
          [userId, effectiveNotebookId, documentId || null, vecLiteral, pgSupplementLimit]
        ),
      ]);

      // 1. Add compatibility-independent PostgreSQL lexical candidates first
      for (const chunk of lexicalChunks) {
        if (chunk.userId !== userId || chunk.notebookId !== effectiveNotebookId) {
          continue;
        }
        if (seenChunkIds.has(chunk.id)) {
          continue;
        }
        seenChunkIds.add(chunk.id);
        rawCandidates.push({
          chunk,
          pgvectorCosine: 0,
        });
      }

      // 2. Merge bounded deduplicated pgvector candidates without trusting incompatible legacy cosine scores
      const maxCombinedPool = config.MAX_LEXICAL_CANDIDATES + pgSupplementLimit;
      for (const row of pgRes.rows) {
        if (rawCandidates.length >= maxCombinedPool) {
          break;
        }
        if (row.user_id !== userId || row.notebook_id !== effectiveNotebookId) {
          continue;
        }
        if (seenChunkIds.has(row.chunk_id)) {
          continue;
        }
        seenChunkIds.add(row.chunk_id);
        rawCandidates.push({
          chunk: {
            id: row.chunk_id,
            documentId: row.document_id,
            userId: row.user_id,
            notebookId: row.notebook_id,
            chunkIndex: Number(row.chunk_index || 0),
            pageStart: Number(row.page_start || 1),
            pageEnd: Number(row.page_end || 1),
            section: row.section || '',
            heading: row.heading || '',
            text: row.text,
            tokenEstimate: Number(row.token_estimate || Math.ceil((row.text || '').length / 4)),
            extractionMethod: row.extraction_method === 'ocr' ? 'ocr' : 'text',
            sourceDocName: row.source_doc_name,
          },
          pgvectorCosine: 0,
        });
      }
    }

    if (rawCandidates.length === 0) {
      return [];
    }

    return scoreRetrievedCandidates(queryVector, queryText, rawCandidates, { topK, threshold });
  }

  async getEntryCount(userId: string): Promise<number> {
    return db.getVectorCountForUser(userId);
  }
}

export const vectorStore = new VectorStore();
