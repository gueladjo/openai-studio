import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceGenerationAdapter, WorkspaceGenerationData } from './workspaceGenerationStore';
import { WorkspaceGenerationStore } from './workspaceGenerationStore';
import { sessionFixture } from '../test/fixtures';
import { serializeCanonicalJson, sha256Text } from './contentAddressing';
import { getObjectPath, WORKSPACE_MANIFEST_SLOTS } from './workspaceGeneration';

class MemoryAdapter implements WorkspaceGenerationAdapter {
  readonly files = new Map<string, Blob | string>();
  beforeReadBlob: ((path: string) => Promise<void>) | null = null;

  async readText(path: string): Promise<string | null> {
    const value = this.files.get(path);
    return typeof value === 'string' ? value : null;
  }

  async writeText(path: string, text: string): Promise<void> {
    this.files.set(path, text);
  }

  async readBlob(path: string): Promise<Blob | null> {
    await this.beforeReadBlob?.(path);
    const value = this.files.get(path);
    return value instanceof Blob ? value : null;
  }

  async writeBlob(path: string, blob: Blob): Promise<void> {
    this.files.set(path, blob);
  }

  async delete(path: string): Promise<void> {
    this.files.delete(path);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.files.keys()].filter(path => path.startsWith(prefix));
  }
}

const emptyWorkspace = (apiKey: string): WorkspaceGenerationData => ({
  sessions: [],
  settings: { theme: 'dark', apiKey },
  instructions: [],
  projects: [],
  projectRemoteState: { indexes: {}, cleanupTombstones: [] }
});

describe('workspace generation store', () => {
  it('keeps a blob that is still being stored when a concurrent save collects garbage', async () => {
    const adapter = new MemoryAdapter();
    const store = new WorkspaceGenerationStore(adapter);
    await store.commit(null, emptyWorkspace('first'));

    // Block the read-back that follows the blob write and let a save's garbage
    // collection run in that window.
    let interleaved = false;
    adapter.beforeReadBlob = async path => {
      if (interleaved || !adapter.files.has(path)) return;
      interleaved = true;
      adapter.beforeReadBlob = null;
      await store.commit(0, emptyWorkspace('second'));
    };

    const reference = await store.storeBlob(new Blob(['attachment bytes']), 'text/plain');

    expect(interleaved).toBe(true);
    expect(await store.readBlob(reference)).not.toBeNull();
  });

  it('rejects a generation with duplicate message IDs across separate session files and falls back', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = new MemoryAdapter();
    const store = new WorkspaceGenerationStore(adapter);

    await store.commit(null, {
      ...emptyWorkspace('good-key'),
      sessions: [
        sessionFixture({
          id: 'session-1',
          messages: [{ id: 'msg-1', role: 'user', content: 'Hello', timestamp: 1 }]
        })
      ]
    });

    // Craft a newer manifest in slot B whose two session objects are each valid
    // in isolation, but collide on message.id across sessions.
    const slotAManifest = JSON.parse((await adapter.readText(WORKSPACE_MANIFEST_SLOTS[0]))!);
    const duplicateA = sessionFixture({
      id: 'session-dup-a',
      messages: [{ id: 'shared-msg-id', role: 'user', content: 'A', timestamp: 1 }]
    });
    const duplicateB = sessionFixture({
      id: 'session-dup-b',
      messages: [{ id: 'shared-msg-id', role: 'user', content: 'B', timestamp: 2 }]
    });
    const textA = serializeCanonicalJson(duplicateA);
    const textB = serializeCanonicalJson(duplicateB);
    const refA = {
      id: duplicateA.id,
      sha256: sha256Text(textA),
      byteLength: new TextEncoder().encode(textA).byteLength
    };
    const refB = {
      id: duplicateB.id,
      sha256: sha256Text(textB),
      byteLength: new TextEncoder().encode(textB).byteLength
    };
    await adapter.writeText(getObjectPath(refA), textA);
    await adapter.writeText(getObjectPath(refB), textB);

    const corruptManifest = {
      ...slotAManifest,
      revision: slotAManifest.revision + 1,
      sessions: [refA, refB]
    };
    await adapter.writeText(WORKSPACE_MANIFEST_SLOTS[1], serializeCanonicalJson(corruptManifest));

    const loaded = await store.readCurrent();
    expect(loaded?.slot).toBe(WORKSPACE_MANIFEST_SLOTS[0]);
    expect(loaded?.manifest.revision).toBe(slotAManifest.revision);
    expect(loaded?.sessions.map(session => session.id)).toEqual(['session-1']);
    warn.mockRestore();
  });
});
