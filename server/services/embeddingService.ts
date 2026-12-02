import { config } from '../config';

export interface IEmbeddingService {
  embedQuery(text: string): Promise<number[]>;
  embedChunks(texts: string[]): Promise<number[][]>;
  getDimension(): number;
}

export const ACADEMIC_STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'what', 'which', 'who', 'whom', 'whose', 'how', 'why', 'when', 'where',
  'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might',
  'do', 'does', 'did', 'you', 'your', 'me', 'my', 'we', 'our', 'they',
  'their', 'it', 'its', 'itself', 'this', 'that', 'these', 'those',
  'give', 'tell', 'explain', 'describe', 'define', 'compare', 'contrast',
  'list', 'state', 'mention', 'show', 'about', 'into', 'between', 'among',
  'and', 'or', 'but', 'if', 'then', 'than', 'so', 'in', 'on', 'at', 'to',
  'for', 'of', 'with', 'by', 'from', 'as', 'using', 'used', 'use', 'more',
  'detail', 'details', 'concept', 'previous', 'earlier', 'point', 'item',
]);

// Domain-neutral academic paraphrase equivalences across CS, Math, Physics, Chemistry, Biology, Business & general notes
export const ACADEMIC_SYNONYM_GROUPS: string[][] = [
  ['advantage', 'benefit', 'strength', 'merit', 'pros'],
  ['disadvantage', 'drawback', 'limitation', 'weakness', 'cons'],
  ['redundancy', 'duplicate', 'duplication', 'repeated', 'repetition', 'anomaly', 'normalization'],
  ['table', 'relation', 'relational', 'schema'],
  ['reduce', 'eliminate', 'remove', 'minimize', 'prevent'],
  ['derivative', 'differentiation', 'differentiate', 'gradient', 'slope', 'rate'],
  ['integral', 'integration', 'integrate', 'antiderivative'],
  ['equation', 'formula', 'expression', 'identity'],
  ['voltage', 'emf', 'electromotive', 'potential'],
  ['velocity', 'speed', 'motion', 'acceleration'],
  ['energy', 'work', 'power', 'joule'],
  ['equilibrium', 'reversible', 'balance', 'steady', 'chatelier'],
  ['acid', 'proton', 'donor', 'ph', 'alkali', 'base'],
  ['bond', 'bonding', 'covalent', 'ionic', 'electron'],
  ['photosynthesis', 'chloroplast', 'chlorophyll', 'glucose', 'sugar', 'calvin'],
  ['respiration', 'mitochondria', 'atp', 'glycolysis'],
  ['cell', 'cellular', 'membrane', 'organelle', 'mitosis', 'division'],
  ['dna', 'gene', 'genetic', 'rna', 'transcription', 'protein'],
  ['liquidity', 'capital', 'asset', 'assets', 'liability', 'liabilities', 'solvency'],
  ['profit', 'revenue', 'income', 'earnings', 'margin', 'return'],
  ['strategy', 'competitive', 'market', 'porter', 'swot'],
  ['concurrency', 'concurrent', 'lock', 'locking', 'serializability', 'transaction'],
  ['encryption', 'cryptography', 'cipher', 'tls', 'handshake', 'security'],
  ['index', 'indexing', 'btree', 'lookup', 'search'],
];

const SYNONYM_LOOKUP: Map<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const group of ACADEMIC_SYNONYM_GROUPS) {
    for (const term of group) {
      const others = group.filter((g) => g !== term);
      const existing = map.get(term) || [];
      map.set(term, Array.from(new Set([...existing, ...others])));
    }
  }
  return map;
})();

export function stemAcademicToken(word: string): string {
  if (word.length <= 3) return word;
  const stemmed = word.replace(
    /(ations?|itions?|ments?|ness|ities|ity|ives?|izing|izes?|ized|ize|ing|ies|ied|ers?|ors?|ally|ely|ly|es|ed|s)$/i,
    (match) => (match.toLowerCase() === 'ies' || match.toLowerCase() === 'ied' ? 'y' : '')
  );
  return stemmed.length >= 3 ? stemmed : word;
}

export function tokenizeAcademicText(text: string): string[] {
  if (!text) return [];
  const raw = text.toLowerCase().match(/[a-z0-9_#$+-]+/g) || [];
  return raw.filter((w) => w.length > 1 && !ACADEMIC_STOPWORDS.has(w));
}

const QUERY_META_FRAMING_RE =
  /\b(?:(?:in|from|within|inside|across|throughout|under|according\s+to|based\s+on|using|check(?:ing)?)\s+)?(?:(?:the|my|our|this|that|these|those|your|both|all|two|three|other|another|first|second|third|uploaded|provided|attached|given|indexed|study|course|selected)\s+){1,4}(?:notes?|documents?|docs?|pdfs?|files?|books?|textbooks?|materials?|excerpts?|readings?|handouts?|slides?|sources?)\b|\b(?:uploaded|provided|attached|indexed|other)\s+(?:notes?|documents?|docs?|pdfs?|files?|books?|textbooks?|materials?|sources?)\b/gi;

const QUERY_LOCATOR_VERB_OR_META_NOUN_RE =
  /\b(?:discussed|mentioned|covered|located|explained|described|defined|addressed|presented|introduced|highlighted|written|stated|noted|found|talked\s+about|explanations?|discussions?|coverage|mentions?|summaries?)(?=\s*(?:(?:in|from|within|inside|on|under|across|throughout|by|about|regarding|according|based|between|among)\b|[?.,!;:]|$))/gi;

const QUERY_PAGE_ORIGIN_FRAMING_RE =
  /\b(?:(?:which|what)\s+pages?\s+(?:is|are|was|were)\s+(?:this|that|it|they|those|these)\s+(?:on|from|discussed|mentioned|covered)|where\s+(?:is|are|was|were)\s+(?:this|that|it)\s+(?:from|located))\b/gi;

const QUERY_SAY_ABOUT_RE = /\b(?:says?|said)\s+about\b/gi;

export function stripQueryMetaFraming(text: string): string {
  if (!text) return '';
  const stripped = text
    .replace(QUERY_META_FRAMING_RE, ' ')
    .replace(QUERY_SAY_ABOUT_RE, ' ')
    .replace(QUERY_PAGE_ORIGIN_FRAMING_RE, ' ')
    .replace(QUERY_LOCATOR_VERB_OR_META_NOUN_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return tokenizeAcademicText(stripped).length >= 1 ? stripped : text.trim();
}

export function getParaphraseExpansions(tokens: string[]): string[] {
  const expansions = new Set<string>();
  for (const token of tokens) {
    const st = stemAcademicToken(token);
    const direct = SYNONYM_LOOKUP.get(token);
    if (direct) direct.forEach((s) => expansions.add(s));
    const stemMatch = SYNONYM_LOOKUP.get(st);
    if (stemMatch) stemMatch.forEach((s) => expansions.add(s));
  }
  return Array.from(expansions);
}

/**
 * Domain-neutral, zero-mean 128-dimensional local semantic embedding engine.
 * Eliminates the positive trigram baseline bias and subject-specific keyword bias
 * using 32-bit Math.imul dual hashing, balanced signed character trigrams,
 * morphological stemming, sublinear term frequency weighting, and zero-mean centering.
 */
export class LocalSemanticEmbeddingService implements IEmbeddingService {
  private dimension: number;

  constructor(dimension: number = config.DEFAULT_EMBEDDING_DIM) {
    this.dimension = dimension;
  }

  getDimension(): number {
    return this.dimension;
  }

  async embedQuery(text: string): Promise<number[]> {
    const cleaned = stripQueryMetaFraming(text || '');
    const bounded = cleaned.slice(0, config.MAX_QUERY_CHARS);
    return this.generateVector(bounded, true);
  }

  async embedChunks(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.generateVector(t, false));
  }

  computeVectorSync(text: string, expandParaphrases: boolean = false): number[] {
    return this.generateVector(text, expandParaphrases);
  }

  private generateVector(text: string, expandParaphrases: boolean): number[] {
    const vec = new Float64Array(this.dimension);
    if (!text || !text.trim()) {
      return Array.from(vec);
    }

    let words = tokenizeAcademicText(text);
    if (words.length === 0) {
      words = text.toLowerCase().match(/[a-z0-9_#$+-]+/g) || [];
    }
    if (words.length === 0) {
      return Array.from(vec);
    }

    const termWeights = new Map<string, number>();
    for (const word of words) {
      termWeights.set(word, (termWeights.get(word) || 0) + 1.0);
      const stemmed = stemAcademicToken(word);
      if (stemmed !== word && stemmed.length >= 3) {
        termWeights.set(stemmed, (termWeights.get(stemmed) || 0) + 0.7);
      }
    }

    if (expandParaphrases) {
      const expansions = getParaphraseExpansions(words);
      for (const exp of expansions) {
        if (!termWeights.has(exp)) {
          termWeights.set(exp, 0.42);
        }
        const expStem = stemAcademicToken(exp);
        if (expStem.length >= 3 && !termWeights.has(expStem)) {
          termWeights.set(expStem, 0.32);
        }
      }
    }

    for (const [word, rawTf] of termWeights.entries()) {
      const sublinearTf = rawTf >= 1 ? 1 + Math.log(rawTf) : rawTf;

      let h1 = 2166136261 >>> 0;
      let h2 = 0x9e3779b9 >>> 0;
      for (let i = 0; i < word.length; i++) {
        const code = word.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ (code + i), 2246822519) >>> 0;
      }

      const idx1 = h1 % this.dimension;
      const idx2 = h2 % this.dimension;
      const sign1 = ((h1 >>> 31) & 1) === 0 ? 1 : -1;
      const sign2 = ((h2 >>> 31) & 1) === 0 ? 1 : -1;

      vec[idx1] += sign1 * (1.8 * sublinearTf);
      vec[idx2] += sign2 * (1.2 * sublinearTf);

      // Balanced zero-mean signed character trigrams (morphological & typo resilience without positive bias)
      if (word.length >= 3) {
        const triScale = 0.25 * Math.min(2, sublinearTf);
        for (let i = 0; i <= word.length - 3; i++) {
          let th = 2166136261 >>> 0;
          for (let j = 0; j < 3; j++) {
            th = Math.imul(th ^ word.charCodeAt(i + j), 16777619) >>> 0;
          }
          const triIdx = th % this.dimension;
          const triIdx2 = (triIdx + 29) % this.dimension;
          const triSign = ((th >>> 16) & 1) === 0 ? 1 : -1;

          vec[triIdx] += triSign * triScale;
          vec[triIdx2] += -triSign * triScale;
        }
      }
    }

    // Enforce zero-mean centering before L2 normalization so random/unrelated vectors center near 0.0 cosine
    let sum = 0;
    for (let i = 0; i < this.dimension; i++) {
      sum += vec[i];
    }
    const mean = sum / this.dimension;
    for (let i = 0; i < this.dimension; i++) {
      vec[i] -= mean;
    }

    let normSq = 0;
    for (let i = 0; i < this.dimension; i++) {
      normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq);
    if (norm > 1e-9) {
      for (let i = 0; i < this.dimension; i++) {
        vec[i] /= norm;
      }
    }

    return Array.from(vec);
  }
}

export const embeddingService: IEmbeddingService = new LocalSemanticEmbeddingService();
