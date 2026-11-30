import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { api } from '../lib/api';
import { useApp } from '../lib/app-state';
import { Button, C, Card, Chips, ErrorBox, Field, Loading, Row, T, useOnline } from './ui';

export interface Area {
  id: string;
  name: string;
  status: string;
  ownerAgentId: string | null;
  ownerAgentName: string | null;
  societyCount: number;
  customerCount: number;
}

export interface Society {
  id: string;
  name: string;
  areaId: string | null;
  areaName: string | null;
  status: string;
  customerCount: number;
}

/** Areas and societies come from the office (online); adding one refreshes both lists. */
export function useAreas() {
  const online = useOnline();
  return useQuery({ queryKey: ['areas'], queryFn: () => api<Area[]>('GET', '/areas'), enabled: online });
}

export function useSocieties() {
  const online = useOnline();
  return useQuery({ queryKey: ['societies'], queryFn: () => api<Society[]>('GET', '/societies'), enabled: online });
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9઀-૿]+/g, '');

/** Add an area. The agent who adds it becomes its default agent. */
export function NewAreaForm({ onCreated, onCancel, initialName = '' }: { onCreated: (a: Area) => void; onCancel: () => void; initialName?: string }) {
  const { t } = useApp();
  const qc = useQueryClient();
  const online = useOnline();
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const a = await api<Area>('POST', '/areas', { body: { name: name.trim() } });
      await qc.invalidateQueries({ queryKey: ['areas'] });
      onCreated(a);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card testID="new-area-form" style={{ backgroundColor: C.infoSoft, borderColor: '#b2ddff' }}>
      <T weight="700">{t('newArea')}</T>
      <Field testID="new-area-name" label={t('areaName')} value={name} onChangeText={setName} maxLength={100} autoFocus />
      <T muted size={13}>
        {t('areaOwnerNote')}
      </T>
      <ErrorBox error={error} />
      <Row style={{ gap: 10 }}>
        <View style={{ flex: 1 }}>
          <Button title={t('cancel')} variant="secondary" onPress={onCancel} />
        </View>
        <View style={{ flex: 1 }}>
          <Button testID="save-area" title={t('add')} busy={busy} disabled={!online || name.trim().length < 2} onPress={() => void save()} />
        </View>
      </Row>
    </Card>
  );
}

/** Add a society, in an existing area, a new one, or none. */
export function NewSocietyForm({ onCreated, onCancel, initialName = '' }: { onCreated: (s: Society) => void; onCancel: () => void; initialName?: string }) {
  const { t, me } = useApp();
  const qc = useQueryClient();
  const online = useOnline();
  const areas = useAreas();
  const [name, setName] = useState(initialName);
  // Default: the agent's own area when there is exactly one.
  const own = (areas.data ?? []).filter((a) => a.ownerAgentId === me?.id);
  const [areaId, setAreaId] = useState<string | null | undefined>(undefined);
  const chosenArea = areaId === undefined ? (own.length === 1 ? own[0]!.id : null) : areaId;
  const [addingArea, setAddingArea] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await api<Society>('POST', '/societies', { body: { name: name.trim(), areaId: chosenArea } });
      await Promise.all([qc.invalidateQueries({ queryKey: ['societies'] }), qc.invalidateQueries({ queryKey: ['areas'] })]);
      onCreated({ ...s, areaName: areas.data?.find((a) => a.id === s.areaId)?.name ?? null, customerCount: 0 });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const sorted = [...(areas.data ?? [])].sort((a, b) => Number(b.ownerAgentId === me?.id) - Number(a.ownerAgentId === me?.id) || a.name.localeCompare(b.name));
  return (
    <Card testID="new-society-form" style={{ backgroundColor: C.brandSoft, borderColor: C.brandLine }}>
      <T weight="700">{t('newSociety')}</T>
      <Field testID="new-society-name" label={t('societyName')} value={name} onChangeText={setName} maxLength={120} autoFocus />
      <T size={14} weight="600">
        {t('area')}
      </T>
      {areas.isLoading ? (
        <Loading />
      ) : (
        <Chips<string>
          testIDPrefix="area"
          value={chosenArea ?? 'none'}
          onChange={(v) => (v === 'new' ? setAddingArea(true) : setAreaId(v === 'none' ? null : v))}
          options={[
            ...sorted.map((a) => ({ value: a.id, label: a.ownerAgentId === me?.id ? `★ ${a.name}` : a.name })),
            { value: 'none', label: t('noArea') },
            { value: 'new', label: `+ ${t('newArea')}` },
          ]}
        />
      )}
      {addingArea && (
        <NewAreaForm
          onCancel={() => setAddingArea(false)}
          onCreated={(a) => {
            setAddingArea(false);
            setAreaId(a.id);
          }}
        />
      )}
      <ErrorBox error={error ?? areas.error} />
      <Row style={{ gap: 10 }}>
        <View style={{ flex: 1 }}>
          <Button title={t('cancel')} variant="secondary" onPress={onCancel} />
        </View>
        <View style={{ flex: 1 }}>
          <Button testID="save-society" title={t('add')} busy={busy} disabled={!online || name.trim().length < 2 || addingArea} onPress={() => void save()} />
        </View>
      </Row>
    </Card>
  );
}

/** Search-and-pick a society; "+ New society" adds one in place and picks it. */
export function SocietyPicker({ value, onChange }: { value: Society | null; onChange: (s: Society | null) => void }) {
  const { t } = useApp();
  const societies = useSocieties();
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);

  if (value && !adding) {
    return (
      <View style={{ gap: 6 }}>
        <T size={14} weight="600">
          {t('society')}
        </T>
        <Card testID="picked-society" style={{ borderColor: C.brand, borderWidth: 2 }}>
          <Row>
            <View style={{ flex: 1 }}>
              <T weight="700">{value.name}</T>
              {value.areaName && (
                <T muted size={13}>
                  {value.areaName}
                </T>
              )}
            </View>
            <Pressable testID="change-society" onPress={() => onChange(null)} hitSlop={8} accessibilityRole="button">
              <Text style={{ color: C.brand, fontWeight: '700' }}>{t('change')}</Text>
            </Pressable>
          </Row>
        </Card>
      </View>
    );
  }

  const n = norm(q);
  const list = (societies.data ?? []).filter((s) => s.status === 'ACTIVE' && (!n || norm(s.name).includes(n) || norm(s.areaName ?? '').includes(n)));
  return (
    <View style={{ gap: 8 }}>
      <Field testID="society-search" label={`${t('chooseSociety')} *`} placeholder={t('searchSociety')} value={q} onChangeText={setQ} autoCorrect={false} />
      {societies.isLoading && <Loading />}
      <ErrorBox error={societies.error} onRetry={() => void societies.refetch()} />
      {!adding && (
        <View style={{ gap: 6 }}>
          {list.slice(0, 8).map((s) => (
            <Pressable
              key={s.id}
              testID="society-option"
              accessibilityRole="button"
              onPress={() => onChange(s)}
              style={({ pressed }) => ({ minHeight: 48, borderRadius: 12, borderWidth: 1, borderColor: C.line, backgroundColor: C.surface, paddingHorizontal: 14, paddingVertical: 8, justifyContent: 'center', opacity: pressed ? 0.7 : 1 })}
            >
              <Text style={{ fontSize: 16, fontWeight: '600', color: C.ink }}>{s.name}</Text>
              <Text style={{ fontSize: 12, color: C.muted }}>
                {[s.areaName, `${s.customerCount} ${t('customersShort')}`].filter(Boolean).join(' · ')}
              </Text>
            </Pressable>
          ))}
          {list.length > 8 && (
            <T muted size={13}>
              +{list.length - 8} …
            </T>
          )}
          {societies.data && list.length === 0 && n !== '' && (
            <T muted size={13}>
              {t('noSocietyFound')}
            </T>
          )}
          <Button testID="add-society" title={`+ ${t('newSociety')}`} variant="secondary" onPress={() => setAdding(true)} />
        </View>
      )}
      {adding && (
        <NewSocietyForm
          initialName={q.trim()}
          onCancel={() => setAdding(false)}
          onCreated={(s) => {
            setAdding(false);
            setQ('');
            onChange(s);
          }}
        />
      )}
    </View>
  );
}
