import {
  createMockAwsEnvironment,
  invokeHttpHandler,
  makeV2Event,
  MockAwsEnvironment,
  TEST_TABLES
} from './helpers/handlerTestHarness';

import test from 'node:test';
import assert from 'node:assert/strict';
import { handler as auditLogsHandler, invalidateUsersDirectoryCache } from '../src/handlers/auditLogs';
import { handler as configHandler } from '../src/handlers/configurations';
import { AppPermission } from '../src/models/configurations.model';
import { DynamoDB } from 'idea-aws';
import { writeAuditLog } from '../src/services/auditLogService';

function getOrCreateTable(env: MockAwsEnvironment, tableName: string): Map<string, any> {
  let map = env.tables.get(tableName);
  if (!map) {
    map = new Map<string, any>();
    env.tables.set(tableName, map);
  }
  return map;
}

function seedConfigs(env: MockAwsEnvironment) {
  env.seedTable(TEST_TABLES.configurations, [
    {
      PK: '1',
      updatedAt: '2026-12-01T00:00:00.000Z',
      administratorsIds: ['admin-1'],
      managersIds: ['manager-1'],
      auditorsIds: ['auditor-1'],
      customRoles: [
        {
          id: 'logs_reader',
          name: 'Logs Reader',
          userIds: ['custom-logs-user'],
          permissions: [AppPermission.CONFIGURATIONS.LOGS],
          extendedRolePatterns: []
        }
      ],
      logsConfig: {
        auditRetentionDays: 730,
        securityRetentionDays: 90,
        systemRetentionDays: 90
      }
    }
  ]);
}

function seedLogs(env: MockAwsEnvironment) {
  const rows = [
    {
      PK: 'MONTH#2026-12',
      SK: '2026-12-10T10:00:00.000Z#log-1',
      id: 'log-1',
      timestamp: '2026-12-10T10:00:00.000Z',
      month: '2026-12',
      level: 'INFO',
      category: 'REQUESTS',
      action: 'REQUEST_APPROVED',
      summary: 'Request 1/2026 approved',
      actor: { userId: 'admin-1', displayName: 'Admin One', role: 'ADMINISTRATOR' },
      entityType: 'REQUEST',
      entityId: '1/2026',
      entityLabel: '1/2026',
      entityKey: 'REQUEST#1/2026',
      changes: [{ field: 'status', before: 'IN_REVIEW', after: 'APPROVED' }],
      expiresAt: 1900000000
    },
    {
      PK: 'MONTH#2026-12',
      SK: '2026-12-11T12:00:00.000Z#log-2',
      id: 'log-2',
      timestamp: '2026-12-11T12:00:00.000Z',
      month: '2026-12',
      level: 'WARN',
      category: 'AUTH',
      action: 'LOGIN_DENIED_BLOCKED',
      summary: 'Blocked user attempted login',
      actor: { userId: 'user-x', displayName: 'Blocked User', role: 'USER' },
      entityType: 'USER',
      entityId: 'user-x',
      entityKey: 'USER#user-x',
      expiresAt: 1900000000
    },
    {
      PK: 'MONTH#2026-12',
      SK: '2026-12-12T15:00:00.000Z#log-3',
      id: 'log-3',
      timestamp: '2026-12-12T15:00:00.000Z',
      month: '2026-12',
      level: 'ERROR',
      category: 'KSEF',
      action: 'KSEF_SYNC_FAILED',
      summary: 'KSeF timeout',
      actor: { userId: 'system', displayName: 'System', role: 'SYSTEM' },
      expiresAt: 1900000000
    }
  ];
  const map = getOrCreateTable(env, TEST_TABLES.auditLogs);
  for (const r of rows) {
    map.set(`${r.PK}|${r.SK}`, r);
  }
}

test('auditLogs handler enforces RBAC (401, 403 for user/manager, 200 for admin/auditor/custom)', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedConfigs(env);
    seedLogs(env);

    // Unauthenticated
    const r401 = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({ method: 'GET', path: '/logs', queryStringParameters: { from: '2026-12-01', to: '2026-12-31' } })
    );
    assert.equal(r401.statusCode, 401);

    // Plain user & Manager denied
    for (const userId of ['plain-user', 'manager-1']) {
      const res = await invokeHttpHandler(
        auditLogsHandler,
        makeV2Event({
          method: 'GET',
          path: '/logs',
          queryStringParameters: { from: '2026-12-01', to: '2026-12-31' },
          user: { userId }
        })
      );
      assert.equal(res.statusCode, 403);
    }

    // Admin, Auditor, and custom role with configurations.logs allowed
    for (const userId of ['admin-1', 'auditor-1', 'custom-logs-user']) {
      const res = await invokeHttpHandler(
        auditLogsHandler,
        makeV2Event({
          method: 'GET',
          path: '/logs',
          queryStringParameters: { from: '2026-12-01', to: '2026-12-31' },
          user: { userId }
        })
      );
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.items.length, 3);
      assert.equal(res.body.items[0].id, 'log-3');
    }
  } finally {
    env.restore();
  }
});

test('auditLogs handler is append-only (rejects non-GET)', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedConfigs(env);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await invokeHttpHandler(
        auditLogsHandler,
        makeV2Event({ method, path: '/logs', user: { userId: 'admin-1' } })
      );
      assert.equal(res.statusCode, 405);
    }
  } finally {
    env.restore();
  }
});

test('auditLogs supports category GSI, entity GSI, cursor pagination, and CSV export', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedConfigs(env);
    seedLogs(env);

    // Pagination limit=2 -> cursor -> remaining 1
    const p1 = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({
        method: 'GET',
        path: '/logs',
        queryStringParameters: { from: '2026-12-01', to: '2026-12-31', limit: '2' },
        user: { userId: 'admin-1' }
      })
    );
    assert.equal(p1.statusCode, 200);
    assert.equal(p1.body.items.length, 2);
    assert.equal(p1.body.hasMore, true);
    assert.ok(p1.body.nextCursor);

    const p2 = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({
        method: 'GET',
        path: '/logs',
        queryStringParameters: { from: '2026-12-01', to: '2026-12-31', limit: '2', cursor: p1.body.nextCursor },
        user: { userId: 'admin-1' }
      })
    );
    assert.equal(p2.statusCode, 200);
    assert.equal(p2.body.items.length, 1);
    assert.equal(p2.body.items[0].id, 'log-1');
    assert.equal(p2.body.hasMore, false);

    // Category filter (byCategory GSI)
    const catRes = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({
        method: 'GET',
        path: '/logs',
        queryStringParameters: { from: '2026-12-01', to: '2026-12-31', category: 'AUTH' },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(catRes.statusCode, 200);
    assert.equal(catRes.body.items.length, 1);
    assert.equal(catRes.body.items[0].action, 'LOGIN_DENIED_BLOCKED');

    // Entity filter (byEntity GSI)
    const entRes = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({
        method: 'GET',
        path: '/logs',
        queryStringParameters: { from: '2026-12-01', to: '2026-12-31', entityType: 'REQUEST', entityId: '1/2026' },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(entRes.statusCode, 200);
    assert.equal(entRes.body.items.length, 1);
    assert.equal(entRes.body.items[0].id, 'log-1');

    // CSV export
    const csvRes = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({
        method: 'GET',
        path: '/logs/export',
        queryStringParameters: { from: '2026-12-01', to: '2026-12-31', format: 'csv' },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(csvRes.statusCode, 200);
    assert.equal(csvRes.body.format, 'csv');
    assert.equal(csvRes.body.count, 3);
    assert.ok(String(csvRes.body.content).startsWith('\uFEFFTimestamp;'));
    assert.ok(String(csvRes.body.content).includes('REQUEST_APPROVED'));

    // Export itself wrote an audit log entry
    const allLogs = Array.from(getOrCreateTable(env, TEST_TABLES.auditLogs).values());
    assert.ok(allLogs.some((l: any) => l.action === 'AUDIT_LOGS_EXPORTED'));
  } finally {
    env.restore();
  }
});

test('writeAuditLog is fail-open and never stores raw IP addresses', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedConfigs(env);
    const ddb = new DynamoDB();

    await writeAuditLog(ddb, {
      category: 'AUTH',
      action: 'LOGIN_SUCCESS',
      summary: 'User logged in',
      event: {
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/121.0.0.0',
          'x-forwarded-for': '203.0.113.10'
        },
        requestContext: {
          http: { sourceIp: '203.0.113.10' },
          requestId: 'req-abc-123'
        }
      },
      metadata: { sourceIp: '203.0.113.10', note: 'ok' }
    });

    const entries = Array.from(getOrCreateTable(env, TEST_TABLES.auditLogs).values());
    assert.equal(entries.length, 1);
    assert.equal(entries[0].clientSummary, 'Chrome / macOS');
    assert.equal(entries[0].requestId, 'req-abc-123');
    assert.equal(entries[0].metadata.sourceIp, '[REDACTED]');
    assert.equal(JSON.stringify(entries[0]).includes('203.0.113.10'), false);

    // Fail-open when DDB put fails
    env.hooks.onDdbPut = async () => {
      throw new Error('Simulated DynamoDB outage');
    };
    await assert.doesNotReject(() =>
      writeAuditLog(ddb, {
        category: 'SYSTEM',
        action: 'TEST_FAIL_OPEN',
        summary: 'Should not throw'
      })
    );
  } finally {
    env.restore();
  }
});

test('configurations handler restricts logsConfig updates strictly to administrators', async () => {
  const env = createMockAwsEnvironment();
  try {
    seedConfigs(env);
    const current = getOrCreateTable(env, TEST_TABLES.configurations).get('1');

    // Non-admin (even Auditor) rejected with 403
    const audAttempt = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'auditor-1' },
        body: {
          ...current,
          logsConfig: { auditRetentionDays: 30, securityRetentionDays: 7, systemRetentionDays: 7 }
        }
      })
    );
    assert.equal(audAttempt.statusCode, 403);

    // Admin succeeds and writes LOGS_RETENTION_UPDATED audit entry
    const adminRes = await invokeHttpHandler(
      configHandler,
      makeV2Event({
        method: 'PUT',
        path: '/configurations',
        user: { userId: 'admin-1' },
        body: {
          ...current,
          logsConfig: { auditRetentionDays: 365, securityRetentionDays: 60, systemRetentionDays: 45 }
        }
      })
    );
    assert.equal(adminRes.statusCode, 200);
    assert.deepEqual(adminRes.body.logsConfig, {
      auditRetentionDays: 365,
      securityRetentionDays: 60,
      systemRetentionDays: 45
    });

    const entries = Array.from(getOrCreateTable(env, TEST_TABLES.auditLogs).values());
    assert.ok(entries.some((e: any) => e.action === 'LOGS_RETENTION_UPDATED'));
  } finally {
    env.restore();
  }
});

test('auditLogs searches and enriches actor by ESN Accounts nickname and preferredUsername', async () => {
  const env = createMockAwsEnvironment();
  try {
    invalidateUsersDirectoryCache();
    seedConfigs(env);
    seedLogs(env);
    env.seedTable(TEST_TABLES.users, [
      {
        userId: 'admin-1',
        nickname: 'szymon_cichy',
        preferredUsername: 'szymoncichy',
        firstName: 'Admin',
        lastName: 'One'
      }
    ]);

    // Filter by actorId using @nickname (legacy log has NO actor.nickname stored)
    const byNick = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({
        method: 'GET',
        path: '/logs',
        queryStringParameters: { from: '2026-12-01', to: '2026-12-31', actorId: '@szymon_cichy' },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(byNick.statusCode, 200);
    assert.equal(byNick.body.items.length, 1);
    assert.equal(byNick.body.items[0].id, 'log-1');
    assert.equal(byNick.body.items[0].actor.nickname, 'szymon_cichy');
    assert.equal(byNick.body.items[0].actor.preferredUsername, 'szymoncichy');

    // Global search by preferredUsername
    const byPref = await invokeHttpHandler(
      auditLogsHandler,
      makeV2Event({
        method: 'GET',
        path: '/logs',
        queryStringParameters: { from: '2026-12-01', to: '2026-12-31', search: 'szymoncichy' },
        user: { userId: 'auditor-1' }
      })
    );
    assert.equal(byPref.statusCode, 200);
    assert.equal(byPref.body.items.length, 1);
    assert.equal(byPref.body.items[0].id, 'log-1');
  } finally {
    invalidateUsersDirectoryCache();
    env.restore();
  }
});
