import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { businessDateOf, formatInr, fromPaise, monthName, nextMonth, toPaise } from '@cablenet/domain';
import { api, newId } from '../../lib/api';
import { useApp } from '../../lib/app-state';
import type { Key } from '../../lib/i18n';
import { useOffline } from '../../lib/offline';
import { Button, C, Card, Chips, ErrorBox, Field, Money, Row, Screen, T, useOnline } from '../../components/ui';

const REASONS: Key[] = ['reasonAgreedRate', 'reasonWrongRate', 'reasonConnectedEarlier', 'reasonOther'];
/** Sent to the office in English (the office site is in English). */
const REASON_EN: Partial<Record<Key, string>> = {
  reasonAgreedRate: 'Agreed a different charge',
  reasonWrongRate: 'Wrong charge was entered',
  reasonConnectedEarlier: 'Connected earlier',
};
const MONEY = /^\d{1,7}(\.\d{1,2})?$/;

/**
 * Re-bill one of the agent's customers from a month: every bill from that month on is cancelled
 * and made again at the new charge (money paid is applied again, oldest first). A customer never
 * billed starts billing from that month. Needs internet; the office is told.
 */
export default function Rebill() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useApp();
  const online = useOnline();
  const { store, engine } = useOffline();
  const c = store.getCustomer(id);
  const thisMonth = businessDateOf(new Date()).slice(0, 7);
  const current = c?.upcomingRate?.monthlyRate ?? c?.monthlyRate ?? null;
  const [from, setFrom] = useState(thisMonth);
  const [rate, setRate] = useState(current ? String(Number(current)) : '');
  const [reason, setReason] = useState<Key | null>(null);
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<{ cancelled: number; created: number; from: string } | null>(null);
  const [key] = useState(newId);

  if (!c) {
    return (
      <Screen>
        <T>{t('notInList')}</T>
      </Screen>
    );
  }

  const months = [thisMonth, ...Array.from({ length: 23 }, (_, i) => nextMonth(thisMonth, -(i + 1)))];
  // Bills on the phone from that month on (the phone keeps the last 13 months).
  const affected = (c.bills ?? []).filter((b) => b.periodStart.slice(0, 7) >= from);
  const oldTotal = fromPaise(affected.reduce((a, b) => a + toPaise(b.total), 0n));
  const count = monthsCount(from, thisMonth);
  const rateOk = MONEY.test(rate.trim());
  const newTotal = rateOk ? fromPaise(toPaise(rate.trim()) * BigInt(count)) : null;
  const text = reason === 'reasonOther' ? other.trim() : reason ? (REASON_EN[reason] ?? '') : '';
  const fullReason = reason && reason !== 'reasonOther' && other.trim() ? `${text}: ${other.trim()}` : text;
  const canSave = online && !busy && rateOk && fullReason.length >= 3;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ cancelled: number; created: number; from: string }>('POST', `/customers/${c.id}/rebill`, {
        body: { effectiveFrom: `${from}-01`, monthlyRate: rate.trim(), reason: fullReason },
        idempotencyKey: key,
      });
      setDone(res);
      await engine.sync();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Screen>
        <Card testID="rebill-done" style={{ backgroundColor: C.successSoft, borderColor: 'transparent', alignItems: 'center' }}>
          <T size={20} weight="800" style={{ color: C.success }}>
            ✓ {t('rebillDone')}
          </T>
          <T>
            {c.name} · {c.customerCode}
          </T>
          <T>
            {formatInr(rate)}
            {t('perMonth')} {t('fromDate')} {monthName(done.from.slice(0, 7), true)}
          </T>
          <T muted size={14}>
            {t('rebillCancels')}: {done.cancelled} · {t('billsMade')}: {done.created}
          </T>
        </Card>
        <Button testID="rebill-back" title={t('done')} onPress={() => router.back()} />
      </Screen>
    );
  }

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
        {current && (
          <T size={14}>
            {t('monthlyCharge')}: {formatInr(current)}
            {t('perMonth')}
          </T>
        )}
      </Card>
      <T muted size={13}>
        {t('rebillHint')}
      </T>

      <T weight="700">{t('rebillFrom')}</T>
      <Chips<string> testIDPrefix="rebill-from" value={from} onChange={setFrom} options={months.map((m) => ({ value: m, label: m === thisMonth ? t('thisMonth') : monthName(m, true) }))} />

      <Card style={{ backgroundColor: C.brandSoft, borderColor: C.brandLine }}>
        <Field
          testID="rebill-rate"
          label={`${t('monthlyCharge')} *`}
          value={rate}
          onChangeText={(v) => {
            const clean = v.replace(/[^\d.]/g, '');
            if (/^\d{0,7}(\.\d{0,2})?$/.test(clean)) setRate(clean);
          }}
          keyboardType="decimal-pad"
          placeholder="0"
          style={{ fontSize: 22, fontWeight: '700' }}
        />
        {affected.length > 0 ? (
          <Row>
            <T size={14}>
              {t('rebillCancels')}: {affected.length}
            </T>
            <Money value={oldTotal} size={14} color={C.danger} />
          </Row>
        ) : (
          <T muted size={13}>
            {t('noBillsToCancel')}
          </T>
        )}
        {newTotal && (
          <Row>
            <T size={14}>
              {t('rebillNew')}: {count} × {formatInr(rate)}
            </T>
            <Money value={newTotal} size={14} color={C.success} />
          </Row>
        )}
      </Card>

      <T weight="700">{t('rebillReason')}</T>
      <View style={{ gap: 8 }}>
        {REASONS.map((r) => {
          const active = reason === r;
          return (
            <Pressable
              key={r}
              testID={`rebill-reason-${r}`}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              onPress={() => setReason(r)}
              style={{ minHeight: 50, borderRadius: 12, borderWidth: active ? 2 : 1, borderColor: active ? C.brand : C.line, backgroundColor: active ? C.brandSoft : C.surface, paddingHorizontal: 14, justifyContent: 'center' }}
            >
              <Row>
                <Text style={{ fontSize: 16, fontWeight: '600', color: C.ink }}>{t(r)}</Text>
                <Text style={{ fontSize: 18, color: active ? C.brand : C.line }}>{active ? '●' : '○'}</Text>
              </Row>
            </Pressable>
          );
        })}
      </View>
      {reason && (
        <Field testID="rebill-reason-text" label={reason === 'reasonOther' ? t('writeReason') : t('notes')} value={other} onChangeText={setOther} autoFocus={reason === 'reasonOther'} maxLength={250} />
      )}
      <ErrorBox error={error} />
      <Button testID="confirm-rebill" title={t('rebillShort')} busy={busy} disabled={!canSave} onPress={() => void confirm()} />
      <Button title={t('back')} variant="secondary" onPress={() => router.back()} />
    </Screen>
  );
}

function monthsCount(from: string, to: string) {
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  return ty * 12 + tm - (fy * 12 + fm) + 1;
}
