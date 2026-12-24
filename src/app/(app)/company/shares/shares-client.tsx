"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Topbar } from "@/components/layout/topbar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select-native";
import { FormLabel } from "@/components/ui/form-label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { clientFetch } from "@/lib/client-fetch";
import { formatPence } from "@/lib/money";
import { allotmentPostingPence, nominalOn, parseMicro, ShareRegisterError } from "@/lib/companies-house/share-register";
import { PieChart, Plus } from "lucide-react";

interface ClassRow { id: string; name: string; currency: string; nominalValue: string; rights: string; archived: boolean }
interface MemberRow { id: string; kind: string; name: string; address: string; archived: boolean }
interface EventRow {
  id: string; seq: string; kind: string; date: string; classId: string;
  memberId: string | null; fromMemberId: string | null; toMemberId: string | null; shares: number;
  sharesBefore: number | null; nominalBefore: string | null; nominalAfter: string | null;
  pricePerShare: string | null; unpaidPerShare: string | null; consideration: string | null;
  considerationNote: string | null; authority: string | null; journalId: string | null;
}
interface Register {
  statement: {
    classes: { classId: string; name: string; nominalPerShare: string; shares: number; aggregateNominalPence: number; aggregateUnpaidPence: number }[];
    totalShares: number; totalNominalPence: number; totalUnpaidPence: number;
  };
  members: { memberId: string; name: string; address: string; classId: string; className: string; shares: number }[];
}

interface Props {
  asAt: string;
  today: string;
  register: Register;
  classes: ClassRow[];
  members: MemberRow[];
  events: EventRow[];
  /** Every subdivision, oldest first: `events` stops at the latest few hundred. */
  subdivisions?: EventRow[];
  eventCount: number;
  banks: { id: string; code: string; name: string }[];
  canEdit: boolean;
}

type Tab = "register" | "events" | "classes" | "members";
type EventKind = "ALLOTMENT" | "TRANSFER" | "CANCELLATION" | "SUBDIVISION";

const KIND_LABEL: Record<string, string> = { ALLOTMENT: "Allotment", TRANSFER: "Transfer", CANCELLATION: "Cancellation", SUBDIVISION: "Subdivision" };
const number = new Intl.NumberFormat("en-GB");

/** Names a field in a server message, which on its own says only "Too small". */
const FIELD_LABEL: Record<string, string> = {
  name: "Name", nominalValue: "Nominal value", rights: "Rights", address: "Service address",
  date: "Date", shares: "Number of shares", pricePerShare: "Price per share", unpaidPerShare: "Unpaid per share",
  sharesBefore: "Shares before", sharesAfter: "Shares after", nominalBefore: "Nominal value before", nominalAfter: "Nominal value after",
  authority: "Authority", considerationNote: "Consideration note",
};

/** "Rights is required." / "Name and Rights are required." — checked before sending, so the person is told what to fill in. */
function requiredMessage(missing: string[]): string {
  if (missing.length === 0) return "";
  const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]}`;
  return `${list} ${missing.length === 1 ? "is" : "are"} required.`;
}

interface EventForm {
  kind: EventKind; date: string; classId: string; memberId: string; fromMemberId: string; toMemberId: string;
  shares: string; pricePerShare: string; unpaidPerShare: string; consideration: "CASH" | "NON_CASH";
  considerationNote: string; authority: string; postToLedger: boolean; bankAccountId: string;
  sharesBefore: string; nominalBefore: string; sharesAfter: string; nominalAfter: string;
}

export function SharesClient({ asAt, today, register, classes, members, events, subdivisions = [], eventCount, banks, canEdit }: Props) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("register");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [classForm, setClassForm] = useState<(Partial<ClassRow> & { isNew: boolean }) | null>(null);
  const [memberForm, setMemberForm] = useState<(Partial<MemberRow> & { isNew: boolean }) | null>(null);
  const [eventForm, setEventForm] = useState<EventForm | null>(null);

  const liveClasses = classes.filter((c) => !c.archived);
  const liveMembers = members.filter((m) => !m.archived);
  const className = (id: string | null) => classes.find((c) => c.id === id)?.name ?? "—";
  const memberName = (id: string | null) => members.find((m) => m.id === id)?.name ?? "—";

  async function send(path: string, method: string, body: unknown) {
    setBusy(true);
    setError("");
    const res = await clientFetch(path, { method, body: JSON.stringify(body) });
    setBusy(false);
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const detail = payload.details?.fieldErrors
        ? Object.entries(payload.details.fieldErrors as Record<string, string[]>)
            .map(([field, messages]) => `${FIELD_LABEL[field] ?? field}: ${messages.join(", ")}.`)
            .join(" ")
        : "";
      setError(payload.error && payload.error !== "Invalid request data" ? payload.error : detail || payload.error || `Request failed (${res.status})`);
      return false;
    }
    router.refresh();
    return true;
  }

  /** Closing any dialog drops its message, so a refusal does not linger on the page behind it. */
  const closeClass = () => { setClassForm(null); setError(""); };
  const closeMember = () => { setMemberForm(null); setError(""); };
  const closeEvent = () => { setEventForm(null); setError(""); };

  function openEvent(kind: EventKind) {
    setError("");
    setEventForm({
      kind, date: today, classId: liveClasses[0]?.id ?? "", memberId: "", fromMemberId: "", toMemberId: "",
      shares: "", pricePerShare: liveClasses[0]?.nominalValue ?? "", unpaidPerShare: "0", consideration: "CASH",
      considerationNote: "", authority: "", postToLedger: true, bankAccountId: banks[0]?.id ?? "",
      sharesBefore: "", nominalBefore: liveClasses[0]?.nominalValue ?? "", sharesAfter: "", nominalAfter: "",
    });
  }

  async function saveClass() {
    if (!classForm) return;
    const missing = requiredMessage([
      ...(!classForm.name?.trim() ? ["Name"] : []),
      ...(classForm.isNew && !classForm.nominalValue?.trim() ? ["Nominal value"] : []),
      ...(!classForm.rights?.trim() ? ["Rights"] : []),
    ]);
    if (missing) { setError(missing); return; }
    const body = classForm.isNew
      ? { name: classForm.name, nominalValue: classForm.nominalValue, rights: classForm.rights }
      : { name: classForm.name, rights: classForm.rights, ...(classForm.nominalValue !== undefined ? { nominalValue: classForm.nominalValue } : {}) };
    const ok = await send(classForm.isNew ? "/api/company/share-classes" : `/api/company/share-classes/${classForm.id}`, classForm.isNew ? "POST" : "PATCH", body);
    if (ok) closeClass();
  }

  async function saveMember() {
    if (!memberForm) return;
    const missing = requiredMessage([
      ...(!memberForm.name?.trim() ? ["Name"] : []),
      ...(!memberForm.address?.trim() ? ["Service address"] : []),
    ]);
    if (missing) { setError(missing); return; }
    const body = memberForm.isNew
      ? { kind: memberForm.kind ?? "INDIVIDUAL", name: memberForm.name, address: memberForm.address }
      : { name: memberForm.name, address: memberForm.address };
    const ok = await send(memberForm.isNew ? "/api/company/share-members" : `/api/company/share-members/${memberForm.id}`, memberForm.isNew ? "POST" : "PATCH", body);
    if (ok) closeMember();
  }

  async function toggleArchive(path: string, archived: boolean) {
    await send(path, "PATCH", { archived: !archived });
  }

  async function saveEvent() {
    if (!eventForm) return;
    const f = eventForm;
    if (f.kind === "SUBDIVISION") {
      const missing = requiredMessage([
        ...(!f.sharesBefore ? ["Shares before"] : []),
        ...(!f.nominalBefore.trim() ? ["Nominal value before"] : []),
        ...(!f.sharesAfter ? ["Shares after"] : []),
        ...(!f.nominalAfter.trim() ? ["Nominal value after"] : []),
        ...(!f.authority.trim() ? ["Authority"] : []),
      ]);
      if (missing) { setError(missing); return; }
      const body = {
        kind: f.kind, date: f.date, classId: f.classId, sharesBefore: Number(f.sharesBefore), nominalBefore: f.nominalBefore.trim(),
        sharesAfter: Number(f.sharesAfter), nominalAfter: f.nominalAfter.trim(), authority: f.authority,
      };
      if (await send("/api/company/share-events", "POST", body)) closeEvent();
      return;
    }
    const common = { date: f.date, classId: f.classId, shares: Number(f.shares) };
    const body =
      f.kind === "ALLOTMENT"
        ? {
            kind: f.kind, ...common, memberId: f.memberId, pricePerShare: f.pricePerShare, unpaidPerShare: f.unpaidPerShare || "0",
            consideration: f.consideration, considerationNote: f.considerationNote || null, authority: f.authority || null,
            postToLedger: f.consideration === "CASH" ? f.postToLedger : false, bankAccountId: f.bankAccountId || null,
          }
        : f.kind === "TRANSFER"
          ? { kind: f.kind, ...common, fromMemberId: f.fromMemberId, toMemberId: f.toMemberId }
          : { kind: f.kind, ...common, memberId: f.memberId, unpaidPerShare: f.unpaidPerShare || "0", authority: f.authority || null };
    if (await send("/api/company/share-events", "POST", body)) closeEvent();
  }

  // What an allotment will post, worked out with the same rules the server uses.
  const preview = useMemo(() => {
    if (!eventForm || eventForm.kind !== "ALLOTMENT" || eventForm.consideration !== "CASH" || !eventForm.postToLedger) return null;
    const cls = classes.find((c) => c.id === eventForm.classId);
    const shares = Number(eventForm.shares);
    if (!cls || !Number.isInteger(shares) || shares <= 0) return null;
    try {
      // A backdated allotment is split at the nominal value of its day, not today's.
      const history = subdivisions.filter((s) => s.classId === cls.id).map((s) => ({
        date: s.date, nominalBeforeMicro: parseMicro(s.nominalBefore!), nominalAfterMicro: parseMicro(s.nominalAfter!),
      }));
      const p = allotmentPostingPence(
        { shares, priceMicro: parseMicro(eventForm.pricePerShare), unpaidMicro: parseMicro(eventForm.unpaidPerShare || "0") },
        nominalOn(history, parseMicro(cls.nominalValue), eventForm.date),
      );
      return { paid: Number(p.paid), unpaid: Number(p.unpaid), capital: Number(p.capital), premium: Number(p.premium) };
    } catch (e) {
      if (e instanceof ShareRegisterError) return null; // half-typed amounts: show no preview
      throw e;
    }
  }, [eventForm, classes, subdivisions]);

  const classTotals = new Map(register.statement.classes.map((c) => [c.classId, c.shares]));
  const tabs: { id: Tab; label: string }[] = [
    { id: "register", label: "Register" }, { id: "events", label: "History" },
    { id: "classes", label: "Share classes" }, { id: "members", label: "Members" },
  ];

  return (
    <>
      <Topbar
        title="Share register"
        subtitle="Members, holdings and the statement of capital"
        breadcrumbs={[{ label: "Company", href: "/company/shares" }, { label: "Share register", href: "/company/shares" }]}
        actions={
          canEdit ? (
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => openEvent("TRANSFER")} disabled={liveClasses.length === 0}>Record transfer</Button>
              <Button size="sm" onClick={() => openEvent("ALLOTMENT")} disabled={liveClasses.length === 0 || liveMembers.length === 0}>
                <Plus className="w-3.5 h-3.5" /> Allot shares
              </Button>
            </div>
          ) : null
        }
      />

      <main className="flex-1 overflow-auto p-6 space-y-5">
        <div role="tablist" aria-label="Share register sections" className="flex flex-wrap gap-2">
          {tabs.map((t) => (
            <Button key={t.id} role="tab" aria-selected={tab === t.id} size="sm" variant={tab === t.id ? "default" : "outline"} onClick={() => setTab(t.id)}>
              {t.label}
            </Button>
          ))}
        </div>

        {error && !eventForm && !classForm && !memberForm && <p role="alert" className="text-sm text-destructive">{error}</p>}

        {tab === "register" && (
          <>
            <div className="flex items-end gap-3">
              <div>
                <FormLabel htmlFor="as-at">As at</FormLabel>
                <Input id="as-at" type="date" value={asAt} max="9999-12-31"
                  onChange={(e) => e.target.value && router.push(`/company/shares?asAt=${e.target.value}`)} />
              </div>
              <p className="text-xs text-muted-foreground pb-2">Worked out from the history, so it can be read as at any past date.</p>
            </div>

            <Card>
              <CardContent className="px-0 py-0">
                <h2 className="px-5 pt-4 text-sm font-semibold">Statement of capital</h2>
                {register.statement.classes.length === 0 ? (
                  <EmptyState icon={PieChart} title="No share classes yet" description="Add a share class, then record the allotments that created the existing shareholding." />
                ) : (
                  <table className="w-full text-sm mt-2">
                    <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                      <tr className="border-b border-border">
                        <th className="px-5 py-3 text-left font-semibold">Class</th>
                        <th className="px-3 py-3 text-right font-semibold">Nominal per share</th>
                        <th className="px-3 py-3 text-right font-semibold">Shares</th>
                        <th className="px-3 py-3 text-right font-semibold">Aggregate nominal</th>
                        <th className="px-5 py-3 text-right font-semibold">Aggregate unpaid</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {register.statement.classes.map((c) => (
                        <tr key={c.classId}>
                          <td className="px-5 py-3 font-medium">{c.name}</td>
                          <td className="px-3 py-3 text-right tabular-nums">£{c.nominalPerShare}</td>
                          <td className="px-3 py-3 text-right tabular-nums">{number.format(c.shares)}</td>
                          <td className="px-3 py-3 text-right tabular-nums">{formatPence(c.aggregateNominalPence)}</td>
                          <td className="px-5 py-3 text-right tabular-nums">{formatPence(c.aggregateUnpaidPence)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-border font-semibold">
                        <td className="px-5 py-3">Total</td><td />
                        <td className="px-3 py-3 text-right tabular-nums">{number.format(register.statement.totalShares)}</td>
                        <td className="px-3 py-3 text-right tabular-nums">{formatPence(register.statement.totalNominalPence)}</td>
                        <td className="px-5 py-3 text-right tabular-nums">{formatPence(register.statement.totalUnpaidPence)}</td>
                      </tr>
                    </tfoot>
                  </table>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="px-0 py-0">
                <h2 className="px-5 pt-4 text-sm font-semibold">Register of members</h2>
                {register.members.length === 0 ? (
                  <p className="px-5 py-6 text-sm text-muted-foreground">No shares were held on {asAt}.</p>
                ) : (
                  <table className="w-full text-sm mt-2">
                    <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                      <tr className="border-b border-border">
                        <th className="px-5 py-3 text-left font-semibold">Member</th>
                        <th className="px-3 py-3 text-left font-semibold">Class</th>
                        <th className="px-3 py-3 text-right font-semibold">Shares</th>
                        <th className="px-5 py-3 text-right font-semibold">Of class</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {register.members.map((m) => (
                        <tr key={`${m.memberId}-${m.classId}`}>
                          <td className="px-5 py-3">
                            <span className="font-medium">{m.name}</span>
                            <span className="block text-xs text-muted-foreground whitespace-pre-line">{m.address}</span>
                          </td>
                          <td className="px-3 py-3 text-muted-foreground">{m.className}</td>
                          <td className="px-3 py-3 text-right tabular-nums">{number.format(m.shares)}</td>
                          <td className="px-5 py-3 text-right tabular-nums">
                            {(((m.shares / (classTotals.get(m.classId) || 1)) * 100)).toFixed(2)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </CardContent>
            </Card>
          </>
        )}

        {tab === "events" && (
          <Card>
            <CardContent className="px-0 py-0">
              {events.length === 0 ? (
                <EmptyState icon={PieChart} title="Nothing recorded" description="Allotments, transfers, cancellations and subdivisions appear here, newest first." />
              ) : (
                <table className="w-full text-sm">
                  <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-5 py-3 text-left font-semibold">Date</th>
                      <th className="px-3 py-3 text-left font-semibold">Event</th>
                      <th className="px-3 py-3 text-left font-semibold">Who</th>
                      <th className="px-3 py-3 text-left font-semibold">Class</th>
                      <th className="px-3 py-3 text-right font-semibold">Shares</th>
                      <th className="px-5 py-3 text-left font-semibold">Detail</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {events.map((e) => (
                      <tr key={e.id}>
                        <td className="px-5 py-3 tabular-nums">{e.date}</td>
                        <td className="px-3 py-3"><Badge variant={e.kind === "ALLOTMENT" ? "success" : e.kind === "CANCELLATION" ? "warning" : "info"} size="sm">{KIND_LABEL[e.kind]}</Badge></td>
                        <td className="px-3 py-3">{e.kind === "TRANSFER" ? `${memberName(e.fromMemberId)} → ${memberName(e.toMemberId)}` : e.kind === "SUBDIVISION" ? "All holders" : memberName(e.memberId)}</td>
                        <td className="px-3 py-3 text-muted-foreground">{className(e.classId)}</td>
                        <td className="px-3 py-3 text-right tabular-nums">{e.kind === "SUBDIVISION" ? `${number.format(e.sharesBefore ?? 0)} → ${number.format(e.shares)}` : number.format(e.shares)}</td>
                        <td className="px-5 py-3 text-xs text-muted-foreground">
                          {e.kind === "ALLOTMENT" && <>£{e.pricePerShare} a share{e.unpaidPerShare && e.unpaidPerShare !== "0" ? `, £${e.unpaidPerShare} unpaid` : ""}; {e.consideration === "CASH" ? (e.journalId ? "posted to the ledger" : "not posted") : `non-cash: ${e.considerationNote}`}</>}
                          {e.kind === "CANCELLATION" && (e.unpaidPerShare && e.unpaidPerShare !== "0" ? `£${e.unpaidPerShare} unpaid cancelled` : "fully paid")}
                          {e.kind === "SUBDIVISION" && <>nominal £{e.nominalBefore} → £{e.nominalAfter} a share</>}
                          {e.authority && <span className="block">Authority: {e.authority}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {eventCount > events.length && <p className="px-5 py-3 text-xs text-muted-foreground">Showing the latest {events.length} of {eventCount} events.</p>}
            </CardContent>
          </Card>
        )}

        {tab === "classes" && (
          <Card>
            <CardContent className="px-0 py-0">
              <div className="flex justify-end px-5 pt-4">
                {canEdit && <Button size="sm" onClick={() => { setError(""); setClassForm({ isNew: true, name: "", nominalValue: "", rights: "" }); }}><Plus className="w-3.5 h-3.5" /> Add class</Button>}
              </div>
              {classes.length === 0 ? (
                <EmptyState icon={PieChart} title="No share classes" description="Most companies start with one class of ordinary shares." />
              ) : (
                <table className="w-full text-sm mt-2">
                  <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-5 py-3 text-left font-semibold">Class</th>
                      <th className="px-3 py-3 text-right font-semibold">Nominal value</th>
                      <th className="px-3 py-3 text-left font-semibold">Rights</th>
                      <th className="px-5 py-3" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {classes.map((c) => (
                      <tr key={c.id}>
                        <td className="px-5 py-3 font-medium">{c.name}{c.archived && <Badge variant="warning" size="sm" className="ml-2">Archived</Badge>}</td>
                        <td className="px-3 py-3 text-right tabular-nums">£{c.nominalValue}</td>
                        <td className="px-3 py-3 text-muted-foreground max-w-md truncate">{c.rights}</td>
                        <td className="px-5 py-3 text-right whitespace-nowrap">
                          {canEdit && (<>
                            <Button variant="ghost" size="sm" onClick={() => { setError(""); setClassForm({ ...c, isNew: false }); }}>Edit</Button>
                            <Button variant="ghost" size="sm" disabled={busy} onClick={() => toggleArchive(`/api/company/share-classes/${c.id}`, c.archived)}>{c.archived ? "Restore" : "Archive"}</Button>
                          </>)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>
        )}

        {tab === "members" && (
          <Card>
            <CardContent className="px-0 py-0">
              <div className="flex justify-end px-5 pt-4">
                {canEdit && <Button size="sm" onClick={() => { setError(""); setMemberForm({ isNew: true, kind: "INDIVIDUAL", name: "", address: "" }); }}><Plus className="w-3.5 h-3.5" /> Add member</Button>}
              </div>
              {members.length === 0 ? (
                <EmptyState icon={PieChart} title="No members" description="Add each shareholder with the service address that should appear on the public register." />
              ) : (
                <table className="w-full text-sm mt-2">
                  <thead className="text-xs uppercase tracking-wider text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-5 py-3 text-left font-semibold">Name</th>
                      <th className="px-3 py-3 text-left font-semibold">Type</th>
                      <th className="px-3 py-3 text-left font-semibold">Service address</th>
                      <th className="px-5 py-3" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {members.map((m) => (
                      <tr key={m.id}>
                        <td className="px-5 py-3 font-medium">{m.name}{m.archived && <Badge variant="warning" size="sm" className="ml-2">Archived</Badge>}</td>
                        <td className="px-3 py-3 text-muted-foreground">{m.kind === "CORPORATE" ? "Company" : "Individual"}</td>
                        <td className="px-3 py-3 text-muted-foreground whitespace-pre-line">{m.address}</td>
                        <td className="px-5 py-3 text-right whitespace-nowrap">
                          {canEdit && (<>
                            <Button variant="ghost" size="sm" onClick={() => { setError(""); setMemberForm({ ...m, isNew: false }); }}>Edit</Button>
                            <Button variant="ghost" size="sm" disabled={busy} onClick={() => toggleArchive(`/api/company/share-members/${m.id}`, m.archived)}>{m.archived ? "Restore" : "Archive"}</Button>
                          </>)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>
        )}
      </main>

      {/* Class */}
      <Dialog open={classForm !== null} onOpenChange={(o) => !o && closeClass()}>
        <DialogContent className="max-w-lg">
          {classForm && (<>
            <DialogHeader><DialogTitle>{classForm.isNew ? "Add share class" : classForm.name}</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div><FormLabel htmlFor="class-name">Name</FormLabel>
                <Input id="class-name" maxLength={100} placeholder="e.g. Ordinary" value={classForm.name ?? ""} onChange={(e) => setClassForm({ ...classForm, name: e.target.value })} /></div>
              <div><FormLabel htmlFor="class-nominal">Nominal value per share (£)</FormLabel>
                <Input id="class-nominal" inputMode="decimal" placeholder="e.g. 0.0001" value={classForm.nominalValue ?? ""} onChange={(e) => setClassForm({ ...classForm, nominalValue: e.target.value })} />
                {!classForm.isNew && <p className="mt-1 text-xs text-muted-foreground">Once shares have been allotted in this class, only a subdivision changes it.</p>}</div>
              <div><FormLabel htmlFor="class-rights">Rights</FormLabel>
                <Textarea id="class-rights" rows={4} placeholder="e.g. Voting, dividend and capital rights, as in the articles" value={classForm.rights ?? ""} onChange={(e) => setClassForm({ ...classForm, rights: e.target.value })} /></div>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={closeClass}>Cancel</Button>
              <Button onClick={saveClass} disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
            </DialogFooter>
          </>)}
        </DialogContent>
      </Dialog>

      {/* Member */}
      <Dialog open={memberForm !== null} onOpenChange={(o) => !o && closeMember()}>
        <DialogContent className="max-w-lg">
          {memberForm && (<>
            <DialogHeader><DialogTitle>{memberForm.isNew ? "Add member" : memberForm.name}</DialogTitle></DialogHeader>
            <div className="space-y-3">
              {memberForm.isNew && (
                <div><FormLabel htmlFor="member-kind">Type</FormLabel>
                  <Select id="member-kind" value={memberForm.kind} onChange={(e) => setMemberForm({ ...memberForm, kind: e.target.value })}>
                    <option value="INDIVIDUAL">Individual</option><option value="CORPORATE">Company</option>
                  </Select></div>
              )}
              <div><FormLabel htmlFor="member-name">Name</FormLabel>
                <Input id="member-name" maxLength={200} value={memberForm.name ?? ""} onChange={(e) => setMemberForm({ ...memberForm, name: e.target.value })} /></div>
              <div><FormLabel htmlFor="member-address">Service address</FormLabel>
                <Textarea id="member-address" rows={3} value={memberForm.address ?? ""} onChange={(e) => setMemberForm({ ...memberForm, address: e.target.value })} />
                <p className="mt-1 text-xs text-muted-foreground">This appears on the public register, so use a service address, not a home address.</p></div>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={closeMember}>Cancel</Button>
              <Button onClick={saveMember} disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
            </DialogFooter>
          </>)}
        </DialogContent>
      </Dialog>

      {/* Event */}
      <Dialog open={eventForm !== null} onOpenChange={(o) => !o && closeEvent()}>
        <DialogContent className="max-w-2xl">
          {eventForm && (<>
            <DialogHeader><DialogTitle>Record {KIND_LABEL[eventForm.kind].toLowerCase()}</DialogTitle></DialogHeader>
            <div className="space-y-3 max-h-[65vh] overflow-auto pr-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div><FormLabel htmlFor="ev-kind">What happened</FormLabel>
                  <Select id="ev-kind" value={eventForm.kind} onChange={(e) => setEventForm({ ...eventForm, kind: e.target.value as EventKind })}>
                    <option value="ALLOTMENT">Allotment of new shares</option><option value="TRANSFER">Transfer between members</option><option value="CANCELLATION">Cancellation (buy-back or redemption)</option><option value="SUBDIVISION">Subdivision</option>
                  </Select></div>
                <div><FormLabel htmlFor="ev-date">Date</FormLabel>
                  <Input id="ev-date" type="date" value={eventForm.date} onChange={(e) => setEventForm({ ...eventForm, date: e.target.value })} /></div>
                <div><FormLabel htmlFor="ev-class">Share class</FormLabel>
                  <Select id="ev-class" value={eventForm.classId} onChange={(e) => setEventForm({ ...eventForm, classId: e.target.value, pricePerShare: eventForm.kind === "ALLOTMENT" ? classes.find((c) => c.id === e.target.value)?.nominalValue ?? "" : eventForm.pricePerShare, nominalBefore: classes.find((c) => c.id === e.target.value)?.nominalValue ?? "" })}>
                    {liveClasses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select></div>
                {eventForm.kind !== "SUBDIVISION" && (
                  <div><FormLabel htmlFor="ev-shares">Number of shares</FormLabel>
                    <Input id="ev-shares" inputMode="numeric" value={eventForm.shares} onChange={(e) => setEventForm({ ...eventForm, shares: e.target.value.replace(/[^\d]/g, "") })} /></div>
                )}

                {eventForm.kind === "SUBDIVISION" ? (<>
                  <div className="sm:col-start-1"><FormLabel htmlFor="ev-shares-before">Shares before</FormLabel>
                    <Input id="ev-shares-before" inputMode="numeric" value={eventForm.sharesBefore} onChange={(e) => setEventForm({ ...eventForm, sharesBefore: e.target.value.replace(/[^\d]/g, "") })} />
                    <p className="mt-1 text-xs text-muted-foreground">Every share of the class in issue on that date.</p></div>
                  <div><FormLabel htmlFor="ev-nominal-before">Nominal value before (£)</FormLabel>
                    <Input id="ev-nominal-before" inputMode="decimal" value={eventForm.nominalBefore} onChange={(e) => setEventForm({ ...eventForm, nominalBefore: e.target.value })} /></div>
                  <div><FormLabel htmlFor="ev-shares-after">Shares after</FormLabel>
                    <Input id="ev-shares-after" inputMode="numeric" value={eventForm.sharesAfter} onChange={(e) => setEventForm({ ...eventForm, sharesAfter: e.target.value.replace(/[^\d]/g, "") })} /></div>
                  <div><FormLabel htmlFor="ev-nominal-after">Nominal value after (£)</FormLabel>
                    <Input id="ev-nominal-after" inputMode="decimal" value={eventForm.nominalAfter} onChange={(e) => setEventForm({ ...eventForm, nominalAfter: e.target.value })} /></div>
                </>) : eventForm.kind === "TRANSFER" ? (<>
                  <div><FormLabel htmlFor="ev-from">From</FormLabel>
                    <Select id="ev-from" value={eventForm.fromMemberId} onChange={(e) => setEventForm({ ...eventForm, fromMemberId: e.target.value })}>
                      <option value="">Choose a member</option>{liveMembers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</Select></div>
                  <div><FormLabel htmlFor="ev-to">To</FormLabel>
                    <Select id="ev-to" value={eventForm.toMemberId} onChange={(e) => setEventForm({ ...eventForm, toMemberId: e.target.value })}>
                      <option value="">Choose a member</option>{liveMembers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</Select></div>
                </>) : (
                  <div className="sm:col-span-2"><FormLabel htmlFor="ev-member">{eventForm.kind === "ALLOTMENT" ? "Allotted to" : "Shares held by"}</FormLabel>
                    <Select id="ev-member" value={eventForm.memberId} onChange={(e) => setEventForm({ ...eventForm, memberId: e.target.value })}>
                      <option value="">Choose a member</option>{liveMembers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</Select></div>
                )}

                {eventForm.kind === "ALLOTMENT" && (<>
                  <div><FormLabel htmlFor="ev-price">Issue price per share (£)</FormLabel>
                    <Input id="ev-price" inputMode="decimal" value={eventForm.pricePerShare} onChange={(e) => setEventForm({ ...eventForm, pricePerShare: e.target.value })} />
                    <p className="mt-1 text-xs text-muted-foreground">Nominal value plus any premium.</p></div>
                  <div><FormLabel htmlFor="ev-unpaid">Unpaid per share (£)</FormLabel>
                    <Input id="ev-unpaid" inputMode="decimal" value={eventForm.unpaidPerShare} onChange={(e) => setEventForm({ ...eventForm, unpaidPerShare: e.target.value })} /></div>
                  <div><FormLabel htmlFor="ev-consideration">Paid for with</FormLabel>
                    <Select id="ev-consideration" value={eventForm.consideration} onChange={(e) => setEventForm({ ...eventForm, consideration: e.target.value as "CASH" | "NON_CASH" })}>
                      <option value="CASH">Cash</option><option value="NON_CASH">Something other than cash</option></Select></div>
                  {eventForm.consideration === "NON_CASH" && (
                    <div><FormLabel htmlFor="ev-note">What was given</FormLabel>
                      <Input id="ev-note" maxLength={1000} value={eventForm.considerationNote} onChange={(e) => setEventForm({ ...eventForm, considerationNote: e.target.value })} /></div>
                  )}
                </>)}
                {eventForm.kind === "CANCELLATION" && (
                  <div><FormLabel htmlFor="ev-unpaid">Unpaid per share on these shares (£)</FormLabel>
                    <Input id="ev-unpaid" inputMode="decimal" value={eventForm.unpaidPerShare} onChange={(e) => setEventForm({ ...eventForm, unpaidPerShare: e.target.value })} /></div>
                )}
                {eventForm.kind !== "TRANSFER" && (
                  <div className="sm:col-span-2"><FormLabel htmlFor="ev-authority">Authority</FormLabel>
                    <Input id="ev-authority" maxLength={500} placeholder={eventForm.kind === "SUBDIVISION" ? "e.g. Resolution date and SH02 filing date" : "e.g. Board minute or resolution reference"} value={eventForm.authority} onChange={(e) => setEventForm({ ...eventForm, authority: e.target.value })} /></div>
                )}
              </div>

              {eventForm.kind === "ALLOTMENT" && eventForm.consideration === "CASH" && (
                <div className="rounded-md border border-border p-3 space-y-2">
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={eventForm.postToLedger} onChange={(e) => setEventForm({ ...eventForm, postToLedger: e.target.checked })} />
                    Post to the ledger
                  </label>
                  {eventForm.postToLedger ? (<>
                    {(preview?.paid ?? 0) > 0 && (
                      <div><FormLabel htmlFor="ev-bank">Bank account that received the money</FormLabel>
                        <Select id="ev-bank" value={eventForm.bankAccountId} onChange={(e) => setEventForm({ ...eventForm, bankAccountId: e.target.value })}>
                          {banks.map((b) => <option key={b.id} value={b.id}>{b.code} {b.name}</option>)}</Select></div>
                    )}
                    {preview && (
                      <p className="text-xs text-muted-foreground">
                        Debit {preview.paid > 0 && <>bank {formatPence(preview.paid)}</>}{preview.paid > 0 && preview.unpaid > 0 && " and "}{preview.unpaid > 0 && <>other debtors {formatPence(preview.unpaid)} (called up, unpaid)</>}.
                        {" "}Credit share capital {formatPence(preview.capital)}{preview.premium > 0 && <> and share premium {formatPence(preview.premium)}</>}.
                      </p>
                    )}
                  </>) : (
                    <p className="text-xs text-muted-foreground">Use this for shares already in the books, such as the existing shareholding. Nothing is posted.</p>
                  )}
                </div>
              )}
              {eventForm.kind === "CANCELLATION" && <p className="text-xs text-muted-foreground">This changes the register only. Paying the member for a buy-back is an ordinary journal; ask your accountant how it should be booked.</p>}
              {eventForm.kind === "SUBDIVISION" && <p className="text-xs text-muted-foreground">Every holding in the class is multiplied by the same number. The aggregate nominal value stays the same, so nothing is posted to the ledger. Check the figures first: a recorded subdivision cannot be edited, deleted or reversed.</p>}
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={closeEvent}>Cancel</Button>
              <Button onClick={saveEvent} disabled={busy}>{busy ? "Saving…" : "Record"}</Button>
            </DialogFooter>
          </>)}
        </DialogContent>
      </Dialog>
    </>
  );
}
