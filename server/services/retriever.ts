import { config } from '../config';
import { db } from '../db/database';
import { RetrievalResult } from '../db/models';
import { embeddingService } from './embeddingService';
import { vectorStore, SearchOptions } from './vectorStore';

export class Retriever {
  async retrieveRelevantChunks(query: string, options: SearchOptions): Promise<RetrievalResult[]> {
    if (!query || !query.trim()) {
      return [];
    }

    const cleanQuery = query.trim();
    let effectiveDocumentId = options.documentId;
    if (options.documentId) {
      const doc = await db.getDocument(options.documentId, options.userId);
      if (
        !doc ||
        doc.status !== 'COMPLETED' ||
        doc.userId !== options.userId ||
        (options.notebookId && doc.notebookId !== options.notebookId)
      ) {
        effectiveDocumentId = undefined;
      }
    }

    const queryVector = await embeddingService.embedQuery(cleanQuery);

    // Multi-document balanced retrieval: search each COMPLETED document independently
    // (keeping full threshold filtering) and interleave top verified matches round-robin
    // so a larger PDF cannot crowd out a second PDF during multi-PDF comparisons.
    if (
      !effectiveDocumentId &&
      options.balanceAcrossDocuments &&
      options.notebookId
    ) {
      let targetDocIds = (options.candidateDocumentIds || []).filter(Boolean);
      if (targetDocIds.length === 0) {
        const docs = await db.getAllDocuments(options.userId, options.notebookId);
        targetDocIds = docs.filter((d) => d.status === 'COMPLETED').map((d) => d.id);
      }

      if (targetDocIds.length >= 2) {
        const cappedDocIds = targetDocIds.slice(0, 6);
        const maxTotal = Math.max(options.topK ?? config.TOP_K, Math.min(10, cappedDocIds.length * 3));
        const perDocTopK = Math.max(2, Math.ceil(maxTotal / cappedDocIds.length) + 1);

        const perDocResults = await Promise.all(
          cappedDocIds.map((docId) =>
            vectorStore.similaritySearch(queryVector, {
              ...options,
              documentId: docId,
              queryText: cleanQuery,
              topK: perDocTopK,
            })
          )
        );

        const merged: RetrievalResult[] = [];
        const seenChunkIds = new Set<string>();
        const maxLen = perDocResults.reduce((m, arr) => Math.max(m, arr.length), 0);

        for (let rank = 0; rank < maxLen && merged.length < maxTotal; rank++) {
          // Sort round-robin slices by score descending within each rank tier
          const tier = perDocResults
            .map((arr) => arr[rank])
            .filter((item): item is RetrievalResult => Boolean(item))
            .sort((a, b) => b.score - a.score);

          for (const item of tier) {
            if (!seenChunkIds.has(item.chunk.id)) {
              seenChunkIds.add(item.chunk.id);
              merged.push(item);
              if (merged.length >= maxTotal) break;
            }
          }
        }

        if (merged.length > 0) {
          return merged;
        }
      }
    }

    const results = await vectorStore.similaritySearch(queryVector, {
      ...options,
      documentId: effectiveDocumentId,
      queryText: cleanQuery,
    });

    return results;
  }
}

export const retriever = new Retriever();
