import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { decryptString, encryptString } from '../common/crypto.util';
import { TenantContext } from '../common/tenant-context';
import { InjectTenantRepository } from '../common/tenant-orm.module';
import { Tenant } from '../tenants/tenant.entity';
import { Setting } from './setting.entity';
import { KeysVaultService } from '../keys-vault/keys-vault.service';

export const PROVIDER_SETTING_KEYS = ['telnyx', 'grandstream', 'dinstar', 'asterisk', 'ai', 'limits', 'support'] as const;
export type ProviderSettingKey = (typeof PROVIDER_SETTING_KEYS)[number];

/** Fields that are masked when settings are read back through the API. */
const SECRET_FIELDS = ['apiKey', 'password', 'sipPassword', 'token', 'apiSecret'];

const MASK = '••••';

/**
 * Namespaces a customer can hold their own account for. The UAE Asterisk box
 * and the Dinstar gateway are physical kit the platform owns, so those stay
 * platform-level however the customer is billed.
 */
const TENANT_OWNABLE_KEYS: ProviderSettingKey[] = ['telnyx'];

/** A connected account is one with credentials actually filled in. */
function hasOwnAccount(key: ProviderSettingKey, stored: Record<string, any>): boolean {
  if (key !== 'telnyx') return false;
  return typeof stored.apiKey === 'string' && stored.apiKey.trim().length > 0;
}

@Injectable()
export class SettingsService {
  private readonly encryptionKey: string;

  constructor(
    @InjectTenantRepository(Setting)
    private readonly settingsRepo: Repository<Setting>,
    @InjectRepository(Tenant)
    private readonly tenantsRepo: Repository<Tenant>,
    private readonly tenantContext: TenantContext,
    config: ConfigService,
    @Optional() private readonly vault?: KeysVaultService,
  ) {
    this.encryptionKey = config.get<string>('SETTINGS_ENCRYPTION_KEY', 'dev-settings-key');
  }

  /**
   * Decrypted settings object for internal (provider) use, with the central
   * keys vault (Snappy Care → Keys & health) laid over it: the vault's primary
   * TELNYX_API_KEY replaces telnyx.apiKey. The AI key is handled by AiService,
   * which tries every key in order. Nothing from the vault is ever saved.
   *
   * Every namespace here is a credential for infrastructure the platform owns
   * and all tenants share — one Telnyx account, one UAE Asterisk box, one
   * Dinstar gateway — so these are held against the platform's own ("default")
   * tenant rather than per customer. What *is* per tenant is which numbers and
   * lines out of that shared account each one holds.
   *
   * Resolving platform-level also means background work that runs at boot, with
   * no tenant in scope, reads the same values a request does.
   */
  async getProviderSettings(key: ProviderSettingKey): Promise<Record<string, any>> {
    const tenantId = this.tenantContext.tenantId;
    if (tenantId) {
      const own = await this.tenantOwnProviderSettings(tenantId, key);
      if (own) return own;
    }
    return this.getPlatformProviderSettings(key);
  }

  /**
   * A tenant's own provider account, when they have connected one.
   *
   * This is what makes a customer pay their provider directly instead of
   * running on the platform's account: once their own credentials are stored,
   * every call, message and number purchase for that tenant goes through them.
   * Until then they fall through to the platform account, which is how a free
   * trial works.
   *
   * Returned verbatim — deliberately *without* the keys vault laid over it.
   * The vault holds the platform's own Telnyx key; applying it here would
   * quietly bill a customer's traffic to us.
   */
  private async tenantOwnProviderSettings(
    tenantId: string,
    key: ProviderSettingKey,
  ): Promise<Record<string, any> | null> {
    if (!TENANT_OWNABLE_KEYS.includes(key)) return null;
    const row = await this.tenantContext.runUnscoped(() =>
      this.settingsRepo.findOne({ where: { tenantId, key } }),
    );
    const stored = this.decode(row?.value);
    return hasOwnAccount(key, stored) ? stored : null;
  }

  /** The platform's own tenant — the operator, not a customer. */
  async isPlatformTenant(tenantId: string): Promise<boolean> {
    const platformId = await this.tenantContext.runUnscoped(() => this.platformTenantId());
    return !!platformId && platformId === tenantId;
  }

  /** Whether this tenant is on its own provider account or the platform's. */
  async billingMode(tenantId: string): Promise<'own' | 'platform'> {
    const own = await this.tenantOwnProviderSettings(tenantId, 'telnyx');
    return own ? 'own' : 'platform';
  }

  /**
   * Lay the platform's shared keys over the stored settings.
   *
   * Telnyx is one account for the whole platform, so the vault's primary key
   * is the one that actually works; a stored copy may be stale. Applied
   * wherever provider settings are read, including webhook and background
   * paths, so none of them falls back to an older key.
   */
  private withVaultKeys(
    key: ProviderSettingKey,
    stored: Record<string, any>,
  ): Record<string, any> {
    if (key === 'telnyx' && this.vault) {
      const primary = this.vault.pool('TELNYX_API_KEY')[0];
      if (primary) return { ...stored, apiKey: primary.secret };
    }
    return stored;
  }

  async getPlatformProviderSettings(key: ProviderSettingKey): Promise<Record<string, any>> {
    return this.tenantContext.runUnscoped(async () => {
      const tenantId = await this.platformTenantId();
      if (!tenantId) return {};
      const row = await this.settingsRepo.findOne({ where: { tenantId, key } });
      return this.withVaultKeys(key, this.decode(row?.value));
    });
  }

  /**
   * Where a save goes.
   *
   * A customer who has connected their own provider account keeps editing it;
   * everyone else edits the platform's shared credentials. Without this a
   * customer updating their own Telnyx key would overwrite the platform's, and
   * every other tenant's calls with it.
   */
  private async settingsOwnerTenantId(key: ProviderSettingKey): Promise<string | null> {
    const tenantId = this.tenantContext.tenantId;
    if (tenantId) {
      const platformId = await this.tenantContext.runUnscoped(() => this.platformTenantId());
      if (tenantId !== platformId) {
        // Only namespaces a customer may own are theirs to write; anything
        // else from a customer admin is refused rather than silently applied
        // to the platform.
        if (!TENANT_OWNABLE_KEYS.includes(key)) {
          throw new BadRequestException(
            `${key} is platform infrastructure and cannot be changed per customer.`,
          );
        }
        return tenantId;
      }
    }
    return this.tenantContext.runUnscoped(() => this.platformTenantId());
  }

  /** Stored values for one tenant, without the vault laid over them. */
  private async readStoredFor(
    tenantId: string | null,
    key: ProviderSettingKey,
  ): Promise<Record<string, any>> {
    if (!tenantId) return {};
    const row = await this.tenantContext.runUnscoped(() =>
      this.settingsRepo.findOne({ where: { tenantId, key } }),
    );
    return this.decode(row?.value);
  }

  /** Values belonging to whoever is asking, with no fallback to the platform. */
  private async ownSettingsForDisplay(key: ProviderSettingKey): Promise<Record<string, any>> {
    const tenantId = this.tenantContext.tenantId;
    const platformId = await this.tenantContext.runUnscoped(() => this.platformTenantId());
    if (tenantId && tenantId !== platformId) {
      return this.readStoredFor(tenantId, key);
    }
    return this.getPlatformProviderSettings(key);
  }

  private async platformTenantId(): Promise<string | null> {
    const platform = await this.tenantsRepo.findOne({ where: { slug: 'default' } });
    return platform?.id ?? null;
  }

  /**
   * Provider settings for an explicitly named tenant. For callers that resolve
   * their own tenant — provider webhooks, scheduled sends — rather than
   * inheriting one from a signed-in user.
   */
  async getProviderSettingsForTenant(
    tenantId: string,
    key: ProviderSettingKey,
  ): Promise<Record<string, any>> {
    const own = await this.tenantOwnProviderSettings(tenantId, key);
    if (own) return own;
    return this.getPlatformProviderSettings(key);
  }

  private decode(value?: string): Record<string, any> {
    if (!value) return {};
    try {
      return JSON.parse(decryptString(value, this.encryptionKey));
    } catch {
      return {};
    }
  }

  /** Settings with secret fields masked, for the admin UI. */
  /**
   * What the settings screen shows.
   *
   * A customer sees only their own credentials — never the platform's. While
   * they are on the platform account (a trial) the fields read as empty, which
   * is the truth from their side: they have not connected an account yet. The
   * alternative would show them the last characters of our API key and the
   * numbers we bill against.
   */
  async getMaskedProviderSettings(key: ProviderSettingKey): Promise<Record<string, any>> {
    const settings = await this.ownSettingsForDisplay(key);
    const masked: Record<string, any> = {};
    for (const [field, value] of Object.entries(settings)) {
      if (SECRET_FIELDS.includes(field) && typeof value === 'string' && value.length > 0) {
        masked[field] = MASK + value.slice(-4);
      } else {
        masked[field] = value;
      }
    }
    return masked;
  }

  async getAllMasked(): Promise<Record<string, Record<string, any>>> {
    const result: Record<string, Record<string, any>> = {};
    for (const key of PROVIDER_SETTING_KEYS) {
      result[key] = await this.getMaskedProviderSettings(key);
    }
    return result;
  }

  /**
   * Merge-update a settings namespace. Masked values coming back from the UI
   * (or empty strings for secret fields) keep the previously stored secret.
   */
  async updateProviderSettings(
    key: string,
    incoming: Record<string, any>,
  ): Promise<Record<string, any>> {
    if (!PROVIDER_SETTING_KEYS.includes(key as ProviderSettingKey)) {
      throw new BadRequestException(
        `Unknown settings key "${key}". Valid keys: ${PROVIDER_SETTING_KEYS.join(', ')}`,
      );
    }
    // Which row this save lands in: a customer on their own provider account
    // edits their own credentials, everyone else edits the platform's.
    const targetTenantId = await this.settingsOwnerTenantId(key as ProviderSettingKey);
    // Merge into what is STORED, so a vault key shown in the admin UI is never
    // written into the database when an admin saves other fields.
    const current = await this.readStoredFor(targetTenantId, key as ProviderSettingKey);
    const next: Record<string, any> = { ...current };

    for (const [field, value] of Object.entries(incoming)) {
      const isSecret = SECRET_FIELDS.includes(field);
      if (isSecret && typeof value === 'string' && (value.startsWith(MASK) || value === '')) {
        continue; // keep the stored secret
      }
      next[field] = value;
    }

    const encrypted = encryptString(JSON.stringify(next), this.encryptionKey);
    await this.tenantContext.runUnscoped(async () => {
      const tenantId = targetTenantId;
      if (!tenantId) {
        throw new BadRequestException(
          'The platform tenant is missing, so provider settings cannot be saved.',
        );
      }
      const row = await this.settingsRepo.findOne({ where: { tenantId, key } });
      if (row) {
        row.value = encrypted;
        await this.settingsRepo.save(row);
      } else {
        await this.settingsRepo.save(this.settingsRepo.create({ tenantId, key, value: encrypted }));
      }
    });
    return this.getMaskedProviderSettings(key as ProviderSettingKey);
  }
}
