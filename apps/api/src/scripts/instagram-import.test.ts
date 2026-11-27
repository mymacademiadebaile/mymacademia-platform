import ExcelJS from "exceljs";
import mongoose, { Types } from "mongoose";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startReplicaSet } from "../test/mongo";
import { AuditLogModel } from "../modules/audit/audit-log.model";
import { UserModel } from "../modules/auth/user.model";
import { DanceClassModel } from "../modules/classes/class.model";
import { CatalogItemModel } from "../modules/catalogs/catalog.model";
import { ContactModel } from "../modules/contacts/contact.model";
import { OpportunityModel } from "../modules/contacts/opportunity.model";
import { BranchModel } from "../modules/core/branch.model";
import { OrganizationModel } from "../modules/core/organization.model";
import { StudentModel } from "../modules/students/student.model";
import { ResourceLockModel } from "../modules/scheduling/resource-lock.model";
import { importInstagramRows, readInstagramWorkbook, type ImportOptions, type SourceRow } from "./instagram-import";
import { parseImportArgs } from "./import-instagram-contacts";

let database: Awaited<ReturnType<typeof startReplicaSet>>;
let options: ImportOptions;
let directory: string;
const row = (data: Record<string, string> = {}, n = 5): SourceRow => ({ row: n, data: {
  stagingId: `test-${n}`, firstName: "Tamara", lastName: "Ledesma", instagramUsername: "ledesmata",
  identitySource: "NAME_IN_CONVERSATION", conversationReference: "https://www.instagram.com/ledesmata/", ...data
} });
const execute = (rows = [row()], overrides: Partial<ImportOptions> = {}) => importInstagramRows(rows, { ...options, execute: true, ...overrides });
const contact = (data: Record<string, unknown> = {}) => ContactModel.create({ organizationId: options.organizationId, branchId: options.branchId, firstName: "Tamara", lastName: "Ledesma", ...data });

beforeAll(async () => {
  database = await startReplicaSet();
  directory = await mkdtemp(join(tmpdir(), "instagram-import-test-"));
  const organizationId = String((await OrganizationModel.create({ name: "Import test", slug: "instagram-import-test" }))._id);
  const branchId = String((await BranchModel.create({ organizationId, name: "Centro" }))._id);
  const actorUserId = String((await UserModel.create({ organizationId, branchIds: [branchId], firstName: "Admin", lastName: "Test", email: "admin@example.test", passwordHash: "unused", role: "ADMIN" }))._id);
  options = { organizationId, branchId, actorUserId, fileHash: "test-file-hash" };
}, 120000);

beforeEach(async () => {
  for (const model of [ContactModel, StudentModel, OpportunityModel, AuditLogModel, DanceClassModel, CatalogItemModel, ResourceLockModel]) await model.deleteMany({});
});
afterAll(async () => { await database?.stop(); if (directory) await rm(directory, { recursive: true, force: true }); });

describe("Instagram contact import", () => {
  it("defaults to dry-run and performs no writes, including locks and audit", async () => {
    const before = await mongoose.connection.db!.listCollections().toArray();
    const report = await importInstagramRows([row()], options);
    expect(report.mode).toBe("DRY_RUN");
    expect(report.summary.newContacts).toBe(1);
    for (const model of [ContactModel, StudentModel, OpportunityModel, AuditLogModel, ResourceLockModel]) expect(await model.countDocuments()).toBe(0);
    expect(await mongoose.connection.db!.listCollections().toArray()).toEqual(before);
  });

  it("creates a prospect, normalizes verified DNI/phone, preserves metadata and remains idempotent", async () => {
    const input = row({ dni: "030.123.456", phone: "+54 (221) 555-1234", email: "TAMARA@example.test",
      firstContactDate: "2026-11-13", "source.campaign": "Original", "source.advertisement": "Anuncio",
      "preferences.marketing": "TRUE", "preferences.emailReminders": "TRUE" });
    const first = await execute([input]);
    expect(first.summary).toMatchObject({ newContacts: 1, errors: 0 });
    const saved = await ContactModel.findOne().lean();
    expect(saved).toMatchObject({ firstName: "Tamara", lastName: "Ledesma", dni: "30123456", phone: "542215551234", email: "tamara@example.test",
      preferences: { marketing: false, emailReminders: false }, source: { platform: "INSTAGRAM", externalId: "instagram:user:ledesmata", campaign: "Original", advertisement: "Anuncio", firstContactAt: new Date("2026-11-13") } });
    expect(saved?.notes).toContain("Instagram: @ledesmata");
    expect(saved?.creationKey).toMatch(/^instagram:[a-f0-9]{64}$/);
    const second = await execute([input]);
    expect(second.summary).toMatchObject({ newContacts: 0, existingContacts: 1, updatedContacts: 0 });
    expect(await ContactModel.countDocuments()).toBe(1);
    expect(await AuditLogModel.countDocuments()).toBe(1);
    expect(await StudentModel.countDocuments()).toBe(0);
  });

  it("leaves unknown optional values and month-only dates absent", async () => {
    expect((await execute([row({ firstContactDate: "2026-11" })])).summary.errors).toBe(0);
    const saved = await ContactModel.findOne().lean();
    for (const key of ["dni", "phone", "email"] as const) expect(saved?.[key]).toBeUndefined();
    expect(saved?.source.firstContactAt).toBeUndefined();
    expect(saved?.notes).toContain("2026-11");
  });

  it("reports incomplete names and unverified identities without inventing values", async () => {
    const report = await execute([row({ lastName: "R" }), row({ instagramUsername: "other", identitySource: "USERNAME_ONLY" }, 6)]);
    expect(report.rows.map((r) => r.status)).toEqual(["INCOMPLETE", "CONFLICT"]);
    expect(await ContactModel.countDocuments()).toBe(0);
  });

  it("excludes commercial do-not-contact, suppliers, staff and the inauguration conversation", async () => {
    const report = await execute([row({ "preferences.doNotContact": "TRUE" }), row({ role: "supplier" }, 6),
      row({ firstName: "Cristian", lastName: "Suarez", instagramUsername: "cristianjsuarez30", notes: "Conversación sobre inauguración" }, 7),
      row({ firstName: "Admin", lastName: "Test", instagramUsername: "admin_test" }, 8)]);
    expect(report.summary.excluded).toBe(4);
    expect(await ContactModel.countDocuments()).toBe(0);
  });

  it("detects a legacy student without creating a contact or changing the student", async () => {
    const student = await StudentModel.create({ organizationId: options.organizationId, branchId: options.branchId, firstName: "Tamara", lastName: "Ledesma", phone: "221 555-1234" });
    const before = await StudentModel.findById(student._id).lean();
    const report = await execute([row({ phone: "2215551234" })], { opportunities: true });
    expect(report.rows[0].status).toBe("STUDENT");
    expect(report.summary.existingStudents).toBe(1);
    expect(await ContactModel.countDocuments()).toBe(0);
    expect(await StudentModel.findById(student._id).lean()).toEqual(before);
    expect(await OpportunityModel.countDocuments()).toBe(0);
  });

  it("treats a linked contact/student as one academic identity", async () => {
    const c = await contact({ dni: "30123456" });
    await StudentModel.create({ _id: c._id, contactId: c._id, organizationId: options.organizationId, branchId: options.branchId, firstName: "Tamara", lastName: "Ledesma", dni: "30123456" });
    expect((await execute([row({ dni: "30123456" })])).rows[0].status).toBe("STUDENT");
  });

  it("does not merge name-only matches or shared family channels", async () => {
    await contact();
    expect((await execute()).rows[0].reasons).toContain("NAME_OR_SHARED_CHANNEL_REQUIRES_REVIEW");
    await ContactModel.deleteMany({});
    await contact({ firstName: "Otra", phone: "2215551234" });
    expect((await execute([row({ phone: "2215551234" })])).rows[0].status).toBe("CONFLICT");
  });

  it("does not join identities when DNI and email identify different people", async () => {
    await contact({ dni: "30123456" });
    await contact({ firstName: "Otra", email: "family@example.test" });
    const report = await execute([row({ dni: "30123456", email: "family@example.test" })]);
    expect(report.rows[0].reasons).toContain("MULTIPLE_IDENTITIES_MATCH");
    expect(await ContactModel.countDocuments()).toBe(2);
  });

  it("fills missing verified fields and preserves existing values and consent", async () => {
    const c = await contact({ source: { platform: "INSTAGRAM", externalId: "instagram:user:ledesmata" }, email: "current@example.test", preferences: { marketing: true, emailReminders: true } });
    const report = await execute([row({ phone: "2215551234", email: "source@example.test" })]);
    expect(report.rows[0].status).toBe("UPDATED");
    const updated = await ContactModel.findById(c._id).lean();
    expect(updated).toMatchObject({ email: "current@example.test", phone: "2215551234", preferences: { marketing: true, emailReminders: true } });
    expect((await execute([row({ phone: "2215551234", email: "source@example.test" })])).summary.updatedContacts).toBe(0);
  });

  it("recognizes persisted usernames and does not mistake similar usernames for a match", async () => {
    const c = await contact({ notes: "Instagram: @ledesmata\nDato previo" });
    expect((await execute()).rows[0].contactId).toBe(String(c._id));
    await ContactModel.deleteMany({});
    await contact({ firstName: "Otra", notes: "Instagram: @ledesmata2" });
    expect((await execute()).rows[0].status).toBe("NEW");
  });

  it("blocks both rows of an identity collision before the first insert", async () => {
    const report = await execute([row(), row({ firstName: "Otra" }, 6)]);
    expect(report.rows.every((r) => r.status === "CONFLICT")).toBe(true);
    expect(await ContactModel.countDocuments()).toBe(0);
  });

  it("blocks a valid row that shares an identifier with an excluded row", async () => {
    const report = await execute([row(), row({ "preferences.doNotContact": "TRUE" }, 6)]);
    expect(report.rows.map((r) => r.status)).toEqual(["CONFLICT", "EXCLUDED"]);
    expect(await ContactModel.countDocuments()).toBe(0);
  });

  it("serializes concurrent imports without duplicating the contact or its audit", async () => {
    const reports = await Promise.all([execute(), execute()]);
    expect(reports.reduce((n, r) => n + r.summary.newContacts, 0)).toBe(1);
    expect(reports.every((r) => r.summary.errors === 0)).toBe(true);
    expect(await ContactModel.countDocuments()).toBe(1);
    expect(await AuditLogModel.countDocuments()).toBe(1);
  });

  it("does not modify academic or financial records", async () => {
    const collections = ["students", "enrollments", "trialbookings", "classattendances", "payments", "trialbenefits", "checkincredentials"];
    const db = mongoose.connection.db!;
    for (const collection of collections) await db.collection(collection).insertOne({ _id: new Types.ObjectId(), sentinel: "unchanged", organizationId: new Types.ObjectId() });
    const before = await Promise.all(collections.map((c) => db.collection(c).find().toArray()));
    expect((await execute()).summary.newContacts).toBe(1);
    expect(await Promise.all(collections.map((c) => db.collection(c).find().toArray()))).toEqual(before);
    for (const collection of collections) await db.collection(collection).deleteMany({ sentinel: "unchanged" });
  });

  it("does not manufacture a historical timestamp when updating a legacy contact", async () => {
    const id = new Types.ObjectId();
    await ContactModel.collection.insertOne({ _id: id, organizationId: new Types.ObjectId(options.organizationId), branchId: new Types.ObjectId(options.branchId),
      firstName: "Tamara", lastName: "Ledesma", source: { platform: "INSTAGRAM", externalId: "instagram:user:ledesmata" }, isActive: true });
    expect((await execute()).summary.updatedContacts).toBe(1);
    expect((await ContactModel.collection.findOne({ _id: id }))?.source.firstContactAt).toBeUndefined();
    expect((await ContactModel.collection.findOne({ _id: id }))?.preferences).toEqual({ marketing: false, emailReminders: false });
  });

  it("creates only OPEN opportunities for a unique existing class and preserves pending reservation", async () => {
    const dance = await DanceClassModel.create({ organizationId: options.organizationId, branchId: options.branchId, name: "Bachata Principiante", capacity: 10 });
    const input = row({ discipline: "Bachata Principiante", priority: "RESERVA_PENDIENTE", notes: "Reserva pendiente de verificación" });
    expect((await execute([input], { opportunities: true })).summary.opportunities).toBe(1);
    expect(await OpportunityModel.findOne().lean()).toMatchObject({ classId: dance._id, status: "OPEN" });
    expect((await execute([input], { opportunities: true })).summary.opportunities).toBe(0);
    const allowed = new Set(["contacts", "opportunities", "auditlogs", "resourcelocks", "organizations", "branches", "users", "danceclasses", "catalogitems", "students", "professors"]);
    for (const c of await mongoose.connection.db!.listCollections().toArray()) {
      if (!allowed.has(c.name)) expect(await mongoose.connection.db!.collection(c.name).countDocuments()).toBe(0);
    }
    expect(await StudentModel.countDocuments()).toBe(0);
  });

  it("keeps ambiguous class interest in notes and creates no classes", async () => {
    const d = await CatalogItemModel.create({ organizationId: options.organizationId, type: "DISCIPLINE", name: "Salsa", normalizedName: "salsa" });
    for (const name of ["Salsa inicial", "Salsa avanzado"]) await DanceClassModel.create({ organizationId: options.organizationId, branchId: options.branchId, name, disciplineIds: [d._id], capacity: 10 });
    const report = await execute([row({ discipline: "Salsa" })], { opportunities: true });
    expect(report.summary.opportunities).toBe(0);
    expect(report.rows[0].opportunityReason).toBe("NO_UNIQUE_EXACT_CLASS_MATCH");
    expect((await ContactModel.findOne())?.notes).toContain("Interés: Salsa");
    expect(await DanceClassModel.countDocuments()).toBe(2);
  });

  it("rolls back the contact if the transactional audit fails", async () => {
    const { vi } = await import("vitest");
    const spy = vi.spyOn(AuditLogModel, "create").mockRejectedValueOnce(new Error("test failure"));
    try {
      expect((await execute()).summary.errors).toBe(1);
      expect(await ContactModel.countDocuments()).toBe(0);
      expect(await OpportunityModel.countDocuments()).toBe(0);
    } finally { spy.mockRestore(); }
  });

  it("isolates row errors, rejects malformed optional data and never truncates notes", async () => {
    const report = await execute([row({ dni: "ABC" }), row({ firstName: "Ana", lastName: "Otra", instagramUsername: "otra", notes: "a".repeat(1001) }, 6),
      row({ firstName: "Rosa", lastName: "Valida", instagramUsername: "rosa", email: "bad" }, 7),
      row({ firstName: "Rosa", lastName: "Valida", instagramUsername: "rosa_ok" }, 8)]);
    expect(report.summary).toMatchObject({ errors: 3, newContacts: 1 });
    expect(await ContactModel.countDocuments()).toBe(1);
  });

  it("enforces destination organization, active branch and real audit actor", async () => {
    await expect(execute([row()], { actorUserId: String(new Types.ObjectId()) })).rejects.toThrow("INVALID_AUDIT_ACTOR");
    await expect(execute([row()], { branchId: String(new Types.ObjectId()) })).rejects.toThrow("INVALID_BRANCH");
    expect(await ContactModel.countDocuments()).toBe(0);
  });

  it("reads the actual workbook layout, retains source data and uses supplementary identity conflicts", async () => {
    const w = new ExcelJS.Workbook();
    const s = w.addWorksheet("01_CONTACTS");
    s.addRow(["title"]); s.addRow(["summary"]); s.addRow(["preamble data"]);
    s.addRow(["stagingId", "firstName", "lastName", "instagramUsername"]);
    s.addRow(["test-5", "Tamara", "Ledesma", "ledesmata"]);
    const c = w.addWorksheet("04_CONFLICTS"); c.addRow(["test-5", "", "", "IDENTITY"]);
    const path = join(directory, "fixture.xlsx"); await w.xlsx.writeFile(path);
    const rows = await readInstagramWorkbook(path);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ row: 5, identityConflict: true, data: { firstName: "Tamara" } });
    expect((await execute(rows)).rows[0].status).toBe("CONFLICT");
  });

  it("requires an explicit execute flag and audit actor, rejecting unknown CLI switches", () => {
    const base = ["--file", "source.xlsx", "--organization", options.organizationId, "--branch", options.branchId];
    expect(parseImportArgs(base)).toMatchObject({ execute: false });
    expect(() => parseImportArgs([...base, "--execute"])).toThrow("EXECUTE_REQUIRES");
    expect(() => parseImportArgs([...base, "--execute", "--dry-run"])).toThrow("MUTUALLY_EXCLUSIVE");
    expect(() => parseImportArgs([...base, "--apply"])).toThrow();
  });
});
