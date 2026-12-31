import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Pencil, ReceiptIndianRupee, RefreshCw, Square, Trash2, Wifi } from 'lucide-react';
import { addDays, billLabel, durationLabel, internetEndDate, isBusinessDate } from '@cablenet/domain';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { date, inr, label, today } from '../lib/format';
import { ActionDialog } from './ActionDialog';
import { MoneyInput, ReasonDialog } from './shared';
import { Badge, Button, Card, cx, DataTable, DescriptionList, ErrorNote, Field, Input, Select, Spinner, StatusBadge, Textarea } from './ui';

export interface InternetPlan {
  id: string;
  name: string;
  speedMbps: number;
  durationMonths: number;
  price: string;
  description: string | null;
  active: boolean;
  /** Customers on this plan now. */
  customers: number;
}

/** A plan sold to a customer. */
export interface InternetTerm {
  id: string;
  customerId: string;
  planId: string;
  planName: string;
  speedMbps: number;
  durationMonths: number;
  listPrice: string;
  price: string;
  startDate: string;
  endDate: string;
  autoRenew: boolean;
  notes: string | null;
  status: string;
  daysLeft: number | null;
  amountPaid: string;
  balance: string;
  invoiceNumber: string;
  cancelReason: string | null;
  hasLater: boolean;
}

export const usePlans = () => useQuery({ queryKey: ['internet-plans'], queryFn: () => api<InternetPlan[]>('GET', '/internet/plans') });

export const planTitle = (p: { planName: string; speedMbps: number; durationMonths: number }) => `${p.planName} · ${p.speedMbps} Mbps · ${durationLabel(p.durationMonths)}`;

/** "What is this bill for" with the service it belongs to. */
export function BillFor({ r }: { r: { kind: string; service: string; periodStart: string | null; periodEnd: string | null; description?: string | null } }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {r.service === 'INTERNET' ? <Badge tone="info">Internet</Badge> : <Badge>Cable</Badge>}
      {r.periodStart ? `${date(r.periodStart)} – ${date(r.periodEnd)}` : (r.description ?? (r.kind === 'OPENING_BALANCE' ? billLabel(r) : label(r.kind)))}
    </span>
  );
}

/** Where the money of a payment went: "Cable ₹300 · Internet ₹700". */
export function PaymentSplit({ r }: { r: { amount: string; cableAmount: string | null; internetAmount: string | null } }) {
  if (r.cableAmount === null || r.internetAmount === null) return <span className="text-muted">—</span>;
  const cable = Number(r.cableAmount);
  const internet = Number(r.internetAmount);
  const rest = Number(r.amount) - cable - internet;
  const parts = [cable > 0 && `Cable ${inr(r.cableAmount)}`, internet > 0 && `Internet ${inr(r.internetAmount)}`, rest > 0.004 && `Advance ${inr(rest.toFixed(2))}`].filter(Boolean);
  return <span className="num text-xs">{parts.join(' · ')}</span>;
}

/** Outstanding split by service; shown only when internet is part of it. */
export function DueSplit({ dues, className }: { dues: { cable: string; internet: string } | undefined; className?: string }) {
  if (!dues || dues.internet === '0.00') return null;
  return (
    <div className={cx('num text-xs text-muted', className)} data-testid="due-split">
      Cable {inr(dues.cable)} · Internet {inr(dues.internet)}
    </div>
  );
}

interface FormState {
  planId: string;
  price: string;
  startDate: string;
  autoRenew: boolean;
  notes: string;
  reason: string;
}

/**
 * Sells a plan to a customer, renews the last one, or corrects a sale (`edit`). Mount it only
 * while it is open, so every opening starts with fresh values.
 */
export function InternetPlanDialog({
  customer,
  renew,
  edit,
  onClose,
  onSaved,
}: {
  customer: { id: string; name: string };
  renew?: InternetTerm;
  edit?: InternetTerm;
  onClose: () => void;
  onSaved: (message: string) => unknown;
}) {
  const { data: plans, isLoading, error } = usePlans();
  const { can } = useAuth();
  const from = edit ?? renew;
  const nextDay = renew ? addDays(renew.endDate, 1) : today();
  const [f, setF] = useState<FormState>({
    planId: from?.planId ?? '',
    price: from?.price ?? '',
    startDate: edit ? edit.startDate : nextDay > today() ? nextDay : today(),
    autoRenew: edit ? edit.autoRenew : true,
    notes: edit?.notes ?? '',
    reason: '',
  });
  const choices = (plans ?? []).filter((p) => p.active || p.id === edit?.planId);
  const plan = choices.find((p) => p.id === f.planId);
  // A plan taken off the price list can stay on an existing sale, but cannot be sold again.
  const keepsOld = !!edit && !plan && f.planId === edit.planId;
  const months = plan && !(edit && f.planId === edit.planId) ? plan.durationMonths : edit?.durationMonths;
  const unchangedTerm = !!edit && f.planId === edit.planId && f.startDate === edit.startDate;
  const end = unchangedTerm ? edit.endDate : months && isBusinessDate(f.startDate) ? internetEndDate(f.startDate, months) : null;
  const rebill = !!edit && (!unchangedTerm || Number(f.price) !== Number(edit.price));

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={edit ? 'Change internet plan' : renew ? 'Renew internet plan' : 'Sell internet plan'}
      submitLabel={edit ? 'Save changes' : renew ? 'Renew plan' : 'Sell plan'}
      disabled={(!plan && !keepsOld) || f.price === '' || !end || (!!edit && f.reason.trim().length < 3)}
      onSubmit={async (key) => {
        const body = { price: f.price, startDate: f.startDate, autoRenew: f.autoRenew, notes: f.notes.trim() || null };
        if (edit) {
          await api('POST', `/internet/subscriptions/${edit.id}/edit`, { body: { ...body, ...(f.planId !== edit.planId && { planId: f.planId }), reason: f.reason.trim() }, idempotencyKey: key });
          await onSaved('Internet plan changed');
        } else {
          await api('POST', `/customers/${customer.id}/internet`, { body: { ...body, planId: f.planId }, idempotencyKey: key });
          await onSaved(renew ? 'Internet plan renewed' : 'Internet plan sold');
        }
      }}
    >
      {(err) => (
        <>
          <p className="text-sm">
            Customer: <strong>{customer.name}</strong>
          </p>
          <ErrorNote error={error} />
          {isLoading ? (
            <Spinner />
          ) : choices.length === 0 && !keepsOld ? (
            <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
              No plans yet.{' '}
              {can('billing:manage') && (
                <Link to="/internet?tab=plans" className="font-medium underline">
                  Add your plans and prices first
                </Link>
              )}
            </p>
          ) : (
            <Field label="Plan" required error={err.planId}>
              {(id) => (
                <Select
                  id={id}
                  value={f.planId}
                  onChange={(e) => {
                    const p = choices.find((x) => x.id === e.target.value);
                    setF({ ...f, planId: e.target.value, price: from && e.target.value === from.planId ? from.price : (p?.price ?? '') });
                  }}
                >
                  <option value="">Choose plan…</option>
                  {keepsOld && <option value={edit.planId}>{planTitle(edit)} (not sold any more)</option>}
                  {choices.map((p) => (
                    <option key={p.id} value={p.id}>
                      {planTitle({ ...p, planName: p.name })} · {inr(p.price)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          <Field
            label="Price for this customer"
            required
            error={err.price}
            hint={plan ? `${inr(plan.price)} in the price list, for the whole ${durationLabel(plan.durationMonths)}. Change it to give this customer another price.` : 'For the whole length of the plan'}
          >
            {(id) => <MoneyInput id={id} value={f.price} onChange={(v) => setF({ ...f, price: v })} />}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Start date" required error={err.startDate}>
              {(id) => <Input id={id} type="date" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} />}
            </Field>
            <div>
              <div className="mb-1 text-sm font-medium">Last day</div>
              <div className="num flex h-10 items-center text-sm" data-testid="internet-end">
                {end ? date(end) : '—'}
              </div>
            </div>
          </div>
          {!edit?.hasLater && (
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4" checked={f.autoRenew} onChange={(e) => setF({ ...f, autoRenew: e.target.checked })} />
              <span>
                Make the next bill automatically when this plan ends
                <span className="block text-xs text-muted" data-testid="next-bill-hint">
                  {f.autoRenew
                    ? `${end ? `On ${date(addDays(end, 1))}` : 'The day after the last day'} the same plan starts again and a new bill${f.price !== '' ? ` of ${inr(f.price)}` : ''} is made by itself. Untick if the customer does not want to continue.`
                    : 'Internet stops on the last day and no new bill is made. You can renew it by hand.'}
                </span>
              </span>
            </label>
          )}
          {f.autoRenew && end && end < today() && <p className="text-xs text-warning">This plan has already ended, so the bills after it, up to today, are also made by themselves.</p>}
          <Field label="Notes">{(id) => <Input id={id} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="e.g. router given" />}</Field>
          {edit && (
            <Field label="Reason for the change" required error={err.reason}>
              {(id) => <Textarea id={id} rows={2} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />}
            </Field>
          )}
          {rebill && <p className="text-xs text-warning">The old bill is cancelled and a new one is made. Money already paid moves to the new bill.</p>}
          {!edit && f.price !== '' && end && (
            <p className="rounded-lg bg-slate-50 p-3 text-sm">
              One internet bill of <strong className="num">{inr(f.price)}</strong> is added to this customer now.
            </p>
          )}
        </>
      )}
    </ActionDialog>
  );
}

function StopDialog({ t, onClose, onSaved }: { t: InternetTerm; onClose: () => void; onSaved: (m: string) => unknown }) {
  const last = addDays(t.endDate, -1);
  const [endDate, setEndDate] = useState(today() < t.startDate ? t.startDate : today() > last ? last : today());
  return (
    <ReasonDialog
      open
      onClose={onClose}
      title="Stop internet early"
      description="Internet ends on the day you choose and no new bill is made after it. The bill stays as it is; to give money back, add a discount or change the price."
      confirmLabel="Stop internet"
      danger
      presets={['Customer closed the connection', 'Shifted house', 'Not paying']}
      onConfirm={async (reason) => {
        await api('POST', `/internet/subscriptions/${t.id}/stop`, { body: { endDate, reason } });
        await onSaved('Internet stopped');
      }}
    >
      <Field label="Last day of internet">{(id) => <Input id={id} type="date" min={t.startDate} max={last} value={endDate} onChange={(e) => setEndDate(e.target.value)} />}</Field>
    </ReasonDialog>
  );
}

type Dialog = { kind: 'sell' } | { kind: 'renew' | 'edit' | 'stop' | 'delete'; term: InternetTerm };

/** Everything about one customer's internet: the plan now, actions, and all plans bought. */
export function CustomerInternet({ customer, onChanged }: { customer: { id: string; name: string; status: string; deletedAt: string | null }; onChanged: (message: string) => unknown }) {
  const { can } = useAuth();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const { data, isLoading, error } = useQuery({ queryKey: ['customer', customer.id, 'internet'], queryFn: () => api<InternetTerm[]>('GET', `/customers/${customer.id}/internet`) });
  if (isLoading) return <Spinner />;
  if (error || !data) return <ErrorNote error={error} />;
  const live = data.filter((t) => t.status !== 'CANCELLED');
  const now = live.find((t) => t.status === 'ACTIVE') ?? live.findLast((t) => t.status === 'UPCOMING') ?? live[0];
  const manage = can('billing:manage') && !customer.deletedAt;
  const sellable = manage && (customer.status === 'ACTIVE' || customer.status === 'SUSPENDED');
  const latest = live[0];
  const close = () => setDialog(null);

  return (
    <div className="space-y-4">
      <Card
        title="Internet plan"
        actions={
          sellable && (
            <>
              {latest && (
                <Button size="sm" onClick={() => setDialog({ kind: 'renew', term: latest })}>
                  <RefreshCw className="size-4" aria-hidden /> Renew
                </Button>
              )}
              <Button size="sm" variant={latest ? 'secondary' : 'primary'} onClick={() => setDialog({ kind: 'sell' })}>
                <Wifi className="size-4" aria-hidden /> {latest ? 'Sell another plan' : 'Sell internet plan'}
              </Button>
            </>
          )
        }
      >
        {!now ? (
          <p className="text-sm text-muted">This customer has no internet plan.</p>
        ) : (
          <div className="space-y-4" data-testid="internet-now">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-lg font-semibold">{planTitle(now)}</span>
              <StatusBadge status={now.status} />
              {now.daysLeft !== null && <Badge tone={now.daysLeft <= 7 && !now.autoRenew && !now.hasLater ? 'warn' : 'neutral'}>{now.daysLeft === 0 ? 'last day today' : `${now.daysLeft} days left`}</Badge>}
            </div>
            <DescriptionList
              items={[
                ['Runs', `${date(now.startDate)} – ${date(now.endDate)}`],
                ['Price', `${inr(now.price)}${now.price !== now.listPrice ? ` (price list ${inr(now.listPrice)})` : ''}`],
                ['Paid', inr(now.amountPaid)],
                ['Still due', <span key="d" className={now.balance !== '0.00' ? 'font-medium text-danger' : ''}>{inr(now.balance)}</span>],
                ['When it ends', now.hasLater ? 'Next plan already sold' : now.autoRenew ? (now.status === 'EXPIRED' ? 'Next bill is being made automatically' : `Next bill is made automatically on ${date(addDays(now.endDate, 1))}`) : 'Stops, no new bill'],
                ['Notes', now.notes ?? '—'],
              ]}
            />
            {now.balance !== '0.00' && can('payments:record') && !customer.deletedAt && (
              <Link to={`/collect?customer=${customer.id}&service=INTERNET`} className="inline-block">
                <Button size="sm" variant="secondary">
                  <ReceiptIndianRupee className="size-4" aria-hidden /> Collect for internet
                </Button>
              </Link>
            )}
          </div>
        )}
      </Card>

      {data.length > 0 && (
        <Card title="All internet plans of this customer" padded={false}>
          <DataTable
            rows={data}
            rowKey={(r) => r.id}
            columns={[
              { key: 'p', header: 'Plan', cell: (r) => <span className={r.status === 'CANCELLED' ? 'text-muted line-through' : ''}>{planTitle(r)}</span> },
              { key: 'd', header: 'Runs', cell: (r) => `${date(r.startDate)} – ${date(r.endDate)}` },
              { key: 'pr', header: 'Price', align: 'right', cell: (r) => inr(r.price) },
              { key: 'pd', header: 'Paid', align: 'right', cell: (r) => (r.status === 'CANCELLED' ? '—' : inr(r.amountPaid)) },
              { key: 'du', header: 'Due', align: 'right', cell: (r) => (r.status === 'CANCELLED' ? '—' : inr(r.balance)) },
              {
                key: 's',
                header: 'Status',
                cell: (r) => (
                  <span className="flex flex-col items-start gap-0.5">
                    {r.status === 'CANCELLED' ? <Badge tone="bad">deleted</Badge> : <StatusBadge status={r.status} />}
                    {r.cancelReason && <span className="max-w-64 text-xs text-muted">{r.cancelReason}</span>}
                  </span>
                ),
              },
              {
                key: 'x',
                header: '',
                cell: (r) =>
                  manage &&
                  r.status !== 'CANCELLED' && (
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: 'edit', term: r })}>
                        <Pencil className="size-4" aria-hidden /> Edit
                      </Button>
                      {r.status === 'ACTIVE' && r.endDate > r.startDate && (
                        <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: 'stop', term: r })}>
                          <Square className="size-4" aria-hidden /> Stop
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" className="text-red-700" onClick={() => setDialog({ kind: 'delete', term: r })}>
                        <Trash2 className="size-4" aria-hidden /> Delete
                      </Button>
                    </div>
                  ),
              },
            ]}
          />
        </Card>
      )}

      {dialog?.kind === 'sell' && <InternetPlanDialog customer={customer} onClose={close} onSaved={onChanged} />}
      {dialog?.kind === 'renew' && <InternetPlanDialog customer={customer} renew={dialog.term} onClose={close} onSaved={onChanged} />}
      {dialog?.kind === 'edit' && <InternetPlanDialog customer={customer} edit={dialog.term} onClose={close} onSaved={onChanged} />}
      {dialog?.kind === 'stop' && <StopDialog t={dialog.term} onClose={close} onSaved={onChanged} />}
      {dialog?.kind === 'delete' && (
        <ReasonDialog
          open
          onClose={close}
          title="Delete internet plan"
          description={`${planTitle(dialog.term)}, ${inr(dialog.term.price)}. Its bill is cancelled; money already paid for it goes to other open bills or becomes advance. To end a plan the customer really used, choose Stop instead.`}
          confirmLabel="Delete plan"
          danger
          presets={['Entered by mistake', 'Wrong customer', 'Customer did not take it']}
          onConfirm={async (reason, key) => {
            await api('POST', `/internet/subscriptions/${dialog.term.id}/delete`, { body: { reason }, idempotencyKey: key });
            await onChanged('Internet plan deleted');
          }}
        />
      )}
    </div>
  );
}
