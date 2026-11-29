import { createHash, randomUUID } from 'crypto';
import { createReadStream } from 'fs';
import { promises as fs } from 'fs';
import path from 'path';

export const MANAGED_BACKUP_PATTERN =
  /^openai-studio-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[A-Za-z0-9_-]{8,128}\.zip$/;
const PARTIAL_PREFIX = '.openai-studio-backup-partial-';
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;

const assertManagedFilename = (filename) => {
  if (typeof filename !== 'string' || !MANAGED_BACKUP_PATTERN.test(filename)) {
    throw new Error('Managed backup filename is invalid.');
  }
};

const assertSha256 = (digest) => {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('Expected backup SHA-256 is invalid.');
  }
};

const serializeError = (error) => (
  error instanceof Error ? error.message : String(error)
);

// Node's fs errors embed absolute paths in their messages. Only the code
// crosses IPC so the renderer never sees the destination path.
const withSafeFsErrors = async (subject, operation) => {
  try {
    return await operation();
  } catch (error) {
    if (error && typeof error === 'object' && typeof error.syscall === 'string') {
      throw new Error(`${subject} is unavailable (${error.code || 'unknown error'}).`);
    }
    throw error;
  }
};

const hashFile = async (filename) => {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(filename)) {
    hash.update(chunk);
    size += chunk.byteLength;
    if (size > MAX_ARCHIVE_BYTES) {
      throw new Error('Backup exceeds the archive size limit.');
    }
  }
  return { size, sha256: hash.digest('hex') };
};

export class BackupFileManager {
  constructor() {
    this.configurationPath = null;
    this.destinationPath = null;
    this.writes = new Map();
    this.activePartialPaths = new Set();
    this.startingWrites = 0;
    this.finishingWrites = 0;
    this.abortGeneration = 0;
  }

  hasActiveWrites() {
    return (
      this.startingWrites > 0 ||
      this.writes.size > 0 ||
      this.finishingWrites > 0
    );
  }

  async initialize(userDataPath, options = {}) {
    if (typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) {
      throw new Error('Electron user-data path is invalid.');
    }
    this.configurationPath = path.join(
      userDataPath,
      'backup-destination.json'
    );
    try {
      const value = JSON.parse(await fs.readFile(this.configurationPath, 'utf8'));
      if (typeof value.path === 'string' && path.isAbsolute(value.path)) {
        this.destinationPath = value.path;
        if (options.cleanupStalePartials !== false) {
          await this.cleanupStalePartials();
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }

  getStatus() {
    return this.destinationPath ? 'connected' : 'unavailable';
  }

  async setDestination(destinationPath) {
    if (
      !this.configurationPath ||
      typeof destinationPath !== 'string' ||
      !path.isAbsolute(destinationPath)
    ) {
      throw new Error('Backup destination path is invalid.');
    }
    if (this.hasActiveWrites()) {
      throw new Error('Wait for the current backup write to finish before changing the backup folder.');
    }
    const stat = await withSafeFsErrors('The backup folder', () => fs.stat(destinationPath));
    if (!stat.isDirectory()) throw new Error('Backup destination is not a directory.');
    if (this.hasActiveWrites()) {
      throw new Error('Wait for the current backup write to finish before changing the backup folder.');
    }
    this.destinationPath = destinationPath;
    const temporaryConfiguration = `${this.configurationPath}.tmp`;
    await withSafeFsErrors('The backup configuration', async () => {
      await fs.writeFile(
        temporaryConfiguration,
        JSON.stringify({ path: destinationPath }),
        { encoding: 'utf8', mode: 0o600 }
      );
      await fs.rename(temporaryConfiguration, this.configurationPath);
    });
    await this.cleanupStalePartials();
  }

  async startWrite(filename) {
    assertManagedFilename(filename);
    const destination = this.requireDestination();
    const id = randomUUID();
    const partialPath = path.join(destination, `${PARTIAL_PREFIX}${id}`);
    const generation = this.abortGeneration;
    this.startingWrites += 1;
    this.activePartialPaths.add(partialPath);
    let handle;
    try {
      handle = await withSafeFsErrors(
        'The backup folder',
        () => fs.open(partialPath, 'wx', 0o600)
      );
      if (this.abortGeneration !== generation) {
        try {
          await handle.close();
        } catch {
          // Best-effort close after abort.
        }
        try {
          await fs.unlink(partialPath);
        } catch {
          // Best-effort removal after abort.
        }
        throw new Error('Backup write session was aborted.');
      }
      this.writes.set(id, {
        filename,
        destination,
        partialPath,
        handle,
        size: 0,
        hash: createHash('sha256')
      });
      return id;
    } catch (error) {
      this.activePartialPaths.delete(partialPath);
      throw error;
    } finally {
      this.startingWrites -= 1;
    }
  }

  async writeChunk(id, chunkValue) {
    const write = this.writes.get(id);
    if (!write) throw new Error('Backup write session is invalid.');
    const chunk = Buffer.from(chunkValue);
    if (chunk.byteLength === 0) return;
    if (write.size + chunk.byteLength > MAX_ARCHIVE_BYTES) {
      await this.abortWrite(id);
      throw new Error('Backup exceeds the archive size limit.');
    }
    let offset = 0;
    while (offset < chunk.byteLength) {
      const { bytesWritten } = await withSafeFsErrors(
        'The backup file',
        () => write.handle.write(chunk, offset, chunk.byteLength - offset)
      );
      if (bytesWritten <= 0) {
        throw new Error('The backup file could not be written.');
      }
      offset += bytesWritten;
    }
    write.hash.update(chunk);
    write.size += chunk.byteLength;
  }

  async finishWrite(id, expectedSize, expectedSha256) {
    const write = this.writes.get(id);
    if (!write) throw new Error('Backup write session is invalid.');
    try {
      assertSha256(expectedSha256);
    } catch (error) {
      await this.abortWrite(id);
      throw error;
    }
    if (
      !Number.isSafeInteger(expectedSize) ||
      expectedSize < 0 ||
      expectedSize > MAX_ARCHIVE_BYTES
    ) {
      await this.abortWrite(id);
      throw new Error('Expected backup size is invalid.');
    }
    this.writes.delete(id);
    this.finishingWrites += 1;
    const finalPath = path.join(write.destination, write.filename);
    let published = false;
    try {
      await withSafeFsErrors('The backup file', async () => {
        await write.handle.sync();
        await write.handle.close();
      });
      if (
        write.size !== expectedSize ||
        write.hash.digest('hex') !== expectedSha256
      ) {
        throw new Error('Streamed backup failed size or SHA-256 verification.');
      }
      await withSafeFsErrors('The backup file', () => fs.rename(write.partialPath, finalPath));
      published = true;
      const stored = await withSafeFsErrors('The backup file', () => hashFile(finalPath));
      if (
        stored.size !== expectedSize ||
        stored.sha256 !== expectedSha256
      ) {
        throw new Error('Final backup failed read-back verification.');
      }
    } catch (error) {
      try {
        await write.handle.close();
      } catch {
        // It may already be closed.
      }
      // Nothing unverified may stay under a managed name.
      try {
        await fs.unlink(published ? finalPath : write.partialPath);
      } catch {
        // Already gone.
      }
      throw error;
    } finally {
      this.finishingWrites -= 1;
      this.activePartialPaths.delete(write.partialPath);
    }
  }

  async abortWrite(id) {
    const write = this.writes.get(id);
    if (!write) return;
    this.writes.delete(id);
    try {
      try {
        await write.handle.close();
      } catch {
        // It may already be closed.
      }
      try {
        await fs.unlink(write.partialPath);
      } catch {
        // Best-effort removal after an interrupted renderer.
      }
    } finally {
      this.activePartialPaths.delete(write.partialPath);
    }
  }

  async abortAllWrites() {
    this.abortGeneration += 1;
    const ids = [...this.writes.keys()];
    await Promise.allSettled(ids.map(id => this.abortWrite(id)));
  }

  async list() {
    const destination = this.requireDestination();
    const entries = await withSafeFsErrors(
      'The backup folder',
      () => fs.readdir(destination, { withFileTypes: true })
    );
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !MANAGED_BACKUP_PATTERN.test(entry.name)) continue;
      const stat = await withSafeFsErrors(
        'The backup file',
        () => fs.stat(path.join(destination, entry.name))
      );
      files.push({
        filename: entry.name,
        size: stat.size,
        lastModified: stat.mtimeMs
      });
    }
    return files.sort((left, right) => right.lastModified - left.lastModified);
  }

  async read(filename) {
    assertManagedFilename(filename);
    const filePath = path.join(this.requireDestination(), filename);
    const stat = await withSafeFsErrors('The backup file', () => fs.stat(filePath));
    if (!stat.isFile()) {
      throw new Error('The backup file is unavailable.');
    }
    if (stat.size > MAX_ARCHIVE_BYTES) {
      throw new Error('Backup exceeds the archive size limit.');
    }
    const data = await withSafeFsErrors(
      'The backup file',
      () => fs.readFile(filePath)
    );
    if (data.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error('Backup exceeds the archive size limit.');
    }
    return data;
  }

  async delete(filename) {
    assertManagedFilename(filename);
    await withSafeFsErrors(
      'The backup file',
      () => fs.unlink(path.join(this.requireDestination(), filename))
    );
  }

  async cleanupStalePartials() {
    const destination = this.destinationPath;
    if (!destination) return;
    const entries = await withSafeFsErrors(
      'The backup folder',
      () => fs.readdir(destination, { withFileTypes: true })
    );
    await Promise.all(entries
      .filter(entry => entry.isFile() && entry.name.startsWith(PARTIAL_PREFIX))
      .map(async entry => {
        const partialPath = path.join(destination, entry.name);
        if (this.activePartialPaths.has(partialPath)) return;
        try {
          await fs.unlink(partialPath);
        } catch (error) {
          console.warn(
            `Failed to remove stale backup partial ${entry.name}: ${serializeError(error)}`
          );
        }
      }));
  }

  requireDestination() {
    if (!this.destinationPath) throw new Error('No backup destination is configured.');
    return this.destinationPath;
  }
}
