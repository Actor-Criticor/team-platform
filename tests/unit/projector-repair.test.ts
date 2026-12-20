import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, mkdirp, removeTree } from '../../packages/platform/file.ts';
import { openStore } from '../../packages/core/store.ts';
import type { SqliteStore } from '../../packages/core/store.ts';
import { silentLogger } from '../../packages/core/log.ts';
import { repairProjection } from '../../apps/teamd/projector.ts';
import { EV } from '../../packages/protocol/events.ts';
import type { TeamEvent } from '../../packages/protocol/types.ts';

const dirs: string[] = [];
const stores: SqliteStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // ignore
    }
  }
  for (const dir of dirs.splice(0)) removeTree(dir);
});

function open(): SqliteStore {
  const dir = makeTempDir('team-repair-');
  dirs.push(dir);
  mkdirp(dir);
  const store = openStore(path.join(dir, 'team.db'));
  stores.push(store);
  return store;
}

function event(type: string, payload: unknown, lamport: number): TeamEvent {
  return {
    eventId: String(lamport).padStart(64, '0'),
    projectId: 'p_abcd1234',
    lamport,
    origin: 'node_abcd1234',
    type,
    actor: { kind: 'human', memberId: 'm_b', agentId: null },
    payload,
    refs: [],
    createdAt: 1_000 + lamport,
    prevHash: null,
  };
}

test('repairProjection：历史只有 accepted 终态、提交却停在 pending 时能修正', () => {
  const store = open();
  store.putProject({
    projectId: 'p_abcd1234',
    name: '修复',
    createdAt: 1,
    leaderId: 'm_a',
    inviteSecret: 'x',
    hubUrls: [],
    settings: { approvalDirs: [], stewards: [], snapshotIntervalMs: 0, previewEnabled: false },
  });
  store.putSubmission({
    submissionId: 's_1',
    projectId: 'p_abcd1234',
    author: '甲',
    memberId: 'm_a',
    paths: ['a.txt'],
    message: 'x',
    reviewers: ['m_b'],
    status: 'pending',
    createdAt: 1,
    decidedAt: null,
    decidedBy: null,
    reason: null,
    baseSnapshotId: null,
    snapshotId: null,
    staged: null,
  });
  store.appendEvent(event(EV.SUBMIT_ACCEPTED, { submissionId: 's_1', snapshotId: 'f'.repeat(64), by: 'm_b' }, 7));

  const replayed = repairProjection({ store, projectId: 'p_abcd1234', log: silentLogger() });
  assert.equal(replayed, 1);
  const fixed = store.getSubmission('s_1')!;
  assert.equal(fixed.status, 'accepted');
  assert.equal(fixed.snapshotId, 'f'.repeat(64));
});
