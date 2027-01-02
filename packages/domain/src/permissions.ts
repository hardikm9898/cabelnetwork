/**
 * Role → permission matrix. Single source of truth for authorization rules.
 * The API enforces these on every request; frontends may use them only to hide UI.
 * See docs/BUSINESS_REQUIREMENTS.md §3.
 */
export const ROLES = ['SUPER_ADMIN', 'ADMIN', 'AGENT'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'users:manage', // create / disable admin users
  'agents:read',
  'agents:manage',
  'areas:read',
  'areas:manage',
  'areas:create', // add an area (agents: they become its default agent)
  'societies:read',
  'societies:manage',
  'societies:create', // add a society
  'customers:read:all',
  'customers:read:assigned',
  'customers:manage',
  'customers:create', // add a customer (agents: assigned to themselves)
  'customers:deactivate', // stop a customer's service and billing (agents: their own customers)
  'customers:edit', // change a customer's details (agents: their own customers, not the society)
  'assignments:read',
  'assignments:manage',
  'settings:read',
  'settings:manage',
  'audit:read',
  'notifications:read:own',
  'import:manage',
  // Financial (Phase 3)
  'billing:read',
  'billing:manage', // subscriptions, rates, suspensions, manual invoices, billing runs, invoice cancellation
  'billing:rate', // set a customer's monthly charge from the next bill (agents: their own customers)
  'billing:rebill', // re-bill from a past month: cancel the bills from then on and bill again (agents: their own customers, within the admin limit)
  'billing:manual', // switch a customer's cable bill automatic/manual and make a bill by hand (agents: their own customers)
  'internet:sell', // sell an internet plan to a customer or change it (agents: their own customers, reductions within the admin limit)
  'payments:record', // record a payment for a customer the caller may access
  'payments:read:all',
  'payments:verify', // confirm / fail pending UPI, bank, cheque payments
  'payments:reverse',
  'credits:manage', // discounts, adjustments, refunds, opening balances (up to the admin limit)
  'credits:approve-large', // above the admin limit
  'cash:submit', // agent cash handover
  'cash:manage', // verify handovers, cash adjustments, all agents' cash
  'reconciliation:run',
  // Field operations & reporting (Phase 4)
  'visits:record', // record a visit for a customer the caller may access
  'interactions:manage', // calls, promises to pay, customer requests
  'followups:manage', // see/assign/complete anyone's follow-ups
  'dashboard:read',
  'reports:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ADMIN_PERMISSIONS: readonly Permission[] = [
  'agents:read',
  'agents:manage',
  'areas:read',
  'areas:manage',
  'areas:create',
  'societies:read',
  'societies:manage',
  'societies:create',
  'customers:read:all',
  'customers:manage',
  'customers:create',
  'customers:edit',
  'customers:deactivate',
  'assignments:read',
  'assignments:manage',
  'settings:read',
  'audit:read',
  'notifications:read:own',
  'billing:read',
  'billing:manage',
  'billing:rate',
  'billing:rebill',
  'billing:manual',
  'internet:sell',
  'payments:record',
  'payments:read:all',
  'payments:verify',
  'payments:reverse',
  'credits:manage',
  'cash:manage',
  'reconciliation:run',
  'visits:record',
  'interactions:manage',
  'followups:manage',
  'dashboard:read',
  'reports:read',
];

const AGENT_PERMISSIONS: readonly Permission[] = [
  'customers:read:assigned',
  'customers:edit',
  'customers:deactivate',
  'customers:create',
  'billing:rate',
  'billing:rebill',
  'billing:manual',
  'internet:sell',
  'areas:read',
  'areas:create',
  'societies:read',
  'societies:create',
  'notifications:read:own',
  'payments:record',
  'cash:submit',
  'visits:record',
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  SUPER_ADMIN: new Set<Permission>(PERMISSIONS),
  ADMIN: new Set<Permission>(ADMIN_PERMISSIONS),
  AGENT: new Set<Permission>(AGENT_PERMISSIONS),
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/** True when the role sees every customer (no assignment check needed). */
export function canReadAllCustomers(role: Role): boolean {
  return hasPermission(role, 'customers:read:all');
}
