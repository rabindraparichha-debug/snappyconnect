'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, getStoredUser } from '@/lib/api';
import type { OwnTenant } from '@/lib/types';
import { REGION_LABELS, isPlatformOperator } from '@/lib/types';
import { Badge, Button, Card, EmptyState, Input, Label, Spinner } from '@/components/ui';

const STATUS_COPY: Record<string, { label: string; tone: string; detail: string }> = {
  active: {
    label: 'Active',
    tone: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
    detail: 'Calling and messaging are available.',
  },
  suspended: {
    label: 'Suspended',
    tone: 'bg-amber-50 text-amber-800 ring-amber-600/20',
    detail: 'Sign-in is blocked while the account is suspended. Contact support to restore it.',
  },
  canceled: {
    label: 'Closed',
    tone: 'bg-rose-50 text-rose-700 ring-rose-600/20',
    detail: 'This account has been closed. History is retained but calling is off.',
  },
};

/**
 * The signed-in user's own company: plan, seat usage and the numbers set aside
 * for them. Read-only by design — name, seats and numbers are commercial terms,
 * so they are changed by the platform operator on the Customers screen rather
 * than self-served here.
 */
export default function CompanyPage() {
  const me = getStoredUser();
  const [tenant, setTenant] = useState<OwnTenant | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setTenant(await api<OwnTenant>('/tenants/me'));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load company details');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (error || !tenant) {
    return <EmptyState title="Company unavailable" subtitle={error ?? 'No company is linked to this account.'} />;
  }

  const status = STATUS_COPY[tenant.status] ?? STATUS_COPY.active;
  const { used, limit } = tenant.seats;
  const unmetered = limit === 0;
  // Guard the divide: an unmetered plan has no denominator to fill a bar with.
  const pct = unmetered ? 0 : Math.min(100, Math.round((used / limit) * 100));
  const atCapacity = !unmetered && used >= limit;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900">{tenant.name}</h1>
        <p className="mt-1 text-sm text-slate-500">
          Your SnappyConnect account
          {isPlatformOperator(me?.role) ? ' (you are signed in as the platform operator)' : ''}.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="p-5">
          <h3 className="mb-4 text-sm font-semibold text-slate-700">Plan</h3>
          <dl className="space-y-4 text-sm">
            <div className="flex items-start justify-between gap-4">
              <dt className="text-slate-500">Status</dt>
              <dd className="text-right">
                <span
                  className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${status.tone}`}
                >
                  {status.label}
                </span>
                <p className="mt-1 max-w-xs text-xs text-slate-500">{status.detail}</p>
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Account ID</dt>
              <dd className="font-mono text-xs text-slate-700">{tenant.slug}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Billing contact</dt>
              <dd className="text-slate-700">{tenant.billingEmail || '—'}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Calling regions</dt>
              <dd className="flex flex-wrap justify-end gap-1">
                {tenant.regions.length === 0 ? (
                  <span className="text-slate-400">None</span>
                ) : (
                  tenant.regions.map((r) => <Badge key={r} value={REGION_LABELS[r] ?? r} />)
                )}
              </dd>
            </div>
          </dl>
        </Card>

        <Card className="p-5">
          <h3 className="mb-4 text-sm font-semibold text-slate-700">Seats</h3>
          <div className="space-y-3">
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-semibold text-slate-900">{used}</span>
              <span className="text-sm text-slate-500">
                {unmetered ? 'active users (no seat limit)' : `of ${limit} seats in use`}
              </span>
            </div>
            {!unmetered && (
              <>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full rounded-full ${atCapacity ? 'bg-amber-500' : 'bg-sky-500'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <p className="text-xs text-slate-500">
                  {atCapacity
                    ? 'All seats are in use. Deactivate a user, or ask us to raise the seat count, before adding another.'
                    : `${limit - used} seat${limit - used === 1 ? '' : 's'} available.`}
                </p>
              </>
            )}
          </div>
        </Card>
      </div>

      <Card className="p-5">
        <h3 className="text-sm font-semibold text-slate-700">Phone numbers</h3>
        <p className="mb-3 mt-1 text-xs text-slate-500">
          Numbers set aside for your account. A recruiter&apos;s direct line is assigned from these.
        </p>
        {tenant.reservedNumbers.length === 0 ? (
          <p className="text-sm text-slate-500">
            No numbers are reserved specifically for your account yet. Contact support to have one
            assigned.
          </p>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm">
            {tenant.reservedNumbers.map((number) => (
              <li key={number} className="flex items-center justify-between py-2">
                <span className="font-mono text-slate-800">{number}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <CallingAccountCard canEdit={me?.role === 'admin' || isPlatformOperator(me?.role)} />
    </div>
  );
}

interface CallingAccount {
  mode: 'own' | 'platform';
  apiKey: string | null;
  connectionId: string | null;
  messagingProfileId: string | null;
  fromNumber: string | null;
}

/**
 * Which Telnyx account this company's calls and messages are billed to.
 *
 * While on the platform's account the usage is ours, which is how a trial
 * works. Connecting their own account moves the bill to them — the keys are
 * written against this company alone and never replace the platform's.
 */
function CallingAccountCard({ canEdit }: { canEdit: boolean }) {
  const [account, setAccount] = useState<CallingAccount | null>(null);
  const [form, setForm] = useState({ apiKey: '', connectionId: '', messagingProfileId: '', fromNumber: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<CallingAccount>('/tenants/me/calling-account');
      setAccount(data);
      setForm({
        apiKey: '',
        connectionId: data.connectionId ?? '',
        messagingProfileId: data.messagingProfileId ?? '',
        fromNumber: data.fromNumber ?? '',
      });
    } catch {
      setAccount(null);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function save() {
    if (!form.apiKey.trim()) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await api('/tenants/me/calling-account', { method: 'PUT', body: form });
      setSaved(true);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not connect that account');
    } finally {
      setSaving(false);
    }
  }

  if (!account) return null;
  const onTrial = account.mode === 'platform';

  return (
    <Card className="mt-6 p-5">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-slate-700">Calling account</h3>
        <span
          className={`rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${
            onTrial
              ? 'bg-amber-50 text-amber-800 ring-amber-600/20'
              : 'bg-emerald-50 text-emerald-700 ring-emerald-600/20'
          }`}
        >
          {onTrial ? 'Trial — billed to the platform' : 'Your own Telnyx account'}
        </span>
      </div>
      <p className="mb-4 mt-1 text-xs text-slate-500">
        {onTrial
          ? 'Calls and messages currently run on the platform’s Telnyx account, so usage is free while you evaluate. Connect your own account to go live — you are then billed by Telnyx directly, and your numbers and sending reputation are your own.'
          : 'Calls, messages and number purchases run on your own Telnyx account and are billed to you by Telnyx. Replace the key below to rotate it.'}
      </p>

      {!canEdit ? (
        <p className="text-sm text-slate-500">An administrator can connect a calling account here.</p>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <Label>Telnyx API key</Label>
            <Input
              type="password"
              autoComplete="off"
              placeholder={account.apiKey ? `Saved (${account.apiKey})` : 'KEY017…'}
              value={form.apiKey}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            />
          </div>
          <div>
            <Label>Default from number</Label>
            <Input
              placeholder="+15550001234"
              value={form.fromNumber}
              onChange={(e) => setForm({ ...form, fromNumber: e.target.value })}
            />
          </div>
          <div>
            <Label>Connection ID</Label>
            <Input
              value={form.connectionId}
              onChange={(e) => setForm({ ...form, connectionId: e.target.value })}
            />
          </div>
          <div>
            <Label>Messaging profile ID</Label>
            <Input
              value={form.messagingProfileId}
              onChange={(e) => setForm({ ...form, messagingProfileId: e.target.value })}
            />
          </div>
          <div className="sm:col-span-2 flex items-center justify-end gap-3">
            {saved && <span className="text-sm font-medium text-emerald-600">Connected ✓</span>}
            {error && <span className="text-sm text-rose-600">{error}</span>}
            <Button onClick={save} disabled={saving || !form.apiKey.trim()}>
              {saving ? 'Connecting…' : onTrial ? 'Connect account' : 'Update key'}
            </Button>
          </div>
        </div>
      )}
      <p className="mt-3 text-xs text-slate-400">
        US text messaging needs its own 10DLC brand and campaign registered against whichever
        account sends it.
      </p>
    </Card>
  );
}
