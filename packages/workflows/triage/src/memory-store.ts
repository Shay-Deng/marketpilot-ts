import type { MemberStatus, TriageLabel } from "@marketpilot/contracts";
import type { CardRow, GroupRow, IncidentRow, IncidentStore, MemberRow, ProbCheckVerdict } from "./store.js";

// 内存版存储：单测和评测用；线上是 Postgres（apps/worker/src/db/incidents.ts）
export class MemoryIncidentStore implements IncidentStore {
  readonly incidents = new Map<string, IncidentRow>();
  readonly members = new Map<string, MemberRow>();
  readonly groups = new Map<string, GroupRow>();
  readonly cards = new Map<string, CardRow>();

  private gk = (i: string, g: string) => `${i}\u0000${g}`;

  async openIncidentFor(activityId: string, label: TriageLabel, quietSince: string) {
    return [...this.incidents.values()].find((i) => i.activityId === activityId && i.label === label && i.status === "OPEN" && i.lastTicketAt >= quietSince) ?? null;
  }
  async insertIncident(row: IncidentRow) {
    const had = this.incidents.get(row.incidentKey);
    if (had) return had;
    this.incidents.set(row.incidentKey, { ...row });
    return row;
  }
  async touchIncident(key: string, at: string) {
    const i = this.incidents.get(key);
    if (i && at > i.lastTicketAt) i.lastTicketAt = at;
  }
  async getIncident(key: string) {
    return this.incidents.get(key) ?? null;
  }
  async closeQuietIncidents(quietSince: string, at: string) {
    const out: string[] = [];
    for (const i of this.incidents.values())
      if (i.status === "OPEN" && i.lastTicketAt < quietSince) {
        i.status = "CLOSED";
        i.closedAt = at;
        out.push(i.incidentKey);
      }
    return out;
  }
  async markBurst(key: string, at: string, reason: string) {
    const i = this.incidents.get(key);
    if (i && !i.burst) Object.assign(i, { burst: true, burstAt: at, burstReason: reason });
  }
  async markProbCheck(key: string, at: string, verdict: ProbCheckVerdict, detail: string) {
    const i = this.incidents.get(key);
    if (i) Object.assign(i, { probCheck: verdict, probCheckAt: at, probCheckDetail: detail });
  }

  async addMember(m: Omit<MemberRow, "rank">) {
    const had = this.members.get(m.ticketId);
    if (had) return had;
    const rank = [...this.members.values()].filter((x) => x.incidentKey === m.incidentKey).length + 1;
    const row = { ...m, rank };
    this.members.set(m.ticketId, row);
    return { ...row };
  }
  async getMember(id: string) {
    const m = this.members.get(id);
    return m ? { ...m } : null;
  }
  async updateMember(id: string, patch: Partial<MemberRow>) {
    const m = this.members.get(id);
    if (m) Object.assign(m, patch);
  }
  async membersOf(key: string, q: { groupKey?: string; statuses?: MemberStatus[]; uncarded?: boolean } = {}) {
    return [...this.members.values()]
      .filter((m) => m.incidentKey === key && (q.groupKey === undefined || m.groupKey === q.groupKey) && (!q.statuses || q.statuses.includes(m.status)) && (!q.uncarded || m.cardId === null))
      .sort((a, b) => a.rank - b.rank)
      .map((m) => ({ ...m }));
  }
  async dueMembers(q: { statuses: MemberStatus[]; minRank: number; maxRank: number; limit: number }) {
    return [...this.members.values()]
      .filter((m) => q.statuses.includes(m.status) && m.rank >= q.minRank && m.rank <= q.maxRank)
      .sort((a, b) => a.rank - b.rank || a.incidentKey.localeCompare(b.incidentKey))
      .slice(0, q.limit)
      .map((m) => ({ ...m }));
  }

  async ensureGroup(row: GroupRow) {
    const k = this.gk(row.incidentKey, row.groupKey);
    const had = this.groups.get(k);
    if (had) return { ...had };
    this.groups.set(k, { ...row });
    return { ...row };
  }
  async getGroup(i: string, g: string) {
    const r = this.groups.get(this.gk(i, g));
    return r ? { ...r } : null;
  }
  async claimGroup(i: string, g: string, rep: string) {
    const r = this.groups.get(this.gk(i, g));
    if (!r || r.repTicketId || r.conclusion) return false;
    r.repTicketId = rep;
    return true;
  }
  async updateGroup(i: string, g: string, patch: Partial<GroupRow>) {
    const r = this.groups.get(this.gk(i, g));
    if (r) Object.assign(r, patch);
  }
  async memberByRun(runId: string) {
    const m = [...this.members.values()].find((x) => x.runId === runId);
    return m ? { ...m } : null;
  }
  async countSolo(key: string, since: string) {
    return [...this.members.values()].filter((m) => m.incidentKey === key && m.soloAt !== null && m.soloAt >= since).length;
  }
  async groupByRun(runId: string) {
    const r = [...this.groups.values()].find((x) => x.runId === runId);
    return r ? { ...r } : null;
  }
  async groupsWithVerified() {
    const keys = new Set([...this.members.values()].filter((m) => m.status === "VERIFIED" && m.cardId === null).map((m) => this.gk(m.incidentKey, m.groupKey ?? "")));
    return [...keys].map((k) => this.groups.get(k)).filter((g): g is GroupRow => !!g).map((g) => ({ ...g }));
  }

  async createCard(card: CardRow, ids: string[]) {
    this.cards.set(card.cardId, { ...card });
    for (const id of ids) {
      const m = this.members.get(id);
      if (m) Object.assign(m, { status: "CARDED", cardId: card.cardId });
    }
  }
}
