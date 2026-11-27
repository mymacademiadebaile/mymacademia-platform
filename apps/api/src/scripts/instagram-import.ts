import ExcelJS from "exceljs";
import { createHash } from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import { normalizeDni } from "../common/dni";
import { withRequiredTransaction } from "../common/required-transaction";
import { AuditLogModel } from "../modules/audit/audit-log.model";
import { UserModel } from "../modules/auth/user.model";
import { DanceClassModel } from "../modules/classes/class.model";
import { CatalogItemModel } from "../modules/catalogs/catalog.model";
import { ContactModel, type Contact } from "../modules/contacts/contact.model";
import { contactCreateSchema } from "../modules/contacts/contact-validation";
import { assertDniAvailable, dniLockKey } from "../modules/contacts/dni-service";
import { OpportunityModel } from "../modules/contacts/opportunity.model";
import { BranchModel } from "../modules/core/branch.model";
import { OrganizationModel } from "../modules/core/organization.model";
import { ProfessorModel } from "../modules/professors/professor.model";
import { ensureLocks, touchLocks } from "../modules/scheduling/resource-lock.model";
import { StudentModel } from "../modules/students/student.model";

export type SourceRow = { row: number; data: Record<string, string>; identityConflict?: boolean };
export type ImportOptions = {
  organizationId: string; branchId: string; execute?: boolean; actorUserId?: string; opportunities?: boolean;
  fileHash: string;
};
type Person = {
  _id: Types.ObjectId; firstName: string; lastName: string; dni?: string; email?: string; phone?: string;
  contactId?: Types.ObjectId; creationKey?: string; notes?: string; isActive?: boolean;
  source?: Contact["source"]; preferences?: Contact["preferences"];
};
type Snapshot = {
  contacts: Person[]; students: Person[];
  staff: Array<{ firstName: string; lastName: string; email?: string; phone?: string }>;
  professors: Array<{ displayName: string; instagram?: string; phone?: string }>;
  classes: Array<{ _id: Types.ObjectId; name: string; disciplineIds: Types.ObjectId[] }>;
  disciplines: Array<{ _id: Types.ObjectId; name: string }>;
  opportunities: Array<{ contactId: Types.ObjectId; classId: Types.ObjectId }>;
};
export type RowStatus = "NEW" | "EXISTING" | "UPDATED" | "STUDENT" | "INCOMPLETE" | "EXCLUDED" | "CONFLICT" | "ERROR";
export type RowResult = {
  row: number; stagingId?: string; status: RowStatus; reasons: string[]; contactId?: string; studentId?: string;
  opportunityClassIds: string[]; opportunityReason?: string; changedFields?: string[];
  validationFields?: string[]; source: Record<string, string>;
};
type Prepared = { input: Contact & { creationKey: string }; username?: string; identities: string[]; discipline?: string };
type Plan = { result: RowResult; prepared?: Prepared; existing?: Person; updates?: Record<string, unknown> };
export const hash = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const norm = (text = "") => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/\s+/g, " ");
const fullName = (p: { firstName: string; lastName: string }) => norm(`${p.firstName} ${p.lastName}`);
export const normalizePhone = (phone = "") => phone.replace(/\D/g, "");
const yes = (s = "") => /^(true|si|sí|1)$/i.test(s);
const usernameOf = (s = "") => s.trim().replace(/^https?:\/\/(?:www\.)?instagram\.com\//i, "").replace(/^@/, "").replace(/\/$/, "").toLowerCase();

function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value === null || value === undefined) return "";
  // Formulas are data, never instructions; cached values may be stale, so fail closed.
  if (typeof value === "object" && ("formula" in value || "sharedFormula" in value)) throw new Error("FORMULA_CELL");
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object" && "richText" in value) return value.richText.map((r) => r.text).join("").trim();
  if (typeof value === "object" && "text" in value) return String(value.text).trim();
  return String(value).trim();
}

export async function readInstagramWorkbook(file: string): Promise<SourceRow[]> {
  const workbook = await new ExcelJS.Workbook().xlsx.readFile(file);
  const sheet = workbook.getWorksheet("01_CONTACTS");
  if (!sheet) throw new Error("MISSING_CONTACTS_SHEET");
  let headerRow = 0;
  let headers: string[] = [];
  sheet.eachRow((row, n) => {
    if (headerRow) return;
    const cells: string[] = [];
    row.eachCell((cell, c) => { cells[c] = cell.text.trim(); });
    if (cells.includes("stagingId") && cells.includes("firstName") && cells.includes("lastName")) { headerRow = n; headers = cells; }
  });
  if (!headerRow || new Set(headers.filter(Boolean)).size !== headers.filter(Boolean).length) throw new Error("INVALID_HEADERS");
  const rows: SourceRow[] = [];
  sheet.eachRow((row, n) => {
    if (n <= headerRow) return;
    const data: Record<string, string> = {};
    try { headers.forEach((key, c) => { if (key) data[key] = cellText(row.getCell(c)); }); }
    catch { data.__readError = "FORMULA_OR_UNSUPPORTED_CELL"; }
    if (Object.values(data).some(Boolean)) rows.push({ row: n, data });
  });
  // This supplementary sheet mixes identity and scheduling conflicts. Only identity blocks import.
  const conflicts = workbook.getWorksheet("04_CONFLICTS");
  const ids = new Set<string>();
  conflicts?.eachRow((row) => { if (row.getCell(4).text.trim() === "IDENTITY") ids.add(row.getCell(1).text.trim()); });
  for (const row of rows) row.identityConflict = ids.has(row.data.stagingId);
  return rows;
}

function prepare(row: SourceRow, options: ImportOptions): Plan {
  const d = row.data;
  const result: RowResult = { row: row.row, stagingId: d.stagingId || undefined, status: "NEW", reasons: [], opportunityClassIds: [], source: d };
  const stop = (status: RowStatus, reason: string): Plan => ({ result: { ...result, status, reasons: [reason] } });
  if (d.__readError) return stop("ERROR", d.__readError);
  const role = norm(d.role || d.contactType || d.exclusionReason);
  if (yes(d["preferences.doNotContact"]) || /^(NO_IMPORTABLE|EXCLUDED|SPAM|EXCLUIDO)$/i.test(d.conversationStatus || "") ||
      /^(docente|professor|teacher|personal|staff|proveedor|supplier|spam)$/.test(role) ||
      (norm(`${d.firstName} ${d.lastName}`) === "cristian suarez" && /inauguraci[oó]n/i.test(d.notes || "") && !d.discipline)) {
    return stop("EXCLUDED", "COMMERCIAL_EXCLUSION");
  }
  const missing = ["firstName", "lastName"].filter((key) => (d[key] || "").trim().length < 2);
  if (missing.length) {
    result.validationFields = missing;
    if (row.identityConflict || d.conflictType === "IDENTITY") result.reasons.push("UNRESOLVED_SOURCE_IDENTITY");
    return { result: { ...result, status: "INCOMPLETE", reasons: [...result.reasons, "NAME_OR_SURNAME_REQUIRED"] } };
  }
  if (row.identityConflict || d.conflictType === "IDENTITY" || norm(d.identitySource) === "username_only" ||
      (yes(d.requiresHumanReview) && /identidad|nombre real|persona correcta|nombre completo|nombre.*confirm|apellido.*confirm/i.test(`${d.reviewNote} ${d.notes}`))) {
    return stop("CONFLICT", "UNVERIFIED_SOURCE_IDENTITY");
  }
  const username = d.instagramUsername ? usernameOf(d.instagramUsername) : undefined;
  if (username && !/^[a-z0-9._]{1,30}$/.test(username)) return stop("ERROR", "INVALID_INSTAGRAM_USERNAME");
  const thread = d.conversationReference?.match(/instagram\.com\/direct\/t\/(\d+)/i)?.[1];
  const externalId = d["source.externalId"] || (thread ? `instagram:thread:${thread}` : username ? `instagram:user:${username}` : undefined);
  const identity = externalId || d.stagingId;
  if (!identity) return stop("ERROR", "STABLE_SOURCE_ID_REQUIRED");
  const notes = [d.notes,
    username && `Instagram: @${username}`,
    d.conversationReference && `Referencia: ${d.conversationReference}`,
    d.discipline && `Interés: ${d.discipline}`,
    d.schedule && `Horario consultado: ${d.schedule}`,
    d.firstContactDate && `Primer contacto (origen): ${d.firstContactDate}`,
    d.lastContactDate && `Último contacto (origen): ${d.lastContactDate}`,
    d.priority === "RESERVA_PENDIENTE" && "Reserva pendiente de verificación. Sin inscripción ni pago confirmado.",
    d.conflictType === "SCHEDULE" && `Conflicto horario: ${d.conflictDetail || "pendiente de verificar"}`
  ].filter(Boolean).join("\n");
  const raw = {
    branchId: options.branchId, firstName: d.firstName, lastName: d.lastName,
    ...(d.dni ? { dni: d.dni } : {}), ...(d.phone ? { phone: normalizePhone(d.phone) } : {}),
    ...(d.email ? { email: d.email.trim().toLowerCase() } : {}), notes,
    source: { platform: "INSTAGRAM", ...(externalId ? { externalId } : {}),
      ...(d["source.campaign"] ? { campaign: d["source.campaign"] } : {}),
      ...(d["source.advertisement"] ? { advertisement: d["source.advertisement"] } : {}) },
    preferences: { marketing: false, emailReminders: false },
    creationKey: `instagram:${hash(identity)}`
  };
  if (d.phone && !raw.phone) return stop("ERROR", "INVALID_PHONE");
  const parsed = contactCreateSchema.safeParse(raw);
  if (!parsed.success) return { result: { ...result, status: "ERROR", reasons: ["CONTACT_VALIDATION_FAILED"], validationFields: parsed.error.issues.map((i) => i.path.join(".")) } };
  const first = d["source.firstContactAt"] || d.firstContactDate;
  let firstContactAt: Date | undefined;
  if (first && /^\d{4}-\d{2}-\d{2}$/.test(first)) {
    const date = new Date(`${first}T00:00:00.000Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === first) firstContactAt = date;
    else return stop("ERROR", "INVALID_FIRST_CONTACT_DATE");
  } else if (first && !/^\d{4}-(0[1-9]|1[0-2])$/.test(first)) return stop("ERROR", "INVALID_FIRST_CONTACT_DATE");
  const input: Contact & { creationKey: string } = {
    ...parsed.data, organizationId: new Types.ObjectId(options.organizationId), branchId: new Types.ObjectId(options.branchId),
    source: { ...raw.source, ...(firstContactAt ? { firstContactAt } : {}) },
    preferences: { marketing: false, emailReminders: false }, isActive: true
  };
  const identities = [input.dni && `dni:${input.dni}`, input.email && `email:${input.email}`, input.phone && `phone:${input.phone}`,
    `name:${fullName(input)}`, `external:${identity}`, username && `user:${username}`, d.stagingId && `staging:${d.stagingId}`].filter((s): s is string => Boolean(s));
  return { result, prepared: { input, username, identities, discipline: d.discipline } };
}

function persistedUsername(person: Person, username: string) {
  const id = person.source?.externalId?.toLowerCase();
  if (id === username || id === `@${username}` || id === `instagram:user:${username}`) return true;
  // Only explicit persisted profile references/markers, never arbitrary occurrences in prose.
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:instagram:\\s*@|instagram\\.com/|instagramUsername["'\\s:=]+@?)${escaped}(?=[/\\s\\]"']|$)`, "i").test(person.notes || "");
}

function resolvePlan(plan: Plan, snapshot: Snapshot, options: ImportOptions): Plan {
  if (!plan.prepared) return plan;
  const p = plan.prepared, input = p.input, result = plan.result;
  const stop = (status: RowStatus, reason: string): Plan => ({ ...plan, result: { ...result, status, reasons: [reason] } });
  if (snapshot.staff.some((s) => fullName(s) === fullName(input) || (input.email && s.email?.toLowerCase() === input.email) ||
      (input.phone && normalizePhone(s.phone) === input.phone)) ||
      snapshot.professors.some((s) => norm(s.displayName) === fullName(input) || (p.username && usernameOf(s.instagram) === p.username) || (input.phone && normalizePhone(s.phone) === input.phone))) {
    return stop("EXCLUDED", "ACADEMY_STAFF_OR_PROFESSOR");
  }
  const matches = [...snapshot.contacts.map((person) => ({ person, student: false })), ...snapshot.students.map((person) => ({ person, student: true }))].filter(({ person }) =>
    (input.dni && person.dni && normalizeDni(person.dni) === input.dni) ||
    (input.email && person.email?.trim().toLowerCase() === input.email) ||
    (input.phone && normalizePhone(person.phone) === input.phone) || fullName(person) === fullName(input) ||
    person.creationKey === input.creationKey || (input.source.externalId && person.source?.platform?.toUpperCase().includes("INSTAGRAM") && person.source.externalId === input.source.externalId) ||
    (p.username && persistedUsername(person, p.username))
  );
  const groups = new Set(matches.map(({ person, student }) => String(student ? person.contactId || person._id : person._id)));
  if (matches.some((m) => m.student)) result.studentId = String(matches.find((m) => m.student)!.person._id);
  if (groups.size > 1) return stop("CONFLICT", "MULTIPLE_IDENTITIES_MATCH");
  if (matches.length) {
    const incompatible = matches.some(({ person }) => (person.dni && input.dni && normalizeDni(person.dni) !== input.dni) || fullName(person) !== fullName(input));
    if (incompatible) return stop("CONFLICT", "IDENTITY_DATA_DISAGREES");
    const proven = matches.some(({ person }) => (input.dni && person.dni && normalizeDni(person.dni) === input.dni) ||
      person.creationKey === input.creationKey || (input.source.externalId && person.source?.externalId === input.source.externalId && person.source.platform?.toUpperCase().includes("INSTAGRAM")) ||
      (p.username && persistedUsername(person, p.username)) ||
      (fullName(person) === fullName(input) && ((input.phone && normalizePhone(person.phone) === input.phone) || (input.email && person.email?.trim().toLowerCase() === input.email))));
    if (!proven) return stop("CONFLICT", "NAME_OR_SHARED_CHANNEL_REQUIRES_REVIEW");
    if (matches.some((m) => m.student)) return stop("STUDENT", "EXISTING_ACADEMIC_IDENTITY_UNCHANGED");
    const existing = matches[0].person;
    result.contactId = String(existing._id);
    if (!existing.isActive) return stop("EXISTING", "INACTIVE_CONTACT_UNCHANGED");
    const updates: Record<string, unknown> = {};
    for (const key of ["dni", "email", "phone", "notes"] as const) if (!existing[key] && input[key]) updates[key] = input[key];
    // Append only once, and never truncate either the prior notes or the imported evidence.
    const marker = p.username ? `Instagram: @${p.username}` : `Referencia: ${result.source.conversationReference || ""}`;
    if (existing.notes && !existing.notes.includes(marker) && existing.source?.externalId !== input.source.externalId) {
      const merged = `${existing.notes}\n${input.notes}`;
      if (merged.length > 1000) return stop("CONFLICT", "NOTES_CAPACITY_REQUIRES_REVIEW");
      updates.notes = merged;
    }
    for (const key of ["platform", "campaign", "advertisement", "externalId", "firstContactAt"] as const) {
      if (!existing.source?.[key] && input.source[key] !== undefined) updates[`source.${key}`] = input.source[key];
    }
    // Existing consent is never enabled or overwritten by a source workbook.
    if (!existing.preferences) updates.preferences = input.preferences;
    result.status = Object.keys(updates).length ? "UPDATED" : "EXISTING";
    result.changedFields = Object.keys(updates);
    plan = { ...plan, existing, updates };
  }
  if (!options.opportunities) { result.opportunityReason = "DISABLED"; return plan; }
  const discipline = norm(p.discipline);
  if (!discipline || /por definir|a definir|sin preferencia/.test(discipline) || /[\/|]/.test(discipline) || result.source.conflictType === "SCHEDULE") {
    result.opportunityReason = "INTEREST_OR_SCHEDULE_UNRESOLVED"; return plan;
  }
  const ids = snapshot.disciplines.filter((d) => norm(d.name) === discipline).map((d) => String(d._id));
  const classes = snapshot.classes.filter((c) => norm(c.name) === discipline || c.disciplineIds.some((id) => ids.includes(String(id))));
  if (classes.length !== 1) { result.opportunityReason = "NO_UNIQUE_EXACT_CLASS_MATCH"; return plan; }
  if (!snapshot.opportunities.some((o) => String(o.contactId) === result.contactId && String(o.classId) === String(classes[0]._id))) result.opportunityClassIds = [String(classes[0]._id)];
  else result.opportunityReason = "OPPORTUNITY_ALREADY_EXISTS";
  return plan;
}

async function snapshot(options: ImportOptions, session?: ClientSession): Promise<Snapshot> {
  const filter = { organizationId: options.organizationId };
  const personFields = "firstName lastName dni email phone contactId creationKey source notes preferences isActive";
  // Read sequentially: parallel operations on a transaction session are unsupported.
  const contacts = await ContactModel.find(filter).select(personFields).session(session ?? null).lean();
  const students = await StudentModel.find(filter).select(personFields).session(session ?? null).lean();
  const staff = await UserModel.find(filter).select("firstName lastName email phone").session(session ?? null).lean();
  const professors = await ProfessorModel.find(filter).select("displayName instagram phone").session(session ?? null).lean();
  const classes = await DanceClassModel.find({ ...filter, branchId: options.branchId, status: "ACTIVE" }).select("name disciplineIds").session(session ?? null).lean();
  const disciplines = await CatalogItemModel.find({ ...filter, type: "DISCIPLINE", isActive: true }).select("name").session(session ?? null).lean();
  const opportunities = await OpportunityModel.find(filter).select("contactId classId").session(session ?? null).lean();
  return { contacts, students, staff, professors, classes, disciplines, opportunities };
}

export async function validateDestination(options: ImportOptions, session?: ClientSession) {
  if (!await OrganizationModel.exists({ _id: options.organizationId, isActive: true }).session(session ?? null)) throw new Error("INVALID_ORGANIZATION");
  if (!await BranchModel.exists({ _id: options.branchId, organizationId: options.organizationId, isActive: true }).session(session ?? null)) throw new Error("INVALID_BRANCH");
  if (options.execute) {
    if (!options.actorUserId) throw new Error("ACTOR_REQUIRED_FOR_EXECUTE");
    const user = await UserModel.findOne({ _id: options.actorUserId, organizationId: options.organizationId, isActive: true, role: { $in: ["ADMIN", "SUPER_ADMIN"] } }).session(session ?? null);
    if (!user || (user.role !== "SUPER_ADMIN" && !user.branchIds.some((id) => String(id) === options.branchId))) throw new Error("INVALID_AUDIT_ACTOR");
  }
}

function lockKeys(p: Prepared) {
  const i = p.input;
  const identityKey = hash(JSON.stringify([i.firstName.toLocaleLowerCase("es"), i.lastName.toLocaleLowerCase("es"), i.email, i.phone]));
  return [`identity:${identityKey}`, `creation:${i.creationKey}`, ...(i.dni ? [dniLockKey(i.dni)] : []),
    ...(i.email ? [`identity:email:${hash(i.email)}`] : []), ...p.identities.map((key) => `instagram-import:${hash(key)}`)];
}

async function applyPlan(plan: Plan, options: ImportOptions, session: ClientSession): Promise<Plan> {
  if (!plan.prepared || !["NEW", "UPDATED", "EXISTING"].includes(plan.result.status) || plan.result.reasons.includes("INACTIVE_CONTACT_UNCHANGED")) return plan;
  const input = plan.prepared.input;
  let contact = plan.existing ? await ContactModel.findOne({ _id: plan.existing._id, organizationId: options.organizationId }).session(session) : new ContactModel(input);
  if (!contact) throw new Error("CONTACT_DISAPPEARED");
  await assertDniAvailable(options.organizationId, input.dni, plan.existing ? String(plan.existing._id) : undefined, session);
  if (!plan.existing) {
    // The model has a Date.now default intended for reception. Unknown historical dates stay absent.
    if (!input.source.firstContactAt) contact.set("source.firstContactAt", undefined);
  } else {
    contact.set(plan.updates || {});
    if (!plan.existing.source?.firstContactAt && !plan.updates?.["source.firstContactAt"]) contact.set("source.firstContactAt", undefined);
  }
  await contact.validate();
  if (plan.result.status !== "EXISTING") {
    await contact.save({ session });
    await AuditLogModel.create([{
      organizationId: options.organizationId, actorUserId: options.actorUserId,
      action: plan.existing ? "CONTACT_UPDATED" : "CONTACT_CREATED", entityType: "Contact", entityId: contact._id,
      metadata: { platform: "INSTAGRAM", importer: "instagram-v1", fileHash: options.fileHash, row: plan.result.row,
        creationKey: input.creationKey, changedFields: plan.result.changedFields }
    }], { session });
  }
  plan.result.contactId = String(contact._id);
  const generated: string[] = [];
  for (const classId of plan.result.opportunityClassIds) {
    if (!await DanceClassModel.exists({ _id: classId, organizationId: options.organizationId, branchId: options.branchId, status: "ACTIVE" }).session(session)) throw new Error("CLASS_UNAVAILABLE");
    const existing = await OpportunityModel.findOne({ organizationId: options.organizationId, contactId: contact._id, classId }).session(session);
    if (existing) continue;
    const [opportunity] = await OpportunityModel.create([{
      organizationId: options.organizationId, contactId: contact._id, classId, status: "OPEN", notes: input.notes
    }], { session });
    await AuditLogModel.create([{
      organizationId: options.organizationId, actorUserId: options.actorUserId, action: "OPPORTUNITY_UPDATED",
      entityType: "Opportunity", entityId: opportunity._id,
      metadata: { status: "OPEN", importer: "instagram-v1", fileHash: options.fileHash, row: plan.result.row }
    }], { session });
    generated.push(classId);
  }
  plan.result.opportunityClassIds = generated;
  return plan;
}

export function summarize(rows: RowResult[]) {
  const count = (status: RowStatus) => rows.filter((r) => r.status === status).length;
  return { processed: rows.length, newContacts: count("NEW"), existingContacts: count("EXISTING") + count("UPDATED"),
    updatedContacts: count("UPDATED"), existingStudents: rows.filter((r) => r.studentId).length,
    opportunities: rows.reduce((n, r) => n + r.opportunityClassIds.length, 0), incomplete: count("INCOMPLETE"),
    excluded: count("EXCLUDED"), identityConflicts: count("CONFLICT"), errors: count("ERROR"),
    skipped: rows.filter((r) => ["STUDENT", "INCOMPLETE", "EXCLUDED", "CONFLICT", "ERROR"].includes(r.status)).length };
}

export async function importInstagramRows(rows: SourceRow[], options: ImportOptions) {
  await validateDestination(options);
  const prepared = rows.map((row) => prepare(row, options));
  // Flag every participant before any writes, including the first row of an ambiguous pair.
  const owners = new Map<string, number[]>();
  prepared.forEach((p, n) => {
    const d = rows[n].data;
    const keys = new Set([...(p.prepared?.identities || []),
      ...(d.instagramUsername ? [`user:${usernameOf(d.instagramUsername)}`] : []),
      ...(d["source.externalId"] ? [`external:${d["source.externalId"]}`] : []),
      ...(d.dni ? [`dni:${normalizeDni(d.dni)}`] : []),
      ...(d.email ? [`email:${d.email.trim().toLowerCase()}`] : []),
      ...(d.phone && normalizePhone(d.phone) ? [`phone:${normalizePhone(d.phone)}`] : [])]);
    keys.forEach((key) => owners.set(key, [...(owners.get(key) || []), n]));
  });
  const conflicts = new Set([...owners.values()].filter((indexes) => indexes.length > 1).flat());
  const results: RowResult[] = [];
  const drySnapshot = options.execute ? undefined : await snapshot(options);
  for (let n = 0; n < prepared.length; n++) {
    const initial = prepared[n];
    if (conflicts.has(n) && initial.prepared) { results.push({ ...initial.result, status: "CONFLICT", reasons: ["DUPLICATE_IDENTITY_WITHIN_WORKBOOK"] }); continue; }
    if (!initial.prepared) { results.push(initial.result); continue; }
    try {
      let plan: Plan;
      if (options.execute) {
        const before = resolvePlan({ ...initial, result: structuredClone(initial.result) }, await snapshot(options), options);
        const keys = [...lockKeys(initial.prepared), ...(before.result.contactId ? [`contact:${before.result.contactId}`] : [])];
        await ensureLocks(options.organizationId, keys);
        plan = await withRequiredTransaction(async (session) => {
          await touchLocks(options.organizationId, keys, session);
          await validateDestination(options, session);
          // Clone because MongoDB may rerun the callback after a write conflict.
          const fresh: Plan = { ...initial, result: structuredClone(initial.result) };
          const resolved = resolvePlan(fresh, await snapshot(options, session), options);
          if (resolved.result.contactId) await touchLocks(options.organizationId, [`contact:${resolved.result.contactId}`], session);
          return applyPlan(resolved, options, session);
        });
      } else {
        plan = resolvePlan(initial, drySnapshot!, options);
        if (["NEW", "UPDATED"].includes(plan.result.status)) {
          const doc = new ContactModel(plan.existing ? { ...plan.existing } : plan.prepared!.input);
          if (plan.updates) doc.set(plan.updates);
          if (!plan.existing && !plan.prepared!.input.source.firstContactAt) doc.set("source.firstContactAt", undefined);
          await doc.validate();
        }
      }
      results.push(plan.result);
    } catch (error) {
      const e = error as { code?: number | string; name?: string };
      results.push({ ...initial.result, status: "ERROR", opportunityClassIds: [], reasons: [e.code === 11000 ? "CONCURRENT_DUPLICATE_RETRY_REQUIRED" : e.code === "TRANSACTIONS_REQUIRED" ? "TRANSACTIONS_REQUIRED" : "ROW_TRANSACTION_OR_VALIDATION_FAILED"] });
    }
  }
  return { mode: options.execute ? "EXECUTE" : "DRY_RUN", organizationId: options.organizationId, branchId: options.branchId,
    fileHash: options.fileHash, generatedAt: new Date().toISOString(), summary: summarize(results), rows: results };
}
