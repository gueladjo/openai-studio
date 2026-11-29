import { describe, expect, it, vi } from 'vitest';
import {
  createManagedBackupFilename,
  FileSystemAccessBackupDestination
} from './backupDestination';
import { sha256Blob } from './contentAddressing';

interface MockFileEntry {
  content: Blob;
  corruptReadBack?: boolean;
  failWrite?: boolean;
  aborted: boolean;
}

const createMockDirectory = (options: {
  corruptFinalReadBack?: boolean;
  failFinalWrite?: boolean;
} = {}) => {
  const files = new Map<string, MockFileEntry>();
  const abortedNames: string[] = [];

  const directory = {
    queryPermission: vi.fn(async () => 'granted' as PermissionState),
    requestPermission: vi.fn(async () => 'granted' as PermissionState),
    getFileHandle: vi.fn(async (name: string, opts?: { create?: boolean }) => {
      let entry = files.get(name);
      if (!entry) {
        if (!opts?.create) throw new DOMException('Missing', 'NotFoundError');
        const isFinal = !name.startsWith('.openai-studio-backup-partial-');
        entry = {
          content: new Blob([]),
          corruptReadBack: isFinal && Boolean(options.corruptFinalReadBack),
          failWrite: isFinal && Boolean(options.failFinalWrite),
          aborted: false
        };
        files.set(name, entry);
      }
      const target = entry;
      return {
        kind: 'file' as const,
        name,
        createWritable: async () => ({
          write: async (data: Blob) => {
            if (target.failWrite) {
              throw new Error('Disk write interrupted.');
            }
            target.content = data;
          },
          close: async () => undefined,
          abort: async () => {
            target.aborted = true;
            abortedNames.push(name);
          }
        }),
        getFile: async () => {
          if (target.corruptReadBack) {
            return new Blob([new Uint8Array(target.content.size).fill(0xff)]);
          }
          return target.content;
        }
      };
    }),
    removeEntry: vi.fn(async (name: string) => {
      files.delete(name);
    }),
    entries: async function* () {
      for (const [name, entry] of files) {
        yield [name, { kind: 'file', name, getFile: async () => entry.content }] as const;
      }
    }
  } as unknown as FileSystemDirectoryHandle;

  return { directory, files, abortedNames };
};

describe('FileSystemAccessBackupDestination', () => {
  const filename = createManagedBackupFilename(1, 'fsa-fallback');

  it('removes both partial and target files when final read-back verification fails without move()', async () => {
    const { directory, files } = createMockDirectory({ corruptFinalReadBack: true });
    const destination = new FileSystemAccessBackupDestination(directory);
    const archive = new Blob(['verified backup archive bytes'], { type: 'application/zip' });
    const hash = await sha256Blob(archive);

    await expect(destination.writeAtomic(filename, archive, hash))
      .rejects.toThrow('final backup failed read-back verification');

    expect(files.size).toBe(0);
    expect(files.has(filename)).toBe(false);
  });

  it('aborts finalWritable and removes partial and target files when copy-to-final write fails without move()', async () => {
    const { directory, files, abortedNames } = createMockDirectory({ failFinalWrite: true });
    const destination = new FileSystemAccessBackupDestination(directory);
    const archive = new Blob(['verified backup archive bytes'], { type: 'application/zip' });
    const hash = await sha256Blob(archive);

    await expect(destination.writeAtomic(filename, archive, hash))
      .rejects.toThrow('Disk write interrupted.');

    expect(abortedNames).toEqual([filename]);
    expect(files.size).toBe(0);
    expect(files.has(filename)).toBe(false);
  });

  it('publishes and removes the partial when copy-to-final read-back succeeds without move()', async () => {
    const { directory, files } = createMockDirectory();
    const destination = new FileSystemAccessBackupDestination(directory);
    const archive = new Blob(['verified backup archive bytes'], { type: 'application/zip' });
    const hash = await sha256Blob(archive);

    await destination.writeAtomic(filename, archive, hash);

    expect([...files.keys()]).toEqual([filename]);
    expect(await (await destination.read(filename)).text()).toBe('verified backup archive bytes');
  });
});
