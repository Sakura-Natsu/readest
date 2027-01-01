import type {
  GlossEntry,
  GlossOccurrence,
  GlossSource,
  VocabularyMarks,
  WordLensSourceLang,
} from './types';
import { isDifficult } from './difficulty';
import {
  baseFormCandidates,
  capForDisplay,
  cleanGloss,
  glossMentionsWord,
  glossesShareMeaning,
} from './gloss';
import { normalizeWordKey } from '@/services/vocabulary/entry';

export interface PlanOptions {
  sourceLang: WordLensSourceLang;
  /** A word is glossed when its rank >= rankCutoff. */
  rankCutoff: number;
  /** Hard cap on occurrences per call (default 2000). Logged when hit. */
  maxOccurrences?: number;
  /** Chinese segmenter; injected for tests. Required for sourceLang 'zh'. */
  cutZh?: (text: string) => string[];
  /**
   * Monolingual pack (source === hint, e.g. en-en): the gloss is a definition
   * formatted at build time, so cleanGloss must preserve it (no sense-split / cut).
   */
  monolingual?: boolean;
  /** Learning words are always hinted, Mastered words never (#6613). */
  vocabulary?: VocabularyMarks;
  /** Whether a [start, end) span can be drawn as one hint; phrases that can't are dropped. */
  canRender?: (start: number, end: number) => boolean;
}

// A foliate "section" is usually a whole chapter, so this is a per-chapter bound:
// high enough to fully gloss a normal chapter, low enough to protect against a
// pathological single-section book (e.g. a whole novel in one HTML file).
const DEFAULT_CAP = 2000;

interface Token {
  word: string;
  start: number;
  end: number;
}

// Latin/English: Unicode letters with internal apostrophes/hyphens, offsets kept.
const tokenizeLatin = (text: string): Token[] => {
  const re = /[\p{L}][\p{L}\p{M}’'-]*/gu;
  const tokens: Token[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  return tokens;
};

// Chinese: jieba segments cover the text in order; walk a cursor to recover
// offsets. Segments that aren't found at/after the cursor (whitespace it
// dropped, etc.) are skipped without stalling.
const tokenizeChinese = (text: string, cutZh: (t: string) => string[]): Token[] => {
  const tokens: Token[] = [];
  let cursor = 0;
  for (const seg of cutZh(text)) {
    if (!seg) continue;
    const at = text.indexOf(seg, cursor);
    if (at === -1) continue;
    tokens.push({ word: seg, start: at, end: at + seg.length });
    cursor = at + seg.length;
  }
  return tokens;
};

const tokenize = (text: string, opts: PlanOptions): Token[] =>
  opts.sourceLang === 'zh'
    ? opts.cutZh
      ? tokenizeChinese(text, opts.cutZh)
      : []
    : tokenizeLatin(text);

// A saved hint is the reader's own text: shown as written, only capped.
const learningGloss = (
  hint: string | undefined,
  entry: GlossEntry | null | undefined,
  opts: PlanOptions,
): string => {
  const saved = hint?.replace(/\s+/g, ' ').trim();
  return saved ? capForDisplay(saved) : cleanGloss(entry?.gloss ?? '', opts.monolingual);
};

const normalizeLatinToken = (word: string): string => word.replace(/[’‘]/g, "'").toLowerCase();

const isWhitespaceCode = (code: number): boolean =>
  code === 32 || code === 10 || code === 13 || code === 9;

const isWhitespaceAt = (text: string, index: number): boolean =>
  isWhitespaceCode(text.charCodeAt(index)) || /\s/.test(text[index]!);

const isWhitespaceGap = (text: string, start: number, end: number): boolean => {
  if (start >= end) return false;
  for (let i = start; i < end; i++) {
    if (!isWhitespaceAt(text, i)) return false;
  }
  return true;
};

// A token keeps a trailing apostrophe or hyphen (`'ice cream'` → `cream'`);
// the phrase may end before it, as before a closing quote.
const strippedTokenLength = (word: string): number => {
  let end = word.length;
  while (end > 0) {
    const c = word.charCodeAt(end - 1);
    if (c === 0x2019 || c === 0x27 || c === 0x2d) end--;
    else break;
  }
  return end;
};

interface PhraseTrieNode {
  children: Map<string, PhraseTrieNode>;
  gloss?: string;
}

const createTrieNode = (): PhraseTrieNode => ({ children: new Map() });

const planLatinPhrases = (
  text: string,
  tokens: Token[],
  learning: Map<string, string | undefined>,
  source: GlossSource,
  opts: PlanOptions,
): GlossOccurrence[] => {
  const root = createTrieNode();
  for (const [key, hint] of learning) {
    const trimmed = key.trim();
    if (!/\s/.test(trimmed)) continue;
    const keyTokens = tokenizeLatin(trimmed);
    if (keyTokens.length < 2) continue;
    let onlyWhitespaceBetween = true;
    for (let k = 1; k < keyTokens.length; k++) {
      if (!isWhitespaceGap(trimmed, keyTokens[k - 1]!.end, keyTokens[k]!.start)) {
        onlyWhitespaceBetween = false;
        break;
      }
    }
    if (!onlyWhitespaceBetween) continue;
    const gloss = learningGloss(hint, source.lookup(key), opts);
    if (!gloss) continue;
    let node = root;
    for (const kt of keyTokens) {
      const norm = normalizeLatinToken(kt.word);
      let next = node.children.get(norm);
      if (!next) {
        next = createTrieNode();
        node.children.set(norm, next);
      }
      node = next;
    }
    if (node.gloss === undefined) node.gloss = gloss;
  }
  if (!root.children.size) return [];

  const found: GlossOccurrence[] = [];
  let lastEnd = -1;
  const candidates: { end: number; gloss: string }[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i]!;
    if (first.start < lastEnd) continue;
    let node = root.children.get(normalizeLatinToken(first.word));
    if (!node) continue;

    candidates.length = 0;
    for (let j = i + 1; j < tokens.length; j++) {
      const prev = tokens[j - 1]!;
      const curr = tokens[j]!;
      if (!isWhitespaceGap(text, prev.end, curr.start)) break;

      const strippedLen = strippedTokenLength(curr.word);
      if (strippedLen < curr.word.length) {
        const strippedNode = node.children.get(
          normalizeLatinToken(curr.word.slice(0, strippedLen)),
        );
        if (strippedNode?.gloss) {
          candidates.push({ end: curr.start + strippedLen, gloss: strippedNode.gloss });
        }
      }

      const nextNode = node.children.get(normalizeLatinToken(curr.word));
      if (!nextNode) break;
      if (nextNode.gloss) {
        candidates.push({ end: curr.end, gloss: nextNode.gloss });
      }
      node = nextNode;
    }

    for (let c = candidates.length - 1; c >= 0; c--) {
      const cand = candidates[c]!;
      if (!opts.canRender || opts.canRender(first.start, cand.end)) {
        found.push({
          start: first.start,
          end: cand.end,
          word: text.slice(first.start, cand.end),
          gloss: cand.gloss,
        });
        lastEnd = cand.end;
        break;
      }
    }
  }
  return found;
};

const normalizeZhChar = (ch: string): string => (ch === '’' || ch === '‘' ? "'" : ch.toLowerCase());

const planChinesePhrases = (
  text: string,
  learning: Map<string, string | undefined>,
  source: GlossSource,
  opts: PlanOptions,
): GlossOccurrence[] => {
  if (!opts.cutZh) return [];
  const root = createTrieNode();
  for (const [key, hint] of learning) {
    const trimmed = key.trim();
    if (trimmed.length < 2) continue;
    if (tokenizeChinese(trimmed, opts.cutZh).length < 2) continue;
    const gloss = learningGloss(hint, source.lookup(key), opts);
    if (!gloss) continue;
    const normalized = trimmed.replace(/\s+/g, ' ');
    let node = root;
    for (let k = 0; k < normalized.length; k++) {
      const ch = normalizeZhChar(normalized[k]!);
      let next = node.children.get(ch);
      if (!next) {
        next = createTrieNode();
        node.children.set(ch, next);
      }
      node = next;
    }
    if (node.gloss === undefined) node.gloss = gloss;
  }
  if (!root.children.size) return [];

  const found: GlossOccurrence[] = [];
  const candidates: { end: number; gloss: string }[] = [];
  let pos = 0;

  while (pos < text.length) {
    let node = root.children.get(normalizeZhChar(text[pos]!));
    if (!node) {
      pos += text.codePointAt(pos)! > 0xffff ? 2 : 1;
      continue;
    }

    candidates.length = 0;
    let j = pos + 1;
    while (j < text.length && node.children.size > 0) {
      if (isWhitespaceAt(text, j)) {
        const spaceNode = node.children.get(' ');
        if (!spaceNode) break;
        while (j < text.length && isWhitespaceAt(text, j)) j++;
        node = spaceNode;
      } else {
        const nextNode = node.children.get(normalizeZhChar(text[j]!));
        if (!nextNode) break;
        j++;
        node = nextNode;
      }
      if (node.gloss) {
        candidates.push({ end: j, gloss: node.gloss });
      }
    }

    let acceptedEnd = -1;
    for (let c = candidates.length - 1; c >= 0; c--) {
      const cand = candidates[c]!;
      if (!opts.canRender || opts.canRender(pos, cand.end)) {
        found.push({
          start: pos,
          end: cand.end,
          word: text.slice(pos, cand.end),
          gloss: cand.gloss,
        });
        acceptedEnd = cand.end;
        break;
      }
    }
    pos = acceptedEnd !== -1 ? acceptedEnd : pos + (text.codePointAt(pos)! > 0xffff ? 2 : 1);
  }
  return found;
};

// Learning entries of two or more words ("matter is decreed") never match a
// single token, so find them in the text itself (#7325): any whitespace between
// the words, either apostrophe. Outside Chinese a match must start and end on
// the text's own token edges, so `ice cream` skips `ice cream-maker`. A phrase
// the page can't draw (split by inline markup) is dropped so its words keep
// their own hints. Overlapping matches keep the earlier, then the longer.
const planPhrases = (
  text: string,
  tokens: Token[],
  learning: Map<string, string | undefined>,
  source: GlossSource,
  opts: PlanOptions,
): GlossOccurrence[] =>
  opts.sourceLang === 'zh'
    ? planChinesePhrases(text, learning, source, opts)
    : planLatinPhrases(text, tokens, learning, source, opts);

export const planGlosses = (
  text: string,
  source: GlossSource,
  opts: PlanOptions,
): GlossOccurrence[] => {
  if (!text) return [];
  const cap = opts.maxOccurrences ?? DEFAULT_CAP;
  const tokens = tokenize(text, opts);

  const { vocabulary } = opts;
  const marks =
    vocabulary && (vocabulary.learning.size || vocabulary.mastered.size)
      ? expandMarks(vocabulary, source)
      : undefined;
  const phrases = vocabulary?.learning.size
    ? planPhrases(text, tokens, vocabulary.learning, source, opts)
    : [];
  const occurrences: GlossOccurrence[] = [];
  let p = 0;
  for (const t of tokens) {
    if (occurrences.length >= cap) break;
    // A word inside a hinted phrase is covered by the phrase's hint.
    while (p < phrases.length && phrases[p]!.end <= t.start) p++;
    if (p < phrases.length && phrases[p]!.start < t.end) continue;
    const entry = source.lookup(t.word);
    if (marks) {
      const keys = [normalizeWordKey(t.word), source.lemma?.(t.word)];
      if (keys.some((k) => k && marks.mastered.has(k))) continue;
      const key = keys.find((k) => k && marks.learning.has(k));
      if (key) {
        const gloss = learningGloss(marks.learning.get(key), entry ?? source.lookup(key), opts);
        if (gloss) occurrences.push({ start: t.start, end: t.end, word: t.word, gloss });
        continue;
      }
    }
    if (!entry || !isDifficult(entry.rank, opts.rankCutoff)) continue;
    // English derivations inherit a known base's lower rank (lazily ⇐ lazy), so
    // they drop below the cutoff and aren't hinted. Gated to English source.
    if (
      opts.sourceLang === 'en' &&
      !isDifficult(effectiveRank(t.word, entry, source), opts.rankCutoff)
    ) {
      continue;
    }
    occurrences.push({
      start: t.start,
      end: t.end,
      word: t.word,
      gloss: cleanGloss(entry.gloss, opts.monolingual),
    });
    if (occurrences.length >= cap) {
      console.warn(`[wordlens] occurrence cap (${cap}) hit; some hints omitted`);
      break;
    }
  }
  if (!phrases.length) return occurrences;
  // Keep the earliest hints in text order when the cap is hit.
  return [...phrases, ...occurrences].sort((a, b) => a.start - b.start).slice(0, cap);
};

// Index the marks by lemma too, so marking `running` covers `run` and `ran`.
// A saved hint is kept; a lemma never overwrites a word's own entry.
const expandMarks = (marks: VocabularyMarks, source: GlossSource): VocabularyMarks => {
  if (!source.lemma) return marks;
  const learning = new Map(marks.learning);
  for (const [k, hint] of marks.learning) {
    const l = source.lemma(k);
    if (l && !learning.has(l)) learning.set(l, hint);
  }
  const mastered = new Set(marks.mastered);
  for (const k of marks.mastered) {
    const l = source.lemma(k);
    if (l) mastered.add(l);
  }
  return { learning, mastered };
};

// Lowest rank among the word itself and any base form that exists in the index
// AND shares meaning with it (transparent derivation). A drifted form like
// `hardly` finds `hard` but their glosses don't overlap, so it keeps its own rank.
const effectiveRank = (word: string, entry: GlossEntry, source: GlossSource): number => {
  let rank = entry.rank;
  for (const base of baseFormCandidates(word)) {
    const b = source.lookup(base);
    if (b && (glossesShareMeaning(entry.gloss, b.gloss) || glossMentionsWord(entry.gloss, base))) {
      rank = Math.min(rank, b.rank);
    }
  }
  return rank;
};
