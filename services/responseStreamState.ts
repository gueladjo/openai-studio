import {
  AssistantOutputMessage,
  AssistantPhase,
  Message
} from '../types';
import { MAX_OUTPUT_MESSAGES_PER_MESSAGE } from './workspaceSchema';

export interface ResponseStreamSnapshot {
  content: string;
  outputMessages: AssistantOutputMessage[];
  outputMessagesOverflowed?: boolean;
  thinking: string;
}

export interface ResponseStreamCheckpoint {
  snapshot: ResponseStreamSnapshot;
  textChanged: boolean;
  thinkingChanged: boolean;
}

interface PendingOutputDelta {
  delta: string;
  outputIndex: number;
  phase?: AssistantPhase;
}

const appendOutputDelta = (
  outputs: Map<number, AssistantOutputMessage>,
  { delta, outputIndex, phase }: PendingOutputDelta
): void => {
  const current = outputs.get(outputIndex);
  outputs.set(outputIndex, {
    content: `${current?.content || ''}${delta}`,
    ...(phase || current?.phase ? { phase: phase || current?.phase } : {})
  });
};

const orderedOutputs = (
  outputs: ReadonlyMap<number, AssistantOutputMessage>
): AssistantOutputMessage[] => (
  [...outputs.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, output]) => ({ ...output }))
);

export class ResponseStreamState {
  private content = '';
  private readonly outputMessages = new Map<number, AssistantOutputMessage>();
  private outputMessagesOverflowed = false;
  private thinking = '';
  private pendingContent = '';
  private readonly pendingOutputDeltas: PendingOutputDelta[] = [];
  private pendingThinking = '';

  appendText(
    delta: string,
    outputIndex: number,
    phase?: AssistantPhase
  ): void {
    this.pendingContent += delta;
    this.pendingOutputDeltas.push({ delta, outputIndex, phase });
  }

  appendThinking(delta: string): void {
    this.pendingThinking += delta;
  }

  checkpoint(): ResponseStreamCheckpoint {
    const textChanged = this.pendingContent.length > 0 ||
      this.pendingOutputDeltas.length > 0;
    const thinkingChanged = this.pendingThinking.length > 0;

    this.content += this.pendingContent;
    if (!this.outputMessagesOverflowed) {
      for (const delta of this.pendingOutputDeltas) {
        if (
          !this.outputMessages.has(delta.outputIndex) &&
          this.outputMessages.size >= MAX_OUTPUT_MESSAGES_PER_MESSAGE
        ) {
          this.outputMessagesOverflowed = true;
          this.outputMessages.clear();
          break;
        }
        appendOutputDelta(this.outputMessages, delta);
      }
    }
    this.thinking += this.pendingThinking;
    this.clearPending();

    return {
      snapshot: {
        content: this.content,
        outputMessages: this.outputMessagesOverflowed
          ? []
          : orderedOutputs(this.outputMessages),
        ...(this.outputMessagesOverflowed ? { outputMessagesOverflowed: true } : {}),
        thinking: this.thinking
      },
      textChanged,
      thinkingChanged
    };
  }

  discardPending(): void {
    this.clearPending();
  }

  private clearPending(): void {
    this.pendingContent = '';
    this.pendingOutputDeltas.length = 0;
    this.pendingThinking = '';
  }
}

export const hasResponseStreamOutput = (
  snapshot: ResponseStreamSnapshot
): boolean => Boolean(
  snapshot.content || snapshot.thinking || snapshot.outputMessages.length
);

const outputMessagesEqual = (
  left?: AssistantOutputMessage[],
  right?: AssistantOutputMessage[]
): boolean => (
  left === right || (
    left?.length === right?.length &&
    Boolean(left?.every((output, index) => (
      output.content === right?.[index].content &&
      output.phase === right[index].phase
    )))
  )
);

export const applyResponseStreamSnapshot = (
  message: Message,
  snapshot: ResponseStreamSnapshot,
  status: 'streaming' | 'stopped',
  timestamp = message.timestamp
): Message => {
  const nextOutputMessages = (
    snapshot.outputMessagesOverflowed ||
    snapshot.outputMessages.length > MAX_OUTPUT_MESSAGES_PER_MESSAGE
  )
    ? undefined
    : snapshot.outputMessages.length
      ? snapshot.outputMessages
      : message.outputMessages;
  const nextMessage: Message = {
    ...message,
    content: snapshot.content || message.content || (status === 'stopped' ? 'Stopped.' : ''),
    thinking: snapshot.thinking || message.thinking,
    status,
    timestamp
  };
  if (nextOutputMessages) {
    nextMessage.outputMessages = nextOutputMessages;
  } else {
    delete nextMessage.outputMessages;
  }
  return nextMessage;
};

export const responseStreamSnapshotMatchesMessage = (
  message: Message,
  snapshot: ResponseStreamSnapshot
): boolean => {
  const applied = applyResponseStreamSnapshot(message, snapshot, 'streaming');
  return message.content === applied.content &&
    outputMessagesEqual(message.outputMessages, applied.outputMessages) &&
    (message.thinking || '') === (applied.thinking || '');
};
