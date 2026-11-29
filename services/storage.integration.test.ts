import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElectronBridgeMock } from '../test/electronBridge';
import { chatConfig, projectFixture } from '../test/fixtures';
import type {
  FileAttachment,
  ProjectRemoteState,
  Session,
  SystemInstruction
} from '../types';
import { sha256Blob } from './contentAddressing';

vi.mock('./contentAddressing', async importOriginal => {
  const actual = await importOriginal<typeof import('./contentAddressing')>();
  return { ...actual, sha256Blob: vi.fn(actual.sha256Blob) };
});

const notFound = (name: string): DOMException => (
  new DOMException(`${name} was not found.`, 'NotFoundError')
);

// Mirrors Chromium: a File obtained from a handle can no longer be read once
// the underlying file has been overwritten, and writing a Blob consumes it.
const notReadable = (): DOMException => (
  new DOMException('The file changed after its handle was read.', 'NotReadableError')
);

class MemoryFileHandle {
  readonly kind = 'file';
  private data = new Blob();
  private lastModified = Date.now();
  private version = 0;

  constructor(
    readonly name: string,
    private readonly path: string,
    private readonly fileSystem: MemoryFileSystem
  ) {}

  async getFile(): Promise<File> {
    const file = new File([this.data], this.name, {
      type: this.data.type,
      lastModified: this.lastModified
    });
    const version = this.version;
    for (const method of ['arrayBuffer', 'bytes', 'text', 'stream', 'slice'] as const) {
      const original = (file as unknown as Record<string, (...args: unknown[]) => unknown>)[method];
      if (typeof original !== 'function') continue;
      Object.defineProperty(file, method, {
        value: (...args: unknown[]) => {
          if (this.version !== version) throw notReadable();
          return original.apply(file, args);
        }
      });
    }
    return file;
  }

  async createWritable() {
    let nextData = this.data;

    return {
      write: async (value: unknown): Promise<void> => {
        this.fileSystem.assertWriteAllowed(this.path);
        if (value instanceof Blob) {
          nextData = new Blob([await value.arrayBuffer()], { type: value.type });
        } else if (
          typeof value === 'string' ||
          value instanceof ArrayBuffer ||
          ArrayBuffer.isView(value)
        ) {
          nextData = new Blob([value as BlobPart]);
        } else {
          throw new Error(`Unsupported in-memory write for ${this.path}.`);
        }
      },
      close: async (): Promise<void> => {
        this.data = this.fileSystem.applyWrite(this.path, nextData);
        this.lastModified = Date.now();
        this.version += 1;
      }
    };
  }
}

type MemoryEntry = MemoryDirectoryHandle | MemoryFileHandle;

class MemoryDirectoryHandle {
  readonly kind = 'directory';
  private readonly children = new Map<string, MemoryEntry>();

  constructor(
    readonly name: string,
    readonly path: string,
    private readonly fileSystem: MemoryFileSystem
  ) {}

  async getDirectoryHandle(
    name: string,
    options: { create?: boolean } = {}
  ): Promise<MemoryDirectoryHandle> {
    const existing = this.children.get(name);
    if (existing?.kind === 'directory') return existing;
    if (existing || !options.create) throw notFound(name);

    const directory = new MemoryDirectoryHandle(
      name,
      this.childPath(name),
      this.fileSystem
    );
    this.children.set(name, directory);
    return directory;
  }

  async getFileHandle(
    name: string,
    options: { create?: boolean } = {}
  ): Promise<MemoryFileHandle> {
    const existing = this.children.get(name);
    if (existing?.kind === 'file') return existing;
    if (existing || !options.create) throw notFound(name);

    const file = new MemoryFileHandle(
      name,
      this.childPath(name),
      this.fileSystem
    );
    this.children.set(name, file);
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.children.delete(name)) throw notFound(name);
  }

  async *entries(): AsyncGenerator<[string, MemoryEntry]> {
    for (const entry of this.children.entries()) {
      yield entry;
    }
  }

  getEntry(name: string): MemoryEntry | undefined {
    return this.children.get(name);
  }

  names(): string[] {
    return [...this.children.keys()].sort();
  }

  private childPath(name: string): string {
    return this.path ? `${this.path}/${name}` : name;
  }
}

class MemoryFileSystem {
  readonly root = new MemoryDirectoryHandle('', '', this);
  private failingWrite: RegExp | null = null;
  private replacementWrite: { pattern: RegExp; text: string } | null = null;

  replaceNextWrite(pattern: RegExp, text: string): void {
    this.replacementWrite = { pattern, text };
  }

  applyWrite(path: string, data: Blob): Blob {
    if (!this.replacementWrite?.pattern.test(path)) return data;
    const { text } = this.replacementWrite;
    this.replacementWrite = null;
    return new Blob([text]);
  }

  failNextWrite(pattern: RegExp): void {
    this.failingWrite = pattern;
  }

  assertWriteAllowed(path: string): void {
    if (!this.failingWrite?.test(path)) return;
    this.failingWrite = null;
    throw new Error(`Simulated disk full while writing ${path}.`);
  }

  async getDirectory(path: string): Promise<MemoryDirectoryHandle> {
    let current = this.root;
    for (const segment of this.segments(path)) {
      current = await current.getDirectoryHandle(segment);
    }
    return current;
  }

  async readText(path: string): Promise<string | null> {
    const { directory, name } = await this.resolveParent(path);
    const entry = directory.getEntry(name);
    if (!entry || entry.kind !== 'file') return null;
    return (await entry.getFile()).text();
  }

  async writeText(path: string, text: string): Promise<void> {
    const { directory, name } = await this.resolveParent(path, true);
    const file = await directory.getFileHandle(name, { create: true });
    const writable = await file.createWritable();
    await writable.write(text);
    await writable.close();
  }

  async remove(path: string): Promise<void> {
    const { directory, name } = await this.resolveParent(path);
    await directory.removeEntry(name);
  }

  private segments(path: string): string[] {
    return path.split('/').filter(Boolean);
  }

  private async resolveParent(
    path: string,
    create = false
  ): Promise<{ directory: MemoryDirectoryHandle; name: string }> {
    const segments = this.segments(path);
    const name = segments.pop();
    if (!name) throw new Error(`Invalid in-memory path: ${path}`);

    let directory = this.root;
    for (const segment of segments) {
      directory = await directory.getDirectoryHandle(segment, { create });
    }
    return { directory, name };
  }
}

class MemoryFileReader {
  result: string | ArrayBuffer | null = null;
  error: Error | null = null;
  onloadend: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(blob: Blob): void {
    void blob.arrayBuffer().then(buffer => {
      const binary = Array.from(
        new Uint8Array(buffer),
        byte => String.fromCharCode(byte)
      ).join('');
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
      this.onloadend?.();
    }).catch(error => {
      this.error = error instanceof Error ? error : new Error(String(error));
      this.onerror?.();
    });
  }
}

type StorageModule = typeof import('./storage');
type WorkspaceSnapshot = Parameters<
  typeof import('./workspaceArchive')['createWorkspaceArchive']
>[0];
type StoredWorkspaceState = Awaited<ReturnType<StorageModule['readWorkspaceState']>>;
type StoredWorkspaceKey = Exclude<keyof StoredWorkspaceState, 'revision'>;

const readWorkspaceField = async <Key extends StoredWorkspaceKey>(
  storage: StorageModule,
  handle: FileSystemDirectoryHandle,
  key: Key
): Promise<StoredWorkspaceState[Key]> => (
  (await storage.readWorkspaceState(handle))[key]
);

const writeWorkspaceField = (
  storage: StorageModule,
  handle: FileSystemDirectoryHandle,
  key: StoredWorkspaceKey,
  value: unknown
): Promise<number> => storage.writeWorkspaceState(handle, {
  [key]: value
} as Partial<Pick<StoredWorkspaceState, StoredWorkspaceKey>>);

const createSession = (
  title: string,
  attachments?: FileAttachment[]
): Session => ({
  id: `session-${title.toLowerCase().replace(/\s+/g, '-')}`,
  title,
  config: chatConfig(),
  lastModified: 1,
  messages: [{
    id: `message-${title.toLowerCase().replace(/\s+/g, '-')}`,
    role: 'user',
    content: `Content for ${title}.`,
    timestamp: 1,
    ...(attachments ? { attachments } : {})
  }]
});

const instructions: SystemInstruction[] = [{
  id: 'instruction-1',
  title: 'Concise',
  content: 'Be concise.'
}];

const createManualArchive = async (
  sessions: Session[],
  revision: number,
  overrides: Partial<WorkspaceSnapshot> = {}
): Promise<Blob> => {
  const { createWorkspaceArchive } = await import('./workspaceArchive');
  return createWorkspaceArchive({
    revision,
    createdAt: revision,
    sessions,
    settings: { theme: 'light', apiKey: '' },
    instructions,
    readBlob: async () => {
      throw new Error('No blobs are referenced.');
    },
    ...overrides
  }, { reason: 'manual' });
};

const seedLegacyWorkspaceFiles = async (
  fileSystem: MemoryFileSystem,
  sessions: Session[],
  revision = 7
): Promise<void> => {
  await fileSystem.writeText('data/sessions.json', JSON.stringify(sessions));
  await fileSystem.writeText('data/settings.json', JSON.stringify({
    theme: 'dark',
    apiKey: 'legacy-key',
    lastActiveSessionId: sessions[0]?.id
  }));
  await fileSystem.writeText(
    'data/system_instructions.json',
    JSON.stringify(instructions)
  );
  await fileSystem.writeText(
    'data/workspace_revision.json',
    JSON.stringify({ revision })
  );
};

describe('storage public contracts', () => {
  let fileSystem: MemoryFileSystem;
  let storage: StorageModule;
  let handle: FileSystemDirectoryHandle;

  const readField = <Key extends StoredWorkspaceKey>(
    key: Key
  ): Promise<StoredWorkspaceState[Key]> => readWorkspaceField(
    storage,
    handle,
    key
  );

  const writeField = (
    key: StoredWorkspaceKey,
    value: unknown
  ): Promise<number> => writeWorkspaceField(storage, handle, key, value);

  beforeEach(async () => {
    fileSystem = new MemoryFileSystem();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    });
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: vi.fn(async () => fileSystem.root)
      }
    });
    vi.stubGlobal('FileReader', MemoryFileReader);
    vi.resetModules();

    storage = await import('./storage');
    handle = await storage.getStorageHandle();
    await storage.synchronizeWorkspaceRevision(handle);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const seedWorkspace = async (
    sessions: Session[] = [createSession('Initial')]
  ): Promise<void> => {
    await writeField('sessions', sessions);
    await writeField('settings', {
      theme: 'dark',
      apiKey: 'initial-key',
      lastActiveSessionId: sessions[0]?.id
    });
    await writeField('instructions', instructions);
  };

  it('round-trips writes through alternating immutable generations', async () => {
    await expect(writeField('settings',
      { theme: 'dark', apiKey: 'first-key' }
    )).resolves.toBe(1);
    await expect(writeField('settings',
      { theme: 'light', apiKey: 'second-key' }
    )).resolves.toBe(2);

    await expect(readField('settings')).resolves.toEqual({
      theme: 'light',
      apiKey: 'second-key'
    });
    const manifestA = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_a.json') || ''
    );
    const manifestB = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_b.json') || ''
    );
    expect(manifestA.revision).toBe(2);
    expect(manifestB.revision).toBe(1);
    expect(manifestA.settings.sha256).not.toBe(manifestB.settings.sha256);
    expect(JSON.parse(
      await fileSystem.readText(
        `data/objects/${manifestB.settings.sha256}.json`
      ) || ''
    )).toEqual({
      theme: 'dark',
      apiKey: 'first-key'
    });
    expect(storage.getWorkspaceRevision()).toBe(2);
  });

  it('serializes project edits with concurrent source-state persistence', async () => {
    await seedWorkspace();
    const project = projectFixture({ id: 'project-concurrent-write' });
    await storage.writeWorkspaceState(handle, { projects: [project] });

    const updatedProject = {
      ...project,
      instructions: 'Instructions edited during an upload.',
      updatedAt: 2
    };
    const remoteState: ProjectRemoteState = {
      indexes: {
        [project.id]: {
          projectId: project.id,
          apiKeyFingerprint: 'a'.repeat(64),
          status: 'creating',
          usageBytes: 0,
          files: {}
        }
      },
      cleanupTombstones: []
    };

    await expect(Promise.all([
      writeField('projects',
        [updatedProject]
      ),
      storage.writeWorkspaceState(handle, { projectRemoteState: remoteState })
    ])).resolves.toHaveLength(2);

    await expect(readField('projects')).resolves.toEqual([updatedProject]);
    await expect(readField('projectRemoteState')).resolves.toEqual(remoteState);
  });

  it('serializes whole-workspace replacement after an already queued save', async () => {
    await seedWorkspace();
    const replacementSession = createSession('Replacement after queued save');

    await expect(Promise.all([
      writeField('settings', {
        theme: 'light',
        apiKey: 'queued-key'
      }),
      storage.replaceWorkspaceSnapshot(handle, {
        sessions: [replacementSession],
        settings: { theme: 'dark' },
        instructions: [],
        projects: [],
        blobs: new Map()
      })
    ])).resolves.toHaveLength(2);

    await expect(readField('sessions')).resolves.toEqual([replacementSession]);
    await expect(readField('settings')).resolves.toEqual({
      theme: 'dark',
      apiKey: 'queued-key'
    });
  });

  it('rejects unsupported generation versions without republishing them', async () => {
    await seedWorkspace();
    const originalManifests = new Map<string, string>();
    for (const slot of ['a', 'b']) {
      const path = `data/workspace_manifest_${slot}.json`;
      const original = await fileSystem.readText(path) || '';
      originalManifests.set(path, original);
      const manifest = JSON.parse(original);
      manifest.schemaVersion = 4;
      await fileSystem.writeText(path, JSON.stringify(manifest));
    }

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.resetModules();
    storage = await import('./storage');
    handle = await storage.getStorageHandle();
    await expect(storage.synchronizeWorkspaceRevision(handle))
      .rejects.toThrow('No complete local workspace generation');
    for (const [path, original] of originalManifests) {
      expect(JSON.parse(await fileSystem.readText(path) || '')).toEqual({
        ...JSON.parse(original),
        schemaVersion: 4
      });
    }
    warn.mockRestore();
  });

  it('persists project sources in the exact verified blob union', async () => {
    const bytes = new Blob(['project source'], { type: 'text/plain' });
    const localBlob = await storage.storeLocalBlob(handle, bytes, 'text/plain');
    const project = projectFixture({
      id: 'project-storage',
      sources: [{
        id: 'source-storage',
        name: 'source.txt',
        mimeType: 'text/plain',
        byteSize: bytes.size,
        localBlob,
        capability: 'file_search',
        addedAt: 1
      }]
    });

    const session = createSession('Shared source bytes', [{
      name: 'attached.txt', type: 'text/plain', localBlob
    }, { name: 'metadata-only.txt', type: 'text/plain' }]);
    session.messages.push({
      id: 'shared-generated-file', role: 'assistant', content: 'Done.',
      modelName: 'GPT-5.6 Sol', timestamp: 2,
      generatedFiles: [{
        filename: 'generated.txt', fileId: 'file-shared',
        containerId: 'container-shared', localBlob
      }]
    });
    await storage.writeWorkspaceState(handle, { projects: [project], sessions: [session] });
    await expect(readField('projects')).resolves.toEqual([project]);
    const manifest = JSON.parse((await fileSystem.readText('data/workspace_manifest_b.json'))!);
    expect(manifest.blobs).toEqual([{ sha256: localBlob.sha256, byteLength: bytes.size }]);
    await expect(storage.readLocalBlob(handle, localBlob)).resolves.toMatchObject({
      size: bytes.size
    });

    const currentRevision = storage.getWorkspaceRevision();
    const committedSessions = await readField('sessions');
    const inconsistent = structuredClone(session);
    inconsistent.messages[1].generatedFiles![0].localBlob!.byteSize += 1;
    await expect(storage.writeWorkspaceState(handle, { sessions: [inconsistent] }))
      .rejects.toThrow('inconsistent byte metadata');
    expect(storage.getWorkspaceRevision()).toBe(currentRevision);
    await expect(readField('sessions')).resolves.toEqual(committedSessions);
    await expect(storage.writeWorkspaceState(handle, { projects: [{
      ...project,
      sources: [{
        ...project.sources[0],
        localBlob: {
          ...project.sources[0].localBlob,
          sha256: 'f'.repeat(64)
        }
      }]
    }]})).rejects.toThrow('is missing');
    expect(storage.getWorkspaceRevision()).toBe(currentRevision);
  });

  it('publishes permanent project deletion through both manifest slots', async () => {
    const bytes = new Blob(['delete me'], { type: 'text/plain' });
    const localBlob = await storage.storeLocalBlob(handle, bytes, 'text/plain');
    const project = projectFixture({
      id: 'project-delete',
      sources: [{
        id: 'source-delete',
        name: 'delete.txt',
        mimeType: 'text/plain',
        byteSize: bytes.size,
        localBlob,
        capability: 'file_search',
        addedAt: 1
      }]
    });
    const session = {
      ...createSession('Project member'),
      projectId: project.id
    };
    await storage.writeWorkspaceState(handle, {
      sessions: [session],
      projects: [project]
    });

    await storage.writeWorkspaceState(handle, {
      sessions: [],
      projects: []
    }, { publishTwice: true });

    for (const slot of ['a', 'b']) {
      const manifest = JSON.parse(
        await fileSystem.readText(`data/workspace_manifest_${slot}.json`) || ''
      );
      expect(manifest.schemaVersion).toBe(5);
      expect(manifest.sessions).toEqual([]);
      expect(JSON.parse(
        await fileSystem.readText(`data/objects/${manifest.projects.sha256}.json`) || ''
      )).toEqual([]);
    }
    await expect(storage.readLocalBlob(handle, localBlob)).resolves.toBeNull();
  });

  it('keeps workspaceRevision synchronized and allows subsequent writes when the second publishTwice manifest fails', async () => {
    const project = projectFixture({ id: 'project-partial-delete' });
    const session = {
      ...createSession('Project member'),
      projectId: project.id
    };
    const revisionBeforeDelete = await storage.writeWorkspaceState(handle, {
      sessions: [session],
      projects: [project]
    });
    const manifestA = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_a.json') || '{}'
    );
    const manifestB = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_b.json') || '{}'
    );
    const secondCommitSlot = (manifestA.revision ?? -1) > (manifestB.revision ?? -1) ? 'a' : 'b';
    fileSystem.failNextWrite(new RegExp(`^data/workspace_manifest_${secondCommitSlot}\\.json$`));

    let caughtError: unknown = null;
    try {
      await storage.writeWorkspaceState(handle, {
        sessions: [],
        projects: []
      }, { publishTwice: true });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(storage.PartialWorkspacePublishError);
    expect((caughtError as InstanceType<typeof storage.PartialWorkspacePublishError>).committedRevision)
      .toBe(revisionBeforeDelete + 1);
    expect(storage.getWorkspaceRevision()).toBe(revisionBeforeDelete + 1);
    await expect(readField('projects')).resolves.toEqual([]);
    await expect(readField('sessions')).resolves.toEqual([]);

    const recoveredRevision = await storage.writeWorkspaceState(handle, {
      settings: { theme: 'light', apiKey: '' }
    });
    expect(recoveredRevision).toBe(revisionBeforeDelete + 2);
    expect(storage.getWorkspaceRevision()).toBe(revisionBeforeDelete + 2);
    await expect(readField('settings')).resolves.toEqual({ theme: 'light', apiKey: '' });
  });

  it('prevents fallback recovery from resurrecting a deleted project once the second manifest write is retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bytes = new Blob(['delete me'], { type: 'text/plain' });
    const localBlob = await storage.storeLocalBlob(handle, bytes, 'text/plain');
    const project = projectFixture({
      id: 'project-retry-second-slot',
      sources: [{
        id: 'source-retry-second-slot',
        name: 'delete.txt',
        mimeType: 'text/plain',
        byteSize: bytes.size,
        localBlob,
        capability: 'file_search',
        addedAt: 1
      }]
    });
    const session = {
      ...createSession('Project member'),
      projectId: project.id
    };
    const revisionBeforeDelete = await storage.writeWorkspaceState(handle, {
      sessions: [session],
      projects: [project]
    });
    const manifestA = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_a.json') || '{}'
    );
    const manifestB = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_b.json') || '{}'
    );
    const olderSlot = (manifestA.revision ?? -1) > (manifestB.revision ?? -1) ? 'a' : 'b';
    fileSystem.failNextWrite(new RegExp(`^data/workspace_manifest_${olderSlot}\\.json$`));

    await expect(storage.writeWorkspaceState(handle, {
      sessions: [],
      projects: []
    }, { publishTwice: true })).rejects.toBeInstanceOf(storage.PartialWorkspacePublishError);

    // Before retrying the failed second write, the fallback manifest slot still
    // references the deleted project.
    const staleFallbackManifest = JSON.parse(
      await fileSystem.readText(`data/workspace_manifest_${olderSlot}.json`) || '{}'
    );
    expect(staleFallbackManifest.revision).toBe(revisionBeforeDelete);
    expect(JSON.parse(
      await fileSystem.readText(`data/objects/${staleFallbackManifest.projects.sha256}.json`) || '[]'
    )).toHaveLength(1);

    // Retrying with an empty delta republishes the committed deletion to the
    // fallback slot and collects orphaned blobs.
    const syncedRevision = await storage.writeWorkspaceState(handle, {});
    expect(syncedRevision).toBe(revisionBeforeDelete + 2);
    for (const slot of ['a', 'b']) {
      const manifest = JSON.parse(
        await fileSystem.readText(`data/workspace_manifest_${slot}.json`) || '{}'
      );
      expect(manifest.sessions).toEqual([]);
      expect(JSON.parse(
        await fileSystem.readText(`data/objects/${manifest.projects.sha256}.json`) || '[]'
      )).toEqual([]);
    }
    await expect(storage.readLocalBlob(handle, localBlob)).resolves.toBeNull();

    // Even if the newest manifest slot later becomes unreadable, fallback
    // recovery reads the alternate slot and keeps the project permanently deleted.
    await fileSystem.writeText(`data/workspace_manifest_${olderSlot}.json`, '{corrupt');
    vi.resetModules();
    const reloadedStorage = await import('./storage');
    const reloadedHandle = await reloadedStorage.getStorageHandle();
    await expect(reloadedStorage.synchronizeWorkspaceRevision(reloadedHandle))
      .resolves.toBe(revisionBeforeDelete + 1);
    const recovered = await reloadedStorage.readWorkspaceState(reloadedHandle);
    expect(recovered.projects).toEqual([]);
    expect(recovered.sessions).toEqual([]);
    warn.mockRestore();
  });

  it('turns replaced remote indexes into nonportable cleanup tombstones', async () => {
    const bytes = new Blob(['remote source'], { type: 'text/plain' });
    const localBlob = await storage.storeLocalBlob(handle, bytes, 'text/plain');
    const project = projectFixture({
      id: 'project-restore-cleanup',
      sources: [{
        id: 'source-restore-cleanup',
        name: 'remote.txt',
        mimeType: 'text/plain',
        byteSize: bytes.size,
        localBlob,
        capability: 'file_search',
        addedAt: 1
      }]
    });
    await storage.writeWorkspaceState(handle, {
      projects: [project],
      projectRemoteState: {
        indexes: {
          [project.id]: {
            projectId: project.id,
            apiKeyFingerprint: 'e'.repeat(64),
            vectorStoreId: 'vector-restore-cleanup',
            status: 'ready',
            usageBytes: 10,
            files: {
              [project.sources[0].id]: {
                projectSourceId: project.sources[0].id,
                openaiFileId: 'file-restore-cleanup',
                status: 'ready'
              }
            }
          }
        },
        cleanupTombstones: []
      }
    });

    await storage.replaceWorkspaceSnapshot(handle, {
      sessions: [],
      settings: { theme: 'dark' },
      instructions: [],
      projects: [],
      blobs: new Map()
    });

    await expect(readField('projectRemoteState')).resolves.toMatchObject({
      indexes: {},
      cleanupTombstones: [{
        projectId: project.id,
        apiKeyFingerprint: 'e'.repeat(64),
        openaiFileIds: ['file-restore-cleanup'],
        vectorStoreId: 'vector-restore-cleanup'
      }]
    });
  });

  it('reuses unchanged objects and bounds garbage after repeated saves', async () => {
    await seedWorkspace([createSession('Reusable')]);
    for (let index = 0; index < 8; index += 1) {
      await writeField('settings',
        {
          theme: index % 2 === 0 ? 'dark' : 'light',
          apiKey: `key-${index}`,
          lastActiveSessionId: 'session-reusable'
        }
      );
    }
    const manifestA = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_a.json') || ''
    );
    const manifestB = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_b.json') || ''
    );
    expect(manifestA.sessions[0].sha256).toBe(manifestB.sessions[0].sha256);
    const objects = await fileSystem.getDirectory('data/objects');
    expect(objects.names().length).toBeLessThanOrEqual(6);
  });

  it('does not re-hash already verified blobs on unrelated saves', async () => {
    const bytes = new Blob(['attachment bytes that must not be re-hashed'], {
      type: 'text/plain'
    });
    const localBlob = await storage.storeLocalBlob(handle, bytes, 'text/plain');
    await seedWorkspace([createSession('Attached', [{
      localBlob,
      name: 'notes.txt',
      type: 'text/plain',
      size: bytes.size
    }])]);
    const { sha256Blob: hashBlob } = await import('./contentAddressing');
    vi.mocked(hashBlob).mockClear();

    await writeField('settings', { theme: 'light', apiKey: 'unrelated-change' });
    await writeField('settings', { theme: 'dark', apiKey: 'another-change' });

    expect(hashBlob).not.toHaveBeenCalled();
    await expect(readField('sessions')).resolves.toMatchObject([{
      messages: [{ attachments: [{ localBlob }] }]
    }]);
  });

  it.each(['truncated', 'empty', 'substituted'])(
    'rejects an acknowledged %s manifest write before collecting any objects',
    async corruption => {
      await seedWorkspace([createSession('Protected')]);
      const previousRevision = storage.getWorkspaceRevision();
      const previousSettings = await readField('settings');
      const manifests = await Promise.all(['a', 'b'].map(slot => (
        fileSystem.readText(`data/workspace_manifest_${slot}.json`)
      )));
      const previousManifest = manifests.find(text => (
        text && JSON.parse(text).revision === previousRevision
      ))!;
      const orphanPath = `data/objects/${'a'.repeat(64)}.json`;
      await fileSystem.writeText(orphanPath, '{}');
      fileSystem.replaceNextWrite(
        /workspace_manifest_[ab]\.json$/,
        corruption === 'substituted' ? previousManifest : corruption === 'empty' ? '' : '{'
      );
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(writeField('settings', { theme: 'light', apiKey: 'changed' }))
        .rejects.toThrow('manifest failed read-back verification');
      expect(storage.getWorkspaceRevision()).toBe(previousRevision);
      await expect(fileSystem.readText(orphanPath)).resolves.toBe('{}');
      await expect(storage.synchronizeWorkspaceRevision(handle)).resolves.toBe(previousRevision);
      await expect(readField('settings')).resolves.toEqual(previousSettings);
      await expect(writeField('settings', { theme: 'light', apiKey: 'retry' }))
        .resolves.toBe(previousRevision + 1);
      await expect(fileSystem.readText(orphanPath)).resolves.toBeNull();
    }
  );

  it('keeps committed revisions writable when garbage collection fails', async () => {
    await seedWorkspace([createSession('Protected')]);
    const orphanPath = `data/objects/${'a'.repeat(64)}.json`;
    await fileSystem.writeText(orphanPath, '{}');
    const objects = await fileSystem.getDirectory('data/objects');
    const remove = vi.spyOn(objects, 'removeEntry').mockRejectedValueOnce(
      new Error('Simulated garbage collection failure.')
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const previousRevision = storage.getWorkspaceRevision();

    await expect(writeField('settings', { theme: 'light', apiKey: 'saved' }))
      .resolves.toBe(previousRevision + 1);
    expect(storage.getWorkspaceRevision()).toBe(previousRevision + 1);
    await expect(readField('settings')).resolves.toEqual({ theme: 'light', apiKey: 'saved' });
    expect(warn).toHaveBeenCalledWith(
      'Workspace saved, but garbage collection failed; cleanup will retry on a later save.',
      expect.any(Error)
    );
    expect(remove).toHaveBeenCalled();

    await expect(writeField('settings', { theme: 'dark', apiKey: 'next' }))
      .resolves.toBe(previousRevision + 2);
    await expect(fileSystem.readText(orphanPath)).resolves.toBeNull();
    await storage.synchronizeWorkspaceRevision(handle);
    await expect(readField('settings')).resolves.toEqual({ theme: 'dark', apiKey: 'next' });
    warn.mockRestore();
  });

  it('rejects a stale writer before overwriting workspace data', async () => {
    await writeField('settings',
      { theme: 'dark', apiKey: 'first' }
    );
    const active = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_b.json') || ''
    );
    await fileSystem.writeText(
      'data/workspace_manifest_a.json',
      JSON.stringify({ ...active, revision: 2, createdAt: active.createdAt + 1 })
    );

    await expect(writeField('settings',
      { theme: 'dark', apiKey: 'must-not-write' }
    )).rejects.toMatchObject({
      name: 'WorkspaceRevisionConflictError',
      expectedRevision: 1,
      actualRevision: 2
    });
    const newest = JSON.parse(
      await fileSystem.readText('data/workspace_manifest_a.json') || ''
    );
    expect(newest.settings.sha256).toBe(active.settings.sha256);
  });

  it('falls back as a whole when the newest generation is corrupt', async () => {
    const initialSessions = [createSession('Initial')];
    const replacementSessions = [createSession('Replacement')];
    await seedWorkspace(initialSessions);
    await writeField('sessions',
      replacementSessions
    );

    const manifests = await Promise.all([
      fileSystem.readText('data/workspace_manifest_a.json'),
      fileSystem.readText('data/workspace_manifest_b.json')
    ]);
    const parsed = manifests.map(text => JSON.parse(text || ''));
    const newest = parsed.sort((left, right) => right.revision - left.revision)[0];
    const previous = parsed[1];
    expect(await readField('sessions')).toEqual(replacementSessions);

    await fileSystem.writeText(
      `data/objects/${newest.sessions[0].sha256}.json`,
      '{"not":"the referenced session"}'
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(storage.synchronizeWorkspaceRevision(handle)).resolves.toBe(
      previous.revision
    );
    await expect(readField('sessions')).resolves.toEqual(initialSessions);

    await fileSystem.writeText(
      `data/objects/${previous.sessions[0].sha256}.json`,
      '{"also":"invalid"}'
    );
    await expect(storage.synchronizeWorkspaceRevision(handle))
      .rejects.toThrow('No complete local workspace generation');
    warn.mockRestore();
  });

  it('does not replace two corrupt generation manifests with an empty workspace', async () => {
    await seedWorkspace([createSession('Protected')]);
    await fileSystem.writeText('data/workspace_manifest_a.json', '{');
    await fileSystem.writeText('data/workspace_manifest_b.json', '{"schemaVersion":99}');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(storage.synchronizeWorkspaceRevision(handle)).rejects.toThrow(
      'No complete local workspace generation'
    );
    expect(await fileSystem.readText('data/sessions.json')).toBeNull();
    warn.mockRestore();
  });

  it('stores attachment bytes by SHA-256 and resolves them for API input', async () => {
    const localBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['private notes'], 'notes.txt', { type: 'text/plain' })
    );
    const originalSessions = [createSession('Attached', [{
      localBlob,
      name: 'notes.txt',
      type: 'text/plain',
      size: 13
    }])];
    await seedWorkspace(originalSessions);

    const storedSessions = await readField('sessions');
    const storedAttachment = storedSessions?.[0].messages[0].attachments?.[0];
    expect(storedAttachment).toMatchObject({
      name: 'notes.txt',
      type: 'text/plain',
      size: 13,
      localBlob
    });
    await expect(storage.getAttachmentDataUrl(
      handle,
      storedAttachment!
    )).resolves.toBe(
      'data:text/plain;base64,cHJpdmF0ZSBub3Rlcw=='
    );
    expect(await fileSystem.readText(`data/blobs/${localBlob.sha256}`))
      .toBe('private notes');
  });

  it('adds runtime attachment metadata from validated blob references', async () => {
    const imageBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['image bytes'], 'image.png', { type: 'image/png' })
    );
    const documentBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['document bytes'], 'document.txt', { type: 'text/plain' })
    );
    await seedWorkspace([createSession('Attachments', [
      {
        name: 'image.png',
        type: 'image/png',
        size: imageBlob.byteSize,
        localBlob: imageBlob
      },
      {
        name: 'document.txt',
        type: 'text/plain',
        size: documentBlob.byteSize,
        localBlob: documentBlob
      }
    ])]);

    const sessions = await readField('sessions');
    const [image, document] = sessions[0].messages[0].attachments!;
    expect(image.size).toBe(imageBlob.byteSize);
    expect(image.previewUrl).toMatch(/^blob:/);
    expect(document.size).toBe(documentBlob.byteSize);
    expect(document.previewUrl).toBeUndefined();
  });

  it('strips transient attachment fields before an atomic workspace write', async () => {
    const imageBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['image bytes'], 'image.png', { type: 'image/png' })
    );
    await seedWorkspace([createSession('Runtime preview', [{
      name: 'image.png',
      type: 'image/png',
      size: imageBlob.byteSize,
      localBlob: imageBlob
    }])]);

    const sessionsWithRuntimeMetadata = await readField('sessions');
    const runtimeAttachment = sessionsWithRuntimeMetadata[0].messages[0].attachments?.[0];
    expect(runtimeAttachment?.previewUrl).toMatch(/^blob:/);
    runtimeAttachment!.content = 'data:image/png;base64,aW1hZ2UgYnl0ZXM=';

    await expect(storage.writeWorkspaceState(handle, {
      sessions: sessionsWithRuntimeMetadata
    }, { publishTwice: true })).resolves.toBeTypeOf('number');

    const storedSnapshot = await storage.readWorkspaceSnapshot(handle);
    try {
      expect(storedSnapshot.sessions[0].messages[0].attachments?.[0])
        .not.toHaveProperty('previewUrl');
      expect(storedSnapshot.sessions[0].messages[0].attachments?.[0])
        .not.toHaveProperty('content');
    } finally {
      storedSnapshot.release?.();
    }
  });

  it('keeps blob reference metadata and warns when an image preview is unreadable', async () => {
    const imageBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['image bytes'], 'image.png', { type: 'image/png' })
    );
    await seedWorkspace([createSession('Broken preview', [{
      name: 'image.png',
      type: 'image/png',
      size: imageBlob.byteSize,
      localBlob: imageBlob
    }])]);
    await fileSystem.remove(`data/blobs/${imageBlob.sha256}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const sessions = await readField('sessions');
    const attachment = sessions[0].messages[0].attachments![0];
    expect(attachment.size).toBe(imageBlob.byteSize);
    expect(attachment.previewUrl).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('is missing.')
    );
    warn.mockRestore();
  });

  it.each([true, false])('preserves prompt caching=%s after saving and reloading', async promptCaching => {
    const session = createSession('Caching preference');
    session.config.promptCaching = promptCaching;
    await seedWorkspace([session]);
    await storage.synchronizeWorkspaceRevision(handle);
    expect((await readField('sessions'))[0].config.promptCaching).toBe(promptCaching);
  });

  it('preserves cache diagnostics after saving and reloading a workspace', async () => {
    const session = createSession('Cache diagnostics');
    session.messages.push({
      id: 'assistant-cache', role: 'assistant', content: 'Answer', timestamp: 2,
      modelName: 'GPT-6 Astra',
      promptCacheDiagnostics: {
        type: 'cache_miss', reason: 'tools_changed', cache_missed_tokens: 2000,
        comparison_reusable_tokens: 3000
      }
    });
    await seedWorkspace([session]);
    await storage.synchronizeWorkspaceRevision(handle);
    await expect(readField('sessions')).resolves.toEqual([session]);
  });

  it('saves new API cache usage and subsequent edits without blocking the workspace', async () => {
    const session = createSession('Cache usage');
    const usage = {
      input_tokens: 12000,
      input_tokens_details: {
        cached_tokens: 4000, cache_write_tokens: 7000,
        cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 }
      },
      output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 10 },
      total_tokens: 12050
    };
    session.messages.push({
      id: 'assistant-usage', role: 'assistant', content: 'Answer', timestamp: 2, usage,
      modelName: 'GPT-6 Astra'
    });
    await seedWorkspace([session]);
    session.title = 'Edited after response';
    await writeField('sessions', [session]);
    await storage.synchronizeWorkspaceRevision(handle);
    await expect(readField('sessions')).resolves.toEqual([session]);
  });

  it('preserves manifest session order through repeated validation', async () => {
    const sessions = ['Alpha', 'Beta', 'Gamma', 'Delta'].map(title => createSession(title));
    await seedWorkspace(sessions);

    await expect(readField('sessions')).resolves.toEqual(sessions);
    await storage.synchronizeWorkspaceRevision(handle);
    await expect(readField('sessions')).resolves.toEqual(sessions);
  });

  it('warns and falls back when the newest manifest cannot be parsed', async () => {
    await seedWorkspace([createSession('Stable')]);
    await writeField('sessions', [createSession('Updated')]);

    const [manifestA, manifestB] = await Promise.all([
      fileSystem.readText('data/workspace_manifest_a.json'),
      fileSystem.readText('data/workspace_manifest_b.json')
    ]);
    const generations = ([
      ['a', manifestA],
      ['b', manifestB]
    ] as const)
      .map(([slot, text]) => ({ slot, revision: JSON.parse(text || '{}').revision }))
      .sort((left, right) => right.revision - left.revision);
    await fileSystem.writeText(
      `data/workspace_manifest_${generations[0].slot}.json`,
      '{'
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(storage.synchronizeWorkspaceRevision(handle)).resolves.toBe(
      generations[1].revision
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Ignored incomplete workspace generation'),
      expect.anything()
    );
    warn.mockRestore();
  });

  it('does not downgrade a missing blob to metadata-only attachment data', async () => {
    const localBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['protected bytes'], 'protected.txt', { type: 'text/plain' })
    );
    await seedWorkspace([createSession('Protected blob', [{
      name: 'protected.txt',
      type: 'text/plain',
      size: 15,
      localBlob
    }])]);
    await fileSystem.remove(`data/blobs/${localBlob.sha256}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(storage.synchronizeWorkspaceRevision(handle)).rejects.toThrow(
      'No complete local workspace generation'
    );
    expect(await fileSystem.readText('data/sessions.json')).toBeNull();
    warn.mockRestore();
  });

  it('does not collect staged bytes before their session reference is published', async () => {
    const localBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['staged bytes'], 'staged.txt', { type: 'text/plain' })
    );

    await writeField('settings',
      { theme: 'light', apiKey: 'updated-key' }
    );
    expect(await fileSystem.readText(`data/blobs/${localBlob.sha256}`))
      .toBe('staged bytes');

    await writeField('sessions', [createSession('Staged', [{
      name: 'staged.txt',
      type: 'text/plain',
      size: 12,
      localBlob
    }])]);
    expect(await fileSystem.readText(`data/blobs/${localBlob.sha256}`))
      .toBe('staged bytes');
  });

  it('retains a blob stored while a concurrent save is listing blobs for collection', async () => {
    const first = new File(['first attachment bytes'], 'first.txt', { type: 'text/plain' });
    const firstBlob = await storage.storeAttachmentBlob(handle, first);
    const firstSession = createSession('First', [{
      name: 'first.txt', type: 'text/plain', size: first.size, localBlob: firstBlob
    }]);
    await writeField('sessions', [firstSession]);

    // A message send stores its attachment while an unrelated save's garbage
    // collection has already computed what to keep and is listing blobs/.
    const blobs = await fileSystem.getDirectory('data/blobs');
    const second = new File(['second attachment bytes'], 'second.txt', { type: 'text/plain' });
    let secondBlob: Awaited<ReturnType<typeof storage.storeAttachmentBlob>> | null = null;
    const originalEntries = blobs.entries.bind(blobs);
    let armed = true;
    (blobs as { entries: () => AsyncGenerator<unknown> }).entries = async function* () {
      if (armed) {
        armed = false;
        secondBlob = await storage.storeAttachmentBlob(handle, second);
      }
      yield* originalEntries();
    };
    await writeField('settings', { theme: 'dark', apiKey: '' });

    expect(secondBlob).not.toBeNull();
    expect(await fileSystem.readText(`data/blobs/${secondBlob!.sha256}`))
      .toBe('second attachment bytes');
    await writeField('sessions', [firstSession, createSession('Second', [{
      name: 'second.txt', type: 'text/plain', size: second.size, localBlob: secondBlob!
    }])]);
    expect((await readField('sessions')).map(session => session.title))
      .toEqual(['First', 'Second']);
  });

  it('retains content needed by a pinned snapshot across later saves', async () => {
    const localBlob = await storage.storeAttachmentBlob(
      handle,
      new File(['pinned bytes'], 'pinned.txt', { type: 'text/plain' })
    );
    await seedWorkspace([createSession('Pinned', [{
      name: 'pinned.txt',
      type: 'text/plain',
      size: 12,
      localBlob
    }])]);
    const snapshot = await storage.readWorkspaceSnapshot(handle);

    await writeField('sessions', [createSession('Second')]);
    await writeField('sessions', [createSession('Third')]);
    await writeField('sessions', [createSession('Fourth')]);
    await expect(snapshot.readBlob(localBlob)).resolves.toBeInstanceOf(Blob);
    expect(await fileSystem.readText(`data/blobs/${localBlob.sha256}`))
      .toBe('pinned bytes');

    snapshot.release?.();
    await writeField('sessions', [createSession('Fifth')]);
    expect(await fileSystem.readText(`data/blobs/${localBlob.sha256}`)).toBeNull();
  });

  it('keeps the active generation unchanged when a replacement write fails', async () => {
    const initialSessions = [createSession('Initial')];
    await seedWorkspace(initialSessions);
    const revisionBefore = storage.getWorkspaceRevision();
    const manifestBefore = await fileSystem.readText('data/workspace_manifest_a.json');
    fileSystem.failNextWrite(/objects\/[a-f0-9]{64}\.json$/);

    await expect(storage.replaceWorkspaceSnapshot(
      handle,
      {
        sessions: [createSession('Replacement')],
        settings: { theme: 'light' },
        instructions,
        blobs: new Map()
      }
    )).rejects.toThrow('Simulated disk full');

    expect(storage.getWorkspaceRevision()).toBe(revisionBefore);
    expect(await fileSystem.readText('data/workspace_manifest_a.json'))
      .toBe(manifestBefore);
    await expect(readField('sessions')).resolves.toEqual(initialSessions);
  });

  it('creates a verified recovery point, preserves the local key, and supports undo', async () => {
    const initialSessions = [createSession('Initial')];
    const replacementSessions = [createSession('Replacement')];
    await seedWorkspace(initialSessions);
    const {
      restoreWorkspaceArchive,
      undoLastWorkspaceMutation
    } = await import('./workspaceRestore');
    const archive = await createManualArchive(replacementSessions, 40, {
      settings: {
        theme: 'light',
        apiKey: 'must-not-be-restored',
        lastActiveSessionId: replacementSessions[0].id
      }
    });

    await restoreWorkspaceArchive(handle, archive, {
      filename: 'replacement.zip'
    });
    await expect(readField('sessions')).resolves.toEqual(replacementSessions);
    await expect(readField('settings')).resolves.toMatchObject({
      theme: 'light',
      apiKey: 'initial-key'
    });
    expect(await storage.readInternalRecoveryArchive(handle)).not.toBeNull();

    await undoLastWorkspaceMutation(handle);
    await expect(readField('sessions')).resolves.toEqual(initialSessions);
    await expect(readField('settings')).resolves.toMatchObject({
      theme: 'dark',
      apiKey: 'initial-key'
    });
  });

  it('aborts restore without changing the workspace when recovery persistence fails', async () => {
    const initialSessions = [createSession('Initial')];
    await seedWorkspace(initialSessions);
    const { restoreWorkspaceArchive } = await import('./workspaceRestore');
    const archive = await createManualArchive([createSession('Replacement')], 2);
    fileSystem.failNextWrite(/recovery\/pre-restore\.zip$/);

    await expect(restoreWorkspaceArchive(handle, archive))
      .rejects.toThrow('Simulated disk full');
    await expect(readField('sessions')).resolves.toEqual(initialSessions);
  });

  it('merges chats atomically while preserving local settings, selection, and files', async () => {
    const initialSessions = [createSession('Initial')];
    await seedWorkspace(initialSessions);
    const importedBlob = new Blob(['imported attachment'], {
      type: 'text/plain'
    });
    const importedReference = {
      sha256: await sha256Blob(importedBlob),
      byteSize: importedBlob.size,
      mimeType: importedBlob.type
    };
    const importedInstruction: SystemInstruction = {
      id: 'instruction-imported',
      title: 'Imported',
      content: 'Use imported rules.'
    };
    const importedSession = {
      ...createSession('Imported', [{
        name: 'imported.txt',
        type: 'text/plain',
        size: importedBlob.size,
        localBlob: importedReference
      }]),
      config: chatConfig({ systemInstructionId: importedInstruction.id }),
      lastModified: 20
    };
    const { inspectWorkspaceArchive } = await import('./workspaceArchive');
    const { mergeWorkspaceArchive } = await import('./workspaceMerge');
    const {
      undoLastWorkspaceMutation
    } = await import('./workspaceRestore');
    const archive = await createManualArchive([importedSession], 20, {
      settings: {
        theme: 'light',
        apiKey: 'must-not-be-restored',
        lastActiveSessionId: importedSession.id
      },
      instructions: [importedInstruction],
      readBlob: async reference => {
        if (reference.sha256 === importedReference.sha256) return importedBlob;
        throw new Error('Unexpected imported blob.');
      }
    });

    const result = await mergeWorkspaceArchive(handle, archive, {
      filename: 'merge.zip'
    });

    expect(result.counts).toEqual({
      imported: 1,
      skipped: 0,
      divergent: 0
    });
    await expect(readField('settings')).resolves.toEqual({
      theme: 'dark',
      apiKey: 'initial-key',
      lastActiveSessionId: initialSessions[0].id
    });
    const mergedSessions = await readField('sessions') as Session[];
    expect(mergedSessions.map(session => session.id)).toEqual([
      importedSession.id,
      initialSessions[0].id
    ]);
    const mergedAttachment = mergedSessions[0].messages[0].attachments?.[0];
    await expect(storage.readLocalBlob(
      handle,
      mergedAttachment!.localBlob!
    )).resolves.toBeInstanceOf(Blob);
    await expect(readField('instructions')).resolves.toEqual([...instructions, importedInstruction]);
    const recoveryArchive = await storage.readInternalRecoveryArchive(handle);
    expect(recoveryArchive).not.toBeNull();
    expect((await inspectWorkspaceArchive(
      recoveryArchive!,
      { retainBlobs: false }
    )).preview.reason).toBe('pre-merge');

    await undoLastWorkspaceMutation(handle);
    await expect(readField('sessions')).resolves.toEqual(initialSessions);
    await expect(storage.readInternalRecoveryArchive(handle)).resolves.toBeNull();
  });

  it('does not publish a merge when recovery or generation persistence fails', async () => {
    const initialSessions = [createSession('Initial')];
    await seedWorkspace(initialSessions);
    const { mergeWorkspaceArchive } = await import('./workspaceMerge');
    const archive = await createManualArchive([createSession('Imported')], 2);

    fileSystem.failNextWrite(/recovery\/pre-restore\.zip$/);
    await expect(mergeWorkspaceArchive(handle, archive))
      .rejects.toThrow('Simulated disk full');
    await expect(readField('sessions')).resolves.toEqual(initialSessions);

    fileSystem.failNextWrite(/objects\/[a-f0-9]{64}\.json$/);
    await expect(mergeWorkspaceArchive(handle, archive))
      .rejects.toThrow('Simulated disk full');
    await expect(readField('sessions')).resolves.toEqual(initialSessions);
  });

  it('keeps only the latest successful workspace mutation undoable', async () => {
    const initialSessions = [createSession('Initial')];
    await seedWorkspace(initialSessions);
    const { mergeWorkspaceArchive } = await import('./workspaceMerge');
    const { undoLastWorkspaceMutation } = await import('./workspaceRestore');

    await mergeWorkspaceArchive(
      handle,
      await createManualArchive([createSession('First')], 10)
    );
    const sessionsAfterFirst = await readField('sessions');
    await mergeWorkspaceArchive(
      handle,
      await createManualArchive([createSession('Second')], 11)
    );

    await undoLastWorkspaceMutation(handle);
    await expect(readField('sessions')).resolves.toEqual(sessionsAfterFirst);
    await expect(undoLastWorkspaceMutation(handle))
      .rejects.toThrow('No verified workspace recovery point');
  });

  it('retains the prior undo point when a later merge fails', async () => {
    const initialSessions = [createSession('Initial')];
    await seedWorkspace(initialSessions);
    const { mergeWorkspaceArchive } = await import('./workspaceMerge');
    const { undoLastWorkspaceMutation } = await import('./workspaceRestore');

    await mergeWorkspaceArchive(
      handle,
      await createManualArchive([createSession('Successful')], 20)
    );
    fileSystem.failNextWrite(/objects\/[a-f0-9]{64}\.json$/);
    await expect(mergeWorkspaceArchive(
      handle,
      await createManualArchive([createSession('Failed')], 21)
    )).rejects.toThrow('Simulated disk full');

    await undoLastWorkspaceMutation(handle);
    await expect(readField('sessions')).resolves.toEqual(initialSessions);
  });
});

describe('unsupported local workspace contract', () => {
  const stubRuntime = (fileSystem: MemoryFileSystem, electron = true): void => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubGlobal('window', {
      ...(electron ? { electronAPI: createElectronBridgeMock() } : {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    });
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: vi.fn(async () => fileSystem.root)
      }
    });
    vi.stubGlobal('FileReader', MemoryFileReader);
    vi.resetModules();
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('rejects canonical-file data without publishing an empty v5 workspace', async () => {
    const fileSystem = new MemoryFileSystem();
    const legacySessions = [createSession('Legacy')];
    await seedLegacyWorkspaceFiles(fileSystem, legacySessions);
    const originalSessions = await fileSystem.readText('data/sessions.json');
    stubRuntime(fileSystem);

    const storage = await import('./storage');
    const handle = await storage.getStorageHandle();
    await expect(storage.synchronizeWorkspaceRevision(handle)).rejects.toThrow(
      'unsupported storage format'
    );
    expect(await fileSystem.readText('data/workspace_manifest_a.json')).toBeNull();
    expect(await fileSystem.readText('data/workspace_manifest_b.json')).toBeNull();
    expect(await fileSystem.readText('data/sessions.json')).toBe(originalSessions);
  });

  it('refuses to initialize over a workspace left in the retired IndexedDB store', async () => {
    const fileSystem = new MemoryFileSystem();
    stubRuntime(fileSystem, false);
    const succeed = <T,>(result: T) => {
      const request = { result, onsuccess: null as (() => void) | null, onerror: null };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    };
    const database = {
      objectStoreNames: { contains: (name: string) => name === 'files' },
      transaction: () => ({ objectStore: () => ({ count: () => succeed(3) }) }),
      close: vi.fn()
    };
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => [{ name: 'openai-studio-storage', version: 1 }]),
      open: vi.fn(() => succeed(database))
    });

    const storage = await import('./storage');
    const handle = await storage.getStorageHandle();
    await expect(storage.synchronizeWorkspaceRevision(handle)).rejects.toThrow(
      'retired IndexedDB store'
    );
    expect(database.close).toHaveBeenCalled();
    expect(await fileSystem.readText('data/workspace_manifest_a.json')).toBeNull();
  });

  it('refuses a browser whose OPFS cannot write files', async () => {
    const fileSystem = new MemoryFileSystem();
    stubRuntime(fileSystem, false);
    vi.mocked(navigator.storage.getDirectory).mockResolvedValue({
      getDirectoryHandle: async () => ({
        getFileHandle: async () => ({ kind: 'file' })
      }),
      removeEntry: async () => undefined
    } as unknown as FileSystemDirectoryHandle);

    const storage = await import('./storage');
    await expect(storage.getStorageHandle()).rejects.toThrow(
      'writable Origin Private File System'
    );
  });
});
