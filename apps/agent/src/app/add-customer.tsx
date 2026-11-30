import { router } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { businessDateOf, formatInr, monthName, nextMonth } from '@cablenet/domain';
import { api, ApiError, newId } from '../lib/api';
import { useApp } from '../lib/app-state';
import { useOffline } from '../lib/offline';
import { Society, SocietyPicker } from '../components/Places';
import { Button, C, Card, Chips, ErrorBox, Field, Screen, T, useOnline } from '../components/ui';

interface Warning {
  code: string;
  message: string;
}

const MONEY = /^\d{1,7}(\.\d{1,2})?$/;

/**
 * The agent adds a new customer (assigned to the agent). The society can be picked or added on
 * the spot (with a new area too). With a monthly charge, billing starts from the chosen month:
 * months up to today are billed at once. Saved straight to the office, so it needs internet.
 */
export default function AddCustomer() {
  const { t } = useApp();
  const online = useOnline();
  const { engine } = useOffline();
  const thisMonth = businessDateOf(new Date()).slice(0, 7);
  const [f, setF] = useState({ name: '', customerCode: '', mobile: '', altMobile: '', addressLine: '', landmark: '', stbNumber: '', mqNumber: '', notes: '' });
  const [society, setSociety] = useState<Society | null>(null);
  const [rate, setRate] = useState('');
  const [from, setFrom] = useState(thisMonth);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [warnings, setWarnings] = useState<Warning[] | null>(null);
  // Set once the customer exists: a retry then only starts the billing.
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [billKey] = useState(newId);

  const up = (k: keyof typeof f) => (v: string) => {
    setF((x) => ({ ...x, [k]: v }));
    setWarnings(null);
  };
  const rateOk = rate.trim() === '' || MONEY.test(rate.trim());
  const missing = !f.name.trim() || !f.customerCode.trim() || !f.addressLine.trim() || !society;
  const canSave = online && !busy && !missing && rateOk;

  const months = [nextMonth(thisMonth, 1), thisMonth, ...Array.from({ length: 11 }, (_, i) => nextMonth(thisMonth, -(i + 1)))];
  const monthLabel = (m: string) => (m === thisMonth ? t('thisMonth') : m === nextMonth(thisMonth, 1) ? t('nextMonthLabel') : monthName(m, true));

  const startBilling = async (customerId: string) => {
    if (rate.trim() === '') return;
    await api('POST', `/customers/${customerId}/rebill`, {
      body: { effectiveFrom: `${from}-01`, monthlyRate: rate.trim(), reason: 'New customer added in the app' },
      idempotencyKey: billKey,
    });
  };

  const save = async (acknowledge = false) => {
    setBusy(true);
    setError(null);
    try {
      let id = createdId;
      if (!id) {
        const body: Record<string, unknown> = {
          customerCode: f.customerCode.trim(),
          name: f.name.trim(),
          addressLine: f.addressLine.trim(),
          societyId: society!.id,
          acknowledgeWarnings: acknowledge,
        };
        for (const k of ['mobile', 'altMobile', 'landmark', 'stbNumber', 'mqNumber', 'notes'] as const) {
          if (f[k].trim()) body[k] = f[k].trim();
        }
        const res = await api<{ customer: { id: string } }>('POST', '/customers', { body });
        id = res.customer.id;
        setCreatedId(id);
      }
      await startBilling(id);
      await engine.sync();
      router.replace({ pathname: '/customers/[id]', params: { id } });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CONFIRMATION_REQUIRED') {
        setWarnings(((e.details as { warnings?: Warning[] } | undefined)?.warnings ?? []) as Warning[]);
      } else {
        setError(e);
      }
      setBusy(false);
    }
  };

  const locked = createdId !== null;
  return (
    <Screen>
      {!online && (
        <Card style={{ backgroundColor: C.warningSoft, borderColor: 'transparent' }}>
          <T style={{ color: C.warning, fontWeight: '600' }}>{t('addNeedsInternet')}</T>
        </Card>
      )}
      <Field testID="add-name" label={`${t('fullName')} *`} value={f.name} onChangeText={up('name')} editable={!locked} maxLength={150} />
      <Field testID="add-code" label={`${t('customerId')} *`} value={f.customerCode} onChangeText={up('customerCode')} autoCapitalize="characters" editable={!locked} hint={t('customerIdHint')} maxLength={30} />
      <Field testID="add-mobile" label={t('mobile')} value={f.mobile} onChangeText={up('mobile')} keyboardType="phone-pad" maxLength={14} editable={!locked} />
      <Field label={t('otherMobile')} value={f.altMobile} onChangeText={up('altMobile')} keyboardType="phone-pad" maxLength={14} editable={!locked} />

      {locked ? (
        <Card>
          <T weight="700">{society?.name}</T>
        </Card>
      ) : (
        <SocietyPicker value={society} onChange={setSociety} />
      )}

      <Field testID="add-address" label={`${t('address')} *`} value={f.addressLine} onChangeText={up('addressLine')} editable={!locked} maxLength={500} />
      <Field label={t('landmark')} value={f.landmark} onChangeText={up('landmark')} editable={!locked} maxLength={200} />
      <Field testID="add-stb" label={t('stbNumber')} value={f.stbNumber} onChangeText={up('stbNumber')} autoCapitalize="characters" editable={!locked} />
      <Field testID="add-mq" label={t('mqNumber')} value={f.mqNumber} onChangeText={up('mqNumber')} editable={!locked} />

      <Card style={{ backgroundColor: C.brandSoft, borderColor: C.brandLine }}>
        <Field
          testID="add-rate"
          label={t('monthlyCharge')}
          value={rate}
          onChangeText={(v) => {
            const clean = v.replace(/[^\d.]/g, '');
            if (/^\d{0,7}(\.\d{0,2})?$/.test(clean)) setRate(clean);
          }}
          keyboardType="decimal-pad"
          placeholder="0"
          style={{ fontSize: 22, fontWeight: '700' }}
          error={rateOk ? null : '!'}
          hint={t('chargeLaterHint')}
        />
        {rate.trim() !== '' && (
          <View style={{ gap: 6 }}>
            <T size={14} weight="600">
              {t('billingFrom')}
            </T>
            <Chips<string> testIDPrefix="bill-from" value={from} onChange={setFrom} options={months.map((m) => ({ value: m, label: monthLabel(m) }))} />
            <T muted size={13}>
              {from <= thisMonth ? `${t('billingFromHint')}  ${formatInr(rate)}${t('perMonth')} × ${monthsBetween(from, thisMonth)}` : t('noPlanHint')}
            </T>
          </View>
        )}
      </Card>

      <Field label={t('customerNotes')} value={f.notes} onChangeText={up('notes')} multiline editable={!locked} style={{ minHeight: 80, textAlignVertical: 'top', paddingTop: 12 }} />

      {warnings && (
        <Card style={{ backgroundColor: C.warningSoft, borderColor: 'transparent' }}>
          <T weight="700" style={{ color: C.warning }}>
            {t('checkWarnings')}
          </T>
          {warnings.map((w) => (
            <T key={w.code + w.message} size={14}>
              • {w.message}
            </T>
          ))}
          <Button testID="save-anyway" title={t('saveAnyway')} onPress={() => void save(true)} busy={busy} />
        </Card>
      )}
      {locked && error ? (
        <T size={14} style={{ color: C.danger, fontWeight: '600' }}>
          {t('billNotStarted')}
        </T>
      ) : null}
      <ErrorBox error={error} />
      <View style={{ height: 4 }} />
      <Button testID="save-new-customer" title={locked ? t('retry') : t('addCustomer')} busy={busy} disabled={!canSave} onPress={() => void save(false)} />
    </Screen>
  );
}

/** Months from `from` to `to` inclusive (YYYY-MM). */
function monthsBetween(from: string, to: string) {
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  return ty * 12 + tm - (fy * 12 + fm) + 1;
}
