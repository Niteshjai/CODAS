import {
  BadgeIndianRupee, CircleUser, ClipboardCheck, FileCheck2, FileSearch, KeyRound, LayoutDashboard, Palette, ScrollText, ShieldCheck, Users, UserCog, Webhook,
} from 'lucide-react'
import type { Permission } from './api'

// Console pages and the permissions that unlock them (ADR 0011's role/page matrix). An empty
// list means every member. The gateway enforces the same rules; this only hides what would 403.
export interface NavItem { path: string; label: string; icon: typeof LayoutDashboard; permission: Permission[]; envScoped: boolean }

export const NAV: NavItem[] = [
  { path: 'overview', label: 'Overview', icon: LayoutDashboard, permission: [], envScoped: true },
  { path: 'keys', label: 'API keys', icon: KeyRound, permission: ['keys:manage'], envScoped: true },
  { path: 'webhooks', label: 'Webhooks', icon: Webhook, permission: ['webhooks:manage'], envScoped: true },
  { path: 'consents', label: 'Consents', icon: FileCheck2, permission: ['consents:read'], envScoped: true },
  { path: 'customers', label: 'Customers', icon: Users, permission: ['customers:read'], envScoped: true },
  { path: 'assessments', label: 'Assessments', icon: ClipboardCheck, permission: ['assessments:read'], envScoped: true },
  { path: 'statements', label: 'Statements', icon: FileSearch, permission: ['statements:view'], envScoped: true },
  { path: 'statement-review-stats', label: 'Detector review', icon: ShieldCheck, permission: ['statements:view'], envScoped: true },
  { path: 'billing', label: 'Usage & billing', icon: BadgeIndianRupee, permission: ['billing:read'], envScoped: true },
  { path: 'audit', label: 'Audit log', icon: ScrollText, permission: ['audit:read'], envScoped: false },
  { path: 'team', label: 'Team', icon: UserCog, permission: [], envScoped: false },
  { path: 'branding', label: 'Branding', icon: Palette, permission: [], envScoped: false },
  { path: 'account', label: 'Your account', icon: CircleUser, permission: [], envScoped: false },
]
