import OpenAI from 'openai';
import {
  Project,
  ProjectRemoteFile,
  ProjectRemoteIndex,
  ProjectRemoteState,
  ProjectSource,
  ProjectSourceErrorKind,
  RemoteCleanupTombstone,
  ResolvedProjectContext
} from '../types';
import { sha256Text } from './contentAddressing';
import { getOpenAIErrorDetails } from './openaiService';
import { MAX_INDEXED_USAGE_BYTES } from '../utils/projectSources';

export type { ProjectSourceErrorKind };

export class ProjectSourceServiceError extends Error {
  constructor(
    message: string,
    readonly kind: ProjectSourceErrorKind,
    readonly status?: number
  ) {
    super(message);
    this.name = 'ProjectSourceServiceError';
  }
}

type ProjectSourceClient = Pick<OpenAI, 'files' | 'vectorStores'>;
type PersistRemoteState = (state: ProjectRemoteState) => Promise<void>;
const INDEXED_USAGE_LIMIT_MESSAGE = 'Indexing would exceed the 900 MiB application limit.';

const cloneState = (state: ProjectRemoteState): ProjectRemoteState => (
  JSON.parse(JSON.stringify(state)) as ProjectRemoteState
);

// Builds a registry record without undefined keys; errors are bounded to the
// schema's short-text limit.
const remoteFile = (
  projectSourceId: string,
  status: ProjectRemoteFile['status'],
  fields: {
    openaiFileId?: string;
    indexedUsageBytes?: number;
    lastError?: string;
    lastErrorKind?: ProjectSourceErrorKind;
  } = {}
): ProjectRemoteFile => ({
  projectSourceId,
  status,
  ...(fields.openaiFileId === undefined ? {} : { openaiFileId: fields.openaiFileId }),
  ...(fields.indexedUsageBytes === undefined ? {} : { indexedUsageBytes: fields.indexedUsageBytes }),
  ...(fields.lastError === undefined ? {} : { lastError: fields.lastError.slice(0, 4096) }),
  ...(status === 'failed' && fields.lastErrorKind !== undefined
    ? { lastErrorKind: fields.lastErrorKind }
    : {})
});

// A vector store deleted server-side leaves its project disconnected with no
// usage; its search sources must be re-added before they are searchable again.
// Analysis files live outside the store and stay usable. When the project is
// unknown every file is failed, since capabilities are not part of the registry.
const searchSourceIds = (
  index: ProjectRemoteIndex,
  projects: Project[]
): string[] => {
  const project = projects.find(item => item.id === index.projectId);
  if (!project) return Object.keys(index.files);
  return project.sources
    .filter(source => source.capability === 'file_search')
    .map(source => source.id);
};

const disconnectMissingVectorStore = (
  index: ProjectRemoteIndex,
  sourceIds: string[]
): void => {
  index.status = 'disconnected';
  delete index.vectorStoreId;
  index.usageBytes = 0;
  index.lastVerifiedAt = Date.now();
  sourceIds.forEach(sourceId => {
    const file = index.files[sourceId];
    if (!file) return;
    index.files[sourceId] = remoteFile(sourceId, 'failed', {
      openaiFileId: file.openaiFileId,
      indexedUsageBytes: file.indexedUsageBytes,
      lastError: 'The project search index is unavailable; retry this source.'
    });
  });
};

export const classifyProjectSourceError = (
  error: unknown
): ProjectSourceServiceError => {
  if (error instanceof ProjectSourceServiceError) return error;
  const details = getOpenAIErrorDetails(error);
  const normalized = `${details.code || ''} ${details.message}`.toLowerCase();
  let kind: ProjectSourceErrorKind = 'terminal';
  if (details.status === 401 || details.status === 403) kind = 'authentication';
  else if (details.status === 429 || normalized.includes('quota')) kind = 'quota';
  else if (
    normalized.includes('unsupported_file') ||
    normalized.includes('unsupported file') ||
    normalized.includes('invalid_file')
  ) kind = 'unsupported_format';
  else if (
    details.status === undefined ||
    details.status >= 500 ||
    details.status === 408 ||
    details.status === 409
  ) kind = 'retryable';
  return new ProjectSourceServiceError(details.message, kind, details.status);
};

export const isAlreadyDeletedError = (error: unknown): boolean => (
  getOpenAIErrorDetails(error).status === 404
);

export const fingerprintApiKey = (apiKey: string): string => sha256Text(apiKey);

export const createEmptyProjectRemoteState = (): ProjectRemoteState => ({
  indexes: {},
  cleanupTombstones: []
});

export const createSourceCleanupTombstone = (
  projectId: string,
  projectSourceId: string,
  index: ProjectRemoteIndex | undefined
): RemoteCleanupTombstone | null => {
  const remoteFile = index?.files[projectSourceId];
  if (!index || !remoteFile?.openaiFileId) return null;
  return {
    id: crypto.randomUUID(),
    projectId,
    projectSourceId,
    apiKeyFingerprint: index.apiKeyFingerprint,
    openaiFileIds: [remoteFile.openaiFileId],
    createdAt: Date.now()
  };
};

export const createProjectCleanupTombstone = (
  projectId: string,
  index: ProjectRemoteIndex | undefined
): RemoteCleanupTombstone | null => {
  if (!index) return null;
  const openaiFileIds = Object.values(index.files)
    .flatMap(file => file.openaiFileId ? [file.openaiFileId] : []);
  if (openaiFileIds.length === 0 && !index.vectorStoreId) return null;
  return {
    id: crypto.randomUUID(),
    projectId,
    apiKeyFingerprint: index.apiKeyFingerprint,
    openaiFileIds: [...new Set(openaiFileIds)],
    ...(index.vectorStoreId ? { vectorStoreId: index.vectorStoreId } : {}),
    createdAt: Date.now()
  };
};

const createRemoteIndex = (
  projectId: string,
  apiKeyFingerprint: string
): ProjectRemoteIndex => ({
  projectId,
  apiKeyFingerprint,
  status: 'disconnected',
  usageBytes: 0,
  files: {}
});

export const resolveProjectContext = (
  project: Project,
  state: ProjectRemoteState,
  apiKey: string
): ResolvedProjectContext => {
  const index = state.indexes[project.id];
  const fingerprint = apiKey ? fingerprintApiKey(apiKey) : '';
  const matchesKey = Boolean(index && index.apiKeyFingerprint === fingerprint);
  const readySearchSources = project.sources.filter(source => (
    source.capability === 'file_search' &&
    matchesKey &&
    index?.files[source.id]?.status === 'ready'
  ));
  const analysisFiles = project.sources.flatMap(source => {
    const remoteFile = index?.files[source.id];
    return source.capability === 'code_interpreter' &&
      matchesKey &&
      remoteFile?.status === 'ready' &&
      remoteFile.openaiFileId
      ? [remoteFile.openaiFileId]
      : [];
  });
  const sourceIdByFileId = Object.fromEntries(
    project.sources.flatMap(source => {
      const fileId = index?.files[source.id]?.openaiFileId;
      return fileId ? [[fileId, source.id]] : [];
    })
  );
  return {
    projectId: project.id,
    instructions: project.instructions,
    ...(readySearchSources.length > 0 && index?.status === 'ready' && index.vectorStoreId
      ? { vectorStoreId: index.vectorStoreId }
      : {}),
    analysisFileIds: analysisFiles,
    searchSourceIds: readySearchSources.map(source => source.id),
    sourceIdByFileId
  };
};

export const getProjectSourceAvailability = (
  project: Project,
  state: ProjectRemoteState,
  apiKey: string
): { expected: boolean; ready: boolean; reason?: string } => {
  const automatic = project.sources.filter(source => (
    source.capability !== 'direct_attachment'
  ));
  if (automatic.length === 0) return { expected: false, ready: true };
  if (!apiKey) return { expected: true, ready: false, reason: 'API key is missing.' };
  const index = state.indexes[project.id];
  if (!index) return { expected: true, ready: false, reason: 'Sources need indexing.' };
  if (index.apiKeyFingerprint !== fingerprintApiKey(apiKey)) {
    return {
      expected: true,
      ready: false,
      reason: 'Sources are bound to a different API key.'
    };
  }
  const unavailable = automatic.find(source => index.files[source.id]?.status !== 'ready');
  if (unavailable) {
    const status = index.files[unavailable.id]?.status || 'needs indexing';
    return { expected: true, ready: false, reason: `${unavailable.name}: ${status}.` };
  }
  if (
    automatic.some(source => source.capability === 'file_search') &&
    (!index.vectorStoreId || index.status !== 'ready')
  ) {
    return {
      expected: true,
      ready: false,
      reason: 'The project search index is unavailable.'
    };
  }
  return { expected: true, ready: true };
};

export const getAutoIndexableProjectSources = (
  project: Project,
  state: ProjectRemoteState,
  apiKeyFingerprint: string
): ProjectSource[] => {
  const index = state.indexes[project.id];
  if (index && index.apiKeyFingerprint !== apiKeyFingerprint) {
    return [];
  }
  return project.sources.filter(source => {
    if (source.capability === 'direct_attachment') return false;
    const file = index?.files[source.id];
    if (!file) return true;
    return file.status === 'failed' && file.lastErrorKind === 'retryable';
  });
};

export class ProjectSourceService {
  private readonly client: ProjectSourceClient;

  constructor(
    apiKey: string,
    client?: ProjectSourceClient
  ) {
    this.client = client || new OpenAI({
      apiKey,
      dangerouslyAllowBrowser: true,
      maxRetries: 0,
      timeout: 30 * 60 * 1000
    });
  }

  private async publish(
    state: ProjectRemoteState,
    persist: PersistRemoteState
  ): Promise<ProjectRemoteState> {
    await persist(state);
    return state;
  }

  async refreshUsage(
    state: ProjectRemoteState,
    apiKeyFingerprint: string,
    persist: PersistRemoteState,
    projects: Project[]
  ): Promise<ProjectRemoteState> {
    const next = cloneState(state);
    for (const index of Object.values(next.indexes)) {
      if (index.apiKeyFingerprint !== apiKeyFingerprint || !index.vectorStoreId) continue;
      try {
        const vectorStore = await this.client.vectorStores.retrieve(index.vectorStoreId);
        index.usageBytes = vectorStore.usage_bytes;
        index.lastVerifiedAt = Date.now();
        index.status = vectorStore.status === 'completed' ? 'ready' : 'creating';
      } catch (error) {
        // A store that no longer exists (typically another project's) must not
        // fail this ingestion; it counts no usage until its sources are re-added.
        if (classifyProjectSourceError(error).status !== 404) throw error;
        disconnectMissingVectorStore(index, searchSourceIds(index, projects));
      }
    }
    return this.publish(next, persist);
  }

  private async rejectOverLimitSource(
    state: ProjectRemoteState,
    projectId: string,
    sourceId: string,
    persist: PersistRemoteState
  ): Promise<boolean> {
    const index = state.indexes[projectId];
    const totalUsage = Object.values(state.indexes)
      .filter(value => value.apiKeyFingerprint === index.apiKeyFingerprint)
      .reduce((sum, value) => sum + value.usageBytes, 0);
    if (totalUsage <= MAX_INDEXED_USAGE_BYTES) return false;

    const file = index.files[sourceId];
    file.status = 'failed';
    file.lastError = INDEXED_USAGE_LIMIT_MESSAGE;
    file.lastErrorKind = 'quota';
    // Persist rejection with its File ID before deletion, so interruption or a
    // failed rollback cannot make this source ready or lose its cleanup handle.
    await this.publish(state, persist);
    try {
      await this.deleteFile(file.openaiFileId!);
    } catch (error) {
      const classified = classifyProjectSourceError(error);
      throw new ProjectSourceServiceError(
        `${INDEXED_USAGE_LIMIT_MESSAGE} Cleanup failed: ${classified.message}`,
        'quota',
        classified.status
      );
    }
    delete file.openaiFileId;
    delete file.indexedUsageBytes;
    await this.publish(state, persist);
    return true;
  }

  async ingestSource({
    project,
    source,
    blob,
    state,
    apiKeyFingerprint,
    persist,
    projects = [project]
  }: {
    project: Project;
    source: ProjectSource;
    blob: Blob;
    state: ProjectRemoteState;
    apiKeyFingerprint: string;
    persist: PersistRemoteState;
    // Every workspace project, so a store missing from another project
    // disconnects only that project's search sources.
    projects?: Project[];
  }): Promise<ProjectRemoteState> {
    if (source.capability === 'direct_attachment') return state;
    let next = cloneState(state);
    let index = next.indexes[project.id];
    if (index && index.apiKeyFingerprint !== apiKeyFingerprint) {
      throw new ProjectSourceServiceError(
        'Project sources are bound to a different API key.',
        'authentication'
      );
    }
    if (!index) {
      index = createRemoteIndex(project.id, apiKeyFingerprint);
      next.indexes[project.id] = index;
    }
    let previousFileId = index.files[source.id]?.openaiFileId;
    const previousIndexedUsageBytes = index.files[source.id]?.indexedUsageBytes;
    if (previousFileId) {
      index.files[source.id] = remoteFile(source.id, 'removing', {
        openaiFileId: previousFileId,
        indexedUsageBytes: previousIndexedUsageBytes
      });
      next = await this.publish(next, persist);
      try {
        await this.deleteFile(previousFileId);
        previousFileId = undefined;
      } catch (error) {
        const classified = classifyProjectSourceError(error);
        next = cloneState(next);
        index = next.indexes[project.id];
        index.files[source.id] = remoteFile(source.id, 'failed', {
          openaiFileId: previousFileId,
          indexedUsageBytes: previousIndexedUsageBytes,
          lastError: classified.message,
          lastErrorKind: classified.kind
        });
        await this.publish(next, persist);
        throw classified;
      }
    }
    index.files[source.id] = remoteFile(source.id, 'uploading');
    next = await this.publish(next, persist);

    let uploadedFileId: string | undefined;
    try {
      if (source.capability === 'file_search') {
        next = await this.refreshUsage(next, apiKeyFingerprint, persist, projects);
        index = next.indexes[project.id];
        if (!index.vectorStoreId) {
          index.status = 'creating';
          next = await this.publish(next, persist);
          const vectorStore = await this.client.vectorStores.create({
            name: `OpenAI Studio — ${project.name}`.slice(0, 256),
            description: 'OpenAI Studio local project sources',
            metadata: {
              application: 'openai-studio',
              project_id: project.id
            }
          });
          index.vectorStoreId = vectorStore.id;
          index.usageBytes = vectorStore.usage_bytes;
          index.status = vectorStore.status === 'completed' ? 'ready' : 'creating';
          next = await this.publish(next, persist);
        }
      }

      const upload = new File([blob], source.name, {
        type: source.mimeType || blob.type || 'application/octet-stream'
      });
      const uploaded = await this.client.files.create({
        file: upload,
        purpose: 'assistants'
      });
      uploadedFileId = uploaded.id;
      index = next.indexes[project.id];
      index.files[source.id] = remoteFile(
        source.id,
        source.capability === 'file_search' ? 'indexing' : 'ready',
        { openaiFileId: uploaded.id }
      );
      next = await this.publish(next, persist);

      if (source.capability === 'file_search') {
        const vectorStoreId = index.vectorStoreId!;
        const indexed = await this.client.vectorStores.files.createAndPoll(
          vectorStoreId,
          {
            file_id: uploaded.id,
            attributes: {
              openai_studio_project_id: project.id,
              openai_studio_source_id: source.id
            }
          }
        );
        if (indexed.status !== 'completed') {
          throw new ProjectSourceServiceError(
            indexed.last_error?.message || `Indexing ended with ${indexed.status}.`,
            indexed.last_error?.code === 'unsupported_file'
              ? 'unsupported_format'
              : 'terminal'
          );
        }
        next = await this.refreshUsage(next, apiKeyFingerprint, persist, projects);
        index = next.indexes[project.id];
        if (!index.vectorStoreId || index.status === 'disconnected') {
          throw new ProjectSourceServiceError(
            'The project search index is unavailable; retry this source.',
            'retryable',
            404
          );
        }
        if (await this.rejectOverLimitSource(next, project.id, source.id, persist)) {
          uploadedFileId = undefined;
          throw new ProjectSourceServiceError(INDEXED_USAGE_LIMIT_MESSAGE, 'quota');
        }
        index.files[source.id] = remoteFile(source.id, 'ready', {
          openaiFileId: uploaded.id,
          indexedUsageBytes: indexed.usage_bytes
        });
        index.status = 'ready';
        next = await this.publish(next, persist);
      }
      return next;
    } catch (error) {
      const classified = classifyProjectSourceError(error);
      next = cloneState(next);
      index = next.indexes[project.id] || createRemoteIndex(project.id, apiKeyFingerprint);
      next.indexes[project.id] = index;
      index.files[source.id] = remoteFile(source.id, 'failed', {
        openaiFileId: uploadedFileId || previousFileId,
        indexedUsageBytes: index.files[source.id]?.indexedUsageBytes,
        lastError: classified.message,
        lastErrorKind: classified.kind
      });
      // The index status describes the vector store alone: only a failed
      // store creation leaves it failed, so one rejected source never blocks
      // the project's other ready sources.
      if (index.status === 'creating' && !index.vectorStoreId) index.status = 'failed';
      await this.publish(next, persist);
      throw classified;
    }
  }

  async deleteFile(fileId: string): Promise<void> {
    try {
      await this.client.files.delete(fileId);
    } catch (error) {
      if (!isAlreadyDeletedError(error)) throw classifyProjectSourceError(error);
    }
  }

  async deleteVectorStore(vectorStoreId: string): Promise<void> {
    try {
      await this.client.vectorStores.delete(vectorStoreId);
    } catch (error) {
      if (!isAlreadyDeletedError(error)) throw classifyProjectSourceError(error);
    }
  }

  async runCleanup(
    state: ProjectRemoteState,
    tombstoneId: string,
    persist: PersistRemoteState
  ): Promise<ProjectRemoteState> {
    let next = cloneState(state);
    const tombstone = next.cleanupTombstones.find(item => item.id === tombstoneId);
    if (!tombstone) return next;
    try {
      for (const fileId of tombstone.openaiFileIds) {
        await this.deleteFile(fileId);
      }
      if (tombstone.vectorStoreId) {
        await this.deleteVectorStore(tombstone.vectorStoreId);
      }
      next.cleanupTombstones = next.cleanupTombstones.filter(
        item => item.id !== tombstoneId
      );
      return this.publish(next, persist);
    } catch (error) {
      const classified = classifyProjectSourceError(error);
      next = cloneState(next);
      const pending = next.cleanupTombstones.find(item => item.id === tombstoneId);
      if (pending) pending.lastError = classified.message.slice(0, 4096);
      await this.publish(next, persist);
      throw classified;
    }
  }

  async reconcile(
    projects: Project[],
    state: ProjectRemoteState,
    apiKeyFingerprint: string,
    persist: PersistRemoteState,
    allProjects: Project[] = projects
  ): Promise<ProjectRemoteState> {
    let next = cloneState(state);
    let mutated = false;
    for (const project of projects) {
      let index = next.indexes[project.id];
      if (!index || index.apiKeyFingerprint !== apiKeyFingerprint) continue;
      if (index.vectorStoreId) {
        try {
          const vectorStore = await this.client.vectorStores.retrieve(index.vectorStoreId);
          index.usageBytes = vectorStore.usage_bytes;
          index.status = vectorStore.status === 'completed' ? 'ready' : 'creating';
          index.lastVerifiedAt = Date.now();
          mutated = true;
        } catch (error) {
          const classified = classifyProjectSourceError(error);
          if (classified.status === 404) {
            disconnectMissingVectorStore(index, searchSourceIds(index, allProjects));
            mutated = true;
          } else {
            if (mutated) {
              await this.publish(next, persist);
            }
            throw classified;
          }
        }
      }
      for (const source of project.sources) {
        const file = index.files[source.id];
        if (!file || file.status === 'ready' || file.status === 'failed') continue;
        if (file.status === 'removing') {
          mutated = true;
          if (!file.openaiFileId) {
            index.files[source.id] = remoteFile(source.id, 'failed', {
              lastError: 'Remote cleanup was interrupted before a File ID was saved.'
            });
            continue;
          }
          try {
            await this.deleteFile(file.openaiFileId);
            index.files[source.id] = remoteFile(source.id, 'failed', {
              lastError: 'Interrupted retry cleanup finished; retry this source to re-index.'
            });
          } catch (error) {
            const classified = classifyProjectSourceError(error);
            index.files[source.id] = remoteFile(source.id, 'failed', {
              openaiFileId: file.openaiFileId,
              indexedUsageBytes: file.indexedUsageBytes,
              lastError: classified.message
            });
          }
          continue;
        }
        if (!file.openaiFileId) {
          index.files[source.id] = remoteFile(source.id, 'failed', {
            lastError: 'Remote upload was interrupted before a File ID was saved.'
          });
          mutated = true;
          continue;
        }
        try {
          if (source.capability === 'file_search' && index.vectorStoreId) {
            const remote = await this.client.vectorStores.files.retrieve(
              file.openaiFileId,
              { vector_store_id: index.vectorStoreId }
            );
            if (remote.status === 'completed') {
              next = await this.refreshUsage(next, apiKeyFingerprint, persist, allProjects);
              index = next.indexes[project.id];
              mutated = true;
              if (!index.vectorStoreId || index.status === 'disconnected') {
                continue;
              }
              if (await this.rejectOverLimitSource(next, project.id, source.id, persist)) {
                continue;
              }
            }
            const nextStatus = remote.status === 'completed'
              ? 'ready'
              : remote.status === 'failed' || remote.status === 'cancelled'
                ? 'failed'
                : 'indexing';
            index.files[source.id] = remoteFile(
              source.id,
              nextStatus,
              {
                openaiFileId: file.openaiFileId,
                indexedUsageBytes: remote.usage_bytes,
                lastError: remote.last_error?.message,
                ...(nextStatus === 'failed'
                  ? {
                      lastErrorKind: remote.last_error?.code === 'unsupported_file'
                        ? 'unsupported_format'
                        : 'terminal'
                    }
                  : {})
              }
            );
            mutated = true;
          } else if (source.capability === 'code_interpreter') {
            await this.client.files.retrieve(file.openaiFileId);
            index.files[source.id] = remoteFile(source.id, 'ready', {
              openaiFileId: file.openaiFileId,
              indexedUsageBytes: file.indexedUsageBytes
            });
            mutated = true;
          } else {
            index.files[source.id] = remoteFile(source.id, 'failed', {
              openaiFileId: file.openaiFileId,
              indexedUsageBytes: file.indexedUsageBytes,
              lastError: 'The project search index is unavailable; retry this source.'
            });
            mutated = true;
          }
        } catch (error) {
          const classified = classifyProjectSourceError(error);
          index.files[source.id] = remoteFile(source.id, 'failed', {
            openaiFileId: file.openaiFileId,
            indexedUsageBytes: file.indexedUsageBytes,
            lastError: classified.message
          });
          mutated = true;
        }
      }
    }
    if (!mutated) return state;
    return this.publish(next, persist);
  }
}
