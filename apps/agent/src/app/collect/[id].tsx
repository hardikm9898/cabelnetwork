import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { formatInr, fromPaise, toPaise, type ServiceType } from '@cablenet/domain';
import { useApp } from '../../lib/app-state';
import { useActions, useOffline } from '../../lib/offline';
import { isValidAmount } from '../../lib/share';
import { Button, C, Card, Chips, ErrorBox, Field, Money, Row, Screen, T, useOnline } from '../../components/ui';

type Mode = 'CASH' | 'UPI' | 'OTHER';

/**
 * Fast payment entry: amount (one tap for "full due" / "1 month"), mode, save. The entry is saved
 * on the phone first, with its own id, and sent to the office at once when there is internet —
 * so a weak signal never loses or doubles a payment.
 */
export default function Collect() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useApp();
  const online = useOnline();
  const { store } = useOffline();
  const act = useActions(online);
  const customer = store.getCustomer(id);
  const maxAmount = store.getHeader()?.maxAmount ?? '100000.00';
  const [service, setService] = useState<ServiceType | 'ANY'>('ANY');
  const [amount, setAmount] = useState('');
  const [mode, setMode] = useState<Mode>('CASH');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (!customer) {
    return (
      <Screen>
        <T>{t('notInList')}</T>
      </Screen>
    );
  }
  const due = customer.outstanding;
  // Missing in lists downloaded by an older app version.
  const internetDue = customer.internetOutstanding ?? '0.00';
  const cableDue = fromPaise(toPaise(due) - toPaise(internetDue));
  const fullDue = service === 'INTERNET' ? internetDue : service === 'CABLE' ? cableDue : due;
  const rate = customer.monthlyRate;
  const needsRef = mode !== 'CASH';
  const tooLarge = isValidAmount(amount) && toPaise(amount) > toPaise(maxAmount);
  const valid = isValidAmount(amount) && !tooLarge && (!needsRef || reference.trim().length >= 4);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const op = await act.recordPayment(customer, { amount, mode, reference: needsRef ? reference.trim() : null, notes: notes.trim() || null, service: service === 'ANY' ? null : service });
      router.replace({ pathname: '/receipt/[id]', params: { id: op.opId } });
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Card>
        <T size={18} weight="700">
          {customer.name}
        </T>
        <T muted>{customer.customerCode}</T>
        <Row>
          <T muted>{t('due')}</T>
          <Money value={due} size={22} color={due !== '0.00' ? C.danger : C.ink} weight="800" />
        </Row>
        {internetDue !== '0.00' && (
          <T muted size={14} testID="due-split">
            {t('cable')} {formatInr(cableDue)} · {t('internet')} {formatInr(internetDue)}
          </T>
        )}
        {customer.advance !== '0.00' && (
          <Row>
            <T muted>{t('advance')}</T>
            <Money value={customer.advance} color={C.success} />
          </Row>
        )}
      </Card>

      {internetDue !== '0.00' && (
        <>
          <T weight="600">{t('paymentFor')}</T>
          <Chips<ServiceType | 'ANY'>
            testIDPrefix="service"
            value={service}
            onChange={setService}
            options={[
              { value: 'ANY', label: t('oldestFirst') },
              { value: 'CABLE', label: t('cable') },
              { value: 'INTERNET', label: t('internet') },
            ]}
          />
        </>
      )}

      <Field
        testID="amount"
        label={t('amount')}
        value={amount}
        onChangeText={(v) => {
          const clean = v.replace(/[^\d.]/g, '');
          if (/^\d{0,10}(\.\d{0,2})?$/.test(clean)) setAmount(clean);
        }}
        keyboardType="decimal-pad"
        style={{ fontSize: 28, fontWeight: '700' }}
        placeholder="0"
        autoFocus
        error={tooLarge ? `≤ ${formatInr(maxAmount)}` : null}
      />
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        {fullDue !== '0.00' && <Button testID="amount-full" title={`${t('fullAmount')} ${formatInr(fullDue)}`} variant="secondary" onPress={() => setAmount(fullDue)} />}
        {rate && service !== 'INTERNET' && <Button title={`${t('oneMonth')} ${formatInr(rate)}`} variant="secondary" onPress={() => setAmount(rate)} />}
      </View>

      <T weight="600">{t('mode')}</T>
      <Chips<Mode>
        testIDPrefix="mode"
        value={mode}
        onChange={setMode}
        options={[
          { value: 'CASH', label: t('cash') },
          { value: 'UPI', label: t('upi') },
          { value: 'OTHER', label: t('other') },
        ]}
      />
      {needsRef && (
        <>
          <Field label={t('reference')} value={reference} onChangeText={setReference} autoCapitalize="characters" />
          <T size={13} style={{ color: C.warning }}>
            {t('upiPendingNote')}
          </T>
        </>
      )}
      <Field label={t('notes')} value={notes} onChangeText={setNotes} />
      <ErrorBox error={error} />
      <Button testID="save-payment" title={busy ? t('saving') : `${t('savePayment')}${isValidAmount(amount) ? ` ${formatInr(amount)}` : ''}`} busy={busy} disabled={!valid} onPress={save} />
    </Screen>
  );
}
