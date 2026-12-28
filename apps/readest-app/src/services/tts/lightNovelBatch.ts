import type { TTSMark } from './types';

export interface BatchParagraphInput {
  marks: TTSMark[];
  isHeading?: boolean;
}

export interface BatchSegment {
  paragraphOffset: number;
  mark: TTSMark;
  text: string;
  lang: string;
  voice?: string;
}

export interface MergedSpeechBatch {
  text: string;
  lang: string;
  voice?: string;
  segments: BatchSegment[];
  paragraphCount: number;
}

export interface PlanMergedBatchOptions {
  /** First batch after play/seek uses a smaller char budget for fast startup. */
  firstBatch: boolean;
  maxParagraphs?: number;
}

const FIRST_BATCH_TARGET_CHARS = 70;
const FIRST_BATCH_HARD_CAP_CHARS = 120;
const STEADY_BATCH_TARGET_CHARS = 200;
const STEADY_BATCH_HARD_CAP_CHARS = 280;
const DEFAULT_MAX_PARAGRAPHS = 10;

// Decorative dividers / scene breaks common in light novels (* * *, ───, ◇, etc.).
const SCENE_BREAK_RE = /^[\s*＊\-—–―─━═=~～·•・◇◆□■△▲▽▼○●☆★※†‡§#＃_＿/\\|｜…\.。]+$/;

export const isSceneBreakText = (text: string): boolean => {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return SCENE_BREAK_RE.test(trimmed);
};

// Counts meaningful spoken units so CJK and Latin text share a comparable budget.
export const countSpokenChars = (text: string): number => {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let units = 0;
  const cjk = trimmed.match(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu,
  );
  if (cjk) units += cjk.length;
  const latinWords = trimmed.match(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g);
  if (latinWords) units += latinWords.length * 2.2;
  return units > 0 ? Math.ceil(units) : trimmed.replace(/\s+/g, '').length;
};

// Estimates relative spoken duration weight for proportional highlight tracking.
export const segmentSpeechWeight = (text: string, followedByParagraphBreak: boolean): number => {
  const trimmed = text.trim();
  let weight = countSpokenChars(trimmed);
  const strongPunct = trimmed.match(/[。！？!?…]/g)?.length ?? 0;
  const clausePunct = trimmed.match(/[，、；：,;:]/g)?.length ?? 0;
  weight += strongPunct * 2.2 + clausePunct * 1.1;
  if (followedByParagraphBreak) weight += 3.5;
  return Math.max(weight, 1);
};

export const computeSegmentOffsets = (
  segments: ReadonlyArray<{ text: string; paragraphOffset: number }>,
  totalDurationSec: number,
): Array<{ startSec: number; endSec: number }> => {
  if (!segments.length || totalDurationSec <= 0) {
    return segments.map(() => ({ startSec: 0, endSec: 0 }));
  }
  const weights = segments.map((seg, i) => {
    const next = segments[i + 1];
    const followedByParagraphBreak = !!next && next.paragraphOffset !== seg.paragraphOffset;
    return segmentSpeechWeight(seg.text, followedByParagraphBreak);
  });
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  let cursor = 0;
  return weights.map((w, i) => {
    const startSec = cursor;
    const endSec =
      i === weights.length - 1 ? totalDurationSec : cursor + (w / totalWeight) * totalDurationSec;
    cursor = endSec;
    return { startSec, endSec };
  });
};

const paragraphTextOf = (marks: TTSMark[]): string =>
  marks
    .map((m) => m.text.trim())
    .filter(Boolean)
    .join(' ');

const hasUniformVoiceAndLang = (marks: TTSMark[], lang: string, voice?: string): boolean =>
  marks.every((m) => m.language === lang && m.voice === voice);

/**
 * Groups consecutive short paragraphs/sentences sharing the same language and
 * voice into one synthesis request. Preserves `\n` between paragraphs so the
 * TTS model inserts natural paragraph pauses, and stops at headings, scene
 * breaks, voice/language switches, or character budget limits.
 *
 * Returns null when nothing should be merged (single mark, mixed voices inside
 * the first paragraph, or heading/scene break).
 */
export const planMergedBatch = (
  paragraphs: readonly BatchParagraphInput[],
  options: PlanMergedBatchOptions,
): MergedSpeechBatch | null => {
  const first = paragraphs[0];
  if (!first || first.isHeading || first.marks.length === 0) return null;

  const baseLang = first.marks[0]!.language;
  const baseVoice = first.marks[0]!.voice;
  if (!hasUniformVoiceAndLang(first.marks, baseLang, baseVoice)) return null;

  const firstText = paragraphTextOf(first.marks);
  if (isSceneBreakText(firstText)) return null;

  const targetChars = options.firstBatch ? FIRST_BATCH_TARGET_CHARS : STEADY_BATCH_TARGET_CHARS;
  const hardCapChars = options.firstBatch
    ? FIRST_BATCH_HARD_CAP_CHARS
    : STEADY_BATCH_HARD_CAP_CHARS;
  const maxParagraphs = options.maxParagraphs ?? DEFAULT_MAX_PARAGRAPHS;

  const paragraphTexts: string[] = [firstText];
  const segments: BatchSegment[] = first.marks.map((mark) => ({
    paragraphOffset: 0,
    mark,
    text: mark.text,
    lang: mark.language,
    voice: mark.voice,
  }));
  let charCount = countSpokenChars(firstText);
  let paragraphCount = 1;

  for (let i = 1; i < paragraphs.length && paragraphCount < maxParagraphs; i++) {
    if (charCount >= targetChars) break;
    const next = paragraphs[i]!;
    if (next.isHeading || next.marks.length === 0) break;
    if (!hasUniformVoiceAndLang(next.marks, baseLang, baseVoice)) break;
    const nextText = paragraphTextOf(next.marks);
    if (isSceneBreakText(nextText)) break;
    const nextChars = countSpokenChars(nextText);
    if (charCount + nextChars > hardCapChars) break;

    paragraphTexts.push(nextText);
    for (const mark of next.marks) {
      segments.push({
        paragraphOffset: i,
        mark,
        text: mark.text,
        lang: mark.language,
        voice: mark.voice,
      });
    }
    charCount += nextChars;
    paragraphCount++;
  }

  // Nothing merged (single sentence in a single paragraph): let the normal path run.
  if (segments.length <= 1) return null;

  return {
    text: paragraphTexts.join('\n'),
    lang: baseLang,
    voice: baseVoice,
    segments,
    paragraphCount,
  };
};
