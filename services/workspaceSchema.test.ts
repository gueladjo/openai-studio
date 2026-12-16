import { describe, expect, it } from 'vitest';
import { chatConfig, projectFixture } from '../test/fixtures';
import { FileAttachment, Project, Session } from '../types';
import {
  parseAppSettings,
  parseJsonText,
  parseProjectRemoteState,
  parseProjects,
  parseStoredSessions,
  parseSystemInstructions,
  validateWorkspaceReferences
} from './workspaceSchema';

const createSession = (): Session => ({
  id: 'session-1',
  title: 'Test',
  config: chatConfig(),
  lastModified: 1,
  messages: [
    {
      id: 'message-user',
      role: 'user' as const,
      content: 'Question',
      requestId: 'request-1',
      timestamp: 1
    },
    {
      id: 'message-assistant',
      role: 'assistant' as const,
      content: 'Answer',
      outputMessages: [{
        content: 'Checking the details.',
        phase: 'commentary' as const
      }, {
        content: 'Answer',
        phase: 'final_answer' as const
      }],
      requestId: 'request-1',
      status: 'complete' as const,
      timestamp: 2,
      modelName: 'GPT-5.6 Sol',
      sources: [{ kind: 'web', title: 'OpenAI', url: 'https://openai.com' }],
      usage: {
        input_tokens: 10,
        input_tokens_details: {
          cached_tokens: 2,
          cache_write_tokens: 1
        },
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 1 },
        total_tokens: 15
      },
      generatedFiles: [{
        filename: 'result.txt',
        fileId: 'file-1',
        containerId: 'container-1'
      }]
    }
  ]
});

const createBackup = () => ({
  sessions: [createSession()],
  settings: {
    theme: 'dark' as const,
    lastActiveSessionId: 'session-1'
  },
  instructions: []
});

const parseWorkspace = (workspace: ReturnType<typeof createBackup>) => {
  const sessions = parseStoredSessions(workspace.sessions);
  const settings = parseAppSettings(workspace.settings, { backup: true });
  const instructions = parseSystemInstructions(workspace.instructions);
  validateWorkspaceReferences({ sessions, settings, instructions });
  return { sessions, settings, instructions };
};

const createProject = (overrides: Partial<Project> = {}): Project => projectFixture({
  instructions: 'Use project sources.',
  sources: [{
    id: 'source-1',
    name: 'notes.txt',
    mimeType: 'text/plain',
    byteSize: 5,
    localBlob: {
      sha256: 'a'.repeat(64),
      byteSize: 5,
      mimeType: 'text/plain'
    },
    capability: 'file_search',
    addedAt: 1
  }],
  ...overrides
});

describe('workspace runtime schema', () => {
  it('accepts complete current workspace records', () => {
    const parsedWorkspace = parseWorkspace(createBackup());
    expect(parsedWorkspace.sessions[0].messages[1].usage?.input_tokens_details)
      .toEqual({ cached_tokens: 2, cache_write_tokens: 1 });
  });

  it('preserves the API cache-write lifetime breakdown, including zero counts', () => {
    const workspace = createBackup();
    Object.assign(workspace.sessions[0].messages[1].usage!.input_tokens_details, {
      cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 0 }
    });
    expect(parseWorkspace(workspace).sessions[0].messages[1].usage)
      .toEqual(workspace.sessions[0].messages[1].usage);
  });

  it.each([
    null,
    {},
    { ttl_30m_tokens: 1 },
    { ttl_30m_tokens: -1, ttl_12h_tokens: 0 },
    { ttl_30m_tokens: 1, ttl_12h_tokens: 0.5 },
    { ttl_30m_tokens: 1, ttl_12h_tokens: Infinity },
    { ttl_30m_tokens: 1, ttl_12h_tokens: 1_000_000_000_001 },
    { ttl_30m_tokens: 1, ttl_12h_tokens: 0, extra: 2 }
  ])('rejects malformed persisted cache-write details: %j', details => {
    const workspace = createBackup();
    Object.assign(workspace.sessions[0].messages[1].usage!.input_tokens_details, {
      cache_write_tokens_details: details
    });
    expect(() => parseWorkspace(workspace)).toThrow('cache_write_tokens_details');
  });

  it.each([
    { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 2000,
      comparison_reusable_tokens: 3000 },
    { type: 'cache_miss', reason: 'input_changed', cache_missed_tokens: 0 },
    { type: 'cache_hit' },
    { type: 'comparison_response_not_found' },
    { type: 'unavailable' },
    undefined
  ] as const)('round-trips optional diagnostics: %j', diagnostic => {
    const workspace = createBackup();
    workspace.sessions[0].messages[1].promptCacheDiagnostics = diagnostic;
    expect(parseWorkspace(workspace).sessions[0].messages[1].promptCacheDiagnostics)
      .toEqual(diagnostic);
  });

  it.each([
    null,
    { type: 'unknown' },
    { type: 'cache_hit', reason: 'tools_changed' },
    { type: 'cache_miss', reason: 'unknown', cache_missed_tokens: 0 },
    { type: 'cache_miss', reason: 'tools_changed' },
    { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: -1 },
    { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 1.5 },
    { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 0,
      comparison_reusable_tokens: Infinity },
    { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 0,
      comparison_reusable_tokens: -1 },
    { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 0,
      extra: 'unsupported' }
  ])('rejects malformed persisted diagnostics: %j', diagnostic => {
    const workspace = createBackup();
    workspace.sessions[0].messages[1].promptCacheDiagnostics = diagnostic as any;
    expect(() => parseWorkspace(workspace)).toThrow('promptCacheDiagnostics');
  });

  it('rejects diagnostics on user messages', () => {
    const workspace = createBackup();
    workspace.sessions[0].messages[0].promptCacheDiagnostics = { type: 'cache_hit' };
    expect(() => parseWorkspace(workspace)).toThrow('only supported for assistant messages');
  });

  it('rejects malformed nested sources, usage, generated files, and timestamps', () => {
    const invalidSource = createBackup();
    invalidSource.sessions[0].messages[1].sources = [{} as any];
    expect(() => parseWorkspace(invalidSource)).toThrow(
      'sources[0].title must be a string'
    );

    const invalidUsage = createBackup();
    invalidUsage.sessions[0].messages[1].usage!.total_tokens = Number.POSITIVE_INFINITY;
    expect(() => parseWorkspace(invalidUsage)).toThrow(
      'total_tokens must be a finite number'
    );

    const invalidFile = createBackup();
    invalidFile.sessions[0].messages[1].generatedFiles = [{
      filename: 'result.txt',
      fileId: '',
      containerId: 'container-1'
    }];
    expect(() => parseWorkspace(invalidFile)).toThrow(
      'fileId must not be empty'
    );

    const invalidTimestamp = createBackup();
    invalidTimestamp.sessions[0].lastModified = Number.NaN;
    expect(() => parseWorkspace(invalidTimestamp)).toThrow(
      'lastModified must be a finite number'
    );
  });

  it('rejects IDs that would resolve to inherited object members', () => {
    expect(() => parseProjects([projectFixture({ id: 'constructor' })]))
      .toThrow('uses a reserved name');
    const reservedSession = createBackup();
    reservedSession.sessions[0].id = 'toString';
    expect(() => parseWorkspace(reservedSession)).toThrow('uses a reserved name');
  });

  it('rejects duplicate IDs and invalid pending-request references', () => {
    const duplicateSessions = createBackup();
    duplicateSessions.sessions.push(createSession());
    expect(() => parseWorkspace(duplicateSessions)).toThrow(
      'duplicates the ID "session-1"'
    );

    const invalidPending = createBackup();
    invalidPending.sessions[0].pendingRequest = {
      id: 'request-2',
      userMessageId: 'message-user',
      assistantMessageId: 'message-assistant',
      createdAt: 2
    };
    expect(() => parseWorkspace(invalidPending)).toThrow(
      'must match the referenced user message requestId'
    );
  });

  it('restricts live response metadata to a valid pending turn and accepts deadline expiry', () => {
    const session = createSession();
    const assistant = session.messages[1];
    session.pendingRequest = {
      id: 'request-1', userMessageId: 'message-user', assistantMessageId: 'message-assistant',
      responseId: 'resp_abc', createdAt: 1, deadline: 86400001
    };
    expect(() => parseStoredSessions([session])).toThrow('responseId');
    assistant.status = 'streaming';
    expect(parseStoredSessions([session])).toEqual([session]);
    session.pendingRequest.responseId = '../bad';
    expect(() => parseStoredSessions([session])).toThrow('responseId');
    delete session.pendingRequest.responseId;
    expect(() => parseStoredSessions([session])).toThrow('deadline');
    delete session.pendingRequest;
    assistant.status = 'incomplete';
    assistant.incompleteReason = 'reasoning_deadline_exceeded';
    expect(parseStoredSessions([session])).toEqual([session]);
  });

  it('enforces bounded text values', () => {
    const oversizedTitle = createBackup();
    oversizedTitle.sessions[0].title = 'x'.repeat(4097);

    expect(() => parseWorkspace(oversizedTitle)).toThrow(
      'must contain at most 4096 characters'
    );
  });

  it('rejects dangling workspace references and transient persisted attachment fields', () => {
    const danglingSession = createBackup();
    danglingSession.settings!.lastActiveSessionId = 'missing-session';
    expect(() => parseWorkspace(danglingSession)).toThrow(
      'must reference a session in the same workspace'
    );

    const attachmentWithId = createBackup();
    attachmentWithId.sessions[0].messages[0].attachments = [{
      id: 'attachment-1',
      name: 'notes.txt',
      type: 'text/plain'
    } as FileAttachment];
    expect(() => parseWorkspace(attachmentWithId)).toThrow(
      'attachments[0].id is not supported'
    );

    const attachmentWithContent = createBackup();
    attachmentWithContent.sessions[0].messages[0].attachments = [{
      name: 'notes.txt',
      type: 'text/plain',
      content: 'data:text/plain;base64,eA=='
    }];
    expect(() => parseWorkspace(attachmentWithContent)).toThrow(
      'attachments[0].content is not supported'
    );
  });

  it('validates stored sessions with the same nested schema', () => {
    const sessions = [createSession()];
    expect(parseStoredSessions(sessions)).toBe(sessions);

    sessions[0].messages[1].sources = [{} as any];
    expect(() => parseStoredSessions(sessions)).toThrow(
      'sources[0].title must be a string'
    );
  });

  it.each([true, false, undefined])('accepts promptCaching=%s including older records', promptCaching => {
    const backup = createBackup();
    if (promptCaching === undefined) {
      delete (backup.sessions[0].config as Partial<typeof backup.sessions[0]['config']>).promptCaching;
    } else {
      backup.sessions[0].config.promptCaching = promptCaching;
    }
    expect(parseWorkspace(backup).sessions[0].config.promptCaching).toBe(promptCaching);
  });

  it.each([null, 'false', 0, {}])('rejects malformed promptCaching=%j', promptCaching => {
    const backup = createBackup();
    Object.assign(backup.sessions[0].config, { promptCaching });
    expect(() => parseWorkspace(backup)).toThrow('promptCaching must be a boolean');
  });

  it('accepts additive Web Search options and legacy configs without them', () => {
    const backup = createBackup();
    backup.sessions[0].config.tools.webSearchOptions = {
      searchContextSize: 'high',
      userLocation: null
    };
    expect(parseWorkspace(backup).sessions[0].config.tools.webSearchOptions)
      .toEqual({ searchContextSize: 'high', userLocation: null });

    const legacyBackup = createBackup();
    delete (legacyBackup.sessions[0].config.tools as Partial<
      typeof legacyBackup.sessions[0]['config']['tools']
    >).webSearchOptions;
    expect(() => parseWorkspace(legacyBackup)).not.toThrow();
  });

  it('rejects malformed Web Search options', () => {
    const invalidContext = createBackup();
    invalidContext.sessions[0].config.tools.webSearchOptions.searchContextSize =
      'extreme' as any;
    expect(() => parseWorkspace(invalidContext)).toThrow(
      'webSearchOptions.searchContextSize has an unsupported value'
    );

    const invalidLocationType = createBackup();
    invalidLocationType.sessions[0].config.tools.webSearchOptions.userLocation = {
      type: 'precise'
    } as any;
    expect(() => parseWorkspace(invalidLocationType)).toThrow(
      'webSearchOptions.userLocation.type must equal "approximate"'
    );

    const invalidCountry = createBackup();
    invalidCountry.sessions[0].config.tools.webSearchOptions.userLocation = {
      type: 'approximate',
      country: 'USA'
    };
    expect(() => parseWorkspace(invalidCountry)).toThrow(
      'webSearchOptions.userLocation.country must contain at most 2 characters'
    );
  });

  it('requires static model names only on assistant messages', () => {
    const missingName = createBackup();
    delete missingName.sessions[0].messages[1].modelName;
    expect(() => parseWorkspace(missingName)).toThrow(
      'messages[1].modelName must be a string'
    );

    const userName = createBackup();
    userName.sessions[0].messages[0].modelName = 'GPT-5.6 Sol';
    expect(() => parseWorkspace(userName)).toThrow(
      'messages[0].modelName is only supported for assistant messages'
    );
  });

  it('tolerates the retired refusal field and validates incomplete-response metadata', () => {
    const backup = createBackup();
    const assistantMessage = backup.sessions[0].messages[1];
    assistantMessage.status = 'incomplete';
    Object.assign(assistantMessage, { refusal: 'I cannot help with that request.' });
    assistantMessage.incompleteReason = 'content_filter';

    expect(parseWorkspace(backup).sessions[0].messages[1]).toMatchObject({
      status: 'incomplete',
      refusal: 'I cannot help with that request.',
      incompleteReason: 'content_filter'
    });

    assistantMessage.incompleteReason = 'unknown_reason' as any;
    expect(() => parseWorkspace(backup)).toThrow(
      'incompleteReason has an unsupported value'
    );

    assistantMessage.incompleteReason = 'max_output_tokens';
    assistantMessage.status = 'complete';
    expect(() => parseWorkspace(backup)).toThrow(
      'incompleteReason requires an incomplete message status'
    );
  });

  it('validates assistant output phases without requiring them on legacy messages', () => {
    const backup = createBackup();
    expect(parseWorkspace(backup).sessions[0].messages[1].outputMessages)
      .toEqual([{
        content: 'Checking the details.',
        phase: 'commentary'
      }, {
        content: 'Answer',
        phase: 'final_answer'
      }]);

    const codeRun = createBackup();
    codeRun.sessions[0].messages[1].outputMessages!.unshift({
      content: '```python\nprint(1)\n```',
      kind: 'code_interpreter'
    });
    expect(parseWorkspace(codeRun).sessions[0].messages[1].outputMessages?.[0]).toEqual({
      content: '```python\nprint(1)\n```',
      kind: 'code_interpreter'
    });

    const invalidKind = createBackup();
    invalidKind.sessions[0].messages[1].outputMessages![0].kind = 'web_search' as any;
    expect(() => parseWorkspace(invalidKind)).toThrow(
      'outputMessages[0].kind has an unsupported value'
    );

    const invalidPhase = createBackup();
    invalidPhase.sessions[0].messages[1].outputMessages![0].phase = 'analysis' as any;
    expect(() => parseWorkspace(invalidPhase)).toThrow(
      'outputMessages[0].phase has an unsupported value'
    );

    const userOutputs = createBackup();
    userOutputs.sessions[0].messages[0].outputMessages = [{
      content: 'Not allowed.'
    }];
    expect(() => parseWorkspace(userOutputs)).toThrow(
      'messages[0].outputMessages is only supported for assistant messages'
    );
  });

  it('validates system-instruction references after all sections are loaded', () => {
    const session = createSession();
    session.config = {
      ...session.config,
      systemInstructionId: 'missing-instruction'
    };

    expect(() => validateWorkspaceReferences({
      sessions: [session],
      settings: null,
      instructions: []
    })).toThrow('must reference a system instruction');
  });

  it('migrates historical web citation records to the discriminated shape', () => {
    const session = createSession();
    session.messages[1].sources = [{
      title: 'Legacy',
      url: 'https://example.com'
    } as any];

    expect(parseStoredSessions([session])[0].messages[1].sources).toEqual([{
      kind: 'web',
      title: 'Legacy',
      url: 'https://example.com'
    }]);
  });

  it('validates project bounds, global source IDs, capabilities, and defaults', () => {
    expect(parseProjects([createProject()])).toHaveLength(1);
    expect(parseProjects([{ ...createProject(), icon: 'health' }])).toHaveLength(1);
    expect(() => parseProjects([{
      ...createProject(),
      color: 'blue'
    } as any])).toThrow('projects[0].color is not supported');

    expect(() => parseProjects([
      createProject(),
      createProject({ id: 'project-2' })
    ])).toThrow('sources[0].id duplicates');

    expect(() => parseProjects([createProject({
      sources: Array.from({ length: 41 }, (_, index) => ({
        ...createProject().sources[0],
        id: `source-${index}`
      }))
    })])).toThrow('must contain at most 40 items');

    expect(() => parseProjects([createProject({
      sources: [{
        ...createProject().sources[0],
        capability: 'memory' as any
      }]
    })])).toThrow('capability has an unsupported value');

    expect(() => parseProjects([createProject({
      sources: [{
        ...createProject().sources[0],
        byteSize: 50 * 1024 * 1024,
        localBlob: {
          ...createProject().sources[0].localBlob,
          byteSize: 50 * 1024 * 1024
        }
      }]
    })])).toThrow('byteSize must be a finite number between 0 and 52428799');
  });

  it('ignores the legacy project defaultConfig field', () => {
    const legacyProject = {
      ...createProject(),
      defaultConfig: { model: 'retired-model', systemInstructionId: 'instruction-1' }
    };
    expect(parseProjects([legacyProject])).toEqual([createProject()]);
  });

  it('validates project membership and live remote-registry references', () => {
    const session = createSession();
    session.projectId = 'missing-project';
    expect(() => validateWorkspaceReferences({
      sessions: [session],
      projects: [createProject()]
    })).toThrow('must reference a project');

    expect(() => parseProjectRemoteState({
      indexes: {
        'project-1': {
          projectId: 'project-1',
          apiKeyFingerprint: 'b'.repeat(64),
          status: 'ready',
          usageBytes: 1,
          files: {
            'missing-source': {
              projectSourceId: 'missing-source',
              status: 'ready'
            }
          }
        }
      },
      cleanupTombstones: []
    }, [createProject()])).toThrow('must reference a source in the same project');
  });

  it('validates optional lastErrorKind on failed project remote files', () => {
    const project = createProject();
    const sourceId = project.sources[0].id;
    const valid = parseProjectRemoteState({
      indexes: {
        [project.id]: {
          projectId: project.id,
          apiKeyFingerprint: 'b'.repeat(64),
          status: 'ready',
          usageBytes: 0,
          files: {
            [sourceId]: {
              projectSourceId: sourceId,
              status: 'failed',
              lastError: 'Service unavailable.',
              lastErrorKind: 'retryable'
            }
          }
        }
      },
      cleanupTombstones: []
    }, [project]);
    expect(valid.indexes[project.id].files[sourceId].lastErrorKind).toBe('retryable');

    expect(() => parseProjectRemoteState({
      indexes: {
        [project.id]: {
          projectId: project.id,
          apiKeyFingerprint: 'b'.repeat(64),
          status: 'ready',
          usageBytes: 0,
          files: {
            [sourceId]: {
              projectSourceId: sourceId,
              status: 'ready',
              lastErrorKind: 'retryable'
            }
          }
        }
      },
      cleanupTombstones: []
    }, [project])).toThrow('lastErrorKind requires a failed file status');

    expect(() => parseProjectRemoteState({
      indexes: {
        [project.id]: {
          projectId: project.id,
          apiKeyFingerprint: 'b'.repeat(64),
          status: 'ready',
          usageBytes: 0,
          files: {
            [sourceId]: {
              projectSourceId: sourceId,
              status: 'failed',
              lastErrorKind: 'transient'
            }
          }
        }
      },
      cleanupTombstones: []
    }, [project])).toThrow('lastErrorKind has an unsupported value');
  });

  it('reports schema-invalid JSON distinctly from syntax-invalid JSON', () => {
    expect(() => parseJsonText(
      'sessions.json',
      '{}',
      parseStoredSessions
    )).toThrow('Stored file sessions.json: sessions must be an array');

    expect(() => parseJsonText(
      'sessions.json',
      '{',
      parseStoredSessions
    )).toThrow('Stored file sessions.json is not valid JSON');
  });

});
