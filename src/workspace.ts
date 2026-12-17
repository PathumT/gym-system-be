import { createParamDecorator } from '@nestjs/common';

export const roles = ['administrator', 'receptionist', 'trainer', 'cashier'] as const;
export type Role = typeof roles[number];
export interface Staff {
  uid: string;
  email: string;
  displayName: string;
  role: Role;
}

// Business operations still use a single stable identity for audit records and transaction retries.
export const workspaceOperator: Staff = Object.freeze({
  uid: 'local-workspace',
  email: '',
  displayName: 'Local workspace',
  role: 'administrator',
});

export const CurrentStaff = createParamDecorator((): Staff => workspaceOperator);
