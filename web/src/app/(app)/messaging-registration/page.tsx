'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, getStoredUser } from '@/lib/api';
import { isAdmin } from '@/lib/types';
import { Button, Card, Input, Label, Spinner } from '@/components/ui';

interface Registration {
  id: string;
  status: 'draft' | 'submitted' | 'filed' | 'approved' | 'rejected';
  reviewNote: string | null;
  brandId: string | null;
  campaignId: string | null;
  missing: string[];
  [field: string]: unknown;
}

const STATUS: Record<string, { label: string; tone: string; detail: string }> = {
  draft: {
    label: 'Not submitted',
    tone: 'bg-slate-100 text-slate-700 ring-slate-500/20',
    detail: 'Fill this in and submit it. We file the registration with the carriers for you.',
  },
  submitted: {
    label: 'With us',
    tone: 'bg-amber-50 text-amber-800 ring-amber-600/20',
    detail: 'We have what we need and are filing it. Carriers usually take a few days to decide.',
  },
  filed: {
    label: 'Filed with carriers',
    tone: 'bg-blue-50 text-blue-700 ring-blue-600/20',
    detail: 'Submitted to the registry and waiting on the carriers.',
  },
  approved: {
    label: 'Approved',
    tone: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
    detail: 'Your texts can be delivered in the US.',
  },
  rejected: {
    label: 'Needs changes',
    tone: 'bg-rose-50 text-rose-700 ring-rose-600/20',
    detail: 'The carriers turned it back. Fix the points below and submit again.',
  },
};

const FIELDS: { key: string; label: string; hint?: string; wide?: boolean; area?: boolean }[] = [
  { key: 'legalName', label: 'Registered company name', hint: 'Exactly as on your tax paperwork — carriers match it character for character.' },
  { key: 'displayName', label: 'Trading name', hint: 'What a candidate would recognise.' },
  { key: 'taxId', label: 'EIN / company number' },
  { key: 'entityType', label: 'Company type', hint: 'e.g. LLC, Corporation, Sole proprietor' },
  { key: 'country', label: 'Country of registration', hint: 'e.g. US' },
  { key: 'vertical', label: 'Industry', hint: 'e.g. Staffing and recruiting' },
  { key: 'addressLine', label: 'Registered address', wide: true },
  { key: 'city', label: 'City' },
  { key: 'state', label: 'State / region' },
  { key: 'postalCode', label: 'Postcode' },
  { key: 'website', label: 'Website', hint: 'Carriers open this. A site with no mention of texting is a common rejection.' },
  { key: 'contactName', label: 'Contact name' },
  { key: 'contactEmail', label: 'Contact email' },
  { key: 'contactPhone', label: 'Contact phone' },
  { key: 'useCase', label: 'What you will text candidates about', wide: true, area: true },
  { key: 'sampleMessage1', label: 'Example message 1', wide: true, area: true, hint: 'A real one you would send. Invented examples get rejected.' },
  { key: 'sampleMessage2', label: 'Example message 2', wide: true, area: true },
  { key: 'optInDescription', label: 'How candidates agreed to be texted', wide: true, area: true, hint: 'Describe the evidence, not the intent: a form they filled in, a box they ticked. "They applied to us" on its own is rejected.' },
  { key: 'optInUrl', label: 'Where consent is collected', wide: true, hint: 'The page carriers can open to see it.' },
  { key: 'estimatedDailyMessages', label: 'Messages per day (estimate)' },
];

/**
 * US text-message registration. The customer supplies what only they know;
 * the operator files it with the carriers.
 */
export default function MessagingRegistrationPage() {
  const me = getStoredUser();
  const canEdit = isAdmin(me?.role);
  const [reg, setReg] = useState<Registration | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<Registration>('/messaging-registration/me');
      setReg(data);
      const next: Record<string, string> = {};
      for (const f of FIELDS) next[f.key] = String(data[f.key] ?? '');
      setValues(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the registration');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function save(submit = false) {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      await api('/messaging-registration/me', { method: 'PATCH', body: values });
      if (submit) {
        await api('/messaging-registration/me/submit', { method: 'POST' });
        setMessage('Submitted — we will file this with the carriers.');
      } else {
        setMessage('Saved.');
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  }

  if (!reg) {
    return (
      <div className="flex justify-center py-24">
        <Spinner className="h-8 w-8" />
      </div>
    );
  }

  const status = STATUS[reg.status] ?? STATUS.draft;
  const locked = reg.status === 'filed' || reg.status === 'approved' || !canEdit;

  return (
    <div className="max-w-3xl">
      <h1 className="text-2xl font-bold text-slate-900">Text message registration</h1>
      <p className="mt-1 text-sm text-slate-500">
        US carriers require every business sending texts to be registered. Fill this in once and we
        file it for you. Calling is unaffected — this is only about text messages.
      </p>

      <Card className="mt-6 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={`rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${status.tone}`}>
            {status.label}
          </span>
          {reg.brandId && (
            <span className="font-mono text-xs text-slate-500">
              brand {reg.brandId}
              {reg.campaignId ? ` · campaign ${reg.campaignId}` : ''}
            </span>
          )}
        </div>
        <p className="mt-2 text-sm text-slate-600">{status.detail}</p>
        {reg.reviewNote && (
          <p className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{reg.reviewNote}</p>
        )}
        {reg.missing.length > 0 && reg.status === 'draft' && (
          <p className="mt-2 text-xs text-slate-500">
            Still needed: {reg.missing.join(', ')}
          </p>
        )}
      </Card>

      <Card className="mt-6 p-6">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {FIELDS.map((f) => (
            <div key={f.key} className={f.wide ? 'sm:col-span-2' : undefined}>
              <Label>{f.label}</Label>
              {f.area ? (
                <textarea
                  rows={3}
                  disabled={locked}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  className="block w-full rounded-lg border-0 px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-inset focus:ring-brand-600 disabled:bg-slate-50"
                />
              ) : (
                <Input
                  disabled={locked}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                />
              )}
              {f.hint && <p className="mt-1 text-xs text-slate-400">{f.hint}</p>}
            </div>
          ))}
        </div>

        <div className="mt-5 flex items-center justify-end gap-3">
          {message && <span className="text-sm font-medium text-emerald-600">{message}</span>}
          {error && <span className="text-sm text-rose-600">{error}</span>}
          {!locked && (
            <>
              <Button variant="secondary" onClick={() => save(false)} disabled={saving}>
                {saving ? 'Saving…' : 'Save draft'}
              </Button>
              <Button onClick={() => save(true)} disabled={saving}>
                Submit to us
              </Button>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}
