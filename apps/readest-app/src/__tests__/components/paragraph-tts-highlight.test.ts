// @vitest-environment happy-dom
import { describe, test, expect } from 'vitest';
import {
  computeParagraphHighlightOffsets,
  decideParagraphTtsHighlight,
  buildTtsHighlightCssText,
} from '@/app/reader/components/paragraph/paragraphTts';
import { getTextSubRange } from '@/services/tts/wordHighlight';
import { expandRangeOverRuby } from '@/utils/ruby';

// Build a paragraph element and return both the element and its
// selectNodeContents range (what the iterator hands paragraph mode).
const makeParagraph = (html: string) => {
  const p = document.createElement('p');
  p.innerHTML = html;
  document.body.appendChild(p);
  const range = document.createRange();
  range.selectNodeContents(p);
  return { p, range };
};

const rangeInNode = (node: Node, start: number, end: number) => {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range;
};

describe('computeParagraphHighlightOffsets (#3235)', () => {
  test('word in a single text node → character offsets relative to paragraph start', () => {
    const { p, range } = makeParagraph('Hello world foo');
    const text = p.firstChild!; // "Hello world foo"
    const target = rangeInNode(text, 6, 11); // "world"

    expect(computeParagraphHighlightOffsets(range, target)).toEqual({ start: 6, end: 11 });
  });

  test('word at the very start of the paragraph → start 0', () => {
    const { p, range } = makeParagraph('Hello world');
    const target = rangeInNode(p.firstChild!, 0, 5); // "Hello"

    expect(computeParagraphHighlightOffsets(range, target)).toEqual({ start: 0, end: 5 });
  });

  test('word inside a nested inline element → offsets across node boundaries', () => {
    // "Hello " (6) + "brave" (in <b>) + " world"
    const { p, range } = makeParagraph('Hello <b>brave</b> world');
    const bold = p.querySelector('b')!;
    const target = rangeInNode(bold.firstChild!, 0, 5); // "brave"

    expect(computeParagraphHighlightOffsets(range, target)).toEqual({ start: 6, end: 11 });
  });

  test('word after a nested inline element counts the inline text', () => {
    const { p, range } = makeParagraph('Hello <b>brave</b> world');
    const tail = p.childNodes[2]!; // " world" text node
    const target = rangeInNode(tail, 1, 6); // "world"

    expect(computeParagraphHighlightOffsets(range, target)).toEqual({ start: 12, end: 17 });
  });

  test('target outside the paragraph → null', () => {
    const { range } = makeParagraph('Hello world');
    const other = makeParagraph('Different paragraph');
    const target = rangeInNode(other.p.firstChild!, 0, 9); // "Different"

    expect(computeParagraphHighlightOffsets(range, target)).toBeNull();
  });

  test('collapsed / empty target → null', () => {
    const { p, range } = makeParagraph('Hello world');
    const target = rangeInNode(p.firstChild!, 3, 3); // empty

    expect(computeParagraphHighlightOffsets(range, target)).toBeNull();
  });

  test('Japanese kana furigana excludes muted base kanji and aligns through paragraph end', () => {
    const { p, range } = makeParagraph('私の<ruby>漢字<rt>かんじ</rt></ruby>です');
    const ruby = p.querySelector('ruby')!;
    const rubyRange = document.createRange();
    rubyRange.selectNode(ruby);

    // Spoken text is "私のかんじです": "私の" (2) + "かんじ" (3) + "です" (2).
    const rubyOffsets = computeParagraphHighlightOffsets(range, rubyRange);
    expect(rubyOffsets).toEqual({ start: 2, end: 5 });
    const resolvedRuby = getTextSubRange(range, rubyOffsets!.start, rubyOffsets!.end);
    expect(resolvedRuby?.toString()).toBe('かんじ');
    expect(expandRangeOverRuby(resolvedRuby!).toString()).toBe('漢字かんじ');

    // Final word after furigana must not drift or return null from getTextSubRange.
    const tail = p.lastChild!;
    const tailTarget = rangeInNode(tail, 0, 2); // "です"
    const tailOffsets = computeParagraphHighlightOffsets(range, tailTarget);
    expect(tailOffsets).toEqual({ start: 5, end: 7 });
    expect(getTextSubRange(range, tailOffsets!.start, tailOffsets!.end)?.toString()).toBe('です');
  });

  test('pinyin and emphasis-dot ruby exclude muted <rt> annotations', () => {
    const { p, range } = makeParagraph(
      '<ruby>中文<rt>zhōngwén</rt></ruby>と<ruby>強調<rt>・・</rt></ruby>終わり',
    );
    const tail = p.lastChild!; // "終わり"
    const tailTarget = rangeInNode(tail, 0, 3);

    // Spoken text is "中文と強調終わり": "中文"(2) + "と"(1) + "強調"(2) = 5.
    const offsets = computeParagraphHighlightOffsets(range, tailTarget);
    expect(offsets).toEqual({ start: 5, end: 8 });
    expect(getTextSubRange(range, offsets!.start, offsets!.end)?.toString()).toBe('終わり');
  });

  test('WordLens [cfi-inert] glosses do not shift offsets of subsequent or final words', () => {
    const { p, range } = makeParagraph(
      'The <ruby cfi-skip="">manuals<rt cfi-inert="">マニュアル</rt></ruby> and <ruby cfi-skip="">guides<rt cfi-inert="">ガイド</rt></ruby> help.',
    );
    const tail = p.lastChild!; // " help."
    const finalWord = rangeInNode(tail, 1, 6); // "help."

    // Spoken text is "The manuals and guides help." (28 chars); "help." is [23, 28).
    const offsets = computeParagraphHighlightOffsets(range, finalWord);
    expect(offsets).toEqual({ start: 23, end: 28 });
    expect(getTextSubRange(range, offsets!.start, offsets!.end)?.toString()).toBe('help.');
  });
});

describe('decideParagraphTtsHighlight (#3235)', () => {
  test('word boundary event → highlight the word', () => {
    expect(decideParagraphTtsHighlight({ kind: 'word', hasWordPositions: false })).toBe('word');
    expect(decideParagraphTtsHighlight({ kind: 'word', hasWordPositions: true })).toBe('word');
  });

  test('sentence event with no word boundaries seen → highlight the sentence', () => {
    expect(decideParagraphTtsHighlight({ kind: 'sentence', hasWordPositions: false })).toBe(
      'sentence',
    );
  });

  test('sentence event after words seen → skip (words drive the fine-grained highlight)', () => {
    expect(decideParagraphTtsHighlight({ kind: 'sentence', hasWordPositions: true })).toBe('skip');
  });

  test('unknown kind falls back to sentence granularity', () => {
    expect(decideParagraphTtsHighlight({ hasWordPositions: false })).toBe('sentence');
    expect(decideParagraphTtsHighlight({ hasWordPositions: true })).toBe('skip');
  });
});

describe('buildTtsHighlightCssText (#3235)', () => {
  test('defaults to a translucent background using the default color', () => {
    const css = buildTtsHighlightCssText(undefined);
    expect(css).toContain('background-color');
    expect(css).toContain('#808080');
  });

  test('highlight style uses a translucent background of the configured color', () => {
    const css = buildTtsHighlightCssText({ style: 'highlight', color: '#ffcc00' });
    expect(css).toContain('color-mix');
    expect(css).toContain('#ffcc00');
  });

  test('underline style uses text-decoration underline', () => {
    const css = buildTtsHighlightCssText({ style: 'underline', color: '#3366ff' });
    expect(css).toContain('text-decoration');
    expect(css).toContain('underline');
    expect(css).toContain('#3366ff');
  });

  test('squiggly style uses a wavy underline', () => {
    expect(buildTtsHighlightCssText({ style: 'squiggly', color: '#ff0000' })).toContain('wavy');
  });

  test('strikethrough style uses line-through', () => {
    expect(buildTtsHighlightCssText({ style: 'strikethrough', color: '#ff0000' })).toContain(
      'line-through',
    );
  });
});
