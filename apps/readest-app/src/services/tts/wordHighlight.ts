// Helpers for word-level TTS highlighting driven by Edge TTS word-boundary
// metadata. Boundary words are matched sequentially against the text of the
// currently spoken sentence range; an unmatched word (e.g. rewritten by a
// TTS-only proofread rule) is skipped without advancing the search cursor so
// later words still align.

import { isMutedRubyNode } from '@/utils/ruby';
import { getAnnotationRanges } from './inlineAnnotations';

export interface TTSWordOffset {
  start: number;
  end: number;
}

export interface WordMatchOptions {
  skipInlineAnnotations?: boolean;
}

export interface NormalizedTextMap {
  /** Normalized text matched against spoken word boundaries. */
  text: string;
  /** For each UTF-16 index i in `text`, `rawIndices[i]` is its index in the raw DOM text. */
  rawIndices: number[];
}

// Edge TTS word-boundary offsets are in 100-nanosecond ticks.
const TICKS_PER_SECOND = 10_000_000;

// Any cfi-inert subtree is injected, non-book content — invisible to CFI and to
// spoken text. Word-offset matching must ignore it too, or boundary words
// (gloss-free) won't align with the walked text. Ruby follows the same rule the
// TTS node filter applies, so whichever side of a ruby pair is muted there is
// muted here: for a kana reading that is the base, otherwise the annotation.
const isInertText = (node: Node): boolean => {
  if (isMutedRubyNode(node)) return true;
  let p: Node | null = node.parentNode;
  while (p) {
    if (p.nodeType === Node.ELEMENT_NODE && (p as Element).hasAttribute('cfi-inert')) return true;
    p = p.parentNode;
  }
  return false;
};

/** range.toString() minus any inert (gloss) text — the matching baseline. */
export const rangeTextExcludingInert = (base: Range): string => {
  const root = base.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  if (root.nodeType === Node.TEXT_NODE) {
    // A range contained in one text node (e.g. a middle sentence of a paragraph
    // wrapped in a single <span>) must honour the range offsets, exactly as
    // getTextSubRange does. Returning the whole node would make word offsets
    // drift relative to the highlighted sub-range.
    if (isInertText(root)) return '';
    return (root as Text).data.slice(base.startOffset, base.endOffset);
  }
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let out = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!base.intersectsNode(node) || isInertText(node)) continue;
    const text = node as Text;
    const from = node === base.startContainer ? base.startOffset : 0;
    const to = node === base.endContainer ? base.endOffset : text.data.length;
    if (to > from) out += text.data.slice(from, to);
  }
  return out;
};

// Build a normalized string for word-boundary matching along with a UTF-16
// character index map back to raw non-inert DOM offsets. Strips:
// - parenthesized CJK reading annotations when skipInlineAnnotations is enabled
// - soft hyphens (U+00AD)
// - PDF line-wrap hyphens (- / U+2010) preceded by a letter and followed by a
//   lowercase continuation (matching foliate-js joinPDFLines), while keeping
//   hyphens before capitalized words (e.g. Javier-Castellanos, post-Marxist).
export const buildNormalizedTextMap = (
  raw: string,
  options?: WordMatchOptions,
): NormalizedTextMap => {
  const annotations = options?.skipInlineAnnotations ? getAnnotationRanges(raw) : [];
  let annIdx = 0;
  let out = '';
  const rawIndices: number[] = [];

  for (let i = 0; i < raw.length; i++) {
    while (annIdx < annotations.length && annotations[annIdx]!.end <= i) {
      annIdx++;
    }
    const ann = annotations[annIdx];
    if (ann && i >= ann.start && i < ann.end) {
      i = ann.end - 1;
      continue;
    }

    const ch = raw[i]!;
    if (ch === '\u00AD') continue;

    if ((ch === '-' || ch === '\u2010') && /\p{L}$/u.test(out.slice(-2))) {
      let next = i + 1;
      if (raw[next] === '\r' || raw[next] === '\n') {
        while (next < raw.length && (raw[next] === '\r' || raw[next] === '\n')) next++;
        while (next < raw.length && (raw[next] === ' ' || raw[next] === '\t')) next++;
      }
      while (next < raw.length && raw[next] === '\u00AD') next++;
      if (next < raw.length && /^\p{Ll}/u.test(raw.slice(next, next + 2))) {
        i = next - 1;
        continue;
      }
    }

    out += ch;
    rawIndices.push(i);
  }

  return { text: out, rawIndices };
};

/** Map a raw DOM offset to the first normalized index at or after it. */
export const rawToNormIndex = (rawIndices: number[], rawOffset: number): number => {
  if (rawOffset <= 0) return 0;
  let low = 0;
  let high = rawIndices.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (rawIndices[mid]! < rawOffset) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
};

export const computeWordOffsets = (
  text: string,
  words: string[],
  from = 0,
  options?: WordMatchOptions,
): (TTSWordOffset | null)[] => {
  const { text: normText, rawIndices } = buildNormalizedTextMap(text, options);
  const offsets: (TTSWordOffset | null)[] = [];
  let cursor = rawToNormIndex(rawIndices, from);
  for (const word of words) {
    const trimmed = word.trim();
    if (!trimmed) {
      offsets.push(null);
      continue;
    }
    const normalizedWord = buildNormalizedTextMap(trimmed).text;
    if (!normalizedWord) {
      offsets.push(null);
      continue;
    }
    let index = normText.indexOf(normalizedWord, cursor);
    let length = normalizedWord.length;
    if (/\s/.test(normalizedWord)) {
      // Cached boundaries can come from a copy of the sentence with other
      // whitespace in it ("de ex." with a no-break space).
      const parts = normalizedWord
        .split(/\s+/)
        .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const match = new RegExp(parts.join('\\s+')).exec(normText.slice(cursor));
      index = match ? cursor + match.index : -1;
      length = match?.[0].length ?? 0;
    }
    if (index === -1 || length === 0) {
      offsets.push(null);
      continue;
    }
    offsets.push({
      start: rawIndices[index]!,
      end: rawIndices[index + length - 1]! + 1,
    });
    cursor = index + length;
  }
  return offsets;
};

export const findBoundaryIndexAtTime = (
  boundaries: { offset: number }[],
  seconds: number,
): number => {
  const ticks = seconds * TICKS_PER_SECOND;
  let low = 0;
  let high = boundaries.length - 1;
  let result = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (boundaries[mid]!.offset <= ticks) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
};

// No word starts before the speech does. A forced aligner can still place the
// first word inside the leading silence, and its words run early by about the
// same amount throughout the clip, so shift them all by that lead. Otherwise
// the second word lights up as soon as the first becomes audible.
export const alignBoundariesToSpeech = <T extends { offset: number }>(
  boundaries: T[],
  speechStartSec: number,
): T[] => {
  const lead = Math.round(speechStartSec * TICKS_PER_SECOND) - (boundaries[0]?.offset ?? Infinity);
  if (!(lead > 0)) return boundaries;
  return boundaries.map((boundary) => ({ ...boundary, offset: boundary.offset + lead }));
};

// Extract the sub-range covering [start, end) of base.toString(). Walks the
// text nodes intersecting the base range, slicing partially-contained
// boundary nodes the same way Range stringification does.
export const getTextSubRange = (base: Range, start: number, end: number): Range | null => {
  if (start < 0 || end <= start) return null;
  const root = base.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  // A TreeWalker never yields its root, which is the node itself when the
  // base range lies within a single text node.
  const textNodes = function* () {
    if (root.nodeType === Node.TEXT_NODE) {
      yield root;
      return;
    }
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!isInertText(node)) yield node;
    }
  };
  let pos = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  for (const node of textNodes()) {
    if (!base.intersectsNode(node)) continue;
    const text = node as Text;
    const from = node === base.startContainer ? base.startOffset : 0;
    const to = node === base.endContainer ? base.endOffset : text.data.length;
    if (to <= from) continue;
    const len = to - from;
    if (!startNode && pos + len > start) {
      startNode = text;
      startOffset = from + (start - pos);
    }
    if (startNode && pos + len >= end) {
      const range = doc.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(text, from + (end - pos));
      return range;
    }
    pos += len;
  }
  return null;
};
