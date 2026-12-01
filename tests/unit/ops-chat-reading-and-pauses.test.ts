import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TALK_SILENCE_MS } from '@/app/ops/ops-chat-voice';

/**
 * Three complaints from the owner, 2026-12-01, all about Ops Chat being harder to use than ordinary
 * chat — and all three were our code, not a browser limit:
 *
 *   1. "if there's any pause in the conversation, it immediately cuts it off" — Talk ran the
 *      recognizer with `continuous: false`, so the BROWSER decided when he had stopped talking. Its
 *      endpointing fires after about a second and cannot be configured, so a breath mid-sentence
 *      ended the turn and sent half a thought.
 *   2. "once it starts answering ... there's nothing I can do about it" — there was no Stop. An
 *      AbortController existed but only a timeout watchdog could pull it.
 *   3. "I can't scroll up and continue to read while it finished answering" — the scroll effect
 *      re-runs on every streamed chunk and scrolled to the bottom unconditionally, so scrolling up
 *      was undone within milliseconds.
 *
 * ⚠ HONEST LIMIT OF THESE TESTS. vitest runs in the `node` environment here (vitest.config: no
 * jsdom, no @testing-library/react), so nothing below drives a real SpeechRecognition, a real
 * timer against a real mic, or a real scroll container. These are SOURCE-LEVEL guards in the same
 * style as ops-chat-client-wiring-guard: they pin the decisions that fix each complaint so a later
 * tidy-up cannot quietly undo them. They do NOT prove the fix feels right in the truck — only using
 * it does. TALK_SILENCE_MS itself is a real value and is genuinely asserted.
 */

const root = process.cwd();
const read = (p: string): string => readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n');
const CLIENT = read('src/app/ops/ops-chat-client.tsx');
const SPEECH = read('src/lib/use-speech.ts');

describe('1. a pause must not cut the owner off mid-sentence', () => {
  it('Talk waits a human-length pause, not the browser\'s ~1 s endpointing', () => {
    // The whole complaint. Anything under ~2 s is the old behaviour wearing a new name.
    expect(TALK_SILENCE_MS).toBeGreaterThanOrEqual(2000);
    // And it must stay a pause, not a hang: an answer still has to start on its own.
    expect(TALK_SILENCE_MS).toBeLessThanOrEqual(10000);
  });

  it('Talk hands the decision to our timer and never back to the browser', () => {
    const talkLine = CLIENT.split('\n').find((l) => l.includes('useSpeechInput(onDictated, {') && l.includes('onAutoEnd'));
    expect(talkLine, 'the Talk-mode useSpeechInput call').toBeTruthy();
    expect(talkLine).toContain('silenceMs: TALK_SILENCE_MS');
    // `continuous: false` is exactly what made the browser end the turn after a breath.
    expect(talkLine).not.toContain('continuous: false');
  });

  it('the hook holds the mic open whenever a silence window is set', () => {
    // continuous:false would hand endpointing back to the browser and the timer would never matter.
    expect(SPEECH).toMatch(/rec\.continuous\s*=\s*silenceMs && silenceMs > 0 \? true :/);
  });

  it('any speech buys another full window, so only real silence ends the turn', () => {
    const onresult = SPEECH.slice(SPEECH.indexOf('rec.onresult'), SPEECH.indexOf('rec.onend'));
    expect(onresult).toContain('armSilence(silenceMs)');
  });

  it('the pause is a send, not a cancel — it must reach onAutoEnd', () => {
    // armSilence must NOT set manualStopRef: `onend` only calls onAutoEnd when the stop was not
    // manual, and onAutoEnd is what presses Send.
    const arm = SPEECH.slice(SPEECH.indexOf('const armSilence'), SPEECH.indexOf('useEffect(() => {\n    // Deferred detection'));
    expect(arm).toContain('recRef.current?.stop()');
    expect(arm).not.toContain('manualStopRef');
  });

  it('the timer is cleared on every exit, so it cannot fire into a dead session', () => {
    for (const handler of ['rec.onend', 'rec.onerror']) {
      const body = SPEECH.slice(SPEECH.indexOf(handler), SPEECH.indexOf(handler) + 400);
      expect(body, `${handler} must clear the silence timer`).toContain('clearSilence()');
    }
    expect(SPEECH.slice(SPEECH.indexOf('const stop = useCallback'), SPEECH.indexOf('const start = useCallback'))).toContain('clearSilence()');
  });
});

describe('2. the owner must be able to stop an answer', () => {
  it('a Stop control exists, and only while an answer is arriving', () => {
    expect(CLIENT).toContain("data-testid=\"stop-answer\"");
    const row = CLIENT.slice(CLIENT.indexOf('{streaming ? ('), CLIENT.indexOf("data-testid=\"stop-answer\"") + 600);
    expect(row).toContain('onClick={stopAnswer}');
  });

  it('stopping aborts the in-flight turn', () => {
    const fn = CLIENT.slice(CLIENT.indexOf('function stopAnswer()'), CLIENT.indexOf('function stopAnswer()') + 500);
    expect(fn).toContain('abortRef.current.abort()');
    // Hands-free would otherwise read the half-answer aloud and then listen again.
    expect(fn).toContain('stopHandsFree()');
  });

  it('a deliberate stop KEEPS what arrived and is not reported as a failure', () => {
    // Scoped to the stop branch ONLY: the generic error path right below it legitimately drops the
    // unsaved reply, and a slice that ran past the branch would read that as a failure here.
    const from = CLIENT.indexOf('stoppedByOwnerRef.current) {');
    const branch = CLIENT.slice(from, CLIENT.indexOf('\n        return;', from));
    // Dropping the text would throw away the very thing he stopped in order to read.
    expect(branch).not.toContain('dropUnsavedReply()');
    expect(branch).not.toContain('setError(');
    expect(branch).toContain('patchReply(');
    // And it must not overclaim: aborting the read does not cancel the server's turn.
    expect(branch).toMatch(/may still finish saving/);
  });
});

describe('3. reading back during an answer must be possible', () => {
  it('the transcript follows new text only while already at the bottom', () => {
    const effect = CLIENT.slice(CLIENT.indexOf('const initialScrollRef'), CLIENT.indexOf('}, [messages, streaming, toolActivity]);'));
    // The regression this replaces: an unconditional scroll on every streamed chunk.
    expect(effect).toContain('if (followRef.current) bottomRef.current?.scrollIntoView');
    expect(effect).not.toMatch(/\n    bottomRef\.current\?\.scrollIntoView/);
  });

  it('following is decided by measuring the scroller, not by guessing', () => {
    expect(CLIENT).toContain('ref={scrollerRef}');
    expect(CLIENT).toContain('onScroll={onTranscriptScroll}');
    const h = CLIENT.slice(CLIENT.indexOf('const onTranscriptScroll'), CLIENT.indexOf('const jumpToLatest'));
    expect(h).toContain('el.scrollHeight - el.scrollTop - el.clientHeight');
    expect(h).toContain('followRef.current = atBottom');
  });

  it('leaving the bottom is never a one-way trip', () => {
    expect(CLIENT).toContain("data-testid=\"jump-to-latest\"");
    const jump = CLIENT.slice(CLIENT.indexOf('const jumpToLatest'), CLIENT.indexOf('const jumpToLatest') + 400);
    expect(jump).toContain('followRef.current = true');
  });

  it('sending re-attaches to the bottom — only arriving text is stopped from stealing the view', () => {
    const turn = CLIENT.slice(CLIENT.indexOf('async function runTurn('), CLIENT.indexOf('async function runTurn(') + 700);
    expect(turn).toContain('followRef.current = true');
  });
});
