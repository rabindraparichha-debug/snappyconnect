/**
 * Run with `npm test`. Whose provider account a tenant's traffic goes through.
 *
 * The rule under test is a billing boundary: a customer who has connected
 * their own Telnyx account pays Telnyx directly, and everyone else falls back
 * to the platform's account, which is how a free trial works. Getting this
 * wrong either bills a customer's calls to us, or bills ours to them.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SettingsService } from './settings.service';
import { TenantContext } from '../common/tenant-context';
import { encryptString } from '../common/crypto.util';

const ENC_KEY = 'test-settings-key';
const PLATFORM = 'platform-tenant-id';
const CUSTOMER = 'customer-tenant-id';

/** Settings rows keyed by "tenantId:key", like the real table. */
function harness(rows: Record<string, Record<string, any>>, vaultKey?: string) {
  const store = new Map<string, string>(
    Object.entries(rows).map(([k, v]) => [k, encryptString(JSON.stringify(v), ENC_KEY)]),
  );
  const settingsRepo = {
    findOne: async ({ where }: any) => {
      const id = `${where.tenantId}:${where.key}`;
      return store.has(id) ? { tenantId: where.tenantId, key: where.key, value: store.get(id) } : null;
    },
    save: async (row: any) => {
      store.set(`${row.tenantId}:${row.key}`, row.value);
      return row;
    },
    create: (row: any) => row,
  };
  const tenantsRepo = { findOne: async () => ({ id: PLATFORM, slug: 'default' }) };
  const vault = vaultKey
    ? ({ pool: (name: string) => (name === 'TELNYX_API_KEY' ? [{ secret: vaultKey }] : []) } as any)
    : undefined;
  const ctx = new TenantContext();
  const svc = new SettingsService(
    settingsRepo as any,
    tenantsRepo as any,
    ctx,
    { get: (_k: string, d?: any) => (_k === 'SETTINGS_ENCRYPTION_KEY' ? ENC_KEY : d) } as any,
    vault,
  );
  return { svc, ctx, store };
}

const asTenant = <T,>(ctx: TenantContext, tenantId: string, fn: () => Promise<T>) =>
  ctx.run({ tenantId, crossTenant: false }, fn);

describe('tenant billing: whose Telnyx account is used', () => {
  it('uses the customer’s own key once they have connected an account', async () => {
    const { svc, ctx } = harness({
      [`${PLATFORM}:telnyx`]: { apiKey: 'KEY_platform', fromNumber: '+15550000000' },
      [`${CUSTOMER}:telnyx`]: { apiKey: 'KEY_customer', fromNumber: '+15551111111' },
    }, 'KEY_vault');

    const cfg = await asTenant(ctx, CUSTOMER, () => svc.getProviderSettings('telnyx'));
    assert.equal(cfg.apiKey, 'KEY_customer', 'the customer pays their own provider');
    assert.equal(cfg.fromNumber, '+15551111111');
  });

  it('never lays the platform vault key over a customer’s own account', async () => {
    const { svc, ctx } = harness({
      [`${PLATFORM}:telnyx`]: { apiKey: 'KEY_platform' },
      [`${CUSTOMER}:telnyx`]: { apiKey: 'KEY_customer' },
    }, 'KEY_vault');

    const cfg = await asTenant(ctx, CUSTOMER, () => svc.getProviderSettings('telnyx'));
    assert.notEqual(cfg.apiKey, 'KEY_vault', 'our key would bill their traffic to us');
  });

  it('falls back to the platform account while on trial', async () => {
    const { svc, ctx } = harness({
      [`${PLATFORM}:telnyx`]: { apiKey: 'KEY_platform', fromNumber: '+15550000000' },
    }, 'KEY_vault');

    const cfg = await asTenant(ctx, CUSTOMER, () => svc.getProviderSettings('telnyx'));
    assert.equal(cfg.apiKey, 'KEY_vault', 'the vault key is the platform account in use');
    assert.equal(cfg.fromNumber, '+15550000000');
  });

  it('reports which account a tenant is on', async () => {
    const { svc } = harness({
      [`${PLATFORM}:telnyx`]: { apiKey: 'KEY_platform' },
      [`${CUSTOMER}:telnyx`]: { apiKey: 'KEY_customer' },
    });
    assert.equal(await svc.billingMode(CUSTOMER), 'own');
    assert.equal(await svc.billingMode('someone-else'), 'platform');
  });

  it('does not show a customer the platform’s credentials', async () => {
    const { svc, ctx } = harness({
      [`${PLATFORM}:telnyx`]: { apiKey: 'KEY_platform_secret', fromNumber: '+15550000000' },
    });

    const shown = await asTenant(ctx, CUSTOMER, () => svc.getMaskedProviderSettings('telnyx'));
    assert.equal(shown.apiKey, undefined, 'our API key must not leak to a customer');
    assert.equal(shown.fromNumber, undefined, 'nor the numbers we bill against');
  });

  it('saves a customer’s key to their own row, leaving the platform untouched', async () => {
    const { svc, ctx, store } = harness({
      [`${PLATFORM}:telnyx`]: { apiKey: 'KEY_platform' },
    });

    await asTenant(ctx, CUSTOMER, () =>
      svc.updateProviderSettings('telnyx', { apiKey: 'KEY_customer_new' }),
    );

    assert.ok(store.has(`${CUSTOMER}:telnyx`), 'the customer row is written');
    const platformAfter = await asTenant(ctx, PLATFORM, () => svc.getProviderSettings('telnyx'));
    assert.equal(platformAfter.apiKey, 'KEY_platform', 'the platform key is untouched');
  });

  it('refuses to let a customer edit shared platform infrastructure', async () => {
    const { svc, ctx } = harness({ [`${PLATFORM}:asterisk`]: { host: '10.0.0.1' } });
    await assert.rejects(
      () => asTenant(ctx, CUSTOMER, () => svc.updateProviderSettings('asterisk', { host: 'evil' })),
      /platform infrastructure/,
    );
  });
});
