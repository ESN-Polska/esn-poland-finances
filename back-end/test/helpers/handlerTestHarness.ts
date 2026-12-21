// Initialize required Lambda environment variables BEFORE any handler module is imported.
process.env.STAGE = 'dev';
process.env.PROJECT = 'esn-poland-finances';
process.env.APP_DOMAIN = 'dev.finances.esn-poland.link';
process.env.MEDIA_DOMAIN = 'media.finances.esn-poland.link';
process.env.S3_BUCKET_MEDIA = 'esn-poland-finances-media';
process.env.S3_ASSETS_FOLDER = 'assets/dev';
process.env.S3_IMAGES_FOLDER = 'images/dev';
process.env.SES_SOURCE_ADDRESS = 'no-reply@esn-poland.link';

export const TEST_TABLES = {
  configurations: 'esn-poland-finances-dev-configurations',
  users: 'esn-poland-finances-dev-users',
  requests: 'esn-poland-finances-dev-financial_requests',
  documents: 'esn-poland-finances-dev-accounting_documents',
  documentInbox: 'esn-poland-finances-dev-document_inbox',
  transactions: 'esn-poland-finances-dev-cashflow_transactions',
  fiscalReports: 'esn-poland-finances-dev-fiscal_reports',
  subledgers: 'esn-poland-finances-dev-financial_subledgers',
  budgets: 'esn-poland-finances-dev-annual_budgets',
  blocklist: 'esn-poland-finances-dev-idea_emailsBlocklist',
  auditLogs: 'esn-poland-finances-dev-audit_logs'
} as const;

process.env.DDB_TABLE_configurations = TEST_TABLES.configurations;
process.env.DDB_TABLE_users = TEST_TABLES.users;
process.env.DDB_TABLE_financial_requests = TEST_TABLES.requests;
process.env.DDB_TABLE_accounting_documents = TEST_TABLES.documents;
process.env.DDB_TABLE_document_inbox = TEST_TABLES.documentInbox;
process.env.DDB_TABLE_cashflow_transactions = TEST_TABLES.transactions;
process.env.DDB_TABLE_fiscal_reports = TEST_TABLES.fiscalReports;
process.env.DDB_TABLE_financial_subledgers = TEST_TABLES.subledgers;
process.env.DDB_TABLE_annual_budgets = TEST_TABLES.budgets;
process.env.DDB_TABLE_idea_emailsBlocklist = TEST_TABLES.blocklist;
process.env.DDB_TABLE_audit_logs = TEST_TABLES.auditLogs;

export const TEST_JWT_SECRET = 'test-jwt-secret-key-for-handler-integration-tests-123456';

import Axios from 'axios';
import { DynamoDB, S3, SES, SystemsManager } from 'idea-aws';
import { S3Client } from '@aws-sdk/client-s3';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { TextractClient } from '@aws-sdk/client-textract';

function deepClone<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

function makeConditionalCheckFailedError(): Error {
  const err: any = new Error('The conditional request failed');
  err.name = 'ConditionalCheckFailedException';
  err.code = 'ConditionalCheckFailedException';
  return err;
}

function makeNotFoundError(): Error {
  const err: any = new Error('Not found');
  err.name = 'NotFoundException';
  return err;
}

function getTablePrimaryKeyField(tableName: string, fallbackKey?: Record<string, any>): string {
  if (tableName === TEST_TABLES.configurations) return 'PK';
  if (tableName === TEST_TABLES.users) return 'userId';
  if (tableName === TEST_TABLES.requests) return 'requestId';
  if (tableName === TEST_TABLES.budgets) return 'year';
  if (tableName === TEST_TABLES.blocklist) return 'email';
  if (fallbackKey) {
    const keys = Object.keys(fallbackKey);
    if (keys.length === 1) return keys[0];
  }
  return 'id';
}

function resolveDdbPath(
  item: any,
  rawPath: string,
  attrNames?: Record<string, string>
): any {
  const parts = rawPath
    .trim()
    .split('.')
    .map(p => (attrNames && attrNames[p] ? attrNames[p] : p));
  let curr = item;
  for (const part of parts) {
    if (curr === null || curr === undefined || typeof curr !== 'object') {
      return undefined;
    }
    curr = curr[part];
  }
  return curr;
}

function setDdbPath(
  item: any,
  rawPath: string,
  value: any,
  attrNames?: Record<string, string>
): void {
  const parts = rawPath
    .trim()
    .split('.')
    .map(p => (attrNames && attrNames[p] ? attrNames[p] : p));
  let curr = item;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!curr[p] || typeof curr[p] !== 'object') {
      curr[p] = {};
    }
    curr = curr[p];
  }
  curr[parts[parts.length - 1]] = deepClone(value);
}

function deleteDdbPath(
  item: any,
  rawPath: string,
  attrNames?: Record<string, string>
): void {
  const parts = rawPath
    .trim()
    .split('.')
    .map(p => (attrNames && attrNames[p] ? attrNames[p] : p));
  let curr = item;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!curr[p] || typeof curr[p] !== 'object') {
      return;
    }
    curr = curr[p];
  }
  delete curr[parts[parts.length - 1]];
}

function stripOuterParens(expr: string): string {
  const s = expr.trim();
  if (!s.startsWith('(') || !s.endsWith(')')) return s;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    if (depth === 0 && i < s.length - 1) return s;
  }
  return stripOuterParens(s.slice(1, -1));
}

function splitTopLevelKeyword(expr: string, keyword: 'AND' | 'OR'): string[] {
  const s = expr.trim();
  const parts: string[] = [];
  let depth = 0;
  let lastIdx = 0;
  const kwRe = new RegExp(`^\\s+${keyword}\\s+`, 'i');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const rest = s.slice(i);
      const match = rest.match(kwRe);
      if (match) {
        parts.push(s.slice(lastIdx, i).trim());
        i += match[0].length - 1;
        lastIdx = i + 1;
      }
    }
  }
  parts.push(s.slice(lastIdx).trim());
  return parts.filter(Boolean);
}

function evaluateConditionExpression(
  expr: string,
  existingItem: any,
  attrNames?: Record<string, string>,
  attrValues?: Record<string, any>
): boolean {
  const clean = stripOuterParens(expr);
  if (!clean) return true;

  const orParts = splitTopLevelKeyword(clean, 'OR');
  if (orParts.length > 1) {
    return orParts.some(p => evaluateConditionExpression(p, existingItem, attrNames, attrValues));
  }

  const andParts = splitTopLevelKeyword(clean, 'AND');
  if (andParts.length > 1) {
    return andParts.every(p => evaluateConditionExpression(p, existingItem, attrNames, attrValues));
  }

  if (/^NOT\s+/i.test(clean)) {
    return !evaluateConditionExpression(clean.replace(/^NOT\s+/i, ''), existingItem, attrNames, attrValues);
  }

  const attrExistsMatch = clean.match(/^attribute_exists\s*\(\s*([^)]+)\s*\)$/i);
  if (attrExistsMatch) {
    if (!existingItem) return false;
    return resolveDdbPath(existingItem, attrExistsMatch[1], attrNames) !== undefined;
  }

  const attrNotExistsMatch = clean.match(/^attribute_not_exists\s*\(\s*([^)]+)\s*\)$/i);
  if (attrNotExistsMatch) {
    if (!existingItem) return true;
    return resolveDdbPath(existingItem, attrNotExistsMatch[1], attrNames) === undefined;
  }

  const cmpMatch = clean.match(/^([^\s=<>!]+)\s*(=|<>|!=|<|<=|>|>=)\s*([^\s=<>!]+)$/);
  if (cmpMatch) {
    const resolveOperand = (token: string): any => {
      if (token.startsWith(':')) return attrValues?.[token];
      return existingItem ? resolveDdbPath(existingItem, token, attrNames) : undefined;
    };
    const lhs = resolveOperand(cmpMatch[1]);
    const rhs = resolveOperand(cmpMatch[3]);
    switch (cmpMatch[2]) {
      case '=':
        return JSON.stringify(lhs) === JSON.stringify(rhs);
      case '<>':
      case '!=':
        return JSON.stringify(lhs) !== JSON.stringify(rhs);
      case '<':
        return lhs < rhs;
      case '<=':
        return lhs <= rhs;
      case '>':
        return lhs > rhs;
      case '>=':
        return lhs >= rhs;
    }
  }

  return true;
}

function applyUpdateExpression(
  expr: string,
  existingItem: any,
  keyObj: Record<string, any>,
  attrNames?: Record<string, string>,
  attrValues?: Record<string, any>
): any {
  const next = existingItem ? deepClone(existingItem) : deepClone(keyObj);
  const clauseRegex = /\b(SET|REMOVE|ADD)\b/gi;
  const matches: Array<{ op: string; index: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = clauseRegex.exec(expr)) !== null) {
    matches.push({ op: m[1].toUpperCase(), index: m.index, end: m.index + m[0].length });
  }

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].end;
    const end = i + 1 < matches.length ? matches[i + 1].index : expr.length;
    const body = expr.slice(start, end).trim();
    if (!body) continue;

    if (matches[i].op === 'SET') {
      for (const assignment of body.split(',')) {
        const eqIdx = assignment.indexOf('=');
        if (eqIdx === -1) continue;
        const pathExpr = assignment.slice(0, eqIdx).trim();
        const valExpr = assignment.slice(eqIdx + 1).trim();
        const val = valExpr.startsWith(':')
          ? attrValues?.[valExpr]
          : resolveDdbPath(next, valExpr, attrNames);
        setDdbPath(next, pathExpr, val, attrNames);
      }
    } else if (matches[i].op === 'REMOVE') {
      for (const pathExpr of body.split(',')) {
        const trimmed = pathExpr.trim();
        if (trimmed) deleteDdbPath(next, trimmed, attrNames);
      }
    } else if (matches[i].op === 'ADD') {
      for (const addExpr of body.split(',')) {
        const tokens = addExpr.trim().split(/\s+/);
        if (tokens.length >= 2) {
          const pathExpr = tokens[0];
          const inc = Number(tokens[1].startsWith(':') ? attrValues?.[tokens[1]] : tokens[1]) || 0;
          const prev = Number(resolveDdbPath(next, pathExpr, attrNames)) || 0;
          setDdbPath(next, pathExpr, prev + inc, attrNames);
        }
      }
    }
  }

  return next;
}

export interface SentEmailRecord {
  kind: 'sendEmail' | 'sendTemplatedEmail' | 'sesv2';
  toAddresses: string[];
  subject?: string;
  html?: string;
  text?: string;
  template?: string;
  templateData?: Record<string, any>;
  rawCommand?: any;
}

export interface MockAwsEnvironment {
  tables: Map<string, Map<string, any>>;
  s3Objects: Map<string, string | Buffer>;
  sentEmails: SentEmailRecord[];
  sesTemplates: Map<string, { Subject: string; Html: string }>;
  ssmParams: Map<string, string>;
  textractCalls: Array<{ type: string; input: any }>;
  ddbCallLog: Array<{ op: 'get' | 'put' | 'update' | 'delete' | 'query' | 'queryClassic' | 'scan'; tableName: string; params: any }>;
  axiosCalls: Array<{ method: 'GET' | 'POST'; url: string; data?: any; config?: any }>;
  hooks: {
    onDdbGet?: (params: any) => Promise<any> | any;
    onDdbPut?: (params: any) => Promise<any> | any;
    onDdbUpdate?: (params: any) => Promise<any> | any;
    onAxiosPost?: (url: string, data?: any, config?: any) => Promise<any> | any;
    onAxiosGet?: (url: string, config?: any) => Promise<any> | any;
    onTextractSend?: (command: any) => Promise<any> | any;
    onSesSend?: (kind: string, payload: any) => Promise<any> | any;
  };
  seedTable: (tableName: string, items: any[]) => void;
  getTableMap: (tableName: string) => Map<string, any>;
  getItem: (tableName: string, keyValue: string | number) => any;
  restore: () => void;
}

export function createMockAwsEnvironment(): MockAwsEnvironment {
  const tables = new Map<string, Map<string, any>>();
  for (const tbl of Object.values(TEST_TABLES)) {
    tables.set(tbl, new Map());
  }

  const s3Objects = new Map<string, string | Buffer>();
  const sentEmails: SentEmailRecord[] = [];
  const sesTemplates = new Map<string, { Subject: string; Html: string }>();
  const ssmParams = new Map<string, string>([
    [`/esn-poland-finances/dev/auth`, TEST_JWT_SECRET],
    [`/esn-poland-finances/dev/oauth/client_id`, 'test-oauth-client-id'],
    [`/esn-poland-finances/dev/oauth/client_secret`, 'test-oauth-client-secret']
  ]);
  const textractCalls: Array<{ type: string; input: any }> = [];
  const ddbCallLog: Array<{ op: 'get' | 'put' | 'update' | 'delete' | 'query' | 'queryClassic' | 'scan'; tableName: string; params: any }> = [];
  const axiosCalls: Array<{ method: 'GET' | 'POST'; url: string; data?: any; config?: any }> = [];

  const hooks: MockAwsEnvironment['hooks'] = {};

  const getTableMap = (tableName: string): Map<string, any> => {
    let map = tables.get(tableName);
    if (!map) {
      map = new Map();
      tables.set(tableName, map);
    }
    return map;
  };

  const seedTable = (tableName: string, items: any[]) => {
    const map = getTableMap(tableName);
    const pkField = getTablePrimaryKeyField(tableName);
    for (const item of items) {
      const cloned = deepClone(item);
      const pkVal = cloned[pkField];
      if (pkVal !== undefined && pkVal !== null) {
        map.set(String(pkVal), cloned);
      }
    }
  };

  const getItem = (tableName: string, keyValue: string | number): any => {
    const map = getTableMap(tableName);
    const item = map.get(String(keyValue));
    return item ? deepClone(item) : null;
  };

  const savedDescriptors: Array<{ target: any; prop: string; desc: PropertyDescriptor | undefined }> = [];
  const patch = (target: any, prop: string, value: any) => {
    savedDescriptors.push({
      target,
      prop,
      desc: Object.getOwnPropertyDescriptor(target, prop)
    });
    Object.defineProperty(target, prop, {
      value,
      writable: true,
      configurable: true
    });
  };

  patch(DynamoDB.prototype, 'get', async function (params: any) {
    ddbCallLog.push({ op: 'get', tableName: params.TableName, params: deepClone(params) });
    if (hooks.onDdbGet) {
      const hooked = await hooks.onDdbGet(params);
      if (hooked !== undefined) return hooked;
    }
    const map = getTableMap(params.TableName);
    const pkField = getTablePrimaryKeyField(params.TableName, params.Key);
    const found = map.get(String(params.Key?.[pkField]));
    if (!found) {
      throw makeNotFoundError();
    }
    return deepClone(found);
  });

  patch(DynamoDB.prototype, 'put', async function (params: any) {
    ddbCallLog.push({ op: 'put', tableName: params.TableName, params: deepClone(params) });
    if (hooks.onDdbPut) {
      const hooked = await hooks.onDdbPut(params);
      if (hooked !== undefined) return hooked;
    }
    const map = getTableMap(params.TableName);
    const keyVal = params.TableName === TEST_TABLES.auditLogs
      ? `${String(params.Item?.PK)}|${String(params.Item?.SK)}`
      : String(params.Item?.[getTablePrimaryKeyField(params.TableName)]);
    const existing = map.get(keyVal) || null;
    if (params.ConditionExpression) {
      const ok = evaluateConditionExpression(
        params.ConditionExpression,
        existing,
        params.ExpressionAttributeNames,
        params.ExpressionAttributeValues
      );
      if (!ok) throw makeConditionalCheckFailedError();
    }
    map.set(keyVal, deepClone(params.Item));
    return {};
  });

  patch(DynamoDB.prototype, 'update', async function (params: any) {
    ddbCallLog.push({ op: 'update', tableName: params.TableName, params: deepClone(params) });
    if (hooks.onDdbUpdate) {
      const hooked = await hooks.onDdbUpdate(params);
      if (hooked !== undefined) return hooked;
    }
    const map = getTableMap(params.TableName);
    const pkField = getTablePrimaryKeyField(params.TableName, params.Key);
    const keyVal = String(params.Key?.[pkField]);
    const existing = map.get(keyVal) || null;
    if (params.ConditionExpression) {
      const ok = evaluateConditionExpression(
        params.ConditionExpression,
        existing,
        params.ExpressionAttributeNames,
        params.ExpressionAttributeValues
      );
      if (!ok) throw makeConditionalCheckFailedError();
    }
    const updated = params.UpdateExpression
      ? applyUpdateExpression(
          params.UpdateExpression,
          existing,
          params.Key || {},
          params.ExpressionAttributeNames,
          params.ExpressionAttributeValues
        )
      : deepClone(existing || params.Key || {});
    map.set(keyVal, updated);
    return { Attributes: deepClone(updated) };
  });

  patch(DynamoDB.prototype, 'delete', async function (params: any) {
    ddbCallLog.push({ op: 'delete', tableName: params.TableName, params: deepClone(params) });
    const map = getTableMap(params.TableName);
    const pkField = getTablePrimaryKeyField(params.TableName, params.Key);
    map.delete(String(params.Key?.[pkField]));
    return {};
  });

  patch(DynamoDB.prototype, 'query', async function (params: any) {
    ddbCallLog.push({ op: 'query', tableName: params.TableName, params: deepClone(params) });
    const map = getTableMap(params.TableName);
    let items = Array.from(map.values()).map(deepClone);
    const vals = params.ExpressionAttributeValues || {};
    if (params.IndexName === 'byUser' && vals[':uid'] !== undefined) {
      items = items.filter(i => i.userId === vals[':uid']);
    } else if (params.IndexName === 'byYear' && vals[':year'] !== undefined) {
      items = items.filter(i => Number(i.year) === Number(vals[':year']));
    } else if (params.IndexName === 'byYearType') {
      if (vals[':year'] !== undefined) items = items.filter(i => Number(i.year) === Number(vals[':year']));
      if (vals[':type'] !== undefined) items = items.filter(i => i.subledgerType === vals[':type']);
    } else if (params.IndexName === 'bySubledgerType' && vals[':type'] !== undefined) {
      items = items.filter(i => i.subledgerType === vals[':type']);
    }
    if (params.FilterExpression) {
      items = items.filter(item =>
        evaluateConditionExpression(
          params.FilterExpression,
          item,
          params.ExpressionAttributeNames,
          params.ExpressionAttributeValues
        )
      );
    }
    return items;
  });

  patch(DynamoDB.prototype, 'queryClassic', async function (params: any) {
    ddbCallLog.push({ op: 'queryClassic', tableName: params.TableName, params: deepClone(params) });
    const map = getTableMap(params.TableName);
    let items = Array.from(map.values()).map(deepClone);
    const vals = params.ExpressionAttributeValues || {};
    if (params.IndexName === 'byCategory' && vals[':pk'] !== undefined) {
      items = items.filter(i => i.category === vals[':pk']);
    } else if (params.IndexName === 'byEntity' && vals[':pk'] !== undefined) {
      items = items.filter(i => i.entityKey === vals[':pk']);
    } else if (vals[':pk'] !== undefined) {
      items = items.filter(i => i.PK === vals[':pk']);
    }
    if (vals[':skStart'] !== undefined && vals[':skEnd'] !== undefined) {
      items = items.filter(i => {
        const sk = String(i.SK || '');
        return sk >= String(vals[':skStart']) && sk <= String(vals[':skEnd']);
      });
    }
    const forward = params.ScanIndexForward !== false;
    items.sort((a, b) => {
      const cmp = String(a.SK || '').localeCompare(String(b.SK || ''));
      return forward ? cmp : -cmp;
    });
    if (params.ExclusiveStartKey?.SK) {
      const startSk = String(params.ExclusiveStartKey.SK);
      const startIdx = items.findIndex(i => String(i.SK || '') === startSk);
      if (startIdx >= 0) {
        items = items.slice(startIdx + 1);
      }
    }
    const limit = typeof params.Limit === 'number' && params.Limit > 0 ? params.Limit : items.length;
    const page = items.slice(0, limit);
    const hasMore = items.length > limit;
    const last = page[page.length - 1];
    return {
      Items: page,
      Count: page.length,
      ...(hasMore && last
        ? { LastEvaluatedKey: { PK: last.PK, SK: last.SK, ...(last.category ? { category: last.category } : {}), ...(last.entityKey ? { entityKey: last.entityKey } : {}) } }
        : {})
    };
  });

  patch(DynamoDB.prototype, 'scan', async function (params: any) {
    ddbCallLog.push({ op: 'scan', tableName: params.TableName, params: deepClone(params) });
    const map = getTableMap(params.TableName);
    let items = Array.from(map.values()).map(deepClone);
    if (params.FilterExpression) {
      items = items.filter(item =>
        evaluateConditionExpression(
          params.FilterExpression,
          item,
          params.ExpressionAttributeNames,
          params.ExpressionAttributeValues
        )
      );
    }
    return items;
  });

  patch(S3.prototype, 'getObject', async function (options: any) {
    const val = s3Objects.get(options.key);
    if (val === undefined) throw makeNotFoundError();
    const buf = Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'utf8');
    return {
      Body: {
        transformToString: async () => buf.toString('utf8'),
        transformToByteArray: async () => new Uint8Array(buf)
      }
    };
  });

  patch(S3.prototype, 'getObjectAsText', async function (options: any) {
    const val = s3Objects.get(options.key);
    if (val === undefined) return '';
    return Buffer.isBuffer(val) ? val.toString('utf8') : String(val);
  });

  patch(S3.prototype, 'getObjectAsJSON', async function (options: any) {
    const val = s3Objects.get(options.key);
    if (val === undefined) throw makeNotFoundError();
    return JSON.parse(Buffer.isBuffer(val) ? val.toString('utf8') : String(val));
  });

  patch(S3.prototype, 'putObject', async function (options: any) {
    s3Objects.set(options.key, options.body);
    return {};
  });

  patch(S3.prototype, 'deleteObject', async function (options: any) {
    s3Objects.delete(options.key);
    return {};
  });

  patch(S3.prototype, 'listObjectsKeys', async function (options: any) {
    const prefix = String(options?.prefix || '');
    return Array.from(s3Objects.keys()).filter(k => k.startsWith(prefix));
  });

  patch(S3.prototype, 'doesObjectExist', async function (options: any) {
    return s3Objects.has(options.key);
  });

  patch(S3.prototype, 'signedURLGet', async function (_bucket: string, key: string) {
    const cleanKey = String(key || '').replace(/^\/+/, '');
    return { url: `https://signed.example.test/get/${cleanKey}` };
  });

  patch(S3.prototype, 'signedURLPut', async function (_bucket: string, key: string) {
    const cleanKey = String(key || '').replace(/^\/+/, '');
    return { url: `https://signed.example.test/put/${cleanKey}` };
  });

  patch(SES.prototype, 'sendEmail', async function (emailData: any) {
    if (hooks.onSesSend) await hooks.onSesSend('sendEmail', emailData);
    sentEmails.push({
      kind: 'sendEmail',
      toAddresses: [...(emailData?.toAddresses || [])],
      subject: emailData?.subject,
      html: emailData?.html,
      text: emailData?.text
    });
    return { MessageId: `msg-${sentEmails.length}` };
  });

  patch(SES.prototype, 'sendTemplatedEmail', async function (emailData: any) {
    if (hooks.onSesSend) await hooks.onSesSend('sendTemplatedEmail', emailData);
    sentEmails.push({
      kind: 'sendTemplatedEmail',
      toAddresses: [...(emailData?.toAddresses || [])],
      template: emailData?.template,
      templateData: deepClone(emailData?.templateData)
    });
    return { MessageId: `tpl-${sentEmails.length}` };
  });

  patch(SES.prototype, 'getTemplate', async function (templateName: string) {
    const found = sesTemplates.get(templateName);
    if (!found) {
      const err: any = new Error(`Template ${templateName} does not exist`);
      err.name = 'NotFoundException';
      throw err;
    }
    return deepClone(found);
  });

  patch(SES.prototype, 'setTemplate', async function (templateName: string, subject: string, content: string) {
    sesTemplates.set(templateName, { Subject: subject, Html: content });
  });

  patch(SES.prototype, 'testTemplate', async function () {
    return 'Subject: Test\n\n<html><body>OK</body></html>';
  });

  patch(SES.prototype, 'deleteTemplate', async function (templateName: string) {
    sesTemplates.delete(templateName);
  });

  patch(SystemsManager.prototype, 'getSecretByName', async function (name: string) {
    if (!ssmParams.has(name)) throw makeNotFoundError();
    return ssmParams.get(name)!;
  });

  patch(SystemsManager.prototype, 'getParameterByName', async function (name: string) {
    if (!ssmParams.has(name)) throw makeNotFoundError();
    return ssmParams.get(name)!;
  });

  patch(SESv2Client.prototype, 'send', async function (command: any) {
    if (hooks.onSesSend) await hooks.onSesSend('sesv2', command?.input);
    const input = command?.input || {};
    sentEmails.push({
      kind: 'sesv2',
      toAddresses: [...(input?.Destination?.ToAddresses || [])],
      subject: input?.Content?.Simple?.Subject?.Data,
      html: input?.Content?.Simple?.Body?.Html?.Data,
      text: input?.Content?.Simple?.Body?.Text?.Data,
      rawCommand: deepClone(input)
    });
    return { MessageId: `sesv2-${sentEmails.length}` };
  });

  patch(S3Client.prototype, 'send', async function (command: any) {
    const cmdName = command?.constructor?.name || '';
    const input = command?.input || {};
    if (cmdName === 'GetObjectCommand') {
      const val = s3Objects.get(input.Key);
      if (val === undefined) {
        const err: any = new Error('NoSuchKey');
        err.name = 'NoSuchKey';
        err.$metadata = { httpStatusCode: 404 };
        throw err;
      }
      const str = Buffer.isBuffer(val) ? val.toString('utf8') : String(val);
      return {
        Body: {
          transformToString: async () => str
        }
      };
    }
    if (cmdName === 'PutObjectCommand') {
      s3Objects.set(input.Key, input.Body);
      return {};
    }
    if (cmdName === 'DeleteObjectCommand') {
      s3Objects.delete(input.Key);
      return {};
    }
    if (cmdName === 'ListObjectsV2Command') {
      const prefix = String(input.Prefix || '');
      const Contents = Array.from(s3Objects.keys())
        .filter(k => k.startsWith(prefix))
        .map(Key => ({ Key }));
      return { Contents, IsTruncated: false };
    }
    return {};
  });

  patch(TextractClient.prototype, 'send', async function (command: any) {
    const cmdName = command?.constructor?.name || 'TextractCommand';
    textractCalls.push({ type: cmdName, input: deepClone(command?.input || {}) });
    if (hooks.onTextractSend) {
      return hooks.onTextractSend(command);
    }
    if (cmdName === 'DetectDocumentTextCommand') {
      return {
        Blocks: [
          {
            BlockType: 'LINE',
            Text: 'FV/2026/001',
            Geometry: { BoundingBox: { Left: 0.1, Top: 0.1, Width: 0.2, Height: 0.05 } }
          }
        ]
      };
    }
    if (cmdName === 'StartDocumentTextDetectionCommand') {
      return { JobId: 'mock-textract-job-1' };
    }
    if (cmdName === 'GetDocumentTextDetectionCommand') {
      return { JobStatus: 'SUCCEEDED', Blocks: [] };
    }
    return {};
  });

  patch(Axios, 'post', async function (url: string, data?: any, config?: any) {
    axiosCalls.push({ method: 'POST', url, data: deepClone(data), config: deepClone(config) });
    if (hooks.onAxiosPost) {
      return hooks.onAxiosPost(url, data, config);
    }
    return { data: {} };
  });

  patch(Axios, 'get', async function (url: string, config?: any) {
    axiosCalls.push({ method: 'GET', url, config: deepClone(config) });
    if (hooks.onAxiosGet) {
      return hooks.onAxiosGet(url, config);
    }
    if (url.includes('accounts.esn.org/api/v2/countries')) {
      return { data: [{ code: 'PL', name: 'Poland' }] };
    }
    return { data: {} };
  });

  return {
    tables,
    s3Objects,
    sentEmails,
    sesTemplates,
    ssmParams,
    textractCalls,
    ddbCallLog,
    axiosCalls,
    hooks,
    seedTable,
    getTableMap,
    getItem,
    restore: () => {
      for (let i = savedDescriptors.length - 1; i >= 0; i--) {
        const { target, prop, desc } = savedDescriptors[i];
        if (desc) {
          Object.defineProperty(target, prop, desc);
        } else {
          delete target[prop];
        }
      }
    }
  };
}

export interface MakeV2EventOptions {
  method: string;
  path?: string;
  routeKey?: string;
  pathParameters?: Record<string, string>;
  queryStringParameters?: Record<string, string>;
  body?: any;
  headers?: Record<string, string>;
  user?: Record<string, any> | null;
}

export function makeV2Event(opts: MakeV2EventOptions): any {
  const method = opts.method.toUpperCase();
  const path = opts.path || '/';
  const routeKey = opts.routeKey || `${method} ${path}`;
  return {
    version: '2.0',
    routeKey,
    rawPath: path,
    rawQueryString: '',
    headers: {
      'content-type': 'application/json',
      ...(opts.headers || {})
    },
    ...(opts.queryStringParameters ? { queryStringParameters: opts.queryStringParameters } : {}),
    ...(opts.pathParameters ? { pathParameters: opts.pathParameters } : {}),
    ...(opts.body !== undefined
      ? { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) }
      : {}),
    requestContext: {
      accountId: '123456789012',
      apiId: 'test-api',
      domainName: 'api.dev.finances.esn-poland.link',
      domainPrefix: 'api',
      http: {
        method,
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'node-test'
      },
      requestId: 'req-test-1',
      routeKey,
      stage: 'dev',
      time: new Date().toISOString(),
      timeEpoch: Date.now(),
      ...(opts.user
        ? {
            authorizer: {
              lambda: {
                principalId: opts.user.userId,
                user: JSON.stringify(opts.user)
              }
            }
          }
        : {})
    },
    isBase64Encoded: false
  };
}

export interface InvokedHttpResponse<T = any> {
  statusCode: number;
  body: T;
  rawBody: string;
  headers: Record<string, string>;
}

export async function invokeHttpHandler<T = any>(
  handler: (event: any, context: any, callback: (err: any, res: any) => void) => Promise<void> | void,
  event: any
): Promise<InvokedHttpResponse<T>> {
  return await new Promise((resolve, reject) => {
    let settled = false;
    const cb = (err: any, res: any) => {
      if (settled) return;
      settled = true;
      if (err) return reject(err);
      const rawBody = typeof res?.body === 'string' ? res.body : JSON.stringify(res?.body ?? {});
      let parsed: any = {};
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        parsed = rawBody;
      }
      resolve({
        statusCode: Number(res?.statusCode || 200),
        body: parsed,
        rawBody,
        headers: res?.headers || {}
      });
    };
    Promise.resolve(handler(event, {}, cb)).catch(err => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}
