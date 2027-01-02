import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { api } from '../../lib/api';
import { useApp } from '../../lib/app-state';
import type { Key } from '../../lib/i18n';
import { useOffline } from '../../lib/offline';
import { Button, C, Card, ErrorBox, Field, Money, Row, Screen, T, useOnline } from '../../components/ui';

/** Sent to the office in English (the office site is in English). */
const REASONS: [Key, string][] = [
  ['reasonLeftArea', 'Moved away'],
  ['reasonStoppedService', 'Does not want the service any more'],
  ['reasonOtherOperator', 'Took another connection'],
  ['reasonNotPaying', 'Does not pay'],
  ['reasonOther', ''],
];

/** Deactivates one of the agent's customers: billing stops, dues stay collectable. Needs internet; the office is told. */
export default function Deactivate() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useApp();
  const online = useOnline();
  const { store, engine } = useOffline();
  const c = store.getCustomer(id);
  const [picked, setPicked] = useState<Key | null>(null);
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);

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
        <Card testID="deactivated" style={{ backgroundColor: C.successSoft, borderColor: 'transparent', alignItems: 'center' }}>
          <T size={20} weight="800" style={{ color: C.success }}>
            ✓ {t('deactivated')}
          </T>
          <T>
            {c.name} · {c.customerCode}
          </T>
        </Card>
        <Button testID="action-back" title={t('done')} onPress={() => router.back()} />
      </Screen>
    );
  }

  const reason = picked === 'reasonOther' ? other.trim() : (REASONS.find(([k]) => k === picked)?.[1] ?? '');
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/customers/${c.id}/deactivate`, { body: { reason } });
      setDone(true);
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
        {c.outstanding !== '0.00' && (
          <Row>
            <T>{t('due')}</T>
            <Money value={c.outstanding} color={C.danger} weight="800" />
          </Row>
        )}
      </Card>
      <Card style={{ backgroundColor: C.dangerSoft, borderColor: 'transparent' }}>
        <T size={14}>{t('deactivateHint')}</T>
      </Card>
      <T weight="700">{t('rebillReason')}</T>
      <View style={{ gap: 8 }}>
        {REASONS.map(([k]) => {
          const active = picked === k;
          return (
            <Pressable
              key={k}
              testID={`deactivate-${k}`}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              onPress={() => setPicked(k)}
              style={{ minHeight: 50, borderRadius: 12, borderWidth: active ? 2 : 1, borderColor: active ? C.brand : C.line, backgroundColor: active ? C.brandSoft : C.surface, paddingHorizontal: 14, justifyContent: 'center' }}
            >
              <Row>
                <Text style={{ fontSize: 16, fontWeight: '600', color: C.ink }}>{t(k)}</Text>
                <Text style={{ fontSize: 18, color: active ? C.brand : C.line }}>{active ? '●' : '○'}</Text>
              </Row>
            </Pressable>
          );
        })}
      </View>
      {picked === 'reasonOther' && <Field testID="deactivate-text" label={t('writeReason')} value={other} onChangeText={setOther} autoFocus maxLength={250} />}
      <ErrorBox error={error} />
      <Button testID="confirm-deactivate" variant="danger" title={t('deactivate')} busy={busy} disabled={!online || reason.length < 3} onPress={() => void save()} />
      <Button title={t('back')} variant="secondary" onPress={() => router.back()} />
    </Screen>
  );
}
