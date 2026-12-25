/**
 * Run with `npm test`. The support line under multi-tenancy: every call is
 * stamped with the tenant that owns the line, nothing it reads crosses
 * tenants, and no failure on the way to the AI operator reaches the caller.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TenantContext } from '../common/tenant-context';
import { SupportLineService } from './support-line.service';

const PLATFORM = 'tenant-platform';
const CUSTOMER = 'tenant-customer';
const BOARD = '+13325550100';

interface Row {
  id?: string;
  tenantId?: string;
  [key: string]: any;
}

/** A call_logs table that, like the real one, refuses a row with no tenant. */
function callLogTable() {
  const rows: Row[] = [];
  let failNextSave = false;
  return {
    rows,
    failNextSave: () => (failNextSave = true),
    create: (plain: Row) => ({ ...plain }),
    save: async (row: Row) => {
      if (failNextSave) {
        failNextSave = false;
        throw new Error('connection terminated');
      }
      if (!row.tenantId) {
        throw new Error('null value in column "tenantId" of relation "call_logs" violates not-null constraint');
      }
      if (!row.id) {
        row.id = `log-${rows.length + 1}`;
        rows.push(row);
      }
      return row;
    },
    delete: async (id: string) => {
      const at = rows.findIndex((r) => r.id === id);
      if (at >= 0) rows.splice(at, 1);
    },
    createQueryBuilder: () => {
      const wanted: Record<string, string> = {};
      const qb = {
        where: (sql: string, params: Record<string, string> = {}) => (Object.assign(wanted, params), qb),
        andWhere: (sql: string, params: Record<string, string> = {}) => (Object.assign(wanted, params), qb),
        getOne: async () =>
          rows.find(
            (r) =>
              (wanted.taskId && r.metadata?.taskId === wanted.taskId) ||
              (wanted.callerLeg && r.metadata?.callerLeg === wanted.callerLeg),
          ) ?? null,
      };
      return qb;
    },
  };
}

const USERS = [
  { id: 'u-asha', tenantId: PLATFORM, name: 'Asha Nair', status: 'active', providerConfig: { sipUsername: '2001' } },
  { id: 'u-ravi', tenantId: PLATFORM, name: 'Ravi Kumar', status: 'active', providerConfig: {} },
  { id: 'u-left', tenantId: PLATFORM, name: 'Gone Person', status: 'inactive', providerConfig: {} },
  { id: 'u-other', tenantId: CUSTOMER, name: 'Meera Shah', status: 'active', providerConfig: { sipUsername: '2009' } },
];

function build(overrides: { support?: Record<string, any>; platformTenant?: string | null } = {}) {
  const callLogs = callLogTable();
  const ctx = new TenantContext();
  const dispatched: { event: string; data: any; tenantInScope: string | null }[] = [];
  const settings = {
    getProviderSettings: async (key: string) =>
      key === 'support'
        ? { aiEnabled: true, uaeEnabled: true, companyName: 'Acme', ...(overrides.support ?? {}) }
        : { boardLineNumber: BOARD, operatorUserId: 'u-asha' },
  };
  const webhooks = {
    dispatch: async (event: string, data: any) => {
      dispatched.push({ event, data, tenantInScope: ctx.tenantId });
    },
  };
  const usersRepo = {
    find: async ({ where }: { where: Record<string, any> }) =>
      USERS.filter((u) => Object.entries(where).every(([k, v]) => (u as any)[k] === v)),
    findOne: async ({ where }: { where: { id: string } }) => USERS.find((u) => u.id === where.id) ?? null,
  };
  const platformTenant = overrides.platformTenant === undefined ? PLATFORM : overrides.platformTenant;
  const tenantsRepo = {
    findOne: async () => (platformTenant ? { id: platformTenant, slug: 'default' } : null),
  };
  const config = { get: (key: string, fallback?: string) => (key === 'VOICE_PLATFORM_KEY' ? 'vp_test' : fallback) };
  const service = new SupportLineService(
    settings as any,
    webhooks as any,
    callLogs as any,
    usersRepo as any,
    tenantsRepo as any,
    ctx,
    config as any,
  );
  return { service, callLogs, dispatched };
}

describe('support line and tenants', () => {
  const realFetch = globalThis.fetch;
  let platformCalls: any[] = [];
  let platformStatus = 200;

  beforeEach(() => {
    platformCalls = [];
    platformStatus = 200;
    globalThis.fetch = (async (_url: any, init: any) => {
      platformCalls.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          call_id: 'vp-1',
          sip_uri: 'sip:4417000000000042@snappyvoice.sip.telnyx.com',
          sip_username: 'vp-inbound',
          sip_password: 'pw',
        }),
        { status: platformStatus },
      );
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('stamps the call with the tenant that owns the line', async () => {
    const { service, callLogs } = build();
    const ai = await service.announce('leg-1', '+15550001', { provider: 'telnyx', to: BOARD, tenantId: CUSTOMER });
    assert.equal(ai?.ref, '4417000000000042');
    assert.equal(callLogs.rows[0].tenantId, CUSTOMER);
    // The operator belongs to the platform, not to this customer: the call
    // must not land in their history.
    assert.equal(callLogs.rows[0].userId, null);
  });

  it('falls back to the platform tenant, which is where the PBX and the board line live', async () => {
    const { service, callLogs } = build();
    assert.ok(await service.announce('ast-1', '+971500000000', { provider: 'asterisk', to: '6000' }));
    assert.equal(callLogs.rows[0].tenantId, PLATFORM);
    assert.equal(callLogs.rows[0].userId, 'u-asha');
    assert.equal(callLogs.rows[0].region, 'uae');
  });

  it('offers the AI only the people of the same tenant', async () => {
    const { service } = build();
    await service.announce('leg-1', '+15550001', { provider: 'telnyx', to: BOARD, tenantId: PLATFORM });
    assert.deepEqual(platformCalls[0].people, ['Asha Nair', 'Ravi Kumar']);
    await service.announce('leg-2', '+15550002', { provider: 'telnyx', to: BOARD, tenantId: CUSTOMER });
    assert.deepEqual(platformCalls[1].people, ['Meera Shah']);
  });

  it('matches a spoken name inside the tenant only', async () => {
    const { service } = build();
    assert.equal((await service.findPerson('meera', CUSTOMER))?.id, 'u-other');
    assert.equal(await service.findPerson('meera', PLATFORM), null);
    assert.equal(await service.findPerson('asha', null), null);
  });

  it('sends the PBX to an extension of the call’s own tenant, or to everyone', async () => {
    const { service } = build();
    assert.deepEqual(await service.nextExtension('ravi', PLATFORM), { action: 'exten', exten: '2001' }); // Ravi has no extension: the operator's
    assert.deepEqual(await service.nextExtension(undefined, PLATFORM), { action: 'exten', exten: '2001' });
    assert.deepEqual(await service.nextExtension('meera', CUSTOMER), { action: 'exten', exten: '2009' });
    // Another customer's call never reaches the platform's operator.
    assert.deepEqual(await service.nextExtension(undefined, CUSTOMER), { action: 'ring' });
  });

  it('tells only the call’s own tenant about it', async () => {
    const { service, dispatched } = build();
    await service.announce('leg-1', '+15550001', { provider: 'telnyx', to: BOARD, tenantId: CUSTOMER });
    await new Promise((r) => setImmediate(r));
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].event, 'support.call.started');
    assert.equal(dispatched[0].tenantInScope, CUSTOMER);
  });

  it('never throws at a caller: every failure is "the AI is off"', async () => {
    // The database refuses the row.
    let t = build();
    t.callLogs.failNextSave();
    assert.equal(await t.service.announce('leg-1', '+15550001', { provider: 'telnyx', to: BOARD, tenantId: PLATFORM }), null);
    assert.equal(t.callLogs.rows.length, 0);

    // No tenant can be found at all.
    t = build({ platformTenant: null });
    assert.equal(await t.service.announce('leg-2', '+15550001', { provider: 'telnyx', to: BOARD }), null);
    assert.equal(t.callLogs.rows.length, 0);

    // The voice platform is down: the placeholder row is removed again.
    t = build();
    platformStatus = 503;
    assert.equal(await t.service.announce('leg-3', '+15550001', { provider: 'telnyx', to: BOARD, tenantId: PLATFORM }), null);
    assert.equal(t.callLogs.rows.length, 0);

    // The platform cannot be reached at all.
    t = build();
    globalThis.fetch = (async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    }) as typeof fetch;
    assert.equal(await t.service.announce('leg-4', '+15550001', { provider: 'telnyx', to: BOARD, tenantId: PLATFORM }), null);
    assert.equal(t.callLogs.rows.length, 0);
  });

  it('stays out of the way when the line is not a support line or the switch is off', async () => {
    let t = build();
    assert.equal(await t.service.announce('leg-1', '+15550001', { provider: 'telnyx', to: '+13325559999', tenantId: PLATFORM }), null);
    t = build({ support: { uaeEnabled: false } });
    assert.equal(await t.service.announce('ast-1', '+971500000000', { provider: 'asterisk', to: '6000' }), null);
    assert.equal(platformCalls.length, 0);
  });

  it('carries the tenant through the end of the AI leg', async () => {
    const { service } = build();
    const ai = await service.announce('leg-1', '+15550001', { provider: 'telnyx', to: BOARD, tenantId: CUSTOMER });
    const next = await service.aiLegEnded(ai!.taskId, false);
    assert.equal(next.action, 'person');
    assert.equal(next.tenantId, CUSTOMER);
    assert.equal(next.line, BOARD);
  });
});
