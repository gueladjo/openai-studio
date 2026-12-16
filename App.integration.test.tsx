// @vitest-environment happy-dom

import React, { act } from 'react';
import { createElectronBridgeMock } from './test/electronBridge';
import { chatConfig, createDeferred, projectFixture, sessionFixture } from './test/fixtures';
import { useReactView } from './test/reactView';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';
import {
  DEFAULT_CONFIG,
  ModelId,
  type AssistantOutputMessage,
  type AssistantPhase,
  type GeneratedFile,
  type FileAttachment,
  type Message,
  type Project,
  type ProjectEdit,
  type ProjectRemoteState,
  type ProjectSource,
  type ResolvedProjectContext,
  type Session,
  type SystemInstruction
} from './types';

import {
  MAX_OUTPUT_MESSAGES_PER_MESSAGE,
  parseStoredSessions
} from './services/workspaceSchema';
import {
  ProjectSourceServiceError,
  fingerprintApiKey
} from './services/projectSourceService';

interface CapturedChatAreaProps {
  session: Session | null;
  apiKey: string;
  isLoading: boolean;
  onSendMessage: (
    sessionId: string,
    content: string,
    attachments: File[]
  ) => Promise<boolean>;
  onEditUserMessage: (sessionId: string, userMessageIndex: number, content: string) => Promise<boolean>;
  onRegenerateResponse: () => Promise<void>;
  onRetryFailedMessage: (assistantMessageId: string) => Promise<void>;
  onStopGenerating: () => void;
  onReconnect: () => void;
  runStatus?: string;
  onDownloadGeneratedFile: (file: GeneratedFile) => Promise<Blob>;
}

interface CapturedSidebarProps {
  sessions: Session[];
  projects: Project[];
  apiKey: string;
  isDarkMode: boolean;
  toggleTheme: () => void;
  currentSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onSelectProject: (projectId: string) => void;
  onNewProject: () => void;
  onNewSession: (projectId?: string) => void;
  onDeleteSession: (event: React.MouseEvent, sessionId: string) => void;
  onExportData: () => Promise<void>;
  onImportData: (file: File) => Promise<void>;
  onMergeData: (file: File) => Promise<void>;
  mergeDisabled: boolean;
  undoWorkspaceAction: 'merge' | 'restore' | null;
  onUndoWorkspaceMutation: () => Promise<void>;
}

interface CapturedProjectHomeProps {
  project: Project;
  sessions: Session[];
  busySourceIds: ReadonlySet<string>;
  sourceWorkBusy: boolean;
  error?: string | null;
  onUpdate: (projectId: string, changes: ProjectEdit) => void;
  onNewChat: () => void;
  onAddSources: (files: File[]) => void;
  onRetrySource: (source: Project['sources'][number]) => void;
  onDeleteProject: () => void;
}

interface CapturedConfigPanelProps {
  config: Session['config'];
  onChange: (config: Session['config']) => void;
  onDeleteSystemInstruction: (id: string) => void;
}

interface GenerateOptions {
  onResponseId?: (responseId: string) => void;
  cancelOnAbort?: () => boolean;
  resolveAttachmentContent?: (attachment: FileAttachment) => Promise<string>;
  signal?: AbortSignal;
  onTextDelta?: (
    delta: string,
    outputIndex?: number,
    phase?: AssistantPhase
  ) => void;
  onReasoningSummaryDelta?: (delta: string) => void;
  projectContext?: ResolvedProjectContext;
}

interface GenerateResult {
  content: string;
  outputMessages?: AssistantOutputMessage[];
  thinking: string;
  status: 'complete' | 'incomplete';
  sources: [];
  thinkingDuration: number;
  responseId: string;
  promptCacheDiagnostics?: Message['promptCacheDiagnostics'];
  generatedFiles?: GeneratedFile[];
}

const mocks = vi.hoisted(() => ({
  PartialWorkspacePublishError: class PartialWorkspacePublishError extends Error {
    readonly committedRevision: number;
    constructor(committedRevision: number, cause: unknown) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      super(
        `The workspace change committed at revision ${committedRevision}, but the second manifest publication failed: ${detail}`
      );
      this.name = 'PartialWorkspacePublishError';
      this.committedRevision = committedRevision;
    }
  },
  WorkspaceRevisionConflictError: class WorkspaceRevisionConflictError extends Error {},
  apiKey: 'workspace-key',
  bundledApiKey: '',
  theme: 'dark' as 'dark' | 'light',
  chatAreaProps: null as CapturedChatAreaProps | null,
  configPanelProps: null as CapturedConfigPanelProps | null,
  chatAreaMountCount: 0,
  chatAreaUnmountCount: 0,
  confirmChatDeletion: vi.fn(),
  coordinator: {
    canWrite: true,
    currentRole: 'writer' as 'writer' | 'reader',
    dispose: vi.fn(),
    publishUpdate: vi.fn(),
    relinquishWriter: vi.fn(),
    subscribeToRole: vi.fn(),
    subscribeToUpdates: vi.fn()
  },
  createWorkspaceArchive: vi.fn(),
  createCoordinator: vi.fn(),
  currentRevision: 0,
  generateChatTitle: vi.fn(),
  generateResponse: vi.fn(),
  recoverBackgroundResponse: vi.fn(),
  fetchGeneratedFileContent: vi.fn(),
  getAttachmentDataUrl: vi.fn(),
  getStorageHandle: vi.fn(),
  inspectWorkspaceArchive: vi.fn(),
  loadedInstructions: [] as SystemInstruction[],
  loadedProjects: [] as Project[],
  loadedProjectRemoteState: {
    indexes: {},
    cleanupTombstones: []
  } as ProjectRemoteState,
  loadedSessions: [] as Session[],
  mergeWorkspaceArchive: vi.fn(),
  projectSourceIngest: vi.fn(),
  projectSourceReconcile: vi.fn(),
  projectSourceRunCleanup: vi.fn(),
  projectSourceServiceKeys: [] as string[],
  readLocalBlob: vi.fn(),
  readWorkspaceState: vi.fn(),
  readWorkspaceSnapshot: vi.fn(),
  restoreWorkspaceArchive: vi.fn(),
  sidebarProps: null as CapturedSidebarProps | null,
  sidebarMountCount: 0,
  sidebarUnmountCount: 0,
  configPanelMountCount: 0,
  configPanelUnmountCount: 0,
  projectHomeProps: null as CapturedProjectHomeProps | null,
  storeAttachment: vi.fn(),
  storeLocalBlob: vi.fn(),
  synchronizeWorkspaceRevision: vi.fn(),
  undoLastWorkspaceMutation: vi.fn(),
  validateWorkspaceReferences: vi.fn(),
  writeWorkspaceState: vi.fn(),
  clearInternalRecoveryArchive: vi.fn()
}));

vi.mock('./components/ChatArea', () => ({
  ChatArea: (props: CapturedChatAreaProps) => {
    mocks.chatAreaProps = props;
    React.useEffect(() => {
      mocks.chatAreaMountCount += 1;
      return () => {
        mocks.chatAreaUnmountCount += 1;
      };
    }, []);
    return null;
  }
}));

vi.mock('./components/Sidebar', () => ({
  Sidebar: (props: CapturedSidebarProps) => {
    mocks.sidebarProps = props;
    React.useEffect(() => {
      mocks.sidebarMountCount += 1;
      return () => {
        mocks.sidebarUnmountCount += 1;
      };
    }, []);
    return null;
  }
}));

vi.mock('./components/ConfigPanel', () => ({
  ConfigPanel: (props: CapturedConfigPanelProps) => {
    mocks.configPanelProps = props;
    React.useEffect(() => {
      mocks.configPanelMountCount += 1;
      return () => {
        mocks.configPanelUnmountCount += 1;
      };
    }, []);
    return null;
  }
}));

vi.mock('./components/ProjectHome', () => ({
  ProjectHome: (props: CapturedProjectHomeProps) => {
    mocks.projectHomeProps = props;
    return null;
  }
}));

vi.mock('./components/TitleBar', () => ({
  TitleBar: () => null
}));

vi.mock('./services/openaiService', () => ({
  fetchGeneratedFileContent: mocks.fetchGeneratedFileContent,
  generateChatTitle: mocks.generateChatTitle,
  generateResponse: mocks.generateResponse,
  recoverBackgroundResponse: mocks.recoverBackgroundResponse,
  resolveOpenAIApiKey: (providedApiKey?: string) => (
    providedApiKey || mocks.bundledApiKey || ''
  )
}));

vi.mock('./services/projectSourceService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/projectSourceService')>();
  return {
    ...actual,
    ProjectSourceService: class ProjectSourceService {
      constructor(apiKey: string) {
        mocks.projectSourceServiceKeys.push(apiKey);
      }

      ingestSource(...args: unknown[]) {
        return mocks.projectSourceIngest(...args);
      }

      reconcile(...args: unknown[]) {
        return mocks.projectSourceReconcile(...args);
      }

      runCleanup(...args: unknown[]) {
        return mocks.projectSourceRunCleanup(...args);
      }
    }
  };
});

vi.mock('./services/workspaceSync', () => ({
  WorkspaceCoordinator: {
    create: mocks.createCoordinator
  }
}));

vi.mock('./services/storage', () => ({
  PartialWorkspacePublishError: mocks.PartialWorkspacePublishError,
  WorkspaceRevisionConflictError: mocks.WorkspaceRevisionConflictError,
  getAttachmentDataUrl: mocks.getAttachmentDataUrl,
  getStorageHandle: mocks.getStorageHandle,
  getWorkspaceRevision: () => mocks.currentRevision,
  readWorkspaceSnapshot: mocks.readWorkspaceSnapshot,
  readLocalBlob: mocks.readLocalBlob,
  readWorkspaceState: mocks.readWorkspaceState,
  clearInternalRecoveryArchive: mocks.clearInternalRecoveryArchive,
  storeAttachmentBlob: mocks.storeAttachment,
  storeLocalBlob: mocks.storeLocalBlob,
  synchronizeWorkspaceRevision: mocks.synchronizeWorkspaceRevision,
  validateWorkspaceReferences: mocks.validateWorkspaceReferences,
  writeWorkspaceState: mocks.writeWorkspaceState
}));

vi.mock('./services/workspaceArchive', () => ({
  MAX_BACKUP_ARCHIVE_BYTES: 2 * 1024 * 1024 * 1024,
  UnsupportedLegacyBackupError: class UnsupportedLegacyBackupError extends Error {},
  createWorkspaceArchive: mocks.createWorkspaceArchive,
  inspectWorkspaceArchive: mocks.inspectWorkspaceArchive
}));

vi.mock('./services/workspaceRestore', () => ({
  restoreWorkspaceArchive: mocks.restoreWorkspaceArchive,
  undoLastWorkspaceMutation: mocks.undoLastWorkspaceMutation
}));

vi.mock('./services/workspaceMerge', () => ({
  mergeWorkspaceArchive: mocks.mergeWorkspaceArchive
}));

vi.mock('./utils/chatDeletion', () => ({
  confirmChatDeletion: mocks.confirmChatDeletion
}));

import App from './App';

const createSession = (
  id: string,
  title: string,
  messages: Message[] = []
): Session => sessionFixture({ id, title, messages });

const createProject = (id = 'project-1'): Project => projectFixture({
  id,
  instructions: 'Use the current project instructions.'
});

const completedResult = (
  content = 'Completed response.'
): GenerateResult => ({
  content,
  thinking: 'Summary of reasoning.',
  status: 'complete',
  sources: [],
  thinkingDuration: 25,
  responseId: 'resp-complete'
});

describe('App workspace and request lifecycle', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1024
    });
    delete window.electronAPI;
    delete (window as typeof window & {
      showSaveFilePicker?: unknown;
    }).showSaveFilePicker;
    mocks.apiKey = 'workspace-key';
    mocks.bundledApiKey = '';
    mocks.theme = 'dark';
    mocks.chatAreaProps = null;
    mocks.configPanelProps = null;
    mocks.chatAreaMountCount = 0;
    mocks.chatAreaUnmountCount = 0;
    mocks.sidebarProps = null;
    mocks.projectHomeProps = null;
    mocks.sidebarMountCount = 0;
    mocks.sidebarUnmountCount = 0;
    mocks.configPanelMountCount = 0;
    mocks.configPanelUnmountCount = 0;
    mocks.currentRevision = 0;
    mocks.loadedSessions = [
      createSession('session-a', 'Session A'),
      createSession('session-b', 'Session B')
    ];
    mocks.loadedInstructions = [];
    mocks.loadedProjects = [];
    mocks.loadedProjectRemoteState = {
      indexes: {},
      cleanupTombstones: []
    };
    mocks.projectSourceServiceKeys.length = 0;
    mocks.projectSourceIngest.mockReset().mockImplementation(
      async ({ state }: { state: ProjectRemoteState }) => state
    );
    mocks.projectSourceReconcile.mockReset().mockImplementation(
      async (_projects: Project[], state: ProjectRemoteState) => state
    );
    mocks.projectSourceRunCleanup.mockReset().mockImplementation(
      async (state: ProjectRemoteState) => state
    );

    mocks.confirmChatDeletion.mockReset().mockReturnValue(true);
    mocks.coordinator.canWrite = true;
    mocks.coordinator.currentRole = 'writer';
    Object.values(mocks.coordinator).forEach(value => {
      if (typeof value === 'function' && 'mockClear' in value) {
        value.mockReset();
      }
    });
    mocks.createCoordinator.mockReset().mockResolvedValue(mocks.coordinator);
    mocks.createWorkspaceArchive.mockReset().mockResolvedValue(
      new Blob(['backup bytes'], { type: 'application/zip' })
    );
    mocks.generateChatTitle.mockReset().mockResolvedValue('Generated title');
    mocks.generateResponse.mockReset();
    mocks.recoverBackgroundResponse.mockReset();
    mocks.fetchGeneratedFileContent.mockReset().mockResolvedValue(
      new Blob(['generated bytes'], { type: 'text/plain' })
    );
    mocks.getAttachmentDataUrl.mockReset();
    mocks.getStorageHandle.mockReset().mockResolvedValue({});
    mocks.inspectWorkspaceArchive.mockReset().mockResolvedValue({
      preview: {
        backupId: 'backup-test',
        reason: 'manual',
        appVersion: '0.5.0',
        createdAt: 1,
        workspaceRevision: 1,
        counts: {
          sessions: 1,
          messages: 0,
          attachments: 0,
          generatedFiles: 0,
          cachedGeneratedFiles: 0
        },
        uncachedGeneratedFileCount: 0,
        archiveBytes: 10,
        uncompressedBytes: 10,
        sha256: '0'.repeat(64)
      }
    });
    mocks.mergeWorkspaceArchive.mockReset().mockResolvedValue({
      revision: 1,
      recovery: {},
      counts: {
        imported: 1,
        skipped: 0,
        divergent: 0
      }
    });
    mocks.readWorkspaceState.mockReset().mockImplementation(async () => ({
      revision: mocks.currentRevision,
      sessions: structuredClone(mocks.loadedSessions),
      settings: {
        theme: mocks.theme,
        apiKey: mocks.apiKey,
        lastActiveSessionId: mocks.loadedSessions[0]?.id
      },
      instructions: structuredClone(mocks.loadedInstructions),
      projects: structuredClone(mocks.loadedProjects),
      projectRemoteState: structuredClone(mocks.loadedProjectRemoteState)
    }));
    mocks.readWorkspaceSnapshot.mockReset().mockResolvedValue({});
    mocks.readLocalBlob.mockReset().mockResolvedValue(null);
    mocks.restoreWorkspaceArchive.mockReset().mockResolvedValue({ revision: 1 });
    mocks.storeAttachment.mockReset();
    mocks.storeLocalBlob.mockReset().mockResolvedValue({
      sha256: 'a'.repeat(64),
      byteSize: 15,
      mimeType: 'text/plain'
    });
    mocks.synchronizeWorkspaceRevision.mockReset().mockImplementation(
      async () => mocks.currentRevision
    );
    mocks.undoLastWorkspaceMutation.mockReset().mockResolvedValue({});
    mocks.validateWorkspaceReferences.mockReset();
    mocks.writeWorkspaceState.mockReset().mockImplementation(async () => (
      ++mocks.currentRevision
    ));
    mocks.clearInternalRecoveryArchive.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('alert', vi.fn());
    vi.stubGlobal('confirm', vi.fn(() => true));
  });

  afterEach(() => {
    document.querySelector('meta[name="theme-color"]')?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // Registered after the hooks above so the tree unmounts before mocks and
  // timers are restored.
  const view = useReactView();

  const flushMicrotasks = async (turns = 12): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  const renderApp = async (): Promise<void> => {
    container = await view.render(<App />);
  };

  const finishInitialization = async (): Promise<void> => {
    await flushMicrotasks();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await flushMicrotasks();
  };

  const drainInitialSaves = async (): Promise<void> => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    await flushMicrotasks();
    mocks.writeWorkspaceState.mockClear();
    mocks.coordinator.publishUpdate.mockClear();
  };

  const getChatAreaProps = (): CapturedChatAreaProps => {
    if (!mocks.chatAreaProps) throw new Error('ChatArea props were not captured.');
    return mocks.chatAreaProps;
  };

  const getSidebarProps = (): CapturedSidebarProps => {
    if (!mocks.sidebarProps) throw new Error('Sidebar props were not captured.');
    return mocks.sidebarProps;
  };

  const getProjectHomeProps = (): CapturedProjectHomeProps => {
    if (!mocks.projectHomeProps) throw new Error('ProjectHome props were not captured.');
    return mocks.projectHomeProps;
  };

  const startArchiveMutation = async (action: 'restore' | 'merge'): Promise<void> => {
    const archive = new File(['verified archive'], `${action}.zip`, { type: 'application/zip' });
    if (action === 'restore') {
      await act(async () => { await getSidebarProps().onImportData(archive); });
      expect(mocks.restoreWorkspaceArchive).not.toHaveBeenCalled();
      const confirm = Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent?.includes('Create recovery point'));
      expect(confirm).toBeDefined();
      await act(async () => { confirm!.click(); });
    } else {
      await act(async () => { void getSidebarProps().onMergeData(archive); });
    }
    await flushMicrotasks();
  };

  const getPersistedSessionWrites = (): Session[][] => (
    mocks.writeWorkspaceState.mock.calls.flatMap(call => {
      const changes = call[1] as { sessions?: Session[] };
      return changes.sessions ? [changes.sessions] : [];
    })
  );

  const getGenerateOptions = (): GenerateOptions => {
    const call = mocks.generateResponse.mock.calls.at(-1);
    if (!call) throw new Error('generateResponse was not called.');
    return call[4] as GenerateOptions;
  };

  it('shows the loaded workspace without waiting for backup initialization', async () => {
    const backupStatus = createDeferred<
      'connected' | 'permission-required' | 'unavailable'
    >();
    window.electronAPI = createElectronBridgeMock({
      getBackupDestinationStatus: vi.fn(() => backupStatus.promise)
    });

    await renderApp();
    await finishInitialization();

    expect(container.textContent).not.toContain('Loading Workspace...');
    expect(mocks.sidebarProps).not.toBeNull();

    await act(async () => {
      backupStatus.resolve('unavailable');
      await backupStatus.promise;
    });
    await flushMicrotasks();
  });

  it('keeps the PWA theme color aligned with the restored and selected theme', async () => {
    mocks.theme = 'light';

    await renderApp();
    await finishInitialization();

    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(themeColor?.content).toBe('#ffffff');

    await act(async () => {
      getSidebarProps().toggleTheme();
    });

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(themeColor?.content).toBe('#1a1a19');
  });

  it('keeps responsive panels mounted while crossing the mobile breakpoint', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 600
    });
    await renderApp();
    await finishInitialization();

    expect(mocks.sidebarMountCount).toBe(1);
    expect(mocks.configPanelMountCount).toBe(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Open menu"]')?.click();
      container.querySelector<HTMLButtonElement>('[aria-label="Open chat settings"]')?.click();
    });
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1024
    });
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });

    expect(mocks.sidebarMountCount).toBe(1);
    expect(mocks.sidebarUnmountCount).toBe(0);
    expect(mocks.configPanelMountCount).toBe(1);
    expect(mocks.configPanelUnmountCount).toBe(0);
  });

  it('does not write defaults when workspace loading fails', async () => {
    mocks.readWorkspaceState.mockRejectedValueOnce(
      new Error('Stored sessions could not be validated.')
    );

    await renderApp();
    await finishInitialization();

    expect(container.textContent).toContain(
      'Workspace storage could not be loaded'
    );
    expect(container.textContent).toContain(
      'Stored sessions could not be validated.'
    );
    expect(mocks.writeWorkspaceState).not.toHaveBeenCalled();
  });

  it('does not apply an unconfirmed reader snapshot after three revision races', async () => {
    mocks.coordinator.canWrite = false;
    mocks.coordinator.currentRole = 'reader';
    mocks.synchronizeWorkspaceRevision
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(6);

    await renderApp();
    await finishInitialization();

    expect(mocks.readWorkspaceState).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain(
      'Workspace kept changing while this tab was loading it.'
    );
    expect(mocks.writeWorkspaceState).not.toHaveBeenCalled();
  });

  it('does not carry the latest undo control across application restarts', async () => {
    await renderApp();
    await finishInitialization();

    await act(async () => {
      await getSidebarProps().onImportData(new File(
        ['verified archive'],
        'backup.zip',
        { type: 'application/zip' }
      ));
    });
    const restoreButton = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.includes('Create recovery point'));
    await act(async () => {
      restoreButton?.click();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(getSidebarProps().undoWorkspaceAction).toBe('restore');

    await view.unmount();
    mocks.sidebarProps = null;

    await renderApp();
    await finishInitialization();

    expect(getSidebarProps().undoWorkspaceAction).toBeNull();
  });

  it('asks for a web backup file location before preparing the archive', async () => {
    const archive = new Blob(['portable backup'], {
      type: 'application/zip'
    });
    const write = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const showSaveFilePicker = vi.fn().mockResolvedValue({
      createWritable: vi.fn().mockResolvedValue({ write, close })
    });
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: showSaveFilePicker
    });
    mocks.createWorkspaceArchive.mockResolvedValueOnce(archive);
    mocks.inspectWorkspaceArchive.mockResolvedValueOnce({
      manifest: {
        backupId: 'backup-test',
        createdAt: 1
      },
      preview: {}
    });

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getSidebarProps().onExportData();
    });

    expect(showSaveFilePicker).toHaveBeenCalledWith({
      suggestedName: 'openai-studio-backup.zip',
      types: [{
        description: 'OpenAI Studio backup',
        accept: { 'application/zip': ['.zip'] }
      }]
    });
    expect(showSaveFilePicker.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createWorkspaceArchive.mock.invocationCallOrder[0]
    );
    expect(write).toHaveBeenCalledWith(archive);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    { model: 'gpt-5.6-sol', historicalName: 'GPT-5.6 Sol', upgradedModel: ModelId.GPT_6_1_SOL, effort: 'medium' },
    { model: 'gpt-6-sol', historicalName: 'GPT-6 Sol', upgradedModel: ModelId.GPT_6_1_SOL, effort: 'medium' },
    { model: 'gpt-5.6-terra', historicalName: 'GPT-5.6 Terra', upgradedModel: ModelId.GPT_6_1_TERRA, effort: 'none' }
  ])(
    'upgrades saved $model chats while preserving historical answer labels', async ({ model, historicalName, upgradedModel, effort }) => {
      const session = createSession('session-a', 'Saved chat', [{
        role: 'assistant', content: 'Earlier answer', timestamp: 1,
        model, modelName: historicalName, reasoningEffort: 'none'
      }]);
      session.config = chatConfig({ model: model as ModelId, reasoningEffort: 'none', promptCaching: false });
      mocks.loadedSessions = [session];

      await renderApp();
      await finishInitialization();

      const upgraded = getSidebarProps().sessions[0];
      expect(upgraded.config).toMatchObject({
        model: upgradedModel, reasoningEffort: effort, promptCaching: false
      });
      expect(upgraded.messages).toEqual(session.messages);
      const persisted = getPersistedSessionWrites().at(-1)![0];
      expect(persisted.config).toEqual(upgraded.config);
      expect(persisted.messages).toEqual(session.messages);
    }
  );

  it('uses Persistent for one accepted request, keeping the fixed preference for the next send', async () => {
    mocks.loadedSessions[0].config = { ...DEFAULT_CONFIG, reasoningEffort: 'high' };
    mocks.generateResponse.mockResolvedValue(completedResult());
    await renderApp();
    await finishInitialization();
    await act(async () => {
      mocks.configPanelProps!.onChange({ ...mocks.configPanelProps!.config, reasoningEffort: 'persistent' });
    });
    expect(mocks.configPanelProps!.config.reasoningEffort).toBe('persistent');
    expect(getChatAreaProps().session?.config.reasoningEffort).toBe('high');
    await act(async () => { await getChatAreaProps().onSendMessage('session-a', 'Check it', []); });
    expect(mocks.generateResponse.mock.calls[0][1].reasoningEffort).toBe('persistent');
    expect(getChatAreaProps().session?.messages.at(-1)?.reasoningEffort).toBe('persistent');
    expect(mocks.configPanelProps!.config.reasoningEffort).toBe('high');
    await act(async () => { await getChatAreaProps().onSendMessage('session-a', 'Continue', []); });
    expect(mocks.generateResponse.mock.calls[1][1].reasoningEffort).toBe('high');
    expect(getPersistedSessionWrites().every(write => write[0].config.reasoningEffort === 'high')).toBe(true);
  });

  const savedRun = (): Session => ({
    ...createSession('session-a', 'Saved', [
      { id: 'u', requestId: 'req', role: 'user', content: 'Solve', timestamp: 1 },
      { id: 'a', requestId: 'req', role: 'assistant', content: 'Partial', timestamp: 2,
        status: 'streaming', modelName: 'Original model', reasoningEffort: 'high' }
    ]),
    pendingRequest: { id: 'req', userMessageId: 'u', assistantMessageId: 'a', createdAt: 1, responseId: 'resp_saved' }
  });

  it('recovers a stored response once and replaces partial text without resending', async () => {
    mocks.loadedSessions = [savedRun()];
    mocks.recoverBackgroundResponse.mockResolvedValue(completedResult('Full answer'));
    await renderApp();
    await finishInitialization();
    expect(mocks.generateResponse).not.toHaveBeenCalled();
    expect(mocks.recoverBackgroundResponse).toHaveBeenCalledTimes(1);
    expect(mocks.recoverBackgroundResponse.mock.calls[0].slice(0, 3)).toEqual([
      'resp_saved', expect.anything(), 'workspace-key'
    ]);
    expect(getChatAreaProps().session?.messages.at(-1)).toMatchObject({
      id: 'a', modelName: 'Original model', content: 'Full answer', status: 'complete', reasoningEffort: 'high'
    });
    expect(getChatAreaProps().session?.pendingRequest).toBeUndefined();
    expect(getChatAreaProps().isLoading).toBe(false);
  });

  it('waits for writer ownership before checking a saved run', async () => {
    mocks.loadedSessions = [savedRun()];
    mocks.coordinator.currentRole = 'reader';
    mocks.coordinator.canWrite = false;
    mocks.recoverBackgroundResponse.mockResolvedValue(completedResult());
    await renderApp();
    await finishInitialization();
    expect(mocks.recoverBackgroundResponse).not.toHaveBeenCalled();
    mocks.coordinator.currentRole = 'writer';
    mocks.coordinator.canWrite = true;
    await act(async () => { mocks.coordinator.subscribeToRole.mock.calls.at(-1)![0]('writer'); });
    await flushMicrotasks();
    expect(mocks.recoverBackgroundResponse).toHaveBeenCalledTimes(1);
    expect(getChatAreaProps().session?.pendingRequest).toBeUndefined();
  });

  it('keeps the run recoverable after cancellation fails and lets Stop try again', async () => {
    mocks.loadedSessions = [savedRun()];
    const running = createDeferred<GenerateResult>();
    mocks.recoverBackgroundResponse.mockReturnValueOnce(running.promise)
      .mockRejectedValueOnce(new Error('Connection aborted'))
      .mockResolvedValueOnce({ status: 'stopped' });
    await renderApp();
    await finishInitialization();
    await act(async () => { getChatAreaProps().onStopGenerating(); });
    expect(mocks.recoverBackgroundResponse.mock.calls[1][0]).toBe('resp_saved');
    expect(mocks.recoverBackgroundResponse.mock.calls[1][5]).toBe(true);
    expect(getChatAreaProps().session?.pendingRequest?.responseId).toBe('resp_saved');
    expect(getChatAreaProps().runStatus).toBe('disconnected');
    expect(getChatAreaProps().isLoading).toBe(true);
    await act(async () => { getChatAreaProps().onStopGenerating(); });
    await act(async () => { running.resolve(completedResult()); });
    expect(getChatAreaProps().session?.messages.at(-1)).toMatchObject({ content: 'Partial', status: 'stopped' });
    expect(getChatAreaProps().session?.pendingRequest).toBeUndefined();
  });

  it('saves a response ID before completion and detaches on Electron close', async () => {
    let close: (() => void) | undefined;
    window.electronAPI = createElectronBridgeMock({
      onCloseRequested: callback => { close = callback; return vi.fn(); }
    });
    mocks.generateResponse.mockReturnValue(createDeferred<GenerateResult>().promise);
    await renderApp();
    await finishInitialization();
    await act(async () => { await getChatAreaProps().onSendMessage('session-a', 'Long task', []); });
    const options = getGenerateOptions();
    await act(async () => { options.onResponseId?.('resp_live'); });
    await flushMicrotasks();
    expect(getPersistedSessionWrites().at(-1)?.[0].pendingRequest?.responseId).toBe('resp_live');
    await act(async () => { options.onTextDelta?.('Partial', 0); close?.(); });
    await flushMicrotasks();
    const saved = getPersistedSessionWrites().at(-1)!;
    expect(parseStoredSessions(saved)[0].pendingRequest?.responseId).toBe('resp_live');
    expect(saved[0].messages.at(-1)).toMatchObject({ content: 'Partial', status: 'streaming' });
    expect(options.signal?.aborted).toBe(true);
    expect(options.cancelOnAbort?.()).toBe(false);
  });

  it('recovers a writer pending request into a persisted retryable failure', async () => {
    const interruptedSession = createSession('session-a', 'Interrupted', [
      {
        id: 'user-pending',
        requestId: 'request-pending',
        role: 'user',
        content: 'Continue this.',
        timestamp: 1
      },
      {
        id: 'assistant-pending',
        requestId: 'request-pending',
        role: 'assistant',
        content: 'Partial output.',
        status: 'streaming',
        timestamp: 1,
        modelName: 'GPT-5.6 Sol'
      }
    ]);
    interruptedSession.pendingRequest = {
      id: 'request-pending',
      userMessageId: 'user-pending',
      assistantMessageId: 'assistant-pending',
      createdAt: 1
    };
    mocks.loadedSessions = [interruptedSession];

    await renderApp();
    await finishInitialization();

    const recovered = getSidebarProps().sessions[0];
    expect(recovered.pendingRequest).toBeUndefined();
    expect(recovered.messages[1]).toMatchObject({
      id: 'assistant-pending',
      content: 'Partial output.',
      status: 'error',
      modelName: 'GPT-5.6 Sol'
    });
    expect(getPersistedSessionWrites()).not.toHaveLength(0);
    const persistedSessions = getPersistedSessionWrites().at(-1)!;
    expect(persistedSessions[0].pendingRequest).toBeUndefined();
    expect(persistedSessions[0].messages[1].status).toBe('error');
  });

  it('snapshots the configured model name on an interrupted request without a placeholder', async () => {
    const interruptedSession = createSession('session-a', 'Interrupted', [{
      id: 'user-pending',
      requestId: 'request-pending',
      role: 'user',
      content: 'Continue this.',
      timestamp: 1
    }]);
    interruptedSession.pendingRequest = {
      id: 'request-pending',
      userMessageId: 'user-pending',
      createdAt: 1
    };
    mocks.loadedSessions = [interruptedSession];

    await renderApp();
    await finishInitialization();

    expect(getSidebarProps().sessions[0].messages.at(-1)).toMatchObject({
      role: 'assistant',
      status: 'error',
      model: DEFAULT_CONFIG.model,
      modelName: 'GPT-6.3 Astra',
      reasoningEffort: DEFAULT_CONFIG.reasoningEffort
    });
  });

  it('leaves pending requests untouched in a read-only reader tab', async () => {
    const interruptedSession = createSession('session-a', 'Interrupted', [
      {
        id: 'user-pending',
        requestId: 'request-pending',
        role: 'user',
        content: 'Continue this.',
        timestamp: 1
      },
      {
        id: 'assistant-pending',
        requestId: 'request-pending',
        role: 'assistant',
        content: 'Partial output.',
        status: 'streaming',
        timestamp: 1,
        modelName: 'GPT-5.6 Sol'
      }
    ]);
    interruptedSession.pendingRequest = {
      id: 'request-pending',
      userMessageId: 'user-pending',
      assistantMessageId: 'assistant-pending',
      createdAt: 1
    };
    mocks.loadedSessions = [interruptedSession];
    mocks.coordinator.canWrite = false;
    mocks.coordinator.currentRole = 'reader';

    await renderApp();
    await finishInitialization();

    expect(getSidebarProps().sessions[0]).toMatchObject({
      pendingRequest: interruptedSession.pendingRequest,
      messages: [
        expect.anything(),
        expect.objectContaining({ status: 'streaming' })
      ]
    });
    expect(mocks.getStorageHandle).toHaveBeenCalledWith(
      expect.objectContaining({ readOnly: true })
    );
    expect(mocks.writeWorkspaceState).not.toHaveBeenCalled();
  });

  it('starts the first chat with GPT-6.3 Astra and Max reasoning', async () => {
    mocks.loadedSessions = [];
    await renderApp();
    await finishInitialization();

    await act(async () => {
      getSidebarProps().onNewSession();
    });

    expect(getChatAreaProps().session?.config).toMatchObject({
      model: ModelId.GPT_6_3_ASTRA,
      reasoningEffort: 'max'
    });
  });

  it.each([
    {
      oldModel: 'gpt-6.2-astra', oldName: 'GPT-6.2 Astra', oldEffort: 'high',
      model: ModelId.GPT_6_3_ASTRA, reasoningEffort: 'high'
    },
    {
      oldModel: 'gpt-5-nano', oldName: 'GPT-5 Nano', oldEffort: 'minimal',
      model: ModelId.GPT_6_LUNA, reasoningEffort: 'medium'
    },
    {
      oldModel: 'o3', oldName: 'o3', oldEffort: 'low',
      model: ModelId.GPT_6_2_SOL, reasoningEffort: 'low'
    }
  ])('upgrades loaded $oldName chats and preserves historical answer labels', async ({
    oldModel, oldName, oldEffort, model, reasoningEffort
  }) => {
    const savedAnswer: Message = {
      id: 'assistant-1',
      role: 'assistant',
      content: 'A saved answer.',
      model: oldModel,
      modelName: oldName,
      reasoningEffort: oldEffort,
      timestamp: 1
    };
    const savedSession = createSession('session-a', 'Saved chat', [savedAnswer]);
    savedSession.config = chatConfig({
      model: oldModel as ModelId,
      reasoningEffort: oldEffort,
      textVerbosity: 'low',
      promptCaching: false
    });
    mocks.loadedSessions = [savedSession];

    await renderApp();
    await finishInitialization();

    const expectedSession = {
      ...savedSession,
      config: { ...savedSession.config, model, reasoningEffort }
    };
    expect(getChatAreaProps().session).toEqual(expectedSession);
    expect(getPersistedSessionWrites().at(-1)).toEqual([expectedSession]);
  });

  it('creates chats from the last used configuration across projects and standalone chats', async () => {
    const project = createProject();
    mocks.loadedInstructions = [{
      id: 'instruction-1',
      title: 'Global',
      content: 'Use global instructions.'
    }];
    mocks.loadedProjects = [project];
    mocks.loadedSessions[0].config = chatConfig({
      reasoningEffort: 'high',
      promptCaching: false,
      systemInstructionId: 'instruction-1'
    });
    mocks.loadedSessions[1].projectId = project.id;
    mocks.loadedSessions[1].config = chatConfig({ model: ModelId.GPT_6_LUNA });
    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    const loadedConfig = (sessionId: string) => getSidebarProps().sessions
      .find(session => session.id === sessionId)!.config;

    await act(async () => {
      getSidebarProps().onNewSession(project.id);
    });
    const projectChat = getSidebarProps().sessions.find(session => (
      session.projectId === project.id && session.id !== 'session-b'
    ));
    expect(projectChat?.config).toEqual(loadedConfig('session-a'));
    expect(projectChat?.config).not.toBe(loadedConfig('session-a'));
    expect(projectChat?.config.systemInstructionId).toBe('instruction-1');
    expect(projectChat?.config.promptCaching).toBe(false);

    await act(async () => {
      getSidebarProps().onSelectSession('session-b');
    });
    await act(async () => {
      getSidebarProps().onNewSession();
    });
    const standaloneChat = getSidebarProps().sessions.find(session => (
      !session.projectId && session.id !== 'session-a'
    ));
    expect(standaloneChat?.config).toEqual(loadedConfig('session-b'));
    expect(standaloneChat?.config.model).toBe(ModelId.GPT_6_LUNA);
  });

  it.each([
    ['standalone', false],
    ['project', true]
  ])('keeps the chat composer mounted while visiting a project from a %s chat', async (
    _chatKind,
    projectChat
  ) => {
    const currentProject = createProject('project-current');
    const visitedProject = createProject('project-visited');
    mocks.loadedProjects = projectChat
      ? [currentProject, visitedProject]
      : [visitedProject];
    if (projectChat) {
      mocks.loadedSessions[0].projectId = currentProject.id;
    }

    await renderApp();
    await finishInitialization();

    expect(getChatAreaProps().session?.id).toBe('session-a');
    expect(mocks.chatAreaMountCount).toBe(1);

    await act(async () => {
      getSidebarProps().onSelectProject(visitedProject.id);
    });
    expect(getProjectHomeProps().project.id).toBe(visitedProject.id);
    expect(mocks.chatAreaMountCount).toBe(1);
    expect(mocks.chatAreaUnmountCount).toBe(0);

    await act(async () => {
      getSidebarProps().onSelectSession('session-a');
    });
    expect(getChatAreaProps().session?.id).toBe('session-a');
    expect(mocks.chatAreaMountCount).toBe(1);
    expect(mocks.chatAreaUnmountCount).toBe(0);
  });

  it('uses the bundled Electron key when indexing a project source', async () => {
    const project = createProject();
    mocks.apiKey = '';
    mocks.bundledApiKey = 'bundled-electron-key';
    mocks.loadedProjects = [project];

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks();
    await act(async () => {
      getProjectHomeProps().onAddSources([
        new File(['project notes'], 'notes.txt', { type: 'text/plain' })
      ]);
      await vi.advanceTimersByTimeAsync(1);
    });
    await flushMicrotasks(24);

    expect(mocks.projectSourceIngest).toHaveBeenCalledWith(expect.objectContaining({
      apiKeyFingerprint: expect.any(String),
      project: expect.objectContaining({ id: project.id }),
      source: expect.objectContaining({ name: 'notes.txt' })
    }));
    expect(mocks.projectSourceServiceKeys).toContain('bundled-electron-key');
  });

  it('applies an instruction edit rendered before a source was added without dropping the source', async () => {
    const project = createProject();
    mocks.loadedProjects = [project];

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks();
    // The edit handler captured by a render that predates the source change.
    const staleProps = getProjectHomeProps();
    expect(staleProps.project.sources).toEqual([]);
    await act(async () => {
      staleProps.onAddSources([
        new File(['project notes'], 'notes.txt', { type: 'text/plain' })
      ]);
      await vi.advanceTimersByTimeAsync(1);
    });
    await flushMicrotasks(24);
    expect(getProjectHomeProps().project.sources).toHaveLength(1);

    await act(async () => {
      staleProps.onUpdate(project.id, { instructions: 'Edited during the upload.' });
    });

    expect(getProjectHomeProps().project).toMatchObject({
      instructions: 'Edited during the upload.',
      sources: [expect.objectContaining({ name: 'notes.txt' })]
    });
    expect(getProjectHomeProps().project.updatedAt).toBeGreaterThan(project.updatedAt);
  });

  it.each(['restore', 'merge'] as const)('owns project reconciliation before %s can start', async action => {
    const project = createProject();
    const reconciliation = createDeferred<ProjectRemoteState>();
    mocks.loadedProjects = [project];
    mocks.projectSourceReconcile.mockReturnValueOnce(reconciliation.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks();

    expect(getProjectHomeProps().sourceWorkBusy).toBe(true);
    expect(getSidebarProps().mergeDisabled).toBe(true);
    await startArchiveMutation(action);
    expect(mocks.mergeWorkspaceArchive).not.toHaveBeenCalled();
    expect(mocks.restoreWorkspaceArchive).not.toHaveBeenCalled();

    await act(async () => {
      reconciliation.resolve({ indexes: {}, cleanupTombstones: [] });
      await reconciliation.promise;
    });
    await flushMicrotasks();
    expect(getProjectHomeProps().sourceWorkBusy).toBe(false);
    expect(getSidebarProps().mergeDisabled).toBe(false);
  });

  it('owns source retry while its local blob is still loading', async () => {
    const project = createProject();
    const source: Project['sources'][number] = {
      id: 'source-retry',
      name: 'retry.txt',
      mimeType: 'text/plain',
      byteSize: 5,
      localBlob: {
        sha256: 'a'.repeat(64),
        byteSize: 5,
        mimeType: 'text/plain'
      },
      capability: 'file_search',
      addedAt: 1
    };
    project.sources = [source];
    mocks.loadedProjects = [project];
    mocks.loadedProjectRemoteState = {
      indexes: {
        [project.id]: {
          projectId: project.id,
          apiKeyFingerprint: 'fingerprint',
          vectorStoreId: 'vector-1',
          status: 'failed',
          usageBytes: 0,
          files: {
            [source.id]: {
              projectSourceId: source.id,
              status: 'failed',
              lastError: 'Retry me.'
            }
          }
        }
      },
      cleanupTombstones: []
    };
    const localBlob = createDeferred<Blob | null>();

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks();
    mocks.readLocalBlob.mockReturnValueOnce(localBlob.promise);

    await act(async () => {
      getProjectHomeProps().onRetrySource(source);
    });

    expect(getProjectHomeProps().sourceWorkBusy).toBe(true);
    expect(getProjectHomeProps().busySourceIds).toEqual(new Set([source.id]));
    expect(getSidebarProps().mergeDisabled).toBe(true);

    await act(async () => {
      localBlob.resolve(new Blob(['retry'], { type: 'text/plain' }));
      await localBlob.promise;
    });
    await flushMicrotasks(24);
    expect(mocks.projectSourceIngest).toHaveBeenCalledWith(expect.objectContaining({
      project: expect.objectContaining({ id: project.id }),
      source: expect.objectContaining({ id: source.id })
    }));
    expect(getProjectHomeProps().sourceWorkBusy).toBe(false);
  });

  it('snapshots live project instructions for each future request', async () => {
    const project = createProject();
    const projectSession = createSession('session-project', 'Project chat');
    projectSession.projectId = project.id;
    mocks.loadedProjects = [project];
    mocks.loadedSessions = [projectSession];
    mocks.generateResponse.mockResolvedValue(completedResult());

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage('session-project', 'First request.', []);
    });
    await flushMicrotasks();
    const firstContext = mocks.generateResponse.mock.calls[0][4]
      .projectContext as ResolvedProjectContext;
    expect(firstContext.instructions).toBe('Use the current project instructions.');

    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await act(async () => {
      getProjectHomeProps().onUpdate(project.id, {
        instructions: 'Use the newly edited project instructions.'
      });
      getSidebarProps().onSelectSession('session-project');
    });
    await act(async () => {
      await getChatAreaProps().onSendMessage('session-project', 'Second request.', []);
    });
    await flushMicrotasks();

    expect(firstContext.instructions).toBe('Use the current project instructions.');
    expect(
      (mocks.generateResponse.mock.calls[1][4].projectContext as ResolvedProjectContext)
        .instructions
    ).toBe('Use the newly edited project instructions.');
  });

  it('blocks unavailable automatic sources unless explicitly overridden once', async () => {
    const project = createProject();
    project.sources = [{
      id: 'source-pending',
      name: 'pending.txt',
      mimeType: 'text/plain',
      byteSize: 5,
      localBlob: {
        sha256: 'a'.repeat(64),
        byteSize: 5,
        mimeType: 'text/plain'
      },
      capability: 'file_search',
      addedAt: 1
    }];
    const projectSession = createSession('session-project', 'Project chat');
    projectSession.projectId = project.id;
    mocks.loadedProjects = [project];
    mocks.loadedSessions = [projectSession];
    mocks.generateResponse.mockResolvedValue(completedResult());
    vi.mocked(window.confirm)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    let started = true;
    await act(async () => {
      started = await getChatAreaProps().onSendMessage(
        'session-project',
        'Do not send yet.',
        []
      );
    });
    expect(started).toBe(false);
    expect(mocks.generateResponse).not.toHaveBeenCalled();

    await act(async () => {
      started = await getChatAreaProps().onSendMessage(
        'session-project',
        'Send without sources.',
        []
      );
    });
    expect(started).toBe(true);
    expect(mocks.generateResponse.mock.calls[0][4].projectContext).toEqual({
      projectId: project.id,
      instructions: project.instructions,
      analysisFileIds: [],
      searchSourceIds: []
    });
  });

  it('permanently deletes a project and its chats through two generations', async () => {
    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      getSidebarProps().onNewProject();
    });
    const projectHome = getProjectHomeProps();
    await act(async () => {
      projectHome.onNewChat();
    });
    await flushMicrotasks();
    mocks.writeWorkspaceState.mockClear();

    await act(async () => {
      projectHome.onDeleteProject();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(getSidebarProps().projects).toEqual([]);
    expect(getSidebarProps().sessions.some(
      session => session.projectId === projectHome.project.id
    )).toBe(false);
    expect(getSidebarProps().sessions.map(session => session.id)).toEqual([
      'session-a',
      'session-b'
    ]);
    expect(mocks.clearInternalRecoveryArchive).toHaveBeenCalledTimes(1);
    expect(mocks.writeWorkspaceState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        projects: [],
        sessions: expect.not.arrayContaining([
          expect.objectContaining({ projectId: projectHome.project.id })
        ])
      }),
      { publishTwice: true }
    );
  });

  it('routes a completion to its originating session after selection changes', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage(
        'session-a',
        'Question for A.',
        []
      );
    });
    await act(async () => {
      getGenerateOptions().onTextDelta?.('Non-authoritative streamed text.');
    });
    await act(async () => {
      getSidebarProps().onSelectSession('session-b');
    });
    await act(async () => {
      response.resolve({
        ...completedResult('Progress update.\n\nAnswer for A.'),
        promptCacheDiagnostics: { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 2000 },
        outputMessages: [{
          content: 'Progress update.',
          phase: 'commentary'
        }, {
          content: 'Answer for A.',
          phase: 'final_answer'
        }]
      });
      await response.promise;
    });
    await flushMicrotasks();

    const sidebar = getSidebarProps();
    const sessionA = sidebar.sessions.find(session => session.id === 'session-a');
    const sessionB = sidebar.sessions.find(session => session.id === 'session-b');
    expect(sidebar.currentSessionId).toBe('session-b');
    expect(getChatAreaProps().session?.id).toBe('session-b');
    expect(sessionA?.pendingRequest).toBeUndefined();
    expect(sessionA?.messages).toEqual([
      expect.objectContaining({
        role: 'user',
        content: 'Question for A.'
      }),
      expect.objectContaining({
        role: 'assistant',
        content: 'Progress update.\n\nAnswer for A.',
        outputMessages: [{
          content: 'Progress update.',
          phase: 'commentary'
        }, {
          content: 'Answer for A.',
          phase: 'final_answer'
        }],
        status: 'complete',
        openaiResponseId: 'resp-complete',
        promptCacheDiagnostics: { type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 2000 },
        modelName: 'GPT-6.3 Astra'
      })
    ]);
    expect(sessionA?.messages.at(-1)?.content).not.toContain(
      'Non-authoritative streamed text.'
    );
    expect(sessionB?.messages).toEqual([]);
  });

  it('replaces only the latest turn, preserves attachments and persists the pending edit before completion', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);
    const earlier: Message[] = [
      { id: 'u1', role: 'user', content: 'Earlier question', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'Earlier answer', timestamp: 2,
        status: 'complete', openaiResponseId: 'resp-earlier' }
    ];
    const attachments = [{ name: 'notes.txt', type: 'text/plain', size: 1,
      content: 'data:text/plain;base64,WA==' }];
    mocks.loadedSessions[0].messages = [...earlier,
      { id: 'u2', requestId: 'old-request', role: 'user', content: 'Typo', timestamp: 3, attachments },
      { id: 'a2', requestId: 'old-request', role: 'assistant', content: 'Discarded answer', timestamp: 4,
        status: 'complete', openaiResponseId: 'resp-discarded', generatedFiles: [] }
    ];
    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    await act(async () => {
      expect(await getChatAreaProps().onEditUserMessage('session-a', 2, 'Corrected')).toBe(true);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await flushMicrotasks();

    const pending = getChatAreaProps().session!;
    expect(pending.messages).toHaveLength(4);
    expect(pending.messages.slice(0, 2)).toEqual(earlier);
    expect(pending.messages[2]).toMatchObject({ id: 'u2', content: 'Corrected', attachments });
    expect(pending.messages[3]).toMatchObject({ role: 'assistant', content: '', status: 'streaming' });
    expect(pending.messages[3].id).not.toBe('a2');
    expect(pending.messages[3].openaiResponseId).toBeUndefined();
    expect(pending.pendingRequest).toMatchObject({ userMessageId: 'u2', assistantMessageId: pending.messages[3].id });
    expect(pending.pendingRequest?.id).not.toBe('old-request');
    expect(pending.messages[2].requestId).toBe(pending.pendingRequest?.id);
    expect(mocks.generateResponse.mock.calls[0][0]).toEqual(pending.messages.slice(0, 3));
    expect(getPersistedSessionWrites().some(sessions => sessions.some(session => (
      session.id === 'session-a' && session.pendingRequest?.id === pending.pendingRequest?.id &&
      session.messages[2]?.content === 'Corrected'
    )))).toBe(true);

    await act(async () => {
      expect(await getChatAreaProps().onEditUserMessage('session-a', 2, 'Duplicate')).toBe(false);
      getSidebarProps().onSelectSession('session-b');
      response.resolve(completedResult('Corrected answer'));
      await response.promise;
    });
    await flushMicrotasks();
    const completed = getSidebarProps().sessions.find(session => session.id === 'session-a')!;
    expect(completed.messages.slice(0, 2)).toEqual(earlier);
    expect(completed.messages[3].content).toBe('Corrected answer');
    expect(completed.pendingRequest).toBeUndefined();
    expect(getChatAreaProps().session?.messages).toEqual([]);
    expect(mocks.generateResponse).toHaveBeenCalledTimes(1);
    expect(mocks.generateChatTitle).not.toHaveBeenCalled();
    expect(completed.title).toBe('Session A');
  });

  it.each(['complete', 'error', 'stopped', 'incomplete', undefined] as const)(
    'resends the first prompt after a %s answer and retains the edit if generation fails', async status => {
      mocks.loadedSessions[0].messages = [
        { id: 'u1', role: 'user', content: 'Typo', timestamp: 1 },
        { id: 'a1', role: 'assistant', content: 'Old answer', timestamp: 2, status }
      ];
      mocks.generateResponse.mockRejectedValue(new Error('Request failed'));
      await renderApp();
      await finishInitialization();
      await act(async () => {
        expect(await getChatAreaProps().onEditUserMessage('session-a', 0, 'Fixed')).toBe(true);
      });
      await flushMicrotasks();
      expect(mocks.generateResponse.mock.calls[0][0]).toEqual([
        expect.objectContaining({ id: 'u1', role: 'user', content: 'Fixed' })
      ]);
      expect(getChatAreaProps().session?.messages).toEqual([
        expect.objectContaining({ content: 'Fixed' }),
        expect.objectContaining({ status: 'error' })
      ]);
    }
  );

  it('persists a late title if the page hides as soon as it arrives', async () => {
    const title = createDeferred<string>();
    mocks.generateChatTitle.mockReturnValue(title.promise);
    mocks.generateResponse.mockResolvedValue(completedResult('First answer'));
    await renderApp();
    await finishInitialization();
    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'First question', []);
    });
    await drainInitialSaves();
    expect(getChatAreaProps().session?.title).toBe('First question');
    expect(getChatAreaProps().session?.messages.at(-1)?.content).toBe('First answer');

    await act(async () => {
      title.resolve('Generated topic');
      await title.promise;
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(getChatAreaProps().session?.title).toBe('Generated topic');
    expect(getPersistedSessionWrites().at(-1)?.find(session => session.id === 'session-a'))
      .toMatchObject({
        title: 'Generated topic',
        messages: [
          expect.objectContaining({ content: 'First question' }),
          expect.objectContaining({ content: 'First answer', status: 'complete' })
        ]
      });
  });

  it('keeps the prompt-based title when the title request returns no title', async () => {
    mocks.generateChatTitle.mockResolvedValue(undefined);
    mocks.generateResponse.mockResolvedValue(completedResult());
    await renderApp();
    await finishInitialization();
    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'First question', []);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await flushMicrotasks();

    expect(getChatAreaProps().session?.title).toBe('First question');
    expect(getPersistedSessionWrites().at(-1)?.find(session => session.id === 'session-a')?.title)
      .toBe('First question');
  });

  it('refreshes the first-prompt title and ignores a late title from the discarded prompt', async () => {
    const oldTitle = createDeferred<string>();
    const newTitle = createDeferred<string>();
    mocks.generateChatTitle.mockReturnValueOnce(oldTitle.promise).mockReturnValueOnce(newTitle.promise);
    mocks.generateResponse.mockResolvedValue(completedResult());
    await renderApp();
    await finishInitialization();
    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Original topic', []);
    });
    await flushMicrotasks();
    const oldSignal = mocks.generateChatTitle.mock.calls[0][2].signal as AbortSignal;
    await act(async () => {
      expect(await getChatAreaProps().onEditUserMessage('session-a', 0, 'Corrected topic')).toBe(true);
    });
    expect(oldSignal.aborted).toBe(true);
    expect(getChatAreaProps().session?.title).toBe('Corrected topic');
    expect(mocks.generateChatTitle.mock.calls[1][0]).toBe('Corrected topic');
    await act(async () => {
      newTitle.resolve('New generated title');
      await newTitle.promise;
    });
    await act(async () => {
      oldTitle.resolve('Stale title');
      await oldTitle.promise;
    });
    expect(getChatAreaProps().session?.title).toBe('New generated title');
  });

  it('edits a trailing user message and resolves its stored attachment without uploading it again', async () => {
    const attachment: FileAttachment = {
      name: 'notes.txt', type: 'text/plain', size: 1,
      localBlob: { sha256: 'a'.repeat(64), byteSize: 1, mimeType: 'text/plain' }
    };
    mocks.loadedSessions[0].messages = [{
      id: 'u1', role: 'user', content: 'Old prompt', timestamp: 1, attachments: [attachment]
    }];
    mocks.getAttachmentDataUrl.mockResolvedValue('data:text/plain;base64,WA==');
    mocks.generateChatTitle.mockRejectedValue(new Error('Title unavailable'));
    const resolvedContents: string[] = [];
    mocks.generateResponse.mockImplementation(async (
      messages: Message[], _config: unknown, _key: unknown, _instructions: unknown, options: GenerateOptions
    ) => {
      resolvedContents.push(await options.resolveAttachmentContent!(messages[0].attachments![0]));
      return completedResult();
    });
    await renderApp();
    await finishInitialization();
    await act(async () => {
      expect(await getChatAreaProps().onEditUserMessage('session-a', 0, '')).toBe(true);
    });
    await flushMicrotasks();
    expect(resolvedContents).toEqual(['data:text/plain;base64,WA==']);
    expect(mocks.getAttachmentDataUrl).toHaveBeenCalledExactlyOnceWith(expect.anything(), attachment);
    expect(mocks.storeAttachment).not.toHaveBeenCalled();
    expect(getChatAreaProps().session?.messages).toEqual([
      expect.objectContaining({ id: 'u1', content: '', timestamp: Date.now(), attachments: [attachment] }),
      expect.objectContaining({ role: 'assistant', status: 'complete' })
    ]);
    expect(getChatAreaProps().session?.title).toBe('File analysis of notes.txt');
    expect(mocks.generateChatTitle.mock.calls[0][0]).toBe('File analysis of notes.txt');
  });

  it('rejects older turns, empty prompts and reader edits without changing history', async () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'First', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'First answer', timestamp: 2 },
      { id: 'u2', role: 'user', content: 'Latest', timestamp: 3 },
      { id: 'a2', role: 'assistant', content: 'Latest answer', timestamp: 4 }
    ];
    mocks.loadedSessions[0].messages = messages;
    await renderApp();
    await finishInitialization();
    await act(async () => {
      expect(await getChatAreaProps().onEditUserMessage('session-a', 0, 'Older')).toBe(false);
      expect(await getChatAreaProps().onEditUserMessage('session-a', 2, '   ')).toBe(false);
      expect(await getChatAreaProps().onEditUserMessage('missing-session', 2, 'Missing')).toBe(false);
      mocks.coordinator.canWrite = false;
      mocks.coordinator.currentRole = 'reader';
      mocks.coordinator.subscribeToRole.mock.calls[0][0]('reader');
    });
    await act(async () => {
      expect(await getChatAreaProps().onEditUserMessage('session-a', 2, 'Reader')).toBe(false);
    });
    expect(getChatAreaProps().session?.messages).toEqual(messages);
    expect(mocks.generateResponse).not.toHaveBeenCalled();
  });

  it.each(['regenerate', 'retry'])('preserves the prompt and assigns a schema-valid requestId when using %s', async action => {
    const user: Message = { id: 'u1', role: 'user', content: 'Original', timestamp: 1 };
    mocks.loadedSessions[0].messages = [user,
      { id: 'a1', role: 'assistant', content: 'Old answer', timestamp: 2,
        status: action === 'retry' ? 'error' : 'complete', modelName: 'GPT-6.2 Astra' }
    ];
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);
    await renderApp();
    await finishInitialization();
    await act(async () => {
      if (action === 'retry') await getChatAreaProps().onRetryFailedMessage('a1');
      else await getChatAreaProps().onRegenerateResponse();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await flushMicrotasks();

    const sentUser = mocks.generateResponse.mock.calls[0][0][0] as Message;
    expect(sentUser).toMatchObject(user);
    expect(typeof sentUser.requestId).toBe('string');
    const pendingSessionWrite = mocks.writeWorkspaceState.mock.calls
      .map(call => call[1]?.sessions)
      .find(Boolean);
    expect(pendingSessionWrite).toBeDefined();
    expect(() => parseStoredSessions(pendingSessionWrite)).not.toThrow();
    expect(pendingSessionWrite[0].pendingRequest?.id).toBe(sentUser.requestId);

    response.resolve(completedResult('New answer'));
    await flushMicrotasks();
    expect(getChatAreaProps().session?.messages[1].content).toBe('New answer');
    expect(mocks.generateChatTitle).not.toHaveBeenCalled();
    expect(getChatAreaProps().session?.title).toBe('Session A');
  });

  it('retains partial output and clears the pending marker after a stream failure', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage(
        'session-a',
        'Fail after a partial response.',
        []
      );
    });
    await act(async () => {
      getGenerateOptions().onTextDelta?.('Useful partial output.');
      response.reject(new Error('Connection lost.'));
      await response.promise.catch(() => undefined);
    });
    await flushMicrotasks();

    const failedSession = getSidebarProps().sessions.find(
      session => session.id === 'session-a'
    );
    expect(failedSession?.pendingRequest).toBeUndefined();
    expect(failedSession?.messages.at(-1)).toMatchObject({
      content: 'Useful partial output.\n\nError: Connection lost.',
      status: 'error',
      modelName: 'GPT-6.3 Astra'
    });
  });

  it('keeps a newer send owned when a stopped send finishes staging its attachments', async () => {
    const staging = createDeferred<{ sha256: string; byteSize: number; mimeType: string }>();
    mocks.storeAttachment.mockReturnValueOnce(staging.promise);
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    let firstSend: Promise<boolean> = Promise.resolve(true);
    await act(async () => {
      firstSend = getChatAreaProps().onSendMessage(
        'session-a',
        'With an attachment.',
        [new File(['notes'], 'notes.txt', { type: 'text/plain' })]
      );
    });
    expect(getChatAreaProps().isLoading).toBe(true);
    await act(async () => {
      getChatAreaProps().onStopGenerating();
    });
    expect(getChatAreaProps().isLoading).toBe(false);

    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Second send.', []);
    });
    expect(mocks.generateResponse).toHaveBeenCalledTimes(1);
    const options = getGenerateOptions();

    await act(async () => {
      staging.resolve({ sha256: 'a'.repeat(64), byteSize: 5, mimeType: 'text/plain' });
    });
    await flushMicrotasks();

    await expect(firstSend).resolves.toBe(false);
    expect(getChatAreaProps().isLoading).toBe(true);
    expect(options.signal?.aborted).toBe(false);
    await expect(getChatAreaProps().onSendMessage('session-a', 'Third send.', []))
      .resolves.toBe(false);
    expect(mocks.generateResponse).toHaveBeenCalledTimes(1);

    await act(async () => {
      response.resolve(completedResult('Second answer.'));
    });
    await flushMicrotasks();
    expect(getChatAreaProps().isLoading).toBe(false);
    expect(getSidebarProps().sessions.find(session => session.id === 'session-a')?.messages)
      .toHaveLength(2);
  });

  it('stops a response with its unflushed partial output and ignores late completion', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage(
        'session-a',
        'Stream this.',
        []
      );
    });
    const options = getGenerateOptions();
    await act(async () => {
      options.onReasoningSummaryDelta?.('Unflushed reasoning.');
      options.onTextDelta?.('Status. ', 0, 'commentary');
      options.onTextDelta?.('Unflushed partial output.', 1, 'final_answer');
      getChatAreaProps().onStopGenerating();
    });

    const stoppedSession = getSidebarProps().sessions.find(
      session => session.id === 'session-a'
    );
    expect(options.signal?.aborted).toBe(true);
    expect(stoppedSession?.pendingRequest).toBeUndefined();
    expect(stoppedSession?.messages.at(-1)).toMatchObject({
      content: 'Status. Unflushed partial output.',
      outputMessages: [{
        content: 'Status. ',
        phase: 'commentary'
      }, {
        content: 'Unflushed partial output.',
        phase: 'final_answer'
      }],
      thinking: 'Unflushed reasoning.',
      status: 'stopped',
      modelName: 'GPT-6.3 Astra'
    });

    await act(async () => {
      response.resolve(completedResult('Late completion.'));
      await response.promise;
    });
    await flushMicrotasks();
    expect(
      getSidebarProps().sessions.find(session => session.id === 'session-a')
        ?.messages.at(-1)
    ).toMatchObject({
      content: 'Status. Unflushed partial output.',
      thinking: 'Unflushed reasoning.',
      status: 'stopped'
    });
  });

  it('prevents a late response from recreating a deleted session', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage(
        'session-a',
        'Delete before completion.',
        []
      );
    });
    await act(async () => {
      getSidebarProps().onDeleteSession(
        { stopPropagation: vi.fn() } as unknown as React.MouseEvent,
        'session-a'
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(
      getSidebarProps().sessions.some(session => session.id === 'session-a')
    ).toBe(false);
    await act(async () => {
      response.resolve(completedResult('Must stay deleted.'));
      await response.promise;
    });
    await flushMicrotasks();
    expect(
      getSidebarProps().sessions.some(session => session.id === 'session-a')
    ).toBe(false);
  });

  it('keeps other chats interactive while a deletion is still being persisted', async () => {
    const deletionSave = createDeferred<number>();
    mocks.generateResponse.mockResolvedValueOnce(
      completedResult('Started while deletion was saving.')
    );

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    mocks.writeWorkspaceState.mockReturnValueOnce(deletionSave.promise);

    await act(async () => {
      getSidebarProps().onDeleteSession(
        { stopPropagation: vi.fn() } as unknown as React.MouseEvent,
        'session-a'
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(
      getSidebarProps().sessions.some(session => session.id === 'session-a')
    ).toBe(false);
    expect(getPersistedSessionWrites()).toHaveLength(1);
    expect(container.textContent).not.toContain('Updating workspace');

    let requestStarted = false;
    await act(async () => {
      requestStarted = await getChatAreaProps().onSendMessage(
        'session-b',
        'Continue working.',
        []
      );
    });
    expect(requestStarted).toBe(true);
    expect(mocks.generateResponse).toHaveBeenCalledTimes(1);

    await act(async () => {
      deletionSave.resolve(1);
      await deletionSave.promise;
    });
    await flushMicrotasks();
  });

  it('caches generated files locally and then downloads without another API call', async () => {
    const generatedFile: GeneratedFile = {
      filename: 'result.txt',
      fileId: 'file-result',
      containerId: 'container-1',
      mimeType: 'text/plain'
    };
    mocks.generateResponse.mockResolvedValue({
      ...completedResult(),
      generatedFiles: [generatedFile]
    });

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Create a file.', []);
    });
    await flushMicrotasks();

    expect(mocks.fetchGeneratedFileContent).toHaveBeenCalledWith(
      generatedFile,
      'workspace-key',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    const cachedFile = getSidebarProps().sessions
      .find(session => session.id === 'session-a')
      ?.messages.at(-1)?.generatedFiles?.[0];
    expect(cachedFile?.localBlob).toMatchObject({
      sha256: 'a'.repeat(64),
      byteSize: 15
    });

    mocks.fetchGeneratedFileContent.mockClear();
    mocks.readLocalBlob.mockResolvedValueOnce(
      new Blob(['generated bytes'], { type: 'text/plain' })
    );
    await getChatAreaProps().onDownloadGeneratedFile(cachedFile!);
    expect(mocks.fetchGeneratedFileContent).not.toHaveBeenCalled();
  });

  it('invalidates an in-flight response before replacing the workspace', async () => {
    const response = createDeferred<GenerateResult>();
    const replacement = createSession(
      'session-restored',
      'Restored workspace'
    );
    mocks.generateResponse.mockReturnValue(response.promise);
    mocks.restoreWorkspaceArchive.mockImplementationOnce(async () => {
      mocks.loadedSessions = [replacement];
      return { revision: ++mocks.currentRevision };
    });

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage(
        'session-a',
        'Do not leak into the restored workspace.',
        []
      );
    });
    const options = getGenerateOptions();
    await act(async () => {
      await getSidebarProps().onImportData(new File(
        ['verified archive'],
        'backup.zip',
        { type: 'application/zip' }
      ));
    });
    const restoreButton = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.includes('Create recovery point'));
    expect(restoreButton).toBeDefined();
    await act(async () => {
      restoreButton?.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(options.signal?.aborted).toBe(true);
    expect(getSidebarProps().sessions).toEqual([replacement]);
    expect(getSidebarProps().undoWorkspaceAction).toBe('restore');

    await act(async () => {
      response.resolve(completedResult('Late completion.'));
      await response.promise;
    });
    await flushMicrotasks();
    expect(getSidebarProps().sessions).toEqual([replacement]);
  });

  it('leaves a stopped turn, not a streaming one, when a restore fails after invalidation', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);
    mocks.restoreWorkspaceArchive.mockRejectedValueOnce(new Error('Archive rejected.'));

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Keep my partial answer.', []);
    });
    const options = getGenerateOptions();
    await act(async () => {
      options.onTextDelta?.('Partial answer.');
      await getSidebarProps().onImportData(new File(
        ['verified archive'],
        'backup.zip',
        { type: 'application/zip' }
      ));
    });
    const restoreButton = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.includes('Create recovery point'));
    await act(async () => {
      restoreButton?.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(options.signal?.aborted).toBe(true);
    const session = getSidebarProps().sessions.find(item => item.id === 'session-a');
    expect(session?.pendingRequest).toBeUndefined();
    expect(session?.messages.at(-1)).toMatchObject({
      status: 'stopped',
      content: 'Partial answer.'
    });
    expect(getChatAreaProps().isLoading).toBe(false);

    // The next send does not inherit the stale request.
    mocks.generateResponse.mockResolvedValue(completedResult('Fresh answer.'));
    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Again.', []);
    });
    await flushMicrotasks();
    const after = getSidebarProps().sessions.find(item => item.id === 'session-a');
    expect(after?.messages.filter(message => message.status === 'streaming')).toEqual([]);
    expect(after?.messages.at(-1)).toMatchObject({ content: 'Fresh answer.' });
  });

  it('merges a selected archive immediately, reloads its revision, and exposes action-aware undo', async () => {
    const originalSessions = structuredClone(mocks.loadedSessions);
    const imported = createSession('session-imported', 'Imported workspace');
    mocks.mergeWorkspaceArchive.mockImplementationOnce(async () => {
      mocks.loadedSessions = [imported, ...originalSessions];
      return {
        revision: 42,
        recovery: {},
        counts: {
          imported: 1,
          skipped: 0,
          divergent: 0
        }
      };
    });
    mocks.undoLastWorkspaceMutation.mockImplementationOnce(async () => {
      mocks.loadedSessions = originalSessions;
    });

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    const archive = new File(['verified archive'], 'merge.zip', {
      type: 'application/zip'
    });
    await act(async () => {
      await getSidebarProps().onMergeData(archive);
    });
    await flushMicrotasks();

    expect(mocks.mergeWorkspaceArchive).toHaveBeenCalledWith(
      expect.anything(),
      archive,
      expect.objectContaining({
        filename: 'merge.zip',
        signal: expect.any(AbortSignal),
        onProgress: expect.any(Function)
      })
    );
    expect(mocks.restoreWorkspaceArchive).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Restore verified backup?');
    expect(getSidebarProps().sessions).toEqual([imported, ...originalSessions]);
    expect(getSidebarProps().undoWorkspaceAction).toBe('merge');
    expect(mocks.coordinator.publishUpdate).toHaveBeenCalledWith(42);

    await act(async () => {
      await getSidebarProps().onUndoWorkspaceMutation();
    });
    await flushMicrotasks();

    expect(mocks.undoLastWorkspaceMutation).toHaveBeenCalled();
    expect(getSidebarProps().sessions).toEqual(originalSessions);
    expect(getSidebarProps().undoWorkspaceAction).toBeNull();
  });

  it.each(['restore', 'merge'] as const)('cancels %s from the archive progress overlay', async action => {
    const mutation = createDeferred<never>();
    let signal: AbortSignal | undefined;
    const mutate = action === 'restore' ? mocks.restoreWorkspaceArchive : mocks.mergeWorkspaceArchive;
    mutate.mockImplementationOnce(
      async (_handle, _archive, options) => {
        signal = options.signal;
        options.onProgress({
          phase: 'validating',
          completedEntries: 1,
          totalEntries: 2,
          completedBytes: 5,
          totalBytes: 10
        });
        return mutation.promise;
      }
    );

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await startArchiveMutation(action);
    mocks.readWorkspaceState.mockClear();
    expect(getSidebarProps().mergeDisabled).toBe(true);
    const cancel = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'Cancel');
    expect(cancel).toBeDefined();

    await act(async () => {
      cancel?.click();
      mutation.reject(new DOMException('Cancelled', 'AbortError'));
    });
    await flushMicrotasks();
    expect(signal?.aborted).toBe(true);
    expect(window.alert).not.toHaveBeenCalled();
    expect(mocks.readWorkspaceState).not.toHaveBeenCalled();
    expect(getSidebarProps().undoWorkspaceAction).toBeNull();
    expect(getSidebarProps().mergeDisabled).toBe(false);
    expect(container.textContent).not.toContain('Validating');
  });

  it.each(['restore', 'merge'] as const)('reports %s failures without reloading the workspace', async action => {
    const mutate = action === 'restore' ? mocks.restoreWorkspaceArchive : mocks.mergeWorkspaceArchive;
    mutate.mockRejectedValueOnce(
      new Error('Archive digest mismatch.')
    );

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    const sessionsBefore = structuredClone(getSidebarProps().sessions);

    mocks.readWorkspaceState.mockClear();
    await startArchiveMutation(action);

    expect(window.alert).toHaveBeenCalledWith(
      `Workspace ${action} failed: Archive digest mismatch.`
    );
    expect(mocks.readWorkspaceState).not.toHaveBeenCalled();
    expect(getSidebarProps().sessions).toEqual(sessionsBefore);
    expect(getSidebarProps().undoWorkspaceAction).toBeNull();
  });

  it.each(['restore', 'merge'] as const)('ignores late %s completion after writer loss', async action => {
    const mutation = createDeferred<{ revision: number }>();
    const mutate = action === 'restore' ? mocks.restoreWorkspaceArchive : mocks.mergeWorkspaceArchive;
    mutate.mockReturnValueOnce(mutation.promise);
    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    await startArchiveMutation(action);
    const signal = mutate.mock.calls[0][2].signal as AbortSignal;
    await act(async () => {
      mocks.coordinator.canWrite = false;
      mocks.coordinator.currentRole = 'reader';
      mocks.coordinator.subscribeToRole.mock.calls[0][0]('reader');
    });
    await flushMicrotasks();
    const readerSessions = getSidebarProps().sessions;
    mocks.readWorkspaceState.mockClear();
    await act(async () => {
      mocks.loadedSessions = [createSession('late-mutation', 'Stale result')];
      mutation.resolve({ revision: 99 });
    });
    await flushMicrotasks();
    expect(signal.aborted).toBe(true);
    expect(mocks.readWorkspaceState).not.toHaveBeenCalled();
    expect(getSidebarProps().sessions).toEqual(readerSessions);
    expect(getSidebarProps().undoWorkspaceAction).toBeNull();
    expect(window.alert).not.toHaveBeenCalled();
  });

  it.each(['restore', 'merge'] as const)('blocks new project work while %s flushes saves', async action => {
    const save = createDeferred<number>();
    const project = createProject();
    mocks.loadedProjects = [project];
    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    mocks.writeWorkspaceState.mockReturnValueOnce(save.promise);
    await act(async () => { getSidebarProps().onNewSession(); });
    await startArchiveMutation(action);
    expect(mocks.writeWorkspaceState).toHaveBeenCalled();
    expect(mocks.restoreWorkspaceArchive).not.toHaveBeenCalled();
    expect(mocks.mergeWorkspaceArchive).not.toHaveBeenCalled();
    await act(async () => { getSidebarProps().onSelectProject(project.id); });
    await act(async () => {
      getProjectHomeProps().onAddSources([new File(['source'], 'source.txt')]);
    });
    await flushMicrotasks();
    expect(mocks.projectSourceReconcile).not.toHaveBeenCalled();
    expect(mocks.projectSourceIngest).not.toHaveBeenCalled();
    expect(mocks.storeLocalBlob).not.toHaveBeenCalled();
    await act(async () => { save.resolve(2); });
    await flushMicrotasks();
    const mutate = action === 'restore' ? mocks.restoreWorkspaceArchive : mocks.mergeWorkspaceArchive;
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(getSidebarProps().undoWorkspaceAction).toBe(action);
  });

  it('disables merge while a response is active', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Keep working.', []);
    });
    expect(getSidebarProps().mergeDisabled).toBe(true);
    await act(async () => {
      await getSidebarProps().onMergeData(new File(
        ['verified archive'],
        'merge.zip',
        { type: 'application/zip' }
      ));
    });
    expect(mocks.mergeWorkspaceArchive).not.toHaveBeenCalled();

    await act(async () => {
      response.resolve(completedResult());
      await response.promise;
    });
    await flushMicrotasks();
    expect(getSidebarProps().mergeDisabled).toBe(false);
  });

  it('disables merge in a reader tab', async () => {
    mocks.coordinator.canWrite = false;
    mocks.coordinator.currentRole = 'reader';

    await renderApp();
    await finishInitialization();

    expect(getSidebarProps().mergeDisabled).toBe(true);
    await act(async () => {
      await getSidebarProps().onMergeData(new File(
        ['verified archive'],
        'merge.zip',
        { type: 'application/zip' }
      ));
    });
    expect(mocks.mergeWorkspaceArchive).not.toHaveBeenCalled();
  });

  it('keeps Electron writable, resynchronizes revision, and succeeds on retry after a revision conflict', async () => {
    window.electronAPI = createElectronBridgeMock();
    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    let trackedRevision = mocks.currentRevision;
    let diskRevision = mocks.currentRevision + 1;
    mocks.synchronizeWorkspaceRevision.mockImplementation(async () => {
      trackedRevision = diskRevision;
      mocks.currentRevision = diskRevision;
      return diskRevision;
    });
    mocks.writeWorkspaceState.mockImplementation(async () => {
      if (trackedRevision !== diskRevision) {
        throw new mocks.WorkspaceRevisionConflictError(
          `Expected revision ${trackedRevision}, found ${diskRevision}.`
        );
      }
      diskRevision += 1;
      trackedRevision = diskRevision;
      mocks.currentRevision = diskRevision;
      return diskRevision;
    });

    await act(async () => {
      getSidebarProps().onNewProject();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await flushMicrotasks();

    expect(container.textContent).not.toContain(
      'This workspace is open for editing in another tab.'
    );
    expect(mocks.coordinator.relinquishWriter).not.toHaveBeenCalled();
    expect(mocks.synchronizeWorkspaceRevision).toHaveBeenCalled();
    const retry = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent?.includes('Retry now')
    );
    expect(retry?.disabled).toBe(false);

    await act(async () => retry?.click());
    await flushMicrotasks();

    expect(container.textContent).not.toContain('Workspace changes are not saved:');
    expect(mocks.writeWorkspaceState).toHaveBeenCalledTimes(2);
  });

  it('flushes unrendered output on browser unload with the real workspace coordinator', async () => {
    const { WorkspaceCoordinator } = await vi.importActual<
      typeof import('./services/workspaceSync')
    >('./services/workspaceSync');
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('navigator', {
      locks: {
        request: (_name: string, _options: LockOptions, callback: LockGrantedCallback<void>) => (
          Promise.resolve(callback({ name: 'workspace', mode: 'exclusive' } as Lock))
        )
      }
    });
    const coordinator = await WorkspaceCoordinator.create();
    mocks.createCoordinator.mockResolvedValue(coordinator);
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);
    await renderApp();
    await finishInitialization();
    await drainInitialSaves();
    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Reload while streaming.', []);
    });
    await flushMicrotasks();
    mocks.writeWorkspaceState.mockClear();
    await act(async () => {
      getGenerateOptions().onTextDelta?.('Final checkpoint.');
      window.dispatchEvent(new Event('beforeunload'));
      window.dispatchEvent(new Event('pagehide'));
    });
    await flushMicrotasks();

    expect(coordinator.canWrite).toBe(true);
    expect(getPersistedSessionWrites().at(-1)?.find(session => session.id === 'session-a')
      ?.messages.at(-1)).toMatchObject({ content: 'Final checkpoint.', status: 'streaming' });
    await act(async () => {
      response.resolve(completedResult('Finished.'));
      await response.promise;
    });
  });

  it.each(['success', 'save failure', 'cancel'] as const)(
    'waits for project upload and durable remote IDs on Electron close: %s',
    async outcome => {
      const upload = createDeferred<void>();
      const save = createDeferred<number>();
      let requestClose: (() => void) | undefined;
      const confirmClose = vi.fn();
      const cancelClose = vi.fn();
      window.electronAPI = createElectronBridgeMock({
        onCloseRequested: callback => { requestClose = callback; return vi.fn(); },
        confirmClose, cancelClose
      });
      const project = createProject();
      mocks.loadedProjects = [project];
      mocks.projectSourceIngest.mockImplementation(async ({ state, source, persist }) => {
        await upload.promise;
        const next: ProjectRemoteState = {
          ...state,
          indexes: {
            [project.id]: {
              projectId: project.id,
              apiKeyFingerprint: 'fingerprint',
              vectorStoreId: 'vector-close',
              status: 'ready', usageBytes: 5,
              files: { [source.id]: {
                projectSourceId: source.id, status: 'ready', openaiFileId: 'file-close'
              } }
            }
          }
        };
        await persist(next);
        return next;
      });
      await renderApp();
      await finishInitialization();
      await drainInitialSaves();
      await act(async () => getSidebarProps().onSelectProject(project.id));
      await flushMicrotasks();
      await act(async () => getProjectHomeProps().onAddSources([
        new File(['notes'], 'notes.txt', { type: 'text/plain' })
      ]));
      await flushMicrotasks(24);
      expect(mocks.projectSourceIngest).toHaveBeenCalledOnce();

      await act(async () => requestClose?.());
      await flushMicrotasks();
      expect(confirmClose).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Finishing project work');
      await act(async () => getProjectHomeProps().onAddSources([
        new File(['extra'], 'extra.txt', { type: 'text/plain' })
      ]));
      expect(getProjectHomeProps().project.sources).toHaveLength(1);

      if (outcome === 'cancel') {
        await act(async () => {
          Array.from(container.querySelectorAll('button'))
            .find(button => button.textContent === 'Keep working')?.click();
        });
        expect(cancelClose).toHaveBeenCalledOnce();
      }
      mocks.writeWorkspaceState.mockImplementationOnce(() => save.promise);
      await act(async () => upload.resolve());
      await flushMicrotasks();
      expect(mocks.writeWorkspaceState).toHaveBeenLastCalledWith(
        expect.anything(), expect.objectContaining({
          projectRemoteState: expect.objectContaining({
            indexes: expect.objectContaining({ [project.id]: expect.objectContaining({
              vectorStoreId: 'vector-close'
            }) })
          })
        })
      );
      expect(confirmClose).not.toHaveBeenCalled();
      await act(async () => {
        if (outcome === 'save failure') save.reject(new Error('Remote IDs not saved.'));
        else save.resolve(10);
      });
      await flushMicrotasks(24);

      if (outcome === 'success') {
        expect(confirmClose).toHaveBeenCalledOnce();
      } else {
        expect(confirmClose).not.toHaveBeenCalled();
        if (outcome === 'save failure') {
          // Batch ingestion handles individual failures; close must still see the failed save.
          expect(container.querySelector('[role="alertdialog"]')?.textContent)
            .toContain('Remote IDs not saved.');
          await act(async () => {
            Array.from(container.querySelectorAll('[role="alertdialog"] button'))
              .find(button => button.textContent?.trim() === 'Retry')
              ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          });
          await flushMicrotasks();
          expect(confirmClose).not.toHaveBeenCalled();
        } else {
          await act(async () => getProjectHomeProps().onAddSources([
            new File(['more'], 'more.txt', { type: 'text/plain' })
          ]));
          await flushMicrotasks(24);
          expect(getProjectHomeProps().project.sources).toHaveLength(2);
        }
      }
    }
  );

  it('checkpoints partial output and saves it before confirming Electron close', async () => {
    const response = createDeferred<GenerateResult>();
    const save = createDeferred<number>();
    let requestClose: (() => void) | undefined;
    const confirmClose = vi.fn();
    window.electronAPI = createElectronBridgeMock({
      onCloseRequested: callback => {
        requestClose = callback;
        return vi.fn();
      },
      confirmClose
    });
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage(
        'session-a',
        'Close while streaming.',
        []
      );
    });
    const options = getGenerateOptions();
    await act(async () => {
      options.onTextDelta?.('Saved before close.');
    });
    mocks.writeWorkspaceState.mockImplementationOnce(() => save.promise);

    await act(async () => {
      requestClose?.();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(confirmClose).not.toHaveBeenCalled();
    expect(options.signal?.aborted).toBe(true);
    expect(getPersistedSessionWrites()).toHaveLength(1);
    const closingSessions = getPersistedSessionWrites()[0];
    expect(
      closingSessions.find(session => session.id === 'session-a')
        ?.messages.at(-1)
    ).toMatchObject({
      content: 'Saved before close.',
      status: 'stopped'
    });

    await act(async () => {
      save.resolve(10);
      await save.promise;
    });
    await flushMicrotasks();
    expect(confirmClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      response.resolve(completedResult('Late completion.'));
      await response.promise;
    });
  });

  it('preserves the internal recovery archive if permanent project deletion fails before commit', async () => {
    const project = projectFixture({ id: 'project-fail-delete', name: 'Keep Me' });
    mocks.loadedProjects = [project];
    mocks.loadedSessions = [
      { ...createSession('session-project', 'Project Chat'), projectId: project.id },
      createSession('session-standalone', 'Standalone Chat')
    ];

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks();
    mocks.writeWorkspaceState.mockRejectedValueOnce(new Error('Disk full before commit.'));

    await act(async () => {
      getProjectHomeProps().onDeleteProject();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(mocks.clearInternalRecoveryArchive).not.toHaveBeenCalled();
    expect(getSidebarProps().projects.map(item => item.id)).toEqual([project.id]);
    expect(getSidebarProps().sessions.some(session => session.projectId === project.id)).toBe(true);
    expect(getProjectHomeProps().error).toContain('Disk full before commit.');
  });

  it('reconciles UI state, clears the recovery archive, and retries the second manifest publish until both slots reflect project deletion', async () => {
    const project = projectFixture({ id: 'project-partial', name: 'Partial Delete' });
    mocks.loadedProjects = [project];
    mocks.loadedSessions = [
      createSession('session-standalone', 'Standalone Chat'),
      { ...createSession('session-project', 'Project Chat'), projectId: project.id }
    ];

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks();
    mocks.writeWorkspaceState.mockClear();
    mocks.writeWorkspaceState
      .mockImplementationOnce(async () => {
        mocks.currentRevision = 9;
        throw new mocks.PartialWorkspacePublishError(9, new Error('Second slot write failed.'));
      })
      .mockRejectedValueOnce(new Error('Second slot still unavailable.'))
      .mockImplementationOnce(async () => {
        mocks.currentRevision = 10;
        return 10;
      });

    await act(async () => {
      getProjectHomeProps().onDeleteProject();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(mocks.clearInternalRecoveryArchive).toHaveBeenCalledTimes(1);
    expect(mocks.coordinator.publishUpdate).toHaveBeenCalledWith(9);
    expect(getSidebarProps().projects).toEqual([]);
    expect(getSidebarProps().sessions.some(session => session.projectId === project.id)).toBe(false);

    // First queued retry fails -> surfaces global save-failure alert with Retry now.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await flushMicrotasks();
    expect(mocks.writeWorkspaceState).toHaveBeenCalledTimes(2);
    expect(mocks.writeWorkspaceState).toHaveBeenLastCalledWith(expect.anything(), {});
    expect(container.textContent).toContain('Second slot still unavailable.');

    // Automatic retry succeeds -> republishes rev 10 to overwrite the fallback slot and clears banner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await flushMicrotasks();
    expect(mocks.writeWorkspaceState).toHaveBeenCalledTimes(3);
    expect(mocks.writeWorkspaceState).toHaveBeenLastCalledWith(expect.anything(), {});
    expect(mocks.coordinator.publishUpdate).toHaveBeenCalledWith(10);
    expect(container.textContent).not.toContain('Workspace changes are not saved:');

    // Once synced, no further redundant retries run.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await flushMicrotasks();
    expect(mocks.writeWorkspaceState).toHaveBeenCalledTimes(3);
  });

  it('passes all workspace projects to reconcile and retries persisted transient failures on reopen without retrying terminal failures', async () => {
    const transientSource: ProjectSource = {
      id: 'source-transient',
      name: 'notes.txt',
      mimeType: 'text/plain',
      byteSize: 5,
      localBlob: { sha256: 'c'.repeat(64), byteSize: 5, mimeType: 'text/plain' },
      capability: 'file_search',
      addedAt: 1
    };
    const terminalSource: ProjectSource = {
      id: 'source-terminal',
      name: 'bad.txt',
      mimeType: 'text/plain',
      byteSize: 3,
      localBlob: { sha256: 'd'.repeat(64), byteSize: 3, mimeType: 'text/plain' },
      capability: 'file_search',
      addedAt: 2
    };
    const project = projectFixture({
      id: 'project-open',
      name: 'Open Project',
      sources: [transientSource, terminalSource]
    });
    const otherProject = projectFixture({ id: 'project-other', name: 'Other Project' });
    const keyFingerprint = fingerprintApiKey('workspace-key');
    mocks.loadedProjects = [project, otherProject];
    mocks.readLocalBlob.mockResolvedValue(new Blob(['notes'], { type: 'text/plain' }));
    mocks.projectSourceReconcile
      .mockRejectedValueOnce(new Error('Service unavailable.'))
      .mockImplementation(async (_projects: Project[], state: ProjectRemoteState) => state);

    let transientAttempts = 0;
    let terminalAttempts = 0;
    mocks.projectSourceIngest.mockImplementation(async ({
      state,
      source: uploaded,
      persist
    }: {
      state: ProjectRemoteState;
      source: ProjectSource;
      persist: (next: ProjectRemoteState) => Promise<void>;
    }) => {
      const existingIndex = state.indexes[project.id] || {
        projectId: project.id,
        apiKeyFingerprint: keyFingerprint,
        vectorStoreId: 'vector-1',
        status: 'ready' as const,
        usageBytes: 5,
        files: {}
      };
      if (uploaded.id === transientSource.id) {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          const failedState: ProjectRemoteState = {
            ...state,
            indexes: {
              ...state.indexes,
              [project.id]: {
                ...existingIndex,
                files: {
                  ...existingIndex.files,
                  [uploaded.id]: {
                    projectSourceId: uploaded.id,
                    status: 'failed',
                    lastError: 'Transient upload failure.',
                    lastErrorKind: 'retryable'
                  }
                }
              }
            }
          };
          await persist(failedState);
          throw new ProjectSourceServiceError('Transient upload failure.', 'retryable', 503);
        }
        const readyState: ProjectRemoteState = {
          ...state,
          indexes: {
            ...state.indexes,
            [project.id]: {
              ...existingIndex,
              files: {
                ...existingIndex.files,
                [uploaded.id]: {
                  projectSourceId: uploaded.id,
                  openaiFileId: 'file-1',
                  status: 'ready'
                }
              }
            }
          }
        };
        await persist(readyState);
        return readyState;
      }

      terminalAttempts += 1;
      const terminalFailedState: ProjectRemoteState = {
        ...state,
        indexes: {
          ...state.indexes,
          [project.id]: {
            ...existingIndex,
            files: {
              ...existingIndex.files,
              [uploaded.id]: {
                projectSourceId: uploaded.id,
                status: 'failed',
                lastError: 'Unsupported format.',
                lastErrorKind: 'unsupported_format'
              }
            }
          }
        }
      };
      await persist(terminalFailedState);
      throw new ProjectSourceServiceError('Unsupported format.', 'unsupported_format', 400);
    });

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    // First open: reconcile throws transiently -> must remain retryable.
    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks(12);
    expect(mocks.projectSourceReconcile).toHaveBeenCalledTimes(1);
    expect(mocks.projectSourceReconcile).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: project.id })],
      expect.anything(),
      expect.any(String),
      expect.any(Function),
      [
        expect.objectContaining({ id: project.id }),
        expect.objectContaining({ id: otherProject.id })
      ]
    );

    // Switch away and reopen: reconcile runs again; both sources run and persist
    // failed records (one retryable, one terminal).
    await act(async () => {
      getSidebarProps().onSelectSession('session-a');
    });
    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks(36);
    expect(mocks.projectSourceReconcile).toHaveBeenCalledTimes(2);
    expect(transientAttempts).toBe(1);
    expect(terminalAttempts).toBe(1);

    // Switch away and reopen a third time: only the persisted retryable failure
    // is retried (succeeding and caching dedupeKey); the terminal failure is skipped.
    await act(async () => {
      getSidebarProps().onSelectSession('session-a');
    });
    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks(36);
    expect(mocks.projectSourceReconcile).toHaveBeenCalledTimes(3);
    expect(transientAttempts).toBe(2);
    expect(terminalAttempts).toBe(1);

    // Fourth open: no retryable failures remain, so dedupeKey prevents redundant reconciliation.
    await act(async () => {
      getSidebarProps().onSelectSession('session-a');
    });
    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await flushMicrotasks(12);
    expect(mocks.projectSourceReconcile).toHaveBeenCalledTimes(3);
  });

  it('skips startup and post-restore writes when loaded workspace state is clean', async () => {
    const cleanSettings = {
      theme: 'dark' as const,
      apiKey: 'workspace-key',
      lastActiveSessionId: 'session-a'
    };
    mocks.readWorkspaceState.mockImplementation(async () => ({
      sessions: mocks.loadedSessions,
      settings: cleanSettings,
      instructions: mocks.loadedInstructions,
      projects: mocks.loadedProjects,
      projectRemoteState: mocks.loadedProjectRemoteState
    }));

    await renderApp();
    await finishInitialization();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await flushMicrotasks();
    expect(mocks.writeWorkspaceState).not.toHaveBeenCalled();

    // Post-restore reload of clean workspace state also writes zero extra generations.
    mocks.restoreWorkspaceArchive.mockResolvedValue({
      revision: mocks.currentRevision + 1
    });
    await startArchiveMutation('restore');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await flushMicrotasks();
    expect(mocks.writeWorkspaceState).not.toHaveBeenCalled();
  });

  it('persists only mutated slices on startup when recovery or settings repair occurs', async () => {
    mocks.loadedSessions[0].pendingRequest = {
      id: 'req-interrupted',
      userMessageId: 'u1',
      assistantMessageId: 'a1',
      createdAt: 1
    };
    mocks.loadedSessions[0].messages = [
      { id: 'u1', requestId: 'req-interrupted', role: 'user', content: 'Hi', timestamp: 1 },
      {
        id: 'a1',
        requestId: 'req-interrupted',
        role: 'assistant',
        content: '',
        status: 'streaming',
        modelName: 'GPT-6.2 Astra',
        timestamp: 1
      }
    ];
    const danglingSettings = {
      theme: 'dark' as const,
      apiKey: 'workspace-key',
      lastActiveSessionId: 'deleted-session'
    };
    mocks.readWorkspaceState.mockImplementation(async () => ({
      sessions: mocks.loadedSessions,
      settings: danglingSettings,
      instructions: mocks.loadedInstructions,
      projects: mocks.loadedProjects,
      projectRemoteState: mocks.loadedProjectRemoteState
    }));

    await renderApp();
    await finishInitialization();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    await flushMicrotasks();

    const writtenKeys = mocks.writeWorkspaceState.mock.calls.flatMap(call => Object.keys(call[1]));
    expect(writtenKeys).toContain('sessions');
    expect(writtenKeys).toContain('settings');
    expect(writtenKeys).not.toContain('instructions');
    expect(writtenKeys).not.toContain('projects');
    expect(writtenKeys).not.toContain('projectRemoteState');
  });

  it('does not write an extra projectRemoteState generation after persistRemoteState commits during reconcile', async () => {
    const project = createProject('project-reconcile-no-dup');
    mocks.loadedProjects = [project];
    mocks.projectSourceReconcile.mockImplementation(async (
      _projects: Project[],
      state: ProjectRemoteState,
      _fingerprint: string,
      persist: (next: ProjectRemoteState) => Promise<void>
    ) => {
      const updated: ProjectRemoteState = {
        ...state,
        indexes: {
          [project.id]: {
            projectId: project.id,
            apiKeyFingerprint: 'fp',
            status: 'ready',
            usageBytes: 128,
            files: {}
          }
        }
      };
      await persist(updated);
      return updated;
    });

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      getSidebarProps().onSelectProject(project.id);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    await flushMicrotasks();

    expect(mocks.writeWorkspaceState).toHaveBeenCalledTimes(1);
    expect(mocks.writeWorkspaceState.mock.calls[0][1]).toHaveProperty('projectRemoteState');
  });

  it('enables uncached generated-file downloads in ChatArea when only a compiled local key is present', async () => {
    mocks.apiKey = '';
    mocks.bundledApiKey = 'bundled-env-key';

    await renderApp();
    await finishInitialization();

    expect(getChatAreaProps().apiKey).toBe('bundled-env-key');
    expect(getSidebarProps().apiKey).toBe('');
  });

  it('registers manual workspace export in the operation registry so workspace invalidation aborts it', async () => {
    const archiveDeferred = createDeferred<Blob>();
    let capturedSignal: AbortSignal | undefined;
    mocks.createWorkspaceArchive.mockImplementation((
      _snapshot: unknown,
      options?: { signal?: AbortSignal }
    ) => {
      capturedSignal = options?.signal;
      return archiveDeferred.promise;
    });

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    let exportPromise!: Promise<void>;
    await act(async () => {
      exportPromise = getSidebarProps().onExportData();
    });
    await flushMicrotasks();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // Demoting to reader invalidates workspace operations, which must abort the export.
    await act(async () => {
      mocks.coordinator.canWrite = false;
      mocks.coordinator.currentRole = 'reader';
      mocks.coordinator.subscribeToRole.mock.calls[0][0]('reader');
    });
    expect(capturedSignal?.aborted).toBe(true);

    archiveDeferred.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    await act(async () => {
      await exportPromise;
    });
    expect(window.alert).not.toHaveBeenCalled();
  });

  it('clears a deleted system instruction ID from all sessions in memory, not just the active chat', async () => {
    mocks.loadedInstructions = [{ id: 'inst-1', title: 'Concise', content: 'Be brief.' }];
    mocks.loadedSessions = [
      sessionFixture({
        id: 'session-a',
        title: 'Active',
        config: chatConfig({ systemInstructionId: 'inst-1' })
      }),
      sessionFixture({
        id: 'session-b',
        title: 'Inactive',
        config: chatConfig({ systemInstructionId: 'inst-1' })
      })
    ];

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      mocks.configPanelProps!.onDeleteSystemInstruction('inst-1');
    });
    await flushMicrotasks();

    const sidebarSessions = getSidebarProps().sessions;
    expect(sidebarSessions.find(s => s.id === 'session-a')?.config.systemInstructionId).toBeUndefined();
    expect(sidebarSessions.find(s => s.id === 'session-b')?.config.systemInstructionId).toBeUndefined();
  });

  it('keeps an interrupted stream savable when text arrives across more than 1,000 distinct output indices', async () => {
    const response = createDeferred<GenerateResult>();
    mocks.generateResponse.mockReturnValue(response.promise);

    await renderApp();
    await finishInitialization();
    await drainInitialSaves();

    await act(async () => {
      await getChatAreaProps().onSendMessage('session-a', 'Many outputs.', []);
    });
    const options = getGenerateOptions();
    await act(async () => {
      for (let index = 0; index <= MAX_OUTPUT_MESSAGES_PER_MESSAGE; index += 1) {
        options.onTextDelta?.(`chunk-${index};`, index, 'final_answer');
      }
      response.reject(new Error('Stream disconnected.'));
    });
    await flushMicrotasks(12);

    const persistedSessions = getPersistedSessionWrites().at(-1);
    expect(persistedSessions).toBeDefined();
    expect(() => parseStoredSessions(persistedSessions)).not.toThrow();

    const failedAssistant = persistedSessions
      ?.find(session => session.id === 'session-a')
      ?.messages.at(-1);
    expect(failedAssistant).toMatchObject({
      role: 'assistant',
      status: 'error'
    });
    expect(failedAssistant?.outputMessages).toBeUndefined();
    expect(failedAssistant?.content).toContain('chunk-0;');
    expect(failedAssistant?.content).toContain(`chunk-${MAX_OUTPUT_MESSAGES_PER_MESSAGE};`);
    expect(failedAssistant?.content).toContain('Error: Stream disconnected.');
  });

  it.each(['createWritable', 'write'] as const)(
    'aborts the writable stream and skips close when manual export is cancelled during %s',
    async cancelPhase => {
      const originalShowSaveFilePicker = (window as typeof window & {
        showSaveFilePicker?: unknown;
      }).showSaveFilePicker;
      const createWritableDeferred = createDeferred<{
        write: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        abort: ReturnType<typeof vi.fn>;
      }>();
      const writeDeferred = createDeferred<void>();
      const writable = {
        write: vi.fn(() => writeDeferred.promise),
        close: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined)
      };
      const fileHandle = {
        createWritable: vi.fn(() => (
          cancelPhase === 'createWritable'
            ? createWritableDeferred.promise
            : Promise.resolve(writable)
        ))
      };
      Object.defineProperty(window, 'showSaveFilePicker', {
        configurable: true,
        writable: true,
        value: vi.fn(async () => fileHandle)
      });

      mocks.inspectWorkspaceArchive.mockResolvedValueOnce({
        manifest: {
          createdAt: 1,
          backupId: 'backup-test'
        },
        preview: {
          backupId: 'backup-test',
          reason: 'manual',
          appVersion: '1.2.0',
          createdAt: 1,
          workspaceRevision: 1,
          counts: {
            sessions: 1,
            messages: 0,
            attachments: 0,
            generatedFiles: 0,
            cachedGeneratedFiles: 0
          },
          uncachedGeneratedFileCount: 0,
          archiveBytes: 10,
          uncompressedBytes: 10,
          sha256: '0'.repeat(64)
        }
      });

      mocks.createWorkspaceArchive.mockImplementation(async (
        _snapshot: unknown,
        options?: { onProgress?: (progress: {
          phase: 'preparing' | 'validating';
          completedEntries: number;
          totalEntries: number;
          completedBytes: number;
          totalBytes: number;
        }) => void }
      ) => {
        options?.onProgress?.({
          phase: 'preparing',
          completedEntries: 1,
          totalEntries: 1,
          completedBytes: 10,
          totalBytes: 10
        });
        return new Blob(['zip-bytes'], { type: 'application/zip' });
      });

      try {
        await renderApp();
        await finishInitialization();
        await drainInitialSaves();

        let exportPromise!: Promise<void>;
        await act(async () => {
          exportPromise = getSidebarProps().onExportData();
        });
        await flushMicrotasks(12);

        if (cancelPhase === 'createWritable') {
          expect(fileHandle.createWritable).toHaveBeenCalledTimes(1);
          expect(writable.write).not.toHaveBeenCalled();
        } else {
          expect(writable.write).toHaveBeenCalledTimes(1);
        }

        const cancelButton = Array.from(container.querySelectorAll('button'))
          .find(button => button.textContent?.trim() === 'Cancel');
        expect(cancelButton).toBeDefined();
        await act(async () => {
          cancelButton?.click();
        });

        await act(async () => {
          if (cancelPhase === 'createWritable') {
            createWritableDeferred.resolve(writable);
          } else {
            writeDeferred.resolve();
          }
          await exportPromise;
        });

        expect(writable.abort).toHaveBeenCalledTimes(1);
        expect(writable.close).not.toHaveBeenCalled();
        if (cancelPhase === 'createWritable') {
          expect(writable.write).not.toHaveBeenCalled();
        }
        expect(window.alert).not.toHaveBeenCalled();
      } finally {
        if (originalShowSaveFilePicker === undefined) {
          delete (window as typeof window & { showSaveFilePicker?: unknown }).showSaveFilePicker;
        } else {
          Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true,
            writable: true,
            value: originalShowSaveFilePicker
          });
        }
      }
    }
  );
});
