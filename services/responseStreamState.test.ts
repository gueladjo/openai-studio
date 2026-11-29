import { describe, expect, it } from 'vitest';
import { Message } from '../types';
import { sessionFixture } from '../test/fixtures';
import { MAX_OUTPUT_MESSAGES_PER_MESSAGE, parseStoredSessions } from './workspaceSchema';
import {
  applyResponseStreamSnapshot,
  hasResponseStreamOutput,
  ResponseStreamState,
  responseStreamSnapshotMatchesMessage
} from './responseStreamState';

const placeholder = (): Message => ({
  id: 'assistant-1',
  role: 'assistant',
  content: '',
  status: 'streaming',
  timestamp: 1,
  modelName: 'GPT-5.6 Sol'
});

describe('ResponseStreamState', () => {
  it('checkpoints text, phase, and thinking atomically in output-index order', () => {
    const state = new ResponseStreamState();
    state.appendText('answer', 2, 'final_answer');
    state.appendText('Part ', 1, 'commentary');
    state.appendText('one.', 1);
    state.appendThinking('Thought.');

    expect(state.checkpoint()).toEqual({
      snapshot: {
        content: 'answerPart one.',
        outputMessages: [{
          content: 'Part one.',
          phase: 'commentary'
        }, {
          content: 'answer',
          phase: 'final_answer'
        }],
        thinking: 'Thought.'
      },
      textChanged: true,
      thinkingChanged: true
    });
    expect(state.checkpoint()).toMatchObject({
      textChanged: false,
      thinkingChanged: false
    });
  });

  it('discards an uncommitted terminal tail together', () => {
    const state = new ResponseStreamState();
    state.appendText('kept', 0, 'final_answer');
    state.checkpoint();
    state.appendText('dropped', 0);
    state.appendThinking('also dropped');

    state.discardPending();

    expect(state.checkpoint()).toEqual({
      snapshot: {
        content: 'kept',
        outputMessages: [{ content: 'kept', phase: 'final_answer' }],
        thinking: ''
      },
      textChanged: false,
      thinkingChanged: false
    });
  });

  it('applies useful partial state and supplies the stopped fallback', () => {
    const message = placeholder();
    const empty = new ResponseStreamState().checkpoint().snapshot;
    expect(hasResponseStreamOutput(empty)).toBe(false);
    expect(applyResponseStreamSnapshot(message, empty, 'stopped', 2))
      .toMatchObject({ content: 'Stopped.', status: 'stopped', timestamp: 2 });

    const state = new ResponseStreamState();
    state.appendText('Partial.', 0, 'final_answer');
    const snapshot = state.checkpoint().snapshot;
    expect(hasResponseStreamOutput(snapshot)).toBe(true);
    expect(responseStreamSnapshotMatchesMessage(message, snapshot)).toBe(false);
    const applied = applyResponseStreamSnapshot(message, snapshot, 'streaming');
    expect(responseStreamSnapshotMatchesMessage(applied, snapshot)).toBe(true);
  });

  it('drops detailed outputMessages while preserving accumulated text past the 1,000-item schema cap', () => {
    const state = new ResponseStreamState();
    for (let index = 0; index < MAX_OUTPUT_MESSAGES_PER_MESSAGE; index += 1) {
      state.appendText(`p${index};`, index, 'final_answer');
    }
    const atLimitSnapshot = state.checkpoint().snapshot;
    expect(atLimitSnapshot.outputMessages).toHaveLength(MAX_OUTPUT_MESSAGES_PER_MESSAGE);
    expect(atLimitSnapshot.outputMessagesOverflowed).toBeUndefined();

    const messageAtLimit = applyResponseStreamSnapshot(placeholder(), atLimitSnapshot, 'streaming');
    expect(messageAtLimit.outputMessages).toHaveLength(MAX_OUTPUT_MESSAGES_PER_MESSAGE);

    // Crossing the limit on a subsequent checkpoint clears the prior detailed
    // list so the message stays valid and falls back to full accumulated text.
    state.appendText(`p${MAX_OUTPUT_MESSAGES_PER_MESSAGE};`, MAX_OUTPUT_MESSAGES_PER_MESSAGE, 'final_answer');
    const overflowSnapshot = state.checkpoint().snapshot;
    expect(overflowSnapshot.outputMessages).toEqual([]);
    expect(overflowSnapshot.outputMessagesOverflowed).toBe(true);
    expect(responseStreamSnapshotMatchesMessage(messageAtLimit, overflowSnapshot)).toBe(false);

    const overflowMessage = applyResponseStreamSnapshot(messageAtLimit, overflowSnapshot, 'stopped', 2);
    expect(overflowMessage.outputMessages).toBeUndefined();
    expect(overflowMessage.content).toContain('p0;');
    expect(overflowMessage.content).toContain(`p${MAX_OUTPUT_MESSAGES_PER_MESSAGE};`);
    expect(() => parseStoredSessions([
      sessionFixture({
        id: 'session-stream-overflow',
        messages: [
          { id: 'u1', role: 'user', content: 'Stream many parts', timestamp: 1 },
          overflowMessage
        ]
      })
    ])).not.toThrow();
  });
});
