import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2, Wifi, X } from 'lucide-react';
import { durationLabel } from '@cablenet/domain';
import { api, apiPage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { date, inr } from '../lib/format';
import { ActionDialog } from '../components/ActionDialog';
import { InternetPlan, InternetPlanDialog, InternetTerm, planTitle, usePlans } from '../components/internet';
import { AgentSelect, CustomerPicker, MoneyInput, ReasonDialog } from '../components/shared';
import { Badge, Button, Card, DataTable, ErrorNote, Field, FilterBar, Input, Modal, PageHeader, Pagination, Select, StatusBadge, Tabs, useDebounced, useToast } from '../components/ui';

interface Row extends InternetTerm {
  customerCode: string;
  customerName: string;
  customerStatus: string;
  mobile: string | null;
  societyName: string;
  agentName: string | null;
}

export default function InternetPage() {
  const [params, setParams] = useSearchParams();
  const { can } = useAuth();
  const tab = params.get('tab') === 'plans' ? 'plans' : 'customers';
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null);
  const qc = useQueryClient();
  const toast = useToast();
  return (
    <div className="space-y-4">
      <PageHeader
        title="Internet"
        subtitle="Your internet plans and prices, and the customers who took them."
        actions={
          can('billing:manage') &&
          (tab === 'plans' ? (
            <Button onClick={() => setAdding(true)}>
              <Plus className="size-4" aria-hidden /> Add plan
            </Button>
          ) : (
            <Button onClick={() => setPicking(true)}>
              <Wifi className="size-4" aria-hidden /> Sell internet plan
            </Button>
          ))
        }
      />
      <Tabs
        value={tab}
        onChange={(t) => setParams(t === 'plans' ? { tab: 'plans' } : {})}
        tabs={[
          { id: 'customers', label: 'Internet customers' },
          { id: 'plans', label: 'Plans & prices' },
        ]}
      />
      {tab === 'plans' ? <Plans /> : <Customers />}

      {adding && <AddPlanDialog onClose={() => setAdding(false)} />}
      <Modal open={picking} onClose={() => setPicking(false)} title="Which customer?">
        <div className="min-h-80">
          <CustomerPicker
            autoFocus
            onPick={(c) => {
              setPicking(false);
              setCustomer({ id: c.id, name: `${c.name} (${c.customerCode})` });
            }}
          />
          <p className="mt-3 text-xs text-muted">New customer, internet only? Add them on the Customers page first and untick “Start cable billing now”.</p>
        </div>
      </Modal>
      {customer && (
        <InternetPlanDialog
          customer={customer}
          onClose={() => setCustomer(null)}
          onSaved={(m) => {
            toast(m);
            return qc.invalidateQueries();
          }}
        />
      )}
    </div>
  );
}

function Customers() {
  const [params, setParams] = useSearchParams();
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const { data: plans } = usePlans();
  const status = params.get('status') ?? '';
  const [f, setF] = useState({ planId: '', agentId: '' });
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const [page, setPage] = useState(1);
  const [renew, setRenew] = useState<Row | null>(null);
  const query = { ...f, status, q: dq, page, pageSize: 25 };
  const { data, isLoading, error } = useQuery({ queryKey: ['internet', query], queryFn: () => apiPage<Row>('/internet/subscriptions', query), placeholderData: (p) => p });
  return (
    <Card padded={false}>
      <FilterBar>
        <Field label="Show">
          {(id) => (
            <Select
              id={id}
              value={status}
              onChange={(e) => {
                setParams(e.target.value ? { status: e.target.value } : {});
                setPage(1);
              }}
            >
              <option value="">Everyone</option>
              <option value="ACTIVE">Running now</option>
              <option value="EXPIRING">Ending in 7 days</option>
              <option value="EXPIRED">Ended, not renewed</option>
              <option value="UPCOMING">Starts later</option>
            </Select>
          )}
        </Field>
        <Field label="Plan">
          {(id) => (
            <Select id={id} value={f.planId} onChange={(e) => { setF({ ...f, planId: e.target.value }); setPage(1); }}>
              <option value="">All plans</option>
              {plans?.map((p) => (
                <option key={p.id} value={p.id}>
                  {planTitle({ ...p, planName: p.name })}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Agent">{(id) => <AgentSelect id={id} value={f.agentId} onChange={(v) => { setF({ ...f, agentId: v }); setPage(1); }} />}</Field>
        <Field label="Search">{(id) => <Input id={id} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Name, ID, mobile, society" />}</Field>
      </FilterBar>
      <ErrorNote error={error} />
      <DataTable
        rows={data?.items}
        loading={isLoading}
        rowKey={(r) => r.id}
        empty="No internet customers here"
        columns={[
          {
            key: 'c',
            header: 'Customer',
            cell: (r) => (
              <Link className="font-medium text-brand-800 hover:underline" to={`/customers/${r.customerId}?tab=internet`}>
                {r.customerName} <span className="text-xs text-muted">{r.customerCode} · {r.societyName}</span>
              </Link>
            ),
          },
          { key: 'p', header: 'Plan', cell: (r) => planTitle(r) },
          {
            key: 'e',
            header: 'Ends',
            cell: (r) => (
              <span>
                {date(r.endDate)}
                {r.daysLeft !== null && <span className="block text-xs text-muted">{r.daysLeft === 0 ? 'last day today' : `${r.daysLeft} days left`}</span>}
              </span>
            ),
          },
          {
            key: 's',
            header: 'Status',
            cell: (r) => (
              <span className="flex flex-wrap gap-1">
                <StatusBadge status={r.status} />
                {r.hasLater ? <Badge tone="info">renewed</Badge> : r.autoRenew && <Badge tone="info">next bill automatic</Badge>}
              </span>
            ),
          },
          { key: 'pr', header: 'Price', align: 'right', cell: (r) => inr(r.price) },
          { key: 'pd', header: 'Paid', align: 'right', cell: (r) => inr(r.amountPaid) },
          { key: 'd', header: 'Due', align: 'right', cell: (r) => <span className={r.balance !== '0.00' ? 'text-danger' : ''}>{inr(r.balance)}</span> },
          {
            key: 'x',
            header: '',
            cell: (r) =>
              can('billing:manage') &&
              !r.hasLater &&
              (r.customerStatus === 'ACTIVE' || r.customerStatus === 'SUSPENDED') && (
                <Button size="sm" variant="secondary" onClick={() => setRenew(r)}>
                  Renew
                </Button>
              ),
          },
        ]}
      />
      {data && <Pagination page={page} pageSize={25} total={data.meta.total} onPage={setPage} />}
      {renew && (
        <InternetPlanDialog
          customer={{ id: renew.customerId, name: `${renew.customerName} (${renew.customerCode})` }}
          renew={renew}
          onClose={() => setRenew(null)}
          onSaved={(m) => {
            toast(m);
            return qc.invalidateQueries();
          }}
        />
      )}
    </Card>
  );
}

function Plans() {
  const { data, isLoading, error } = usePlans();
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [edit, setEdit] = useState<InternetPlan | null>(null);
  const [del, setDel] = useState<InternetPlan | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['internet-plans'] });
  const manage = can('billing:manage');
  return (
    <Card padded={false}>
      <ErrorNote error={error} />
      <DataTable
        rows={data}
        loading={isLoading}
        rowKey={(r) => r.id}
        empty="No plans yet. Press “Add plan” to enter your speeds and prices."
        columns={[
          {
            key: 'n',
            header: 'Plan',
            cell: (r) => (
              <span>
                <span className="font-medium">{r.name}</span>
                {r.description && <span className="block text-xs text-muted">{r.description}</span>}
              </span>
            ),
          },
          { key: 's', header: 'Speed', align: 'right', cell: (r) => `${r.speedMbps} Mbps` },
          { key: 'd', header: 'Length', cell: (r) => durationLabel(r.durationMonths) },
          { key: 'p', header: 'Price', align: 'right', cell: (r) => inr(r.price) },
          { key: 'c', header: 'Customers now', align: 'right', cell: (r) => r.customers },
          { key: 'a', header: 'Status', cell: (r) => (r.active ? <Badge tone="good">on sale</Badge> : <Badge>off</Badge>) },
          {
            key: 'x',
            header: '',
            cell: (r) =>
              manage && (
                <div className="flex justify-end gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEdit(r)}>
                    <Pencil className="size-4" aria-hidden /> Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      api('PATCH', `/internet/plans/${r.id}`, { body: { active: !r.active } })
                        .then(() => {
                          toast(r.active ? 'Plan switched off' : 'Plan is on sale again');
                          return refresh();
                        })
                        .catch((e: Error) => toast(e.message, 'bad'))
                    }
                  >
                    {r.active ? 'Switch off' : 'Switch on'}
                  </Button>
                  <Button size="sm" variant="ghost" className="text-red-700" onClick={() => setDel(r)}>
                    <Trash2 className="size-4" aria-hidden /> Delete
                  </Button>
                </div>
              ),
          },
        ]}
      />
      <p className="border-t border-line px-3 py-2 text-xs text-muted">Price is for the whole length. Changing or deleting a plan here never changes plans already sold.</p>
      {edit && <EditPlanDialog plan={edit} onClose={() => setEdit(null)} />}
      <ReasonDialog
        open={!!del}
        onClose={() => setDel(null)}
        title={`Delete plan ${del ? planTitle({ ...del, planName: del.name }) : ''}`}
        description={del?.customers ? `${del.customers} customer(s) are on this plan. They keep it until it ends; you only cannot sell it any more.` : 'It disappears from the price list.'}
        confirmLabel="Delete plan"
        danger
        presets={['Not sold any more', 'Entered by mistake']}
        onConfirm={async (reason) => {
          await api('POST', `/internet/plans/${del!.id}/delete`, { body: { reason } });
          toast('Plan deleted');
          await refresh();
        }}
      />
    </Card>
  );
}

const COMMON_LENGTHS = [1, 3, 6, 12];

/** One speed with a price for each length on offer: leave a length empty if it is not sold. */
function AddPlanDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [f, setF] = useState({ name: '', speedMbps: '', description: '' });
  const [rows, setRows] = useState<{ months: string; price: string; fixed: boolean }[]>(COMMON_LENGTHS.map((n) => ({ months: String(n), price: '', fixed: true })));
  const filled = rows.filter((r) => r.price !== '' && r.months !== '');
  const set = (i: number, patch: Partial<(typeof rows)[number]>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Add internet plan"
      submitLabel="Save plan"
      disabled={!f.name.trim() || !f.speedMbps || filled.length === 0}
      onSubmit={async () => {
        await api('POST', '/internet/plans', {
          body: {
            name: f.name,
            speedMbps: Number(f.speedMbps),
            description: f.description.trim() || null,
            prices: filled.map((r) => ({ durationMonths: Number(r.months), price: r.price })),
          },
        });
        toast('Plan saved');
        await qc.invalidateQueries({ queryKey: ['internet-plans'] });
      }}
    >
      {(err) => (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Plan name" required error={err.name}>
              {(id) => <Input id={id} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Fiber" autoFocus />}
            </Field>
            <Field label="Speed (Mbps)" required error={err.speedMbps}>
              {(id) => <Input id={id} inputMode="numeric" value={f.speedMbps} onChange={(e) => setF({ ...f, speedMbps: e.target.value.replace(/\D/g, '').slice(0, 6) })} placeholder="e.g. 100" />}
            </Field>
          </div>
          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-medium">Price for the whole length</legend>
            <p className="text-xs text-muted">Fill only the lengths you sell.</p>
            {rows.map((r, i) => (
              <div key={i} className="flex items-center gap-2">
                <div className="w-32 shrink-0 text-sm">
                  {r.fixed ? (
                    durationLabel(Number(r.months))
                  ) : (
                    <Select value={r.months} onChange={(e) => set(i, { months: e.target.value })} aria-label="Length">
                      <option value="">Months…</option>
                      {Array.from({ length: 24 }, (_, n) => n + 1)
                        .filter((n) => !rows.some((x, j) => j !== i && x.months === String(n)))
                        .map((n) => (
                          <option key={n} value={n}>
                            {durationLabel(n)}
                          </option>
                        ))}
                    </Select>
                  )}
                </div>
                <div className="flex-1">
                  <PriceInput label={r.months ? `Price for ${durationLabel(Number(r.months))}` : 'Price'} value={r.price} onChange={(v) => set(i, { price: v })} />
                </div>
                {!r.fixed && (
                  <button type="button" className="rounded p-1 text-muted hover:bg-slate-100" aria-label="Remove length" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                    <X className="size-4" />
                  </button>
                )}
              </div>
            ))}
            <Button type="button" size="sm" variant="ghost" onClick={() => setRows([...rows, { months: '', price: '', fixed: false }])}>
              <Plus className="size-4" aria-hidden /> Another length
            </Button>
          </fieldset>
          <Field label="Description" error={err.description}>
            {(id) => <Input id={id} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="e.g. unlimited data, router included" />}
          </Field>
        </>
      )}
    </ActionDialog>
  );
}

function PriceInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label>
      <span className="sr-only">{label}</span>
      <MoneyInput value={value} onChange={onChange} />
    </label>
  );
}

function EditPlanDialog({ plan, onClose }: { plan: InternetPlan; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [f, setF] = useState({ name: plan.name, speedMbps: String(plan.speedMbps), durationMonths: String(plan.durationMonths), price: plan.price, description: plan.description ?? '' });
  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Edit internet plan"
      disabled={!f.name.trim() || !f.speedMbps || f.price === ''}
      onSubmit={async () => {
        await api('PATCH', `/internet/plans/${plan.id}`, {
          body: { name: f.name, speedMbps: Number(f.speedMbps), durationMonths: Number(f.durationMonths), price: f.price, description: f.description.trim() || null },
        });
        toast('Plan saved');
        await qc.invalidateQueries({ queryKey: ['internet-plans'] });
      }}
    >
      {(err) => (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Plan name" required error={err.name}>{(id) => <Input id={id} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />}</Field>
            <Field label="Speed (Mbps)" required error={err.speedMbps}>
              {(id) => <Input id={id} inputMode="numeric" value={f.speedMbps} onChange={(e) => setF({ ...f, speedMbps: e.target.value.replace(/\D/g, '').slice(0, 6) })} />}
            </Field>
            <Field label="Length" error={err.durationMonths}>
              {(id) => (
                <Select id={id} value={f.durationMonths} onChange={(e) => setF({ ...f, durationMonths: e.target.value })}>
                  {Array.from({ length: 24 }, (_, n) => n + 1).map((n) => (
                    <option key={n} value={n}>
                      {durationLabel(n)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Price for the whole length" required error={err.price}>{(id) => <MoneyInput id={id} value={f.price} onChange={(v) => setF({ ...f, price: v })} />}</Field>
          </div>
          <Field label="Description" error={err.description}>{(id) => <Input id={id} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />}</Field>
          <p className="text-xs text-muted">Used for new sales only. Customers who already bought this plan keep their price.</p>
        </>
      )}
    </ActionDialog>
  );
}
