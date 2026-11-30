import { useState } from 'react';
import { View } from 'react-native';
import { useApp } from '../lib/app-state';
import { NewAreaForm, NewSocietyForm, useAreas, useSocieties } from '../components/Places';
import { Badge, Button, C, Card, ErrorBox, Field, Loading, Row, Screen, T, useOnline } from '../components/ui';

/** Societies by area, with "+ Society" and "+ Area". Changing or deleting them is for the office. */
export default function Places() {
  const { t, me } = useApp();
  const online = useOnline();
  const areas = useAreas();
  const societies = useSocieties();
  const [adding, setAdding] = useState<'society' | 'area' | null>(null);
  const [q, setQ] = useState('');
  const [added, setAdded] = useState<string | null>(null);

  const needle = q.trim().toLowerCase();
  const list = (societies.data ?? []).filter((s) => !needle || s.name.toLowerCase().includes(needle) || (s.areaName ?? '').toLowerCase().includes(needle));
  const groups = [...(areas.data ?? []).map((a) => ({ id: a.id as string | null, name: a.name, mine: a.ownerAgentId === me?.id, owner: a.ownerAgentName })), { id: null, name: t('noArea'), mine: false, owner: null }]
    .map((g) => ({ ...g, societies: list.filter((s) => s.areaId === g.id) }))
    .filter((g) => g.societies.length > 0 || (!needle && g.id !== null))
    .sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));

  return (
    <Screen>
      {!online && (
        <Card style={{ backgroundColor: C.warningSoft, borderColor: 'transparent' }}>
          <T style={{ color: C.warning, fontWeight: '600' }}>{t('addNeedsInternet')}</T>
        </Card>
      )}
      {added && (
        <Card testID="place-added" style={{ backgroundColor: C.successSoft, borderColor: 'transparent' }}>
          <T style={{ color: C.success, fontWeight: '700' }}>✓ {added}</T>
        </Card>
      )}
      {adding === null && (
        <Row style={{ gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Button testID="places-add-society" title={`+ ${t('newSociety')}`} disabled={!online} onPress={() => setAdding('society')} />
          </View>
          <View style={{ flex: 1 }}>
            <Button testID="places-add-area" title={`+ ${t('newArea')}`} variant="secondary" disabled={!online} onPress={() => setAdding('area')} />
          </View>
        </Row>
      )}
      {adding === 'society' && (
        <NewSocietyForm
          onCancel={() => setAdding(null)}
          onCreated={(s) => {
            setAdding(null);
            setAdded(`${t('newSociety')}: ${s.name}`);
          }}
        />
      )}
      {adding === 'area' && (
        <NewAreaForm
          onCancel={() => setAdding(null)}
          onCreated={(a) => {
            setAdding(null);
            setAdded(`${t('newArea')}: ${a.name}`);
          }}
        />
      )}

      <Field label={t('searchSociety')} placeholder={t('searchSociety')} value={q} onChangeText={setQ} autoCorrect={false} />
      {(areas.isLoading || societies.isLoading) && <Loading />}
      <ErrorBox error={areas.error ?? societies.error} onRetry={() => void Promise.all([areas.refetch(), societies.refetch()])} />
      {groups.map((g) => (
        <Card key={g.id ?? 'none'} testID="area-group">
          <Row>
            <T weight="800" size={16} style={{ flex: 1 }}>
              {g.name}
            </T>
            {g.mine ? <Badge tone="good" text={t('yourArea')} /> : g.owner ? <Badge text={g.owner} /> : null}
          </Row>
          {g.societies.length === 0 && <T muted size={13}>{t('nothingHere')}</T>}
          {g.societies.map((s) => (
            <Row key={s.id} style={{ paddingVertical: 4, borderTopWidth: 1, borderColor: C.line }}>
              <T size={15} style={{ flex: 1 }}>
                {s.name}
              </T>
              <T muted size={13}>
                {s.customerCount} {t('customersShort')}
              </T>
            </Row>
          ))}
        </Card>
      ))}
    </Screen>
  );
}
