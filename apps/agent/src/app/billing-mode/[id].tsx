import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { api } from '../../lib/api';
import { useApp } from '../../lib/app-state';
import { useOffline } from '../../lib/offline';
import { Button, C, Card, Chips, ErrorBox, Screen, T, useOnline } from '../../components/ui';

type Mode = 'AUTO' | 'MANUAL';

/** Cable bill made by itself or by hand, for one of the agent's customers. Needs internet; the office is told. */
export default function BillingMode() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useApp();
  const online = useOnline();
  const { store, engine } = useOffline();
  const c = store.getCustomer(id);
  const [autoFrom, setAutoFrom] = useState<'NEXT' | 'CURRENT'>('NEXT');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<Mode | null>(null);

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
        <Card testID="mode-changed" style={{ backgroundColor: C.successSoft, borderColor: 'transparent', alignItems: 'center' }}>
          <T size={20} weight="800" style={{ color: C.success }}>
            ✓ {t('modeChanged')}
          </T>
          <T>
            {c.name} · {c.customerCode}
          </T>
          <T weight="700">
            {t('cableBill')}: {t(done === 'AUTO' ? 'automatic' : 'manual')}
          </T>
        </Card>
        <Button testID="action-back" title={t('done')} onPress={() => router.back()} />
      </Screen>
    );
  }

  const now = c.billing?.mode;
  const target: Mode = now === 'AUTO' ? 'MANUAL' : 'AUTO';
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/customers/${c.id}/billing-mode`, { body: { billingMode: target, ...(target === 'AUTO' ? { autoFrom } : {}) } });
      setDone(target);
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
        {now && (
          <T weight="700">
            {t('modeNow')}: {t(now === 'AUTO' ? 'automatic' : 'manual')}
          </T>
        )}
      </Card>
      <T muted size={14}>
        {t(target === 'AUTO' ? 'toAutomaticHint' : 'toManualHint')}
      </T>
      {target === 'AUTO' && (
        <>
          <T weight="700">{t('firstAutoBill')}</T>
          <Chips<'NEXT' | 'CURRENT'>
            testIDPrefix="auto-from"
            value={autoFrom}
            onChange={setAutoFrom}
            options={[
              { value: 'NEXT', label: t('fromNextMonth') },
              { value: 'CURRENT', label: t('fromThisMonth') },
            ]}
          />
        </>
      )}
      <ErrorBox error={error} />
      <Button testID="confirm-mode" title={t(target === 'AUTO' ? 'toAutomatic' : 'toManual')} busy={busy} disabled={!online || !now} onPress={() => void save()} />
      <Button title={t('back')} variant="secondary" onPress={() => router.back()} />
    </Screen>
  );
}
