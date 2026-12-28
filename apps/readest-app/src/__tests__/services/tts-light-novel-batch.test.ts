// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  computeSegmentOffsets,
  countSpokenChars,
  isSceneBreakText,
  planMergedBatch,
  type BatchParagraphInput,
} from '@/services/tts/lightNovelBatch';
import type { TTSMark } from '@/services/tts/types';

const mark = (name: string, text: string, language = 'zh', voice?: string): TTSMark => ({
  offset: 0,
  name,
  text,
  language,
  ...(voice ? { voice } : {}),
});

const para = (texts: string[], language = 'zh', voice?: string): BatchParagraphInput => ({
  marks: texts.map((t, i) => mark(String(i), t, language, voice)),
});

describe('lightNovelBatch', () => {
  it('detects scene breaks and empty lines', () => {
    expect(isSceneBreakText('')).toBe(true);
    expect(isSceneBreakText('   ')).toBe(true);
    expect(isSceneBreakText('* * *')).toBe(true);
    expect(isSceneBreakText('──────')).toBe(true);
    expect(isSceneBreakText('◇◆◇')).toBe(true);
    expect(isSceneBreakText('「早上好，前辈！」')).toBe(false);
    expect(isSceneBreakText('Chapter 1')).toBe(false);
  });

  it('merges short light-novel dialogue paragraphs with newline separators', () => {
    const paragraphs = [
      para(['「早上好，前辈！」']),
      para(['「啊，早。」']),
      para(['她微笑着把书包放在桌子上。']),
      para(['「今天的社团活动也要加油哦！」']),
      para(['「嗯，我知道了。」']),
    ];

    const steady = planMergedBatch(paragraphs, { firstBatch: false });
    expect(steady).not.toBeNull();
    expect(steady!.paragraphCount).toBe(5);
    expect(steady!.text).toBe(
      [
        '「早上好，前辈！」',
        '「啊，早。」',
        '她微笑着把书包放在桌子上。',
        '「今天的社团活动也要加油哦！」',
        '「嗯，我知道了。」',
      ].join('\n'),
    );
    expect(steady!.segments.map((s) => s.paragraphOffset)).toEqual([0, 1, 2, 3, 4]);
  });

  it('uses a smaller startup budget for the first batch and larger budget for steady batches', () => {
    const line = '午后的阳光透过教室的玻璃窗，斜斜地洒在课桌上，微风轻轻吹过窗帘。'; // ~30 chars
    const paragraphs = Array.from({ length: 10 }, () => para([line]));

    const first = planMergedBatch(paragraphs, { firstBatch: true });
    const steady = planMergedBatch(paragraphs, { firstBatch: false });

    expect(first).not.toBeNull();
    expect(steady).not.toBeNull();
    expect(first!.paragraphCount).toBeLessThan(steady!.paragraphCount);
    expect(countSpokenChars(first!.text)).toBeLessThanOrEqual(120);
    expect(countSpokenChars(steady!.text)).toBeGreaterThanOrEqual(180);
    expect(countSpokenChars(steady!.text)).toBeLessThanOrEqual(280);
  });

  it('stops merging at scene breaks, headings, language switches, and character voice switches', () => {
    const withBreak = [
      para(['第一段对话。']),
      para(['第二段对话。']),
      para(['* * *']),
      para(['场景切换后的内容。']),
    ];
    expect(planMergedBatch(withBreak, { firstBatch: false })?.paragraphCount).toBe(2);

    const withVoiceSwitch = [
      para(['「你好！」'], 'zh', 'voice-a'),
      para(['「好久不见。」'], 'zh', 'voice-a'),
      para(['「嗯，确实很久了。」'], 'zh', 'voice-b'),
    ];
    const batch = planMergedBatch(withVoiceSwitch, { firstBatch: false });
    expect(batch?.paragraphCount).toBe(2);
    expect(batch?.voice).toBe('voice-a');

    const mixedFirstPara: BatchParagraphInput[] = [
      {
        marks: [mark('0', '她说：', 'zh'), mark('1', '「你好。」', 'zh', 'voice-a')],
      },
      para(['后续旁白。']),
    ];
    expect(planMergedBatch(mixedFirstPara, { firstBatch: false })).toBeNull();
  });

  it('returns null when only a single unmerged sentence exists', () => {
    expect(planMergedBatch([para(['只有这一句。'])], { firstBatch: false })).toBeNull();
    expect(
      planMergedBatch([{ marks: [mark('0', '第一章')], isHeading: true }], { firstBatch: false }),
    ).toBeNull();
  });

  it('computes monotonic proportional segment offsets covering the full duration', () => {
    const segments = [
      { text: '短句。', paragraphOffset: 0 },
      { text: '这是一段稍微长一点的轻小说旁白描写，带有停顿。', paragraphOffset: 1 },
      { text: '「好的！」', paragraphOffset: 2 },
    ];
    const offsets = computeSegmentOffsets(segments, 10);
    expect(offsets).toHaveLength(3);
    expect(offsets[0]!.startSec).toBe(0);
    expect(offsets[2]!.endSec).toBe(10);
    expect(offsets[0]!.endSec).toBeCloseTo(offsets[1]!.startSec);
    expect(offsets[1]!.endSec).toBeCloseTo(offsets[2]!.startSec);
    // Middle paragraph is much longer than the first and third.
    const d0 = offsets[0]!.endSec - offsets[0]!.startSec;
    const d1 = offsets[1]!.endSec - offsets[1]!.startSec;
    const d2 = offsets[2]!.endSec - offsets[2]!.startSec;
    expect(d1).toBeGreaterThan(d0);
    expect(d1).toBeGreaterThan(d2);
  });
});
