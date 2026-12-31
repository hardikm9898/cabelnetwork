import { useQuery } from '@tanstack/react-query';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { addDays, businessDateOf, durationLabel, formatDateIN, formatInr, internetEndDate, isBusinessDate, toPaise } from '@cablenet/domain';
import { api, newId } from '../../lib/api';
import { useApp } from '../../lib/app-state';
import type { Key } from '../../lib/i18n';
import { useOffline } from '../../lib/offline';
import { Button, C, Card, Chips, ErrorBox, Field, Loading, Row, Screen, T, useOnline } from '../../components/ui';

interface Plan {
  id: string;
  name: string;
  speedMbps: number;
  durationMonths: number;
  price: string;
}

interface Term {
  id: string;
  planId: string;
  planName: string;
  speedMbps: number;
  durationMonths: number;
  price: string;
  startDate: string;
  endDate: string;
  autoRenew: boolean;
  hasLater: boolean;
  status: string;
}

const REASONS: Key[] = ['reasonChangedPlan', 'reasonWrongEntry', 'reasonAgreedPrice', 'reasonOther'];
/** Sent to the office in English (the office site is in English). */
const REASON_EN: Partial<Record<Key, string>> = {
  reasonChangedPlan: 'Customer changed the plan',
  reasonWrongEntry: 'Wrong plan, price or date was entered',
  reasonAgreedPrice: 'Agreed a different price',
};
const MONEY = /^\d{1,7}(\.\d{1,2})?$/;

const planText = (p: { speedMbps: number; durationMonths: number }) => `${p.speedMbps} Mbps · ${durationLabel(p.durationMonths)}`;

/** Digits typed one after another become DD-MM-YYYY. */
const typedDate = (v: string) => {
  const d = v.replace(/\D/g, '').slice(0, 8);
  return [d.slice(0, 2), d.slice(2, 4), d.slice(4)].filter(Boolean).join('-');
};
const toTyped = (iso: string) => iso.split('-').reverse().join('-');
const fromTyped = (v: string) => {
  const iso = v.split('-').reverse().join('-');
  return isBusinessDate(iso) ? iso : null;
};

/**
 * Sells an internet plan to one of the agent's customers (`mode=sell`, also used for the next
 * plan), or changes the plan, price or dates of one already sold (`mode=change`): the office
 * cancels its bill, makes a new one and moves the money paid. Needs internet; the office is told.
 */
export default function InternetPlan() {
  const { id, mode } = useLocalSearchParams<{ id: string; mode?: string }>();
  const { t } = useApp();
  const online = useOnline();
  const { store, engine } = useOffline();
  const c = store.getCustomer(id);
  const [done, setDone] = useState<Term | null>(null);
  // Always read again when the screen opens: the form starts from these values.
  const plans = useQuery({ queryKey: ['internet-plans'], queryFn: () => api<Plan[]>('GET', '/internet/plans'), enabled: online, gcTime: 0 });
  const terms = useQuery({ queryKey: ['internet', id], queryFn: () => api<Term[]>('GET', `/customers/${id}/internet`), enabled: online, gcTime: 0 });
  const change = mode === 'change';
  const title = change ? t('changePlan') : t('sellPlan');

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
        <Stack.Screen options={{ title }} />
        <Card testID="internet-done" style={{ backgroundColor: C.successSoft, borderColor: 'transparent', alignItems: 'center' }}>
          <T size={20} weight="800" style={{ color: C.success }}>
            ✓ {change ? t('planChanged') : t('planSold')}
          </T>
          <T>
            {c.name} · {c.customerCode}
          </T>
          <T weight="700">
            {done.planName} · {planText(done)}
          </T>
          <T>
            {formatInr(done.price)} · {formatDateIN(done.startDate)} – {formatDateIN(done.endDate)}
          </T>
        </Card>
        <Button testID="internet-back" title={t('done')} onPress={() => router.back()} />
      </Screen>
    );
  }

  return (
    <Screen>
      <Stack.Screen options={{ title }} />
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
      {plans.data && terms.data ? (
        <PlanForm
          customerId={c.id}
          change={change}
          plans={plans.data}
          terms={terms.data.filter((x) => x.status !== 'CANCELLED')}
          online={online}
          onSaved={(term) => {
            setDone(term);
            void engine.sync();
          }}
        />
      ) : plans.error || terms.error ? (
        <ErrorBox
          error={plans.error ?? terms.error}
          onRetry={() => {
            void plans.refetch();
            void terms.refetch();
          }}
        />
      ) : (
        online && <Loading />
      )}
      <Button title={t('back')} variant="secondary" onPress={() => router.back()} />
    </Screen>
  );
}

function Option({ active, onPress, title, right, testID }: { active: boolean; onPress: () => void; title: string; right?: string; testID: string }) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="radio"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{ minHeight: 50, borderRadius: 12, borderWidth: active ? 2 : 1, borderColor: active ? C.brand : C.line, backgroundColor: active ? C.brandSoft : C.surface, paddingHorizontal: 14, paddingVertical: 8, justifyContent: 'center' }}
    >
      <Row>
        <Text style={{ flex: 1, fontSize: 16, fontWeight: '600', color: C.ink }}>{title}</Text>
        {right && <Text style={{ fontSize: 16, fontWeight: '700', color: C.ink, marginRight: 10 }}>{right}</Text>}
        <Text style={{ fontSize: 18, color: active ? C.brand : C.line }}>{active ? '●' : '○'}</Text>
      </Row>
    </Pressable>
  );
}

function PlanForm({ customerId, change, plans, terms, online, onSaved }: { customerId: string; change: boolean; plans: Plan[]; terms: Term[]; online: boolean; onSaved: (t: Term) => void }) {
  const { t } = useApp();
  // Newest first. The running and coming plans can be changed; without one, the last that ended.
  const open = terms.filter((x) => x.status !== 'EXPIRED');
  const changeable = open.length > 0 ? open : terms.slice(0, 1);
  const [termId, setTermId] = useState((changeable.find((x) => x.status === 'ACTIVE') ?? changeable[0])?.id ?? null);
  const term = change ? changeable.find((x) => x.id === termId) : undefined;

  if (change && !term) return <T muted>{t('noInternetPlan')}</T>;
  return (
    <>
      {change && changeable.length > 1 && (
        <Chips<string>
          testIDPrefix="term"
          value={termId}
          onChange={setTermId}
          options={changeable.map((x) => ({ value: x.id, label: `${x.status === 'ACTIVE' ? t('planRunning') : t('planUpcoming')}: ${formatDateIN(x.startDate)}` }))}
        />
      )}
      <Fields key={term?.id ?? 'new'} customerId={customerId} term={term} last={change ? undefined : terms[0]} plans={plans} online={online} onSaved={onSaved} />
    </>
  );
}

function Fields({ customerId, term, last, plans, online, onSaved }: { customerId: string; term?: Term; last?: Term; plans: Plan[]; online: boolean; onSaved: (t: Term) => void }) {
  const { t } = useApp();
  const today = businessDateOf(new Date());
  const afterLast = last && last.endDate >= today ? addDays(last.endDate, 1) : null;
  const lastPlan = last && plans.find((p) => p.id === last.planId);
  const [planId, setPlanId] = useState(term?.planId ?? lastPlan?.id ?? '');
  const [price, setPrice] = useState(term ? String(Number(term.price)) : lastPlan ? String(Number(last!.price)) : '');
  const [start, setStart] = useState(toTyped(term?.startDate ?? afterLast ?? today));
  const [autoNext, setAutoNext] = useState(term ? term.autoRenew : true);
  const [reason, setReason] = useState<Key | null>(null);
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [key] = useState(newId);

  const plan = plans.find((p) => p.id === planId);
  const samePlan = !!term && planId === term.planId;
  const startDate = fromTyped(start);
  const months = samePlan ? term.durationMonths : plan?.durationMonths;
  const sameTerm = samePlan && startDate === term.startDate;
  const end = sameTerm ? term.endDate : months && startDate ? internetEndDate(startDate, months) : null;
  const priceOk = MONEY.test(price.trim());
  const newBill = !!term && priceOk && (!sameTerm || toPaise(price.trim()) !== toPaise(term.price));
  const text = reason === 'reasonOther' ? other.trim() : reason ? (REASON_EN[reason] ?? '') : '';
  const canSave = online && !busy && (!!plan || samePlan) && priceOk && !!end && (!term || text.length >= 3);

  const starts = [
    ...(term ? [{ value: toTyped(term.startDate), label: `${t('asBefore')}: ${formatDateIN(term.startDate)}` }] : []),
    ...(afterLast ? [{ value: toTyped(afterLast), label: `${t('afterThisPlan')}: ${formatDateIN(afterLast)}` }] : []),
    { value: toTyped(today), label: t('today') },
    { value: toTyped(`${today.slice(0, 7)}-01`), label: formatDateIN(`${today.slice(0, 7)}-01`) },
  ].filter((o, i, all) => all.findIndex((x) => x.value === o.value) === i);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = { price: price.trim(), startDate, autoRenew: autoNext };
      const saved = term
        ? await api<Term>('POST', `/internet/subscriptions/${term.id}/edit`, { body: { ...body, ...(samePlan ? {} : { planId }), reason: text }, idempotencyKey: key })
        : await api<Term>('POST', `/customers/${customerId}/internet`, { body: { ...body, planId }, idempotencyKey: key });
      onSaved(saved);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };

  if (plans.length === 0 && !term) return <T muted>{t('noPlansYet')}</T>;
  return (
    <>
      <T weight="700">{t('choosePlan')}</T>
      <View style={{ gap: 8 }}>
        {term && !plans.some((p) => p.id === term.planId) && (
          <Option testID="plan-current" active={samePlan} title={`${term.planName} · ${planText(term)}`} right={formatInr(term.price)} onPress={() => { setPlanId(term.planId); setPrice(String(Number(term.price))); }} />
        )}
        {plans.map((p) => (
          <Option
            key={p.id}
            testID={`plan-${p.id}`}
            active={p.id === planId}
            title={`${p.name} · ${planText(p)}`}
            right={formatInr(p.price)}
            onPress={() => {
              setPlanId(p.id);
              setPrice(String(Number(term?.planId === p.id ? term.price : p.price)));
            }}
          />
        ))}
      </View>

      <Card style={{ backgroundColor: C.brandSoft, borderColor: C.brandLine }}>
        <Field
          testID="internet-price"
          label={`${t('priceForCustomer')} *`}
          value={price}
          onChangeText={(v) => {
            const clean = v.replace(/[^\d.]/g, '');
            if (/^\d{0,7}(\.\d{0,2})?$/.test(clean)) setPrice(clean);
          }}
          keyboardType="decimal-pad"
          placeholder="0"
          style={{ fontSize: 22, fontWeight: '700' }}
          hint={t('priceHint')}
        />
        <Field testID="internet-start" label={`${t('startDate')} *`} value={start} onChangeText={(v) => setStart(typedDate(v))} keyboardType="number-pad" placeholder="DD-MM-YYYY" error={start.length === 10 && !startDate ? '!' : null} />
        <Chips<string> testIDPrefix="start" value={start} onChange={setStart} options={starts} />
        <Row>
          <T size={14}>{t('planTill')}</T>
          <T size={15} weight="700" testID="internet-end">
            {end ? formatDateIN(end) : '—'}
          </T>
        </Row>
      </Card>

      {!term?.hasLater && (
        <Pressable
          testID="auto-next"
          accessibilityRole="checkbox"
          accessibilityState={{ checked: autoNext }}
          onPress={() => setAutoNext((v) => !v)}
          style={{ flexDirection: 'row', gap: 12, borderRadius: 12, borderWidth: 1, borderColor: C.line, backgroundColor: C.surface, padding: 14 }}
        >
          <Text style={{ fontSize: 22, color: autoNext ? C.brand : C.muted }}>{autoNext ? '☑' : '☐'}</Text>
          <View style={{ flex: 1, gap: 2 }}>
            <T weight="700">{t('autoNextBill')}</T>
            <T muted size={13}>
              {autoNext ? t('autoNextOn') : t('autoNextOff')}
            </T>
            {autoNext && end && (
              <T size={13} weight="600">
                {t('nextBill')}: {formatDateIN(addDays(end, 1))}
                {priceOk ? ` · ${formatInr(price)}` : ''}
              </T>
            )}
          </View>
        </Pressable>
      )}
      {autoNext && end && end < today && <T style={{ color: C.warning }}>{t('alreadyEndedHint')}</T>}

      {term && (
        <>
          <T weight="700">{t('rebillReason')}</T>
          <View style={{ gap: 8 }}>
            {REASONS.map((r) => (
              <Option key={r} testID={`internet-reason-${r}`} active={reason === r} title={t(r)} onPress={() => setReason(r)} />
            ))}
          </View>
          {reason === 'reasonOther' && <Field testID="internet-reason-text" label={t('writeReason')} value={other} onChangeText={setOther} autoFocus maxLength={250} />}
        </>
      )}
      {newBill && <T muted size={13}>{t('newBillHint')}</T>}
      <ErrorBox error={error} />
      <Button testID="save-internet" title={term ? t('saveChanges') : t('sellPlan')} busy={busy} disabled={!canSave} onPress={() => void save()} />
    </>
  );
}
