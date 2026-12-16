import OpenAI, { APIConnectionError, APIUserAbortError } from 'openai';
import type {
  Response as OpenAIResponse,
  ResponseCodeInterpreterToolCall,
  ResponseFunctionWebSearch,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseOutputText,
  ResponseReasoningItem
} from 'openai/resources/responses/responses';
import {
  getModelConfig,
  getModelInstructions,
  getNormalizedReasoningEffort,
  normalizeChatConfig
} from '../constants';
import {
  AssistantOutputMessage,
  AssistantPhase,
  ChatConfig,
  FileAttachment,
  GeneratedFile,
  Message,
  ModelId,
  OpenAIResponsesConfig,
  OpenAIResponsesContentPart,
  OpenAIResponsesInput,
  OpenAIResponsesStreamEvent,
  OpenAIResponsesStreamingConfig,
  OpenAIResponsesUsage,
  OpenAIPromptCacheDiagnostics,
  ResolvedProjectContext,
  ResponseIncompleteReason,
  RunStatus,
  Source,
  WebCitationSource
} from '../types';
import { createSourceRecord, parseSourceUrl } from '../utils/sourceUrls';
import { normalizePromptCacheDiagnostics } from '../utils/promptCacheDiagnostics';
import { normalizeResponseUsage } from '../utils/responseUsage';
import {
  inspectCitationMarkdown,
  transformOutsideMarkdownLiterals
} from '../utils/citationMarkdown';
import {
  getAttachmentFormat,
  getDataUrlByteLength,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  validateAttachments
} from '../utils/attachmentValidation';
import {
  isBackgroundResponseId,
  MAX_API_IDENTIFIER_LENGTH,
  MAX_DURATION_MS,
  MAX_GENERATED_FILES_PER_MESSAGE,
  MAX_OUTPUT_MESSAGES_PER_MESSAGE,
  MAX_SHORT_TEXT_LENGTH,
  MAX_SOURCES_PER_MESSAGE
} from './workspaceSchema';

const MAX_CHAT_TITLE_LENGTH = 60;
const TITLE_GENERATION_INSTRUCTIONS = (
  'Write a specific chat title for the following message. Use only as many words as needed, '
  + 'usually 2 to 8 words, and stay under 60 characters. Return only the title, without quotes or ending punctuation.'
);

const normalizeChatTitle = (value: string): string => {
  const title = value.trim()
    .replace(/^["“”'‘’]+|["“”'‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/g, '')
    .trim();
  if (title.length <= MAX_CHAT_TITLE_LENGTH) return title;

  const clipped = title.slice(0, MAX_CHAT_TITLE_LENGTH + 1);
  const lastSpace = clipped.lastIndexOf(' ');
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped.slice(0, MAX_CHAT_TITLE_LENGTH))
    .replace(/[,:;–-]+$/g, '')
    .trim();
};

type OpenAIResponseSource = ResponseFunctionWebSearch.Search.Source & {
  title?: string;
  uri?: string;
};

type OpenAIResponseUrlCitationAnnotation = Partial<ResponseOutputText.URLCitation> & {
  type: 'url_citation';
  url: string;
};
type OpenAIResponseContainerFileCitationAnnotation = ResponseOutputText.ContainerFileCitation;
type OpenAIResponseContainerFileCitationCandidate =
  Partial<OpenAIResponseContainerFileCitationAnnotation> & {
    type: 'container_file_citation';
  };

interface GenerateResponseResult {
  content: string;
  outputMessages?: AssistantOutputMessage[];
  thinking?: string;
  status: 'complete' | 'incomplete';
  incompleteReason?: ResponseIncompleteReason;
  sources?: Source[];
  generatedFiles?: GeneratedFile[];
  thinkingDuration: number;
  responseId?: string;
  usage?: OpenAIResponsesUsage;
  promptCacheDiagnostics?: OpenAIPromptCacheDiagnostics;
  fileSearchCallCount?: number;
}

export interface GenerateResponseOptions {
  onResponseId?: (id: string) => void;
  onDeadline?: (deadline: number) => void;
  onRunStatus?: (status: RunStatus) => void;
  onTerminalFailure?: () => void;
  cancelOnAbort?: () => boolean;
  signal?: AbortSignal;
  onReasoningSummaryDelta?: (delta: string) => void;
  onTextDelta?: (
    delta: string,
    outputIndex: number,
    phase?: AssistantPhase
  ) => void;
  resolveAttachmentContent?: (attachment: FileAttachment) => Promise<string | undefined>;
  projectContext?: ResolvedProjectContext;
}

export interface OpenAIErrorDetails {
  message: string;
  status?: number;
  code?: string;
  param?: string;
  type?: string;
  requestId?: string;
}

export class OpenAIServiceError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly param?: string;
  readonly type?: string;
  readonly requestId?: string;

  constructor(details: OpenAIErrorDetails) {
    super(details.message);
    this.name = 'OpenAIServiceError';
    this.status = details.status;
    this.code = details.code;
    this.param = details.param;
    this.type = details.type;
    this.requestId = details.requestId;
  }
}

const getMonotonicTime = (): number => (
  typeof performance !== 'undefined' ? performance.now() : Date.now()
);

const GENERATED_FILE_MIME_TYPES: Record<string, string> = {
  csv: 'text/csv',
  gif: 'image/gif',
  html: 'text/html',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  json: 'application/json',
  md: 'text/markdown',
  pdf: 'application/pdf',
  png: 'image/png',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip'
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null
);

const getStringProperty = (
  value: Record<string, unknown>,
  key: string
): string | undefined => {
  const property = value[key];

  if (typeof property !== 'string') return undefined;

  const trimmedProperty = property.trim();
  return trimmedProperty.length > 0 ? trimmedProperty : undefined;
};

const isWebSearchResponseItem = (
  item: ResponseOutputItem
): item is ResponseFunctionWebSearch => item.type === 'web_search_call';

const isCodeInterpreterResponseItem = (
  item: ResponseOutputItem
): item is ResponseCodeInterpreterToolCall => item.type === 'code_interpreter_call';

const isReasoningResponseItem = (
  item: ResponseOutputItem
): item is ResponseReasoningItem => item.type === 'reasoning';

const isUrlCitationAnnotation = (
  annotation: unknown
): annotation is OpenAIResponseUrlCitationAnnotation => {
  return (
    isRecord(annotation) &&
    annotation.type === 'url_citation' &&
    typeof annotation.url === 'string'
  );
};

const isContainerFileCitationAnnotation = (
  value: unknown
): value is OpenAIResponseContainerFileCitationCandidate => (
  isRecord(value) && value.type === 'container_file_citation'
);

type OpenAIResponseFileCitationCandidate = {
  type: 'file_citation';
  file_id: string;
  filename: string;
};

const isFileCitationAnnotation = (
  value: unknown
): value is OpenAIResponseFileCitationCandidate => (
  isRecord(value) &&
  value.type === 'file_citation' &&
  typeof value.file_id === 'string' &&
  typeof value.filename === 'string'
);

const isOpenAIResponseSource = (value: unknown): value is OpenAIResponseSource => (
  isRecord(value) && typeof value.url === 'string'
);

const getWebSearchActionSources = (
  action: ResponseFunctionWebSearch['action'] | undefined
): OpenAIResponseSource[] => {
  if (!isRecord(action) || !Array.isArray(action.sources)) return [];

  return action.sources.filter(isOpenAIResponseSource);
};

const getLegacyStringProperty = (
  value: unknown,
  key: string
): string | undefined => {
  if (!isRecord(value)) return undefined;

  return getStringProperty(value, key);
};

const getLegacyTopLevelWebSearchSources = (
  response: OpenAIResponse
): OpenAIResponseSource[] => {
  if (!isRecord(response)) return [];

  const webSearchCall = response.web_search_call;
  if (!isRecord(webSearchCall)) return [];

  const action = webSearchCall.action;
  if (!isRecord(action) || !Array.isArray(action.sources)) return [];

  return action.sources.filter(isOpenAIResponseSource);
};

const getGeneratedFileDisplayName = (filename: string): string => {
  const pathSegments = filename.split(/[\\/]/).filter(Boolean);
  const displayName = (pathSegments[pathSegments.length - 1] || filename).trim();

  return displayName || 'generated-file';
};

const getGeneratedFileMimeType = (filename: string): string | undefined => {
  const extension = filename.split(/[?#]/)[0]?.split('.').pop()?.toLowerCase();

  if (!extension || extension === filename.toLowerCase()) {
    return undefined;
  }

  return GENERATED_FILE_MIME_TYPES[extension];
};

const normalizeApiIdentifier = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_API_IDENTIFIER_LENGTH) return undefined;
  return trimmed;
};

const normalizeAssistantPhase = (value: unknown): AssistantPhase | undefined => (
  value === 'commentary' || value === 'final_answer' ? value : undefined
);

const normalizeIncompleteReason = (value: unknown): ResponseIncompleteReason | undefined => (
  value === 'max_output_tokens' || value === 'content_filter' || value === 'reasoning_deadline_exceeded'
    ? value : undefined
);

const normalizeThinkingDuration = (value: number): number => {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(value, MAX_DURATION_MS);
};

const mapContainerFileCitationToGeneratedFile = (
  annotation: OpenAIResponseContainerFileCitationCandidate
): GeneratedFile | null => {
  const fileId = normalizeApiIdentifier(getLegacyStringProperty(annotation, 'file_id'));
  const containerId = normalizeApiIdentifier(getLegacyStringProperty(annotation, 'container_id'));

  if (!fileId || !containerId) return null;

  const rawFilename = getLegacyStringProperty(annotation, 'filename') || fileId;
  const filename = rawFilename.slice(0, MAX_SHORT_TEXT_LENGTH);
  const displayName = getGeneratedFileDisplayName(rawFilename).slice(0, MAX_SHORT_TEXT_LENGTH);
  const mimeType = getGeneratedFileMimeType(rawFilename);

  return {
    filename,
    fileId,
    containerId,
    displayName,
    ...(mimeType ? { mimeType } : {})
  };
};

const addGeneratedFile = (
  generatedFiles: GeneratedFile[],
  seenGeneratedFileKeys: Set<string>,
  generatedFile: GeneratedFile
): void => {
  if (generatedFiles.length >= MAX_GENERATED_FILES_PER_MESSAGE) return;
  const generatedFileKey = `${generatedFile.containerId}\u0000${generatedFile.fileId}`;

  if (seenGeneratedFileKeys.has(generatedFileKey)) return;

  seenGeneratedFileKeys.add(generatedFileKey);
  generatedFiles.push(generatedFile);
};

// Container file citations only occur as output_text annotations.
const collectGeneratedFilesFromOutput = (
  output: ResponseOutputItem[] | undefined
): GeneratedFile[] => {
  const generatedFiles: GeneratedFile[] = [];
  const seenGeneratedFileKeys = new Set<string>();

  output?.forEach(item => {
    if (item.type !== 'message' || !Array.isArray(item.content)) return;
    item.content.forEach(part => {
      if (!isRecord(part) || !Array.isArray(part.annotations)) return;
      part.annotations.forEach(annotation => {
        if (!isContainerFileCitationAnnotation(annotation)) return;
        const generatedFile = mapContainerFileCitationToGeneratedFile(annotation);
        if (generatedFile) {
          addGeneratedFile(generatedFiles, seenGeneratedFileKeys, generatedFile);
        }
      });
    });
  });

  return generatedFiles;
};

const getSourceKey = (url: string): string => url.trim();

const formatCitationMarkdownLink = (citationNumber: number, url: string): string => {
  const escapedUrl = url.trim().replace(/>/g, '%3E');
  return `[[${citationNumber}]](<${escapedUrl}>)`;
};

export const isCitationMarkerSpan = (text: string): boolean => {
  const trimmedText = text.trim();

  if (!trimmedText) return false;

  const sourceLabel = trimmedText
    .replace(/^[([{]\s*/, '')
    .replace(/\s*[)\]}]$/, '');

  return (
    /^\u3010[^\u3011]+\u3011$/.test(trimmedText) ||
    /^\uE200cite\uE202[^\uE200\uE201\r\n]+\uE201$/.test(trimmedText) ||
    /^\[\d+(?:\s*[-,]\s*\d+)*\]$/.test(trimmedText) ||
    /^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(sourceLabel)
  );
};

const normalizeSourceLabel = (label: string): string => {
  return label
    .trim()
    .toLowerCase()
    .replace(/^[([{]\s*/, '')
    .replace(/\s*[)\]}]$/, '')
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '');
};

const isDomainLikeSourceLabel = (label: string): boolean => (
  /^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(normalizeSourceLabel(label))
);

const stripCitationSourceLabels = (content: string): string => {
  const withoutAdjacentLabels = content
    .replace(
      /(^|[ \t])\(([^()\n]{3,160})\)([ \t]*(?:\[\[\d+\]\]\((?:<[^>\n]+>|https?:\/\/[^\s)\n]+)\)(?:[ \t]*)?)+)/g,
      (match, prefix, label, marker) => (
        isDomainLikeSourceLabel(label) ? `${prefix}${marker.trimStart()}` : match
      )
    )
    .replace(
      /((?:\[\[\d+\]\]\((?:<[^>\n]+>|https?:\/\/[^\s)\n]+)\)(?:[ \t]*)?)+)[ \t]*\(([^()\n]{3,160})\)/g,
      (match, marker, label) => (
        isDomainLikeSourceLabel(label) ? marker.trimEnd() : match
      )
    );

  return withoutAdjacentLabels.replace(
    /\(([^()\n]{0,300}?)((?:\[\[\d+\]\]\((?:<[^>\n]+>|https?:\/\/[^\s)\n]+)\)(?:[ \t]*)?)+)[\]\s]*\)/g,
    (match: string, labelPrefix: string, markers: string) => {
      const remainder = labelPrefix
        .replace(/\[([^\]\n]{3,160})\]/g, (labelMatch: string, label: string) => (
          isDomainLikeSourceLabel(label) ? '' : labelMatch
        ))
        .replace(
          /(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s,;\]]*)?/gi,
          (label: string) => (isDomainLikeSourceLabel(label) ? '' : label)
        )
        .replace(/[\s,;\[\]]+/g, '');

      return remainder.length === 0 ? markers.trim() : match;
    }
  );
};

export const stripAdjacentCitationSourceLabels = (content: string): string => (
  transformOutsideMarkdownLiterals(content, stripCitationSourceLabels)
);

const mapSources = (sources: OpenAIResponseSource[] = []): Source[] => {
  const seenUrls = new Set<string>();
  const mappedSources: Source[] = [];

  sources.forEach((source, index) => {
    if (mappedSources.length >= MAX_SOURCES_PER_MESSAGE) return;

    const sourceRecord = createSourceRecord(
      source.title,
      source.uri || source.url,
      `OpenAI response source #${index + 1}`
    );

    if (!sourceRecord) return;

    const sourceKey = getSourceKey(sourceRecord.url);
    if (seenUrls.has(sourceKey)) return;

    seenUrls.add(sourceKey);
    mappedSources.push(sourceRecord);
  });

  return mappedSources;
};

const extractMarkdownLinkCitations = (
  content: string,
  extractedSources: Source[] = [],
  sourceIndexByUrl: Map<string, number> = new Map<string, number>()
): {
  content: string;
  sources: Source[];
} => {
  const replacements: CitationReplacement[] = [];
  for (const link of inspectCitationMarkdown(content).links) {
    const extractedSource = createSourceRecord(
      link.title,
      link.url,
      `Assistant citation #${extractedSources.length + 1}`
    );

    if (!extractedSource) {
      continue;
    }

    const sourceKey = getSourceKey(extractedSource.url);
    let citationNumber = sourceIndexByUrl.get(sourceKey);

    if (!citationNumber) {
      if (extractedSources.length >= MAX_SOURCES_PER_MESSAGE) {
        continue;
      }
      extractedSources.push(extractedSource);
      citationNumber = extractedSources.length;
      sourceIndexByUrl.set(sourceKey, citationNumber);
    }

    replacements.push({
      ...link,
      citationNumbers: [citationNumber],
      urls: [extractedSource.url]
    });
  }

  return {
    content: applyCitationReplacements(content, replacements),
    sources: extractedSources
  };
};

export interface CitationRegistry {
  sources: Source[];
  sourceIndexByUrl: Map<string, number>;
  projectSourceIdByFileId?: Readonly<Record<string, string>>;
}

const addFileCitationSources = (
  annotations: unknown[] | undefined,
  registry: CitationRegistry
): void => {
  if (!annotations) return;
  const knownFileIds = new Set(
    registry.sources.flatMap(source => (
      source.kind === 'file' ? [source.fileId] : []
    ))
  );
  annotations.forEach(annotation => {
    if (!isFileCitationAnnotation(annotation)) return;
    const fileId = normalizeApiIdentifier(annotation.file_id);
    if (!fileId || knownFileIds.has(fileId) || registry.sources.length >= MAX_SOURCES_PER_MESSAGE) {
      return;
    }
    const filename = annotation.filename.trim().slice(0, MAX_SHORT_TEXT_LENGTH) || fileId;
    knownFileIds.add(fileId);
    registry.sources.push({
      kind: 'file',
      filename,
      fileId,
      ...(registry.projectSourceIdByFileId?.[fileId]
        ? {
            projectSourceId: registry.projectSourceIdByFileId[fileId]
          }
        : {})
    });
  });
};

interface CitationReplacement {
  startIndex: number;
  endIndex: number;
  citationNumbers: number[];
  urls: string[];
}

const getOrAddCitationSource = (
  registry: CitationRegistry,
  annotation: OpenAIResponseUrlCitationAnnotation
): {
  citationNumber: number;
  source: WebCitationSource;
} | null => {
  const source = createSourceRecord(
    annotation.title,
    annotation.url,
    `OpenAI url_citation`
  );

  if (!source) return null;

  const sourceKey = getSourceKey(source.url);
  const existingCitationNumber = registry.sourceIndexByUrl.get(sourceKey);

  if (existingCitationNumber) {
    return {
      citationNumber: existingCitationNumber,
      source
    };
  }

  if (registry.sources.length >= MAX_SOURCES_PER_MESSAGE) return null;

  registry.sources.push(source);
  const citationNumber = registry.sources.length;
  registry.sourceIndexByUrl.set(sourceKey, citationNumber);

  return {
    citationNumber,
    source
  };
};

const getAnnotationSpanKey = (
  annotation: OpenAIResponseUrlCitationAnnotation
): string | null => {
  if (
    !Number.isInteger(annotation.start_index) ||
    !Number.isInteger(annotation.end_index)
  ) {
    return null;
  }

  return `${annotation.start_index}:${annotation.end_index}`;
};

const buildCitationReplacements = (
  text: string,
  annotations: unknown[] | undefined,
  registry: CitationRegistry
): CitationReplacement[] => {
  const markdown = inspectCitationMarkdown(text);
  const replacementsBySpan = new Map<string, CitationReplacement>();
  const addReplacement = (
    startIndex: number,
    endIndex: number,
    citationNumber: number,
    url: string
  ) => {
    const spanKey = `${startIndex}:${endIndex}`;
    const existingReplacement = replacementsBySpan.get(spanKey);
    if (existingReplacement) {
      if (!existingReplacement.citationNumbers.includes(citationNumber)) {
        existingReplacement.citationNumbers.push(citationNumber);
        existingReplacement.urls.push(url);
      }
      return;
    }
    replacementsBySpan.set(spanKey, {
      startIndex,
      endIndex,
      citationNumbers: [citationNumber],
      urls: [url]
    });
  };

  // Register sources first, so a real source link takes precedence over a stale
  // annotation offset anywhere else in this content part.
  const validAnnotations = (annotations || []).flatMap(annotation => {
    if (!isUrlCitationAnnotation(annotation) || !getAnnotationSpanKey(annotation)) return [];
    const startIndex = annotation.start_index as number;
    const endIndex = annotation.end_index as number;
    if (startIndex < 0 || endIndex <= startIndex || endIndex > text.length) return [];
    const citation = getOrAddCitationSource(registry, annotation);
    return citation ? [{ startIndex, endIndex, ...citation }] : [];
  });
  const linkedSources = new Set<string>();
  for (const link of markdown.links) {
    const sourceKey = getSourceKey(link.url);
    const citationNumber = registry.sourceIndexByUrl.get(sourceKey);
    if (!citationNumber) continue;
    linkedSources.add(sourceKey);
    addReplacement(link.startIndex, link.endIndex, citationNumber, link.url);
  }

  validAnnotations.forEach(({ startIndex, endIndex, citationNumber, source }) => {
    const spanText = text.slice(startIndex, endIndex);
    if (isCitationMarkerSpan(spanText)) {
      const markerStart = startIndex + spanText.length - spanText.trimStart().length;
      const markerEnd = endIndex - (spanText.length - spanText.trimEnd().length);
      if (isDomainLikeSourceLabel(spanText)) {
        // A stale span may select a version number or only part of a domain.
        // Domain labels are replaceable only when they identify this source.
        const label = normalizeSourceLabel(spanText);
        const hostname = parseSourceUrl(source.url)?.hostname;
        if (
          (label !== normalizeSourceLabel(source.url) &&
            (!hostname || label !== normalizeSourceLabel(hostname))) ||
          /[\p{L}\p{N}]/u.test(text[markerStart - 1] || '') ||
          /[\p{L}\p{N}]/u.test(text[markerEnd] || '')
        ) return;
      }
      if (markdown.canReplaceMarker(markerStart, markerEnd)) {
        addReplacement(markerStart, markerEnd, citationNumber, source.url);
      }
    } else if (
      !linkedSources.has(getSourceKey(source.url)) &&
      !/[\uE200\uE201\u3010\u3011]/.test(spanText) &&
      markdown.canAppendCitation(endIndex)
    ) {
      // Prose is never replaced. Unverifiable offsets leave it untouched and
      // retain the source in the Sources section.
      addReplacement(endIndex, endIndex, citationNumber, source.url);
    }
  });

  return Array.from(replacementsBySpan.values()).sort((a, b) => (
    a.startIndex === b.startIndex
      ? a.endIndex - b.endIndex
      : a.startIndex - b.startIndex
  ));
};

const applyCitationReplacements = (
  text: string,
  replacements: CitationReplacement[]
): string => {
  let updatedText = '';
  let cursor = 0;

  replacements.forEach((replacement) => {
    if (replacement.startIndex < cursor) return;

    const markerText = replacement.citationNumbers
      .map((citationNumber, index) => (
        formatCitationMarkdownLink(citationNumber, replacement.urls[index])
      ))
      .join(' ');

    updatedText += text.slice(cursor, replacement.startIndex);
    updatedText += markerText;
    cursor = replacement.endIndex;
  });

  updatedText += text.slice(cursor);

  return updatedText;
};

export const applyCitationAnnotations = (
  text: string,
  annotations: unknown[] | undefined,
  registry: CitationRegistry
): string => {
  addFileCitationSources(annotations, registry);
  const replacements = buildCitationReplacements(text, annotations, registry);
  return stripAdjacentCitationSourceLabels(applyCitationReplacements(text, replacements));
};

// Refusal parts are rendered inline as ordinary content.
const getResponseOutputMessageContent = (
  message: ResponseOutputMessage,
  citationRegistry?: CitationRegistry
): string => {
  const messageContent: unknown = message.content;

  if (typeof messageContent === 'string') return messageContent;
  if (!Array.isArray(messageContent)) return '';

  return messageContent.map((part) => {
    if (!isRecord(part)) return '';

    if (part.type === 'refusal' && typeof part.refusal === 'string') {
      return part.refusal;
    }

    const text = typeof part.text === 'string' ? part.text : '';

    if (
      citationRegistry &&
      part.type === 'output_text' &&
      Array.isArray(part.annotations)
    ) {
      return applyCitationAnnotations(text, part.annotations, citationRegistry);
    }

    return text;
  }).join('');
};

const getLongestBacktickRun = (content: string): number => {
  const backtickRuns = content.match(/`+/g);

  if (!backtickRuns) return 0;

  return backtickRuns.reduce((longestRun, run) => (
    Math.max(longestRun, run.length)
  ), 0);
};

const formatMarkdownCodeBlock = (content: string, language: string): string => {
  if (!content.trim()) return '';

  const fence = '`'.repeat(Math.max(3, getLongestBacktickRun(content) + 1));
  const trimmedContent = content.replace(/\s+$/, '');

  return `${fence}${language}\n${trimmedContent}\n${fence}`;
};

const formatCodeInterpreterOutput = (
  output: ResponseCodeInterpreterToolCall.Logs | ResponseCodeInterpreterToolCall.Image,
  index: number
): string => {
  if (output.type === 'logs') {
    return formatMarkdownCodeBlock(output.logs, 'output');
  }

  if (output.type === 'image' && output.url.trim()) {
    return `![Code Interpreter output ${index + 1}](${output.url})`;
  }

  return '';
};

const formatCodeInterpreterCall = (
  item: ResponseCodeInterpreterToolCall
): string => {
  const sections: string[] = [];
  const code = item.code ? formatMarkdownCodeBlock(item.code, 'python') : '';

  if (code) {
    sections.push(code);
  }

  item.outputs?.forEach((output, index) => {
    const formattedOutput = formatCodeInterpreterOutput(output, index);

    if (formattedOutput) {
      sections.push(formattedOutput);
    }
  });

  return sections.join('\n\n');
};

const appendMarkdownSection = (content: string, section: string): string => {
  const trimmedSection = section.trim();

  if (!trimmedSection) return content;
  if (!content.trim()) return trimmedSection;

  return `${content.trimEnd()}\n\n${trimmedSection}`;
};

const mapMessageToResponseInput = (message: Message): OpenAIResponsesInput[] => {
  if (message.role === 'assistant' && message.outputMessages?.length) {
    return message.outputMessages.map(output => ({
      role: 'assistant',
      content: output.content,
      ...(output.phase ? { phase: output.phase } : {})
    }));
  }

  const images: FileAttachment[] = [];
  const fileAttachments: FileAttachment[] = [];
  const filenameFallbackAttachments: FileAttachment[] = [];

  for (const attachment of message.attachments || []) {
    if (!attachment.content) {
      filenameFallbackAttachments.push(attachment);
      continue;
    }

    if (getAttachmentFormat(attachment.name, attachment.type).kind === 'image') {
      images.push(attachment);
    } else {
      fileAttachments.push(attachment);
    }
  }

  if (images.length === 0 && fileAttachments.length === 0) {
    return [{
      role: message.role,
      content: message.content + (filenameFallbackAttachments.length > 0 ? `\n\n[Attached Files: ${filenameFallbackAttachments.map(a => a.name).join(', ')}]` : '')
    }];
  }

  const contentParts: OpenAIResponsesContentPart[] = [];

  if (message.content) {
    contentParts.push({ type: 'input_text', text: message.content });
  }

  images.forEach(img => {
    contentParts.push({
      type: 'input_image',
      image_url: img.content as string,
      detail: 'auto'
    });
  });

  fileAttachments.forEach(file => {
    contentParts.push({
      type: 'input_file',
      filename: file.name,
      file_data: file.content as string
    });
  });

  if (filenameFallbackAttachments.length > 0) {
    contentParts.push({
      type: 'input_text',
      text: `\n\n[Attached Files: ${filenameFallbackAttachments.map(a => a.name).join(', ')}]`
    });
  }

  return [{
    role: message.role,
    content: contentParts
  }];
};

const hasBinaryAttachmentPayload = (attachment: FileAttachment): boolean => (
  Boolean(attachment.content || attachment.localBlob)
);

const resolveMessageAttachmentContent = async (
  message: Message,
  resolver?: (attachment: FileAttachment) => Promise<string | undefined>
): Promise<Message> => {
  if (!resolver || !message.attachments?.length) return message;

  return {
    ...message,
    attachments: await Promise.all(message.attachments.map(async attachment => {
      if (attachment.content || !attachment.localBlob) return attachment;
      return {
        ...attachment,
        content: await resolver(attachment)
      };
    }))
  };
};

const getReplayableMessages = (messages: Message[]): Message[] => (
  messages.flatMap((message, index) => {
    if (message.status === 'error') return [];

    const nextMessage = messages[index + 1];
    if (
      message.role === 'user' &&
      message.attachments?.length &&
      nextMessage?.role === 'assistant' &&
      nextMessage.status === 'error'
    ) {
      // Preserve the user's text, but do not let attachments from a failed turn
      // poison later full-history requests. A direct retry still uses the
      // original user message and its editable attachments.
      return [{ ...message, attachments: undefined }];
    }

    return [message];
  })
);

const stripBinaryAttachmentPayload = (attachment: FileAttachment): FileAttachment => {
  if (!attachment.content && !attachment.localBlob) return attachment;
  const { content: _content, localBlob: _localBlob, ...metadataOnly } = attachment;
  return metadataOnly;
};

const prepareReplayableMessageAttachments = (messages: Message[]): Message[] => {
  if (messages.length === 0) return messages;

  const latestIndex = messages.length - 1;
  const latestMessage = messages[latestIndex];
  const latestAttachments = latestMessage.attachments || [];
  if (latestAttachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    validateAttachments(
      latestAttachments.map(attachment => ({
        name: attachment.name,
        type: attachment.type,
        size: attachment.size ?? attachment.localBlob?.byteSize ?? 0
      }))
    );
  }

  let usedBytes = 0;
  const latestBinaryAttachments = latestAttachments.flatMap(attachment => {
    if (!hasBinaryAttachmentPayload(attachment)) return [];

    const size = attachment.content
      ? getDataUrlByteLength(attachment.content)
      : (attachment.size ?? attachment.localBlob?.byteSize);

    if (size === undefined) {
      throw new Error(
        `Attachment "${attachment.name}" is missing size metadata. Remove or replace it before retrying.`
      );
    }

    usedBytes += size;
    return [{
      name: attachment.name,
      type: attachment.type,
      size
    }];
  });
  validateAttachments(latestBinaryAttachments);

  const prepared = messages.slice();
  let historicalBudgetExhausted = false;

  for (let index = latestIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const attachments = message.attachments;
    if (!attachments?.length) continue;

    if (historicalBudgetExhausted) {
      const degraded = attachments.map(stripBinaryAttachmentPayload);
      if (degraded.some((item, i) => item !== attachments[i])) {
        prepared[index] = { ...message, attachments: degraded };
      }
      continue;
    }

    let turnBinaryBytes = 0;
    let changedAttachment = false;
    const checkedAttachments = attachments.map(attachment => {
      if (!hasBinaryAttachmentPayload(attachment)) return attachment;

      try {
        const size = attachment.content
          ? getDataUrlByteLength(attachment.content)
          : (attachment.size ?? attachment.localBlob?.byteSize);
        if (size === undefined) {
          changedAttachment = true;
          return stripBinaryAttachmentPayload(attachment);
        }
        validateAttachments([{
          name: attachment.name,
          type: attachment.type,
          size
        }]);
        turnBinaryBytes += size;
        return attachment;
      } catch {
        changedAttachment = true;
        return stripBinaryAttachmentPayload(attachment);
      }
    });

    if (turnBinaryBytes > 0 && usedBytes + turnBinaryBytes >= MAX_ATTACHMENT_BYTES) {
      historicalBudgetExhausted = true;
      const degraded = checkedAttachments.map(stripBinaryAttachmentPayload);
      if (degraded.some((item, i) => item !== attachments[i])) {
        prepared[index] = { ...message, attachments: degraded };
      }
      continue;
    }

    usedBytes += turnBinaryBytes;
    if (changedAttachment) {
      prepared[index] = { ...message, attachments: checkedAttachments };
    }
  }

  return prepared;
};

const getPreviousResponseId = (messages: Message[]): string | undefined => {
  const previousMessage = messages[messages.length - 2];

  // Only thread when the stored server state exactly matches the local transcript
  // immediately before the newest user turn. This also keeps any active auto
  // Code Interpreter container in the previous response context available.
  if (previousMessage?.role === 'assistant' && previousMessage.openaiResponseId) {
    return previousMessage.openaiResponseId;
  }

  return undefined;
};

const getReasoningSummaryText = (item: ResponseReasoningItem): string => (
  item.summary
    .map(summary => summary.text)
    .filter(summary => summary.trim().length > 0)
    .join('\n\n')
);

interface GenerateResponseStreamState {
  thinking: string;
  content: string;
  terminalStatus: 'complete' | 'incomplete';
}

const parseGenerateResponse = (
  response: OpenAIResponse,
  thinkingDuration: number,
  normalizedConfig: ChatConfig,
  streamState: GenerateResponseStreamState,
  projectContext?: ResolvedProjectContext
): GenerateResponseResult => {
  let thinking = '';
  let content = '';
  const outputMessages: AssistantOutputMessage[] = [];
  const rawSources: OpenAIResponseSource[] = [];
  const citationRegistry: CitationRegistry = {
    sources: [],
    sourceIndexByUrl: new Map<string, number>(),
    projectSourceIdByFileId: projectContext?.sourceIdByFileId
  };
  const responseOutput = Array.isArray(response.output) ? response.output : undefined;
  const generatedFiles = collectGeneratedFilesFromOutput(responseOutput);
  const fileSearchCallCount = responseOutput?.filter(item => (
    item.type === 'file_search_call'
  )).length || 0;

  if (responseOutput) {
    for (const item of responseOutput) {
      if (item.type === 'message') {
        const messageContent = getResponseOutputMessageContent(item, citationRegistry);
        const phase = normalizeAssistantPhase(item.phase);
        content = appendMarkdownSection(content, messageContent);
        outputMessages.push({
          content: messageContent,
          ...(phase ? { phase } : {})
        });
      } else if (isReasoningResponseItem(item)) {
        thinking = appendMarkdownSection(thinking, getReasoningSummaryText(item));
      } else if (isCodeInterpreterResponseItem(item)) {
        const codeInterpreterContent = formatCodeInterpreterCall(item);
        content = appendMarkdownSection(content, codeInterpreterContent);
        if (codeInterpreterContent) {
          outputMessages.push({ content: codeInterpreterContent, kind: 'code_interpreter' });
        }
      } else if (isWebSearchResponseItem(item)) {
        rawSources.push(...getWebSearchActionSources(item.action));
      }
    }
  } else {
    if (response.output_text) content = response.output_text;
    else content = getLegacyStringProperty(response, 'content') || '';
  }

  if (!content && streamState.content) {
    content = streamState.content;
  }

  if (rawSources.length === 0) {
    rawSources.push(...getLegacyTopLevelWebSearchSources(response));
  }

  if (citationRegistry.sources.length > 0) {
    content = stripAdjacentCitationSourceLabels(content);
  }

  let sources = citationRegistry.sources;

  if (sources.length === 0) {
    sources = mapSources(rawSources);
  }

  const retainedOutputMessages = (
    outputMessages.length > 0 && outputMessages.length <= MAX_OUTPUT_MESSAGES_PER_MESSAGE
      ? outputMessages
      : undefined
  );

  if (sources.length === 0 && !normalizedConfig.tools.webSearch) {
    if (retainedOutputMessages) {
      const extractedSources: Source[] = [];
      const sourceIndexByUrl = new Map<string, number>();
      retainedOutputMessages.forEach(output => {
        output.content = extractMarkdownLinkCitations(
          output.content,
          extractedSources,
          sourceIndexByUrl
        ).content;
      });
      content = retainedOutputMessages.reduce(
        (combined, output) => appendMarkdownSection(combined, output.content),
        ''
      );
      sources = extractedSources;
    } else {
      const markdownCitations = extractMarkdownLinkCitations(content);
      content = markdownCitations.content;
      sources = markdownCitations.sources;
    }
  }

  const boundedSources = sources.slice(0, MAX_SOURCES_PER_MESSAGE);
  const boundedFileSearchCallCount = Math.min(
    fileSearchCallCount,
    MAX_SOURCES_PER_MESSAGE
  );

  return {
    content,
    outputMessages: retainedOutputMessages,
    thinking: thinking || streamState.thinking,
    status: streamState.terminalStatus,
    incompleteReason: streamState.terminalStatus === 'incomplete'
      ? normalizeIncompleteReason(response.incomplete_details?.reason)
      : undefined,
    sources: boundedSources,
    generatedFiles: generatedFiles.length > 0 ? generatedFiles : undefined,
    thinkingDuration: normalizeThinkingDuration(thinkingDuration),
    responseId: normalizeApiIdentifier(response.id),
    usage: normalizeResponseUsage(response.usage),
    promptCacheDiagnostics: normalizePromptCacheDiagnostics(response.prompt_cache_diagnostics),
    ...(boundedFileSearchCallCount > 0 ? { fileSearchCallCount: boundedFileSearchCallCount } : {})
  };
};

const createAbortError = (): Error => {
  const error = new Error('Request aborted.');
  error.name = 'AbortError';
  return error;
};

/**
 * Consecutive reconnects without any received event once the response ID is
 * known. Received events reset the count.
 */
const MAX_STREAM_RECONNECTS = 5;
const STREAM_RECONNECT_BASE_DELAY_MS = 1000;
/**
 * A page returning to the foreground whose stream has been silent this long
 * most likely lost its connection without the browser raising an error.
 */
const STREAM_STALL_THRESHOLD_MS = 5000;
// A connection can also die without any error or page event (a NAT or proxy
// timeout on a desktop). After this long without an event it is dropped
// deliberately so the resume loop reconnects.
const STREAM_IDLE_TIMEOUT_MS = 120_000;

/**
 * A dropped or refused connection rather than an API decision. Browsers surface
 * fetch and body-read failures as `TypeError`; the SDK wraps request failures
 * in `APIConnectionError`.
 */
const isConnectionFailure = (error: unknown): error is Error => (
  error instanceof TypeError || error instanceof APIConnectionError
);

/**
 * The SDK rejects with `APIUserAbortError` (not a DOM `AbortError`) when a
 * request's signal aborts before response headers arrive.
 */
const isAbortRejection = (error: unknown): boolean => (
  (error instanceof Error && error.name === 'AbortError') ||
  error instanceof APIUserAbortError
);

const delay = (ms: number, signal?: AbortSignal): Promise<void> => (
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const onAbort = () => {
      clearTimeout(handle);
      reject(createAbortError());
    };
    const handle = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  })
);

/** Hidden mobile pages and offline browsers cannot hold a network connection. */
const isPageSuspended = (): boolean => (
  (typeof document !== 'undefined' && document.visibilityState === 'hidden') ||
  (typeof navigator !== 'undefined' && navigator.onLine === false)
);

/** Runs the handler when page visibility changes or the browser comes online. */
const subscribeToPageReturn = (handler: () => void): (() => void) => {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handler);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', handler);
  }

  return () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handler);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handler);
    }
  };
};

const waitUntilPageActive = (signal?: AbortSignal): Promise<void> => (
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    if (!isPageSuspended()) {
      resolve();
      return;
    }

    const cleanup = () => {
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
    };
    const check = () => {
      if (isPageSuspended()) return;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    const unsubscribe = subscribeToPageReturn(check);
    signal?.addEventListener('abort', onAbort, { once: true });
  })
);

/**
 * A controller for one network connection that also follows the request
 * signal, so a single connection can be dropped without stopping the request.
 */
const linkConnection = (
  requestSignal?: AbortSignal
): { controller: AbortController; unlink: () => void } => {
  const controller = new AbortController();
  const follow = () => controller.abort();

  if (requestSignal?.aborted) controller.abort();
  else requestSignal?.addEventListener('abort', follow, { once: true });

  return {
    controller,
    unlink: () => requestSignal?.removeEventListener('abort', follow)
  };
};

const getEventResponseId = (
  event: OpenAIResponsesStreamEvent
): string | undefined => (
  'response' in event && typeof event.response?.id === 'string'
    ? event.response.id
    : undefined
);

const getEventSequenceNumber = (
  event: OpenAIResponsesStreamEvent
): number | undefined => (
  'sequence_number' in event && typeof event.sequence_number === 'number'
    ? event.sequence_number
    : undefined
);

export const getOpenAIErrorDetails = (error: unknown): OpenAIErrorDetails => {
  const root = isRecord(error) ? error : undefined;
  const nestedError = root && isRecord(root.error) ? root.error : undefined;
  const status = root && typeof root.status === 'number' && Number.isFinite(root.status)
    ? root.status
    : undefined;

  return {
    message: (
      error instanceof Error
        ? error.message
        : undefined
    ) ||
      (nestedError && getStringProperty(nestedError, 'message')) ||
      (root && getStringProperty(root, 'message')) ||
      'OpenAI request failed.',
    status,
    code: (
      root && getStringProperty(root, 'code')
    ) || (
      nestedError && getStringProperty(nestedError, 'code')
    ),
    param: (
      root && getStringProperty(root, 'param')
    ) || (
      nestedError && getStringProperty(nestedError, 'param')
    ),
    type: (
      nestedError && getStringProperty(nestedError, 'type')
    ) || (
      root && getStringProperty(root, 'type')
    ),
    requestId: root && (
      getStringProperty(root, 'requestID') ||
      getStringProperty(root, 'request_id')
    )
  };
};

const getStreamEventError = (
  event: OpenAIResponsesStreamEvent
): OpenAIServiceError => {
  if (!isRecord(event)) {
    return new OpenAIServiceError({ message: 'OpenAI response failed.' });
  }

  const eventError = isRecord(event.error) ? event.error : undefined;
  const responseError = isRecord(event.response) && isRecord(event.response.error)
    ? event.response.error
    : undefined;
  const errorValue = eventError || responseError || event;
  const details = getOpenAIErrorDetails(errorValue);

  if (errorValue === event && details.type === event.type) {
    details.type = undefined;
  }

  return new OpenAIServiceError(details);
};

const PREVIOUS_RESPONSE_NOT_FOUND_CODES = new Set([
  'previous_response_not_found',
  'response_not_found',
  'not_found'
]);

const isUnresolvablePreviousResponseError = (error: unknown): boolean => {
  const details = getOpenAIErrorDetails(error);
  const code = details.code?.toLowerCase();
  const param = details.param?.toLowerCase();

  if (code === 'previous_response_not_found') return true;
  if (
    param === 'previous_response_id' &&
    code &&
    PREVIOUS_RESPONSE_NOT_FOUND_CODES.has(code)
  ) {
    return true;
  }
  if (
    details.status !== 400 &&
    details.status !== 403 &&
    details.status !== 404 &&
    details.status !== 422
  ) {
    return false;
  }

  const normalizedMessage = details.message.toLowerCase();
  const identifiesPreviousResponse = (
    param === 'previous_response_id' ||
    normalizedMessage.includes('previous_response_id') ||
    normalizedMessage.includes('previous response')
  );
  const cannotResolveResponse = (
    normalizedMessage.includes('not found') ||
    normalizedMessage.includes('cannot be resolved') ||
    normalizedMessage.includes('could not be resolved') ||
    normalizedMessage.includes('does not exist') ||
    normalizedMessage.includes('no longer exists') ||
    normalizedMessage.includes('expired') ||
    normalizedMessage.includes('not accessible') ||
    normalizedMessage.includes('different project') ||
    normalizedMessage.includes('another project')
  );

  return identifiesPreviousResponse && cannotResolveResponse;
};

const isReasoningSummaryUnavailableError = (error: unknown): boolean => {
  if (!isRecord(error)) return false;

  const status = error.status;
  if (status !== 400 && status !== 403 && status !== 422) return false;

  const nestedError = isRecord(error.error) ? error.error : undefined;
  const details = [
    getStringProperty(error, 'message'),
    getStringProperty(error, 'code'),
    getStringProperty(error, 'param'),
    getStringProperty(error, 'type'),
    nestedError && getStringProperty(nestedError, 'message'),
    nestedError && getStringProperty(nestedError, 'code'),
    nestedError && getStringProperty(nestedError, 'param'),
    nestedError && getStringProperty(nestedError, 'type')
  ].filter((detail): detail is string => Boolean(detail));
  const normalizedDetails = details.join(' ').toLowerCase();

  return normalizedDetails.includes('reasoning.summary') ||
    normalizedDetails.includes('reasoning summary') ||
    normalizedDetails.includes('reasoning summaries') ||
    (normalizedDetails.includes('organization') && normalizedDetails.includes('verif'));
};

const withoutReasoningSummary = (
  payload: OpenAIResponsesStreamingConfig
): OpenAIResponsesStreamingConfig => {
  if (!payload.reasoning) return payload;

  const reasoning = { ...payload.reasoning };
  delete reasoning.summary;

  return {
    ...payload,
    reasoning
  };
};

export const resolveOpenAIApiKey = (providedApiKey?: string): string => (
  providedApiKey || process.env.OPENAI_API_KEY || ''
);

const cancelAbandonedResponse = (client: OpenAI, responseId: string) => {
  void client.responses.cancel(responseId).catch(error => {
    console.warn('Failed to cancel the stopped OpenAI response.', error);
  });
};

const reportDeadline = (item: ResponseOutputItem, options: GenerateResponseOptions) => {
  if (item.type !== 'reasoning_deadline' || typeof item.deadline !== 'string') return;
  const deadline = Date.parse(item.deadline);
  if (Number.isFinite(deadline) && deadline > 0) options.onDeadline?.(deadline);
};

// On restart there is no reliable event cursor. Poll the stored response and
// replace the checkpoint once, so replay can never duplicate partial deltas.
export const recoverBackgroundResponse = async (
  responseId: string,
  config: ChatConfig,
  providedApiKey: string,
  checkpoint: Message,
  options: GenerateResponseOptions,
  cancel = false
): Promise<GenerateResponseResult | { status: 'stopped' }> => {
  const apiKey = resolveOpenAIApiKey(providedApiKey);
  if (!apiKey) throw new Error('Enter your OpenAI API key to reconnect.');
  const client = new OpenAI({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 0, timeout: 30000 });
  const { signal } = options;
  const cancelOnInvalidation = () => {
    if (!cancel && options.cancelOnAbort?.() !== false) cancelAbandonedResponse(client, responseId);
  };
  signal?.addEventListener('abort', cancelOnInvalidation, { once: true });
  try {
    let pollDelay = 2000;
    while (true) {
      if (!cancel) await waitUntilPageActive(signal);
      const response = cancel
        ? await client.responses.cancel(responseId, { signal })
        : await client.responses.retrieve(responseId, {}, { signal });
      if (signal?.aborted) throw createAbortError();
      const deadline = Array.isArray(response.output)
        ? response.output.findLast(item => item.type === 'reasoning_deadline')
        : undefined;
      if (deadline) reportDeadline(deadline, options);
      if (response.status === 'cancelled') return { status: 'stopped' };
      if (response.status === 'failed') {
        options.onTerminalFailure?.();
        throw new Error(response.error?.message || 'The background response failed.');
      }
      if (response.status === 'completed' || response.status === 'incomplete') {
        return parseGenerateResponse(response, 0, config, {
          content: checkpoint.content,
          thinking: checkpoint.thinking || '',
          terminalStatus: response.status === 'completed' ? 'complete' : 'incomplete'
        }, options.projectContext);
      }
      if (cancel || (response.status !== 'queued' && response.status !== 'in_progress')) {
        throw new Error('Could not confirm the background response status.');
      }
      options.onRunStatus?.(response.status === 'queued' ? 'queued' : 'running');
      await delay(pollDelay, signal);
      pollDelay = Math.min(30000, pollDelay * 2);
    }
  } finally {
    signal?.removeEventListener('abort', cancelOnInvalidation);
  }
};

export const generateResponse = async (
  messages: Message[],
  config: ChatConfig,
  providedApiKey?: string,
  systemInstruction?: string,
  options: GenerateResponseOptions = {}
): Promise<GenerateResponseResult> => {
  const apiKey = resolveOpenAIApiKey(providedApiKey);

  if (!apiKey) {
    throw new Error('OpenAI API Key is missing. Please set OPENAI_API_KEY in your environment or enter it in the settings.');
  }

  const latestMessage = messages[messages.length - 1];

  if (!latestMessage || latestMessage.role !== 'user') {
    throw new Error('A user message is required to generate a response.');
  }

  // Error rows are local UI state, not assistant output. Attachments on their
  // failed user turns are also omitted from later full-history requests.
  const replayableMessages = getReplayableMessages(messages);

  // Initialize OpenAI Client per request to support dynamic keys
  const openai = new OpenAI({
    apiKey: apiKey,
    dangerouslyAllowBrowser: true, // Required for client-side usage
    maxRetries: 0, // Disable auto-retries to prevent duplicate API calls
    timeout: 60 * 60 * 1000 // 1 hour timeout for long-running reasoning requests
  });
  const normalizedConfig = normalizeChatConfig(config);
  const modelConfig = getModelConfig(normalizedConfig.model);
  const previousResponseId = getPreviousResponseId(replayableMessages);
  const resolvedMessageCache = new Map<Message, Promise<Message>>();
  const getResolvedMessage = (message: Message): Promise<Message> => {
    let resolvedMessage = resolvedMessageCache.get(message);
    if (!resolvedMessage) {
      resolvedMessage = resolveMessageAttachmentContent(
        message,
        options.resolveAttachmentContent
      );
      resolvedMessageCache.set(message, resolvedMessage);
    }
    return resolvedMessage;
  };
  const buildApiInput = async (
    inputMessages: Message[]
  ): Promise<OpenAIResponsesInput[]> => {
    const budgetedMessages = prepareReplayableMessageAttachments(inputMessages);
    const resolvedMessages = await Promise.all(budgetedMessages.map(getResolvedMessage));
    return resolvedMessages.flatMap(mapMessageToResponseInput);
  };
  const apiInput = await buildApiInput(
    previousResponseId ? [latestMessage] : replayableMessages
  );

  const tools: NonNullable<OpenAIResponsesConfig['tools']> = [];

  if (normalizedConfig.tools.webSearch) {
    const { searchContextSize, userLocation } =
      normalizedConfig.tools.webSearchOptions;
    tools.push({
      type: 'web_search',
      ...(userLocation ? { user_location: userLocation } : {}),
      search_context_size: searchContextSize
    });
  }

  if (options.projectContext?.vectorStoreId) {
    if (!options.projectContext.searchSourceIds?.length) {
      throw new Error('Project File Search requires at least one retained source.');
    }
    tools.push({
      type: 'file_search',
      vector_store_ids: [options.projectContext.vectorStoreId],
      filters: {
        type: 'in',
        key: 'openai_studio_source_id',
        value: options.projectContext.searchSourceIds
      },
      max_num_results: 20
    });
  }

  if (normalizedConfig.tools.codeInterpreter) {
    tools.push({
      type: 'code_interpreter',
      container: {
        type: 'auto',
        ...(options.projectContext?.analysisFileIds.length
          ? { file_ids: options.projectContext.analysisFileIds }
          : {})
      }
    });
  }

  const persistent = config.model === modelConfig.id && modelConfig.supportsPersistentReasoning &&
    config.reasoningEffort === 'persistent';
  if (persistent) tools.push({ type: 'clock' });

  const textConfig: NonNullable<OpenAIResponsesConfig['text']> = {
    format: { type: 'text' }
  };

  if (modelConfig.supportsVerbosity) {
    textConfig.verbosity = normalizedConfig.textVerbosity;
  }

  const payload: OpenAIResponsesStreamingConfig = {
    model: normalizedConfig.model,
    input: apiInput,
    tools: tools,
    ...(tools.length > 0 ? { tool_choice: 'auto' } : {}),
    store: true,
    // A background response keeps running server-side when the client
    // disconnects, so a dropped stream can be resumed instead of failed.
    background: true,
    stream: true,
    include: [
      'code_interpreter_call.outputs',
      'web_search_call.action.sources'
    ],
    text: textConfig
  };

  payload.instructions = getModelInstructions(
    normalizedConfig.model,
    options.projectContext?.instructions ?? systemInstruction
  );

  if (modelConfig.supportsPromptCacheControl && !normalizedConfig.promptCaching) {
    // Explicit mode with no breakpoints disables both cache reads and writes.
    payload.prompt_cache_options = { mode: 'explicit' };
  }

  if (previousResponseId) {
    payload.previous_response_id = previousResponseId;
    const previousMessage = replayableMessages[replayableMessages.length - 2];
    if (
      normalizedConfig.promptCaching &&
      modelConfig.supportsPromptCacheDiagnostics &&
      (previousMessage.status === undefined || previousMessage.status === 'complete')
    ) {
      payload.prompt_cache_options = { comparison_response_id: previousResponseId };
    }
  }

  const reasoningEffort = getNormalizedReasoningEffort(
    normalizedConfig.model,
    normalizedConfig.reasoningEffort
  );

  if (persistent) {
    payload.reasoning = {
      experimental: { persistent: { deadline: '24h' } },
      summary: 'auto'
    };
  } else if (reasoningEffort !== 'none') {
    payload.reasoning = {
      effort: reasoningEffort,
      summary: 'auto'
    };
  } else if (modelConfig.reasoningOptions.includes('none')) {
    payload.reasoning = {
      effort: 'none'
    };
  }

  let responseId: string | undefined;
  let activeConnection: AbortController | undefined;
  let lastEventAt = 0;
  let droppedDeliberately = false;
  // A deliberate drop that lands before the resume request's headers arrive
  // rejects with the SDK's abort error rather than ending the stream quietly;
  // it must resume like any other connection loss. A user stop must not.
  const isRetryableConnectionLoss = (error: unknown): error is Error => (
    isConnectionFailure(error) ||
    (droppedDeliberately && !options.signal?.aborted && isAbortRejection(error))
  );

  // A page returning to the foreground with a silent stream has most likely
  // lost its connection without an error. Drop that connection so the loop
  // below resumes the response; the request itself keeps running.
  const dropStalledConnection = () => {
    if (
      isPageSuspended() ||
      !responseId ||
      !activeConnection ||
      Date.now() - lastEventAt < STREAM_STALL_THRESHOLD_MS
    ) {
      return;
    }

    droppedDeliberately = true;
    activeConnection.abort();
  };
  const unsubscribeFromPageReturn = subscribeToPageReturn(dropStalledConnection);
  // One timeout re-armed by every event; a suspended page is left to the
  // page-return handler above, and no timer is pending between connections.
  let idleWatchdog: ReturnType<typeof setTimeout> | undefined;
  const dropIdleConnection = () => {
    if (
      isPageSuspended() ||
      !responseId ||
      !activeConnection ||
      Date.now() - lastEventAt < STREAM_IDLE_TIMEOUT_MS
    ) {
      return;
    }

    droppedDeliberately = true;
    activeConnection.abort();
  };
  const armIdleWatchdog = () => {
    clearTimeout(idleWatchdog);
    idleWatchdog = setTimeout(dropIdleConnection, STREAM_IDLE_TIMEOUT_MS);
  };

  try {
    const startTime = getMonotonicTime();
    const initialConnection = linkConnection(options.signal);
    activeConnection = initialConnection.controller;
    const createStream = (streamPayload: OpenAIResponsesStreamingConfig) => (
      openai.responses.create(
        streamPayload,
        { signal: initialConnection.controller.signal }
      )
    );
    const createStreamWithCapabilityFallback = async (
      streamPayload: OpenAIResponsesStreamingConfig
    ): Promise<Awaited<ReturnType<typeof createStream>>> => {
      try {
        return await createStream(streamPayload);
      } catch (error) {
        if (
          !streamPayload.reasoning?.summary ||
          !isReasoningSummaryUnavailableError(error)
        ) {
          throw error;
        }

        // Some accounts or models cannot request summaries. The first request was
        // rejected before a stream existed, so retry once without that optional field.
        return createStream(withoutReasoningSummary(streamPayload));
      }
    };
    let stream: Awaited<ReturnType<typeof createStream>>;

    try {
      stream = await createStreamWithCapabilityFallback(payload);
    } catch (error) {
      if (
        !previousResponseId ||
        !isUnresolvablePreviousResponseError(error)
      ) {
        throw error;
      }

      if (options.signal?.aborted) throw createAbortError();

      const fallbackPayload: OpenAIResponsesStreamingConfig = {
        ...payload,
        input: await buildApiInput(replayableMessages)
      };
      delete fallbackPayload.previous_response_id;
      if (fallbackPayload.prompt_cache_options) {
        const { comparison_response_id: _comparisonId, ...cacheOptions } =
          fallbackPayload.prompt_cache_options;
        if (Object.keys(cacheOptions).length > 0) {
          fallbackPayload.prompt_cache_options = cacheOptions;
        } else {
          delete fallbackPayload.prompt_cache_options;
        }
      }
      stream = await createStreamWithCapabilityFallback(fallbackPayload);
    }

    let completedResponse: OpenAIResponse | undefined;
    let streamedThinking = '';
    let streamedContent = '';
    let terminalStatus: GenerateResponseStreamState['terminalStatus'] | undefined;
    let activeReasoningSummaryPart: string | undefined;
    let lastSequenceNumber: number | undefined;
    const outputPhases = new Map<number, AssistantPhase | undefined>();
    let timeToFirstPrimaryToken: number | undefined;

    const captureTimeToFirstPrimaryToken = (
      delta: string,
      outputIndex: number
    ) => {
      if (
        timeToFirstPrimaryToken === undefined &&
        delta.length > 0 &&
        outputPhases.get(outputIndex) !== 'commentary'
      ) {
        timeToFirstPrimaryToken = getMonotonicTime() - startTime;
      }
    };

    let reconnectAttempts = 0;
    let lastFailure: Error | undefined;

    const consumeStream = async (
      eventStream: AsyncIterable<OpenAIResponsesStreamEvent>
    ): Promise<void> => {
      armIdleWatchdog();
      for await (const event of eventStream) {
        if (options.signal?.aborted) {
          throw createAbortError();
        }

        if (!responseId) {
          responseId = getEventResponseId(event);
          if (isBackgroundResponseId(responseId)) options.onResponseId?.(responseId);
        }
        if (event.type === 'response.created' || event.type === 'response.queued') {
          options.onRunStatus?.(event.response.status === 'queued' ? 'queued' : 'running');
        } else if (event.type === 'response.in_progress') {
          options.onRunStatus?.('running');
        }
        if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
          reportDeadline(event.item, options);
        }
        // Keepalive counters are local to the connection, not replay cursors.
        if (String(event.type) !== 'keepalive') {
          lastSequenceNumber = getEventSequenceNumber(event) ?? lastSequenceNumber;
        }
        lastEventAt = Date.now();
        armIdleWatchdog();
        reconnectAttempts = 0;

        if (
          event.type === 'response.output_item.added' &&
          event.item.type === 'message'
        ) {
          outputPhases.set(event.output_index, normalizeAssistantPhase(event.item.phase));
        } else if (event.type === 'response.reasoning_summary_text.delta') {
          const summaryPart = `${event.output_index}:${event.summary_index}`;
          const separator = streamedThinking && activeReasoningSummaryPart !== summaryPart
            ? '\n\n'
            : '';
          const delta = separator + event.delta;

          activeReasoningSummaryPart = summaryPart;
          streamedThinking += delta;
          options.onReasoningSummaryDelta?.(delta);
        } else if (event.type === 'response.output_text.delta') {
          captureTimeToFirstPrimaryToken(event.delta, event.output_index);
          streamedContent += event.delta;
          options.onTextDelta?.(
            event.delta,
            event.output_index,
            outputPhases.get(event.output_index)
          );
        } else if (event.type === 'response.refusal.delta') {
          captureTimeToFirstPrimaryToken(event.delta, event.output_index);
          streamedContent += event.delta;
          options.onTextDelta?.(
            event.delta,
            event.output_index,
            outputPhases.get(event.output_index)
          );
        } else if (event.type === 'response.completed') {
          completedResponse = event.response;
          terminalStatus = 'complete';
        } else if (event.type === 'response.incomplete') {
          completedResponse = event.response;
          terminalStatus = 'incomplete';
        } else if (event.type === 'response.failed' || event.type === 'error') {
          options.onTerminalFailure?.();
          throw getStreamEventError(event);
        }
      }
    };

    try {
      await consumeStream(stream);
    } catch (error) {
      if (!isRetryableConnectionLoss(error)) throw error;
      lastFailure = error;
    } finally {
      clearTimeout(idleWatchdog);
      activeConnection = undefined;
      initialConnection.unlink();
    }

    // A suspended mobile page or a network change drops the connection while
    // the background response keeps running. Resume it after the last event
    // once the page can reach the network again. Deliberate drops reconnect
    // after the base delay without consuming the failure budget.
    while (!terminalStatus) {
      if (options.signal?.aborted) throw createAbortError();
      if (!responseId) {
        throw lastFailure ?? new Error('Response stream ended before completion.');
      }

      let reconnectDelay = STREAM_RECONNECT_BASE_DELAY_MS;
      if (droppedDeliberately) {
        droppedDeliberately = false;
      } else {
        if (reconnectAttempts >= MAX_STREAM_RECONNECTS) {
          throw lastFailure ?? new Error('Response stream ended before completion.');
        }
        reconnectAttempts += 1;
        reconnectDelay *= 2 ** (reconnectAttempts - 1);
      }
      lastFailure = undefined;

      options.onRunStatus?.('reconnecting');
      await delay(reconnectDelay, options.signal);
      await waitUntilPageActive(options.signal);

      const connection = linkConnection(options.signal);
      activeConnection = connection.controller;
      try {
        // Armed before the request: a resume whose headers never arrive is
        // dropped like a silent stream instead of waiting for the SDK timeout.
        armIdleWatchdog();
        // The API rejects `include` here for background responses and reuses
        // the value from the creating request.
        const resumed = await openai.responses.retrieve(
          responseId,
          { stream: true, starting_after: lastSequenceNumber },
          { signal: connection.controller.signal }
        );
        options.onRunStatus?.('running');
        await consumeStream(resumed);
      } catch (error) {
        if (!isRetryableConnectionLoss(error)) throw error;
        lastFailure = error;
      } finally {
        clearTimeout(idleWatchdog);
        activeConnection = undefined;
        connection.unlink();
      }
    }

    if (options.signal?.aborted) {
      throw createAbortError();
    }

    if (!completedResponse || !terminalStatus) {
      throw new Error('Response stream ended before completion.');
    }

    return parseGenerateResponse(
      completedResponse,
      timeToFirstPrimaryToken ?? 0,
      normalizedConfig,
      {
        thinking: streamedThinking,
        content: streamedContent,
        terminalStatus
      },
      options.projectContext
    );
  } catch (error: unknown) {
    if (isAbortRejection(error) || options.signal?.aborted) {
      // Closing a connection can hand the run to another writer or an
      // explicit cancellation request. Only abandoned runs need cancellation here.
      if (responseId && options.cancelOnAbort?.() !== false) {
        cancelAbandonedResponse(openai, responseId);
      }
      throw error instanceof Error && error.name === 'AbortError'
        ? error
        : createAbortError();
    }

    console.error('OpenAI API Error:', error);
    if (error instanceof Error) throw error;
    throw new OpenAIServiceError(getOpenAIErrorDetails(error));
  } finally {
    clearTimeout(idleWatchdog);
    unsubscribeFromPageReturn();
  }
};

export const fetchGeneratedFileContent = async (
  generatedFile: GeneratedFile,
  providedApiKey?: string,
  options: { signal?: AbortSignal } = {}
): Promise<Blob> => {
  const apiKey = resolveOpenAIApiKey(providedApiKey);

  if (!apiKey) {
    throw new Error('OpenAI API Key is missing. Please enter it in the settings before downloading generated files.');
  }

  if (!generatedFile.containerId || !generatedFile.fileId) {
    throw new Error('Generated file metadata is incomplete.');
  }

  const openai = new OpenAI({
    apiKey,
    dangerouslyAllowBrowser: true
  });

  const response = options.signal
    ? await openai.containers.files.content.retrieve(
        generatedFile.fileId,
        { container_id: generatedFile.containerId },
        { signal: options.signal }
      )
    : await openai.containers.files.content.retrieve(
        generatedFile.fileId,
        { container_id: generatedFile.containerId }
      );

  if (!response.ok) {
    throw new Error(`Failed to download generated file (${response.status}).`);
  }

  return response.blob();
};

export const generateChatTitle = async (
  content: string,
  providedApiKey?: string,
  options: { signal?: AbortSignal } = {}
): Promise<string> => {
  const apiKey = resolveOpenAIApiKey(providedApiKey);
  if (!apiKey) return 'New Chat';

  const openai = new OpenAI({
    apiKey: apiKey,
    dangerouslyAllowBrowser: true
  });

  try {
    const payload: OpenAIResponsesConfig = {
      model: ModelId.GPT_6_LUNA,
      instructions: TITLE_GENERATION_INSTRUCTIONS,
      input: [
        { role: 'user', content: content || 'Analysis request' }
      ],
      text: {
        format: { type: 'text' },
        verbosity: 'low'
      },
      reasoning: {
        effort: 'none'
      },
      store: true
    };

    const response = await openai.responses.create(
      payload,
      options.signal ? { signal: options.signal } : undefined
    );

    let title = '';
    const responseOutput = Array.isArray(response.output) ? response.output : undefined;

    if (responseOutput) {
      for (const item of responseOutput) {
        if (item.type === 'message') {
          title += getResponseOutputMessageContent(item);
        }
      }
    } else {
      if (response.output_text) title = response.output_text;
      else title = getLegacyStringProperty(response, 'content') || '';
    }

    return normalizeChatTitle(title) || 'New Chat';
  } catch (error) {
    if (isAbortRejection(error)) {
      throw error;
    }
    console.warn('Failed to generate title:', error);
    return content.slice(0, 30) + (content.length > 30 ? '...' : '');
  }
};
