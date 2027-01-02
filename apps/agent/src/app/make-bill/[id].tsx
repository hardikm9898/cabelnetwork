import { useQuery } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { addDays, addMonths, businessDateOf, formatDateIN, formatInr, fromPaise, monthName, nextMonth, toPaise } from '@cablenet/domain';
import { api, newId } from '../../lib/api';
import { useApp } from '../../lib/app-state';
import { useOffline } from '../../lib/offline';
import { Button, C, Card, Chips, ErrorBox, Loading, Money, Row, Screen, T, useOnline } from '../../components/ui';

interface Plan {
  status: string;
  billingMode: 'AUTO' | 'MANUAL';
  billingAnchorDay: number;
  billingIntervalMonths: number;
  /** Newest first. */
  rates: { monthlyRate: string; effectiveFrom: string }[];
}
interface Bill {
  invoiceNumber: string;
  total: string;
  periodStart: string;
  periodEnd: string;
}

/** "Make bill" for one of the agent's customers whose cable bill is made by hand. Needs internet; the office is told. */
export default function MakeBill() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useApp();
  const online = useOnline();
  const { store, engine } = useOffline();
  const c = store.getCustomer(id);
  const thisMonth = businessDateOf(new Date()).slice(0, 7);
  // Read again when the screen opens: the charge and the billing day decide the bill.
  const plan = useQuery({ queryKey: ['subscription', id], queryFn: () => api<Plan | null>('GET', `/customers/${id}/subscription`), enabled: online, gcTime: 0 });
  const [month, setMonth] = useState(thisMonth);
  const [length, setLength] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<Bill | null>(null);
  // One key per choice: a retry of the same bill is never made twice, another month is a new request.
  const [key, setKey] = useState(newId);

  if (!c) {
    return (
      <Screen>
        <T>{t('notInList')}</T>
      </Screen>
    );
  }

  if (done) {
    return (
      <Screen>
        <Card testID="bill-made" style={{ backgroundColor: C.successSoft, borderColor: 'transparent', alignItems: 'center' }}>
          <T size={20} weight="800" style={{ color: C.success }}>
            ✓ {t('billMade')}
          </T>
          <T>
            {c.name} · {c.customerCode}
          </T>
          <T>
            {done.invoiceNumber} · {formatInr(done.total)}
          </T>
          <T muted size={14}>
            {formatDateIN(done.periodStart)} – {formatDateIN(done.periodEnd)}
          </T>
        </Card>
        <Button testID="action-back" title={t('done')} onPress={() => router.back()} />
      </Screen>
    );
  }

  const p = plan.data;
  const manual = !!p && p.status !== 'ENDED' && p.billingMode === 'MANUAL';
  const count = Number(length ?? p?.billingIntervalMonths ?? 1);
  const start = `${month}-${String(p?.billingAnchorDay ?? 1).padStart(2, '0')}`;
  const end = addDays(addMonths(start, count), -1);
  const taken = (c.bills ?? []).some((b) => b.periodStart <= end && b.periodEnd >= start);
  const rate = p?.rates.find((r) => r.effectiveFrom <= start)?.monthlyRate ?? null;
  const months = [thisMonth, nextMonth(thisMonth), ...Array.from({ length: 11 }, (_, i) => nextMonth(thisMonth, -(i + 1)))];
  const lengths = [...new Set([1, 2, 3, 6, 12, p?.billingIntervalMonths ?? 1])].sort((a, b) => a - b);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      setDone(await api<Bill>('POST', `/customers/${c.id}/invoices`, { body: { periodStart: start, months: count }, idempotencyKey: key }));
      void engine.sync();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      {!online && (
        <Card style={{ backgroundColor: C.warningSoft, borderColor: 'transparent' }}>
          <T style={{ color: C.warning, fontWeight: '600' }}>{t('editNeedsInternet')}</T>
        </Card>
      )}
      <Card>
        <T size={18} weight="800">
          {c.name}
        </T>
        <T muted>
          {c.customerCode} · {c.society}
        </T>
      </Card>
      {plan.error ? (
        <ErrorBox error={plan.error} onRetry={() => void plan.refetch()} />
      ) : p === undefined ? (
        online && <Loading />
      ) : !manual ? (
        <T style={{ color: C.warning }}>{t('billIsAutomatic')}</T>
      ) : (
        <>
          <T muted size={13}>
            {t('makeBillHint')}
          </T>
          <T weight="700">{t('billMonth')}</T>
          <Chips<string>
            testIDPrefix="bill-month"
            value={month}
            onChange={(m) => {
              setMonth(m);
              setKey(newId());
            }}
            options={months.map((m) => ({ value: m, label: m === thisMonth ? t('thisMonth') : monthName(m, true) }))}
          />
          <T weight="700">{t('billLength')}</T>
          <Chips<string>
            testIDPrefix="bill-length"
            value={String(count)}
            onChange={(n) => {
              setLength(n);
              setKey(newId());
            }}
            options={lengths.map((n) => ({ value: String(n), label: `${n} ${t(n === 1 ? 'monthWord' : 'monthsWord')}` }))}
          />
          <Card style={{ backgroundColor: C.brandSoft, borderColor: C.brandLine }}>
            <T size={14}>
              {formatDateIN(start)} – {formatDateIN(end)}
            </T>
            {rate ? (
              <Row>
                <T size={14}>
                  {t('billTotal')}: {count} × {formatInr(rate)}
                </T>
                <Money value={fromPaise(toPaise(rate) * BigInt(count))} size={20} weight="800" />
              </Row>
            ) : (
              <T style={{ color: C.warning }}>{t('noChargeThatMonth')}</T>
            )}
            {taken && <T style={{ color: C.danger }}>{t('billPeriodTaken')}</T>}
          </Card>
          <ErrorBox error={error} />
          <Button testID="confirm-bill" title={t('makeBill')} busy={busy} disabled={!online || !rate || taken} onPress={() => void save()} />
        </>
      )}
      <Button title={t('back')} variant="secondary" onPress={() => router.back()} />
    </Screen>
  );
}
