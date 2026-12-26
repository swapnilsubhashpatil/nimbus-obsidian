export type PlanId = "free" | "plus" | "pro";

export type PlanLimits = {
  devices: number;
  aiCallsPerMonth: number;
  backupDays: number;
  backupsPerDay: number;
  historyDays: number;
  attachmentMb: number;
  semanticNotes: number;
  settingsSync: boolean;
};

export type Plan = { id: PlanId; name: string; priceUsd: number; blurb: string; limits: PlanLimits };

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    priceUsd: 0,
    blurb: "Try Nimbus with one AI app and two devices.",
    limits: { devices: 2, aiCallsPerMonth: 300, backupDays: 7, backupsPerDay: 3, historyDays: 7, attachmentMb: 5, semanticNotes: 1000, settingsSync: false }
  },
  plus: {
    id: "plus",
    name: "Plus",
    priceUsd: 5,
    blurb: "For daily use across your devices and AI apps.",
    limits: { devices: 5, aiCallsPerMonth: 3000, backupDays: 30, backupsPerDay: 5, historyDays: 30, attachmentMb: 25, semanticNotes: 10000, settingsSync: true }
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceUsd: 12,
    blurb: "For large vaults and heavy AI use.",
    limits: { devices: 10, aiCallsPerMonth: 20000, backupDays: 365, backupsPerDay: 10, historyDays: 365, attachmentMb: 100, semanticNotes: 50000, settingsSync: true }
  }
};

export const PLAN_ORDER: PlanId[] = ["free", "plus", "pro"];
