import { ADJUSTMENT_TYPES, CHARGE_KINDS, COLLECTION_METHODS, MID_MONTH_POLICIES } from "@mym/shared";
import { Router } from "express";
import multer from "multer";
import PDFDocument from "pdfkit";
import { Types, type HydratedDocument } from "mongoose";
import { z } from "zod";
import {
  academyDateOf,
  academyNow,
  daysBetween,
  periodOf,
  PERIOD_PATTERN
} from "../../common/dates";
import { AppError } from "../../common/http/app-error";
import { toCents, toPesos } from "../../common/money";
import { withTransaction } from "../../common/transaction";
import { AuditLogModel } from "../audit/audit-log.model";
import { chargeState, studentBalances } from "../billing/balance-service";
import {
  createManualCharge,
  createMonthlyChargeForEnrollment,
  ensureClassCharge,
  generateMonthlyCharges,
  planMonthlyCharge,
  priceCents,
  voidCharge
} from "../billing/charge-service";
import { ChargeModel, type Charge } from "../billing/charge.model";
import { applyAdjustment, applyCredit, refundCollection, registerCollection, voidCollection } from "../billing/collection-service";
import { availableCreditCents, CollectionModel, type Collection } from "../billing/collection.model";
import { hasMonthlyCoverage } from "../billing/coverage-service";
import { FinancialAdjustmentModel } from "../billing/financial-adjustment.model";
import type { ChargeView } from "../billing/legacy-adapter";
import { MigrationIssueModel } from "../billing/migration-issue.model";
import { sendDebtReminder } from "../notifications/debt-reminder-service";
import { PaymentAllocationModel } from "../billing/payment-allocation.model";
import { RefundModel } from "../billing/refund.model";
import { DanceClassModel } from "../classes/class.model";
import { OrganizationModel } from "../core/organization.model";
import { EnrollmentModel } from "../enrollments/enrollment.model";
import { billingModeOn } from "../enrollments/enrollment-validity";
import { ClassSessionModel } from "../sessions/class-session.model";
import { StudentModel } from "../students/student.model";
import { confirmCollectionProofUpload, privateAssetUrl, signCollectionProofUpload, uploadPrivateBuffer } from "../../services/cloudinary";
import { mailFailureMessage, sendEmail } from "../../services/mailer";
import { NotificationLogModel } from "../notifications/notification-log.model";
import { duplicateChargeError, loadChargeContext } from "../payments/payment-charge";
import { ensureReceiptSequence } from "../payments/sequence.model";
import { formatReceiptMoney, receiptPdfBuffer, writeReceiptPdf, type ReceiptData } from "../payments/receipt-pdf";
import { calendarDateSchema, objectIdSchema, receivedAtInputSchema } from "./admin.schemas";
import { quotePromotion, recordPromotionAdjustment } from "../promotions/promotion-service";
import { PromotionModel } from "../promotions/promotion.model";

const periodSchema = z.string().regex(PERIOD_PATTERN, "El período debe tener formato YYYY-MM");
/** Pesos with at most two decimals, converted to integer cents. */
const moneySchema = z
  .number()
  .positive()
  .max(100_000_000)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "Usá como máximo dos decimales")
  .transform(toCents);

const actorOf = (request: Express.Request) => ({
  organizationId: request.auth!.organizationId,
  userId: request.auth!.userId
});

async function assertSessionPromotionRequiresSession(input: {
  organizationId: string;
  classId: string;
  studentId: string;
  enrollment?: { priceOverride?: { perClassCents?: number } } | null;
  serviceDate: string;
  amountCents: number;
}) {
  const promotions = await PromotionModel.find({
    organizationId: input.organizationId, classId: input.classId, appliesTo: { $in: ["CLASS_FEE", "BOTH"] },
    sessionId: { $exists: true }, benefitFrom: { $lte: input.serviceDate }, benefitTo: { $gte: input.serviceDate }
  }).select("_id sessionId").lean();
  for (const promotion of promotions) {
    const quote = await quotePromotion({
      organizationId: input.organizationId, classId: input.classId, studentId: input.studentId,
      enrollment: input.enrollment, kind: "CLASS_FEE", period: periodOf(input.serviceDate),
      serviceDate: input.serviceDate, sessionId: promotion.sessionId, amountCents: input.amountCents
    });
    if (quote && String(quote.promotionId) === String(promotion._id)) {
      throw new AppError(409, "Esta promoción corresponde a una sesión concreta. Registrá el cargo desde Clase del día", "PROMOTION_SESSION_ONLY");
    }
  }
}

/** API view of a charge: amounts in pesos plus its state today. */
function presentCharge(charge: ChargeView & Partial<Pick<Charge, "origin" | "joinPolicy" | "voidReason" | "promotionName" | "promotionDiscountCents">>, today = academyNow().date) {
  const state = chargeState(charge, today);
  return {
    id: String(charge._id),
    legacy: Boolean(charge.legacy),
    studentId: String(charge.studentId),
    classId: charge.classId ? String(charge.classId) : null,
    enrollmentId: charge.enrollmentId ? String(charge.enrollmentId) : null,
    kind: charge.kind,
    period: charge.period,
    sessionId: charge.sessionId ? String(charge.sessionId) : null,
    serviceDate: charge.serviceDate ?? null,
    concept: charge.concept,
    dueDate: charge.dueDate,
    listAmount: toPesos(charge.listCents),
    amount: toPesos(charge.amountCents),
    adjustments: toPesos(charge.adjustmentsCents ?? 0),
    owed: toPesos(state.owedCents),
    paid: toPesos(state.paidCents),
    balance: toPesos(state.balanceCents),
    status: state.status,
    overdue: state.overdue,
    origin: charge.origin ?? (charge.legacy ? "MIGRATED" : "MANUAL"),
    joinPolicy: charge.joinPolicy ?? null,
    promotionName: charge.promotionName ?? null,
    promotionDiscount: toPesos(charge.promotionDiscountCents ?? 0),
    voidReason: charge.voidReason ?? null,
    legacyPaymentId: charge.legacyPaymentId ? String(charge.legacyPaymentId) : charge.legacy ? String(charge._id) : null,
    createdAt: charge.createdAt
  };
}

function presentCollection(collection: Collection & { _id: Types.ObjectId }) {
  return {
    id: String(collection._id),
    studentId: String(collection.studentId),
    receivedAt: collection.receivedAt,
    accountingDate: collection.accountingDate,
    method: collection.method,
    amount: toPesos(collection.amountCents),
    allocated: toPesos(collection.allocatedCents),
    refunded: toPesos(collection.refundedCents),
    credit: collection.voidedAt ? 0 : toPesos(availableCreditCents(collection)),
    receiptNumber: collection.receiptNumber ?? null,
    notes: collection.notes ?? null,
    hasProof: Boolean(collection.proof?.publicId || collection.legacyProofUrl),
    voided: Boolean(collection.voidedAt),
    voidedAt: collection.voidedAt ?? null,
    voidReason: collection.voidReason ?? null,
    sessionId: collection.sessionId ? String(collection.sessionId) : null,
    legacyPaymentId: collection.legacyPaymentId ? String(collection.legacyPaymentId) : null
  };
}

export const adminBillingRouter = Router();

/* ----------------------------------------------------------------------------------------- */
/* Settings                                                                                  */
/* ----------------------------------------------------------------------------------------- */

adminBillingRouter.get("/settings", async (request, response, next) => {
  try {
    const organization = await OrganizationModel.findById(request.auth!.organizationId).select("billing").lean();
    response.json({
      monthlyDueDay: organization?.billing?.monthlyDueDay ?? 10,
      midMonthPolicy: organization?.billing?.midMonthPolicy ?? "ASK"
    });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.patch("/settings", async (request, response, next) => {
  try {
    const input = z
      .object({
        monthlyDueDay: z.number().int().min(1).max(28).optional(),
        midMonthPolicy: z.enum(["ASK", ...MID_MONTH_POLICIES]).optional()
      })
      .parse(request.body);
    const organizationId = request.auth!.organizationId;
    const set: Record<string, unknown> = {};
    if (input.monthlyDueDay !== undefined) set["billing.monthlyDueDay"] = input.monthlyDueDay;
    if (input.midMonthPolicy !== undefined) set["billing.midMonthPolicy"] = input.midMonthPolicy;
    await OrganizationModel.updateOne({ _id: organizationId }, { $set: set });
    await AuditLogModel.create({ organizationId, actorUserId: request.auth!.userId, action: "BILLING_SETTINGS_UPDATED", entityType: "Organization", entityId: new Types.ObjectId(organizationId), metadata: input });
    const organization = await OrganizationModel.findById(organizationId).select("billing").lean();
    response.json({ monthlyDueDay: organization?.billing?.monthlyDueDay ?? 10, midMonthPolicy: organization?.billing?.midMonthPolicy ?? "ASK" });
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Charges                                                                                   */
/* ----------------------------------------------------------------------------------------- */

const chargeListSchema = z.object({
  studentId: objectIdSchema.optional(),
  classId: objectIdSchema.optional(),
  period: periodSchema.optional(),
  kind: z.enum(CHARGE_KINDS).optional(),
  status: z.enum(["OPEN", "PAID", "VOID", "OVERDUE", "PARTIAL", "PENDING"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50)
});

adminBillingRouter.get("/charges", async (request, response, next) => {
  try {
    const query = chargeListSchema.parse(request.query);
    const organizationId = request.auth!.organizationId;
    const today = academyNow().date;

    // A monthly enrollment continues until it is explicitly ended. Opening the current month's
    // pending-payments view is the only moment we materialize its monthly obligation; no cron
    // creates charges in advance or for a month the academy has not opened yet.
    if (query.period === periodOf(today)) {
      await generateMonthlyCharges(actorOf(request), query.period);
    }

    const filter: Record<string, unknown> = { organizationId };
    if (query.studentId) filter.studentId = new Types.ObjectId(query.studentId);
    if (query.classId) filter.classId = new Types.ObjectId(query.classId);
    if (query.period) filter.period = query.period;
    if (query.kind) filter.kind = query.kind;
    if (query.status === "VOID" || query.status === "PAID") filter.status = query.status;
    if (query.status === "OPEN" || query.status === "PENDING" || query.status === "PARTIAL") filter.status = "OPEN";
    if (query.status === "OVERDUE") Object.assign(filter, { status: "OPEN", dueDate: { $lt: today } });

    const charges = await ChargeModel.find(filter).sort({ dueDate: -1, createdAt: -1 }).lean<ChargeView[]>();
    let items = charges.map((item) => presentCharge(item, today));
    if (query.status) {
      items = items.filter((item) =>
        query.status === "OPEN" ? ["PENDING", "PARTIAL", "OVERDUE"].includes(item.status) : item.status === query.status
      );
    }
    items.sort((a, b) => b.dueDate.localeCompare(a.dueDate));

    const studentIds = [...new Set(items.map((item) => item.studentId))];
    const classIds = [...new Set(items.map((item) => item.classId).filter(Boolean))];
    const [students, classes] = await Promise.all([
      StudentModel.find({ organizationId, _id: { $in: studentIds } }).select("firstName lastName isActive").lean(),
      DanceClassModel.find({ organizationId, _id: { $in: classIds } }).select("name").lean()
    ]);
    const studentById = new Map(students.map((item) => [String(item._id), item]));
    const classById = new Map(classes.map((item) => [String(item._id), item]));
    const page = items.slice((query.page - 1) * query.limit, query.page * query.limit).map((item) => {
      const student = studentById.get(item.studentId);
      return {
        ...item,
        student: student ? { id: item.studentId, firstName: student.firstName, lastName: student.lastName, isActive: student.isActive } : null,
        className: item.classId ? classById.get(item.classId)?.name ?? null : null
      };
    });

    response.json({ items: page, total: items.length, page: query.page, limit: query.limit });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/charges", async (request, response, next) => {
  try {
    const input = z
      .object({
        studentId: objectIdSchema,
        classId: objectIdSchema.optional(),
        kind: z.enum(CHARGE_KINDS),
        period: periodSchema,
        serviceDate: calendarDateSchema.optional(),
        concept: z.string().trim().min(2).max(160),
        amount: moneySchema,
        dueDate: calendarDateSchema,
        notes: z.string().trim().max(1000).optional()
      })
      .parse(request.body);
    const organizationId = request.auth!.organizationId;
    // Inactive students may still owe: past obligations can be registered for them.
    const student = await StudentModel.findOne({ _id: input.studentId, organizationId }).lean();
    if (!student) throw new AppError(404, "Alumno no encontrado", "STUDENT_NOT_FOUND");
    if (input.classId && !(await DanceClassModel.exists({ _id: input.classId, organizationId }))) {
      throw new AppError(404, "Clase no encontrada", "CLASS_NOT_FOUND");
    }
    if (input.kind !== "OTHER" && !input.classId) throw new AppError(422, "Indicá la clase", "CLASS_REQUIRED");
    if (input.kind === "CLASS_FEE" && !input.serviceDate) throw new AppError(422, "Indicá la fecha de la clase", "SERVICE_DATE_REQUIRED");
    if (input.serviceDate && periodOf(input.serviceDate) !== input.period) {
      throw new AppError(422, "El período no coincide con la fecha de la clase", "INVALID_PERIOD");
    }
    if (input.kind === "CLASS_FEE" && input.classId) {
      const enrollment = await EnrollmentModel.findOne({ organizationId, classId: input.classId, studentId: input.studentId }).lean();
      await assertSessionPromotionRequiresSession({
        organizationId, classId: input.classId, studentId: input.studentId,
        enrollment, serviceDate: input.serviceDate!, amountCents: input.amount
      });
    }
    const charge = await withTransaction((dbSession) => createManualCharge(
      actorOf(request),
      { ...input, amountCents: input.amount, applyPromotions: input.kind !== "OTHER" },
      student.branchId,
      dbSession
    ));
    response.status(201).json(presentCharge(charge.toObject()));
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/charges/:id/void", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(request.body);
    const charge = await voidCharge(actorOf(request), id, reason);
    response.json(presentCharge(charge.toObject()));
  } catch (error) {
    next(error);
  }
});

/** Reminder email for one open charge (same email and log as the legacy payment reminder). */
adminBillingRouter.post("/charges/:id/remind", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const organizationId = request.auth!.organizationId;
    const charge = await ChargeModel.findOne({ _id: id, organizationId, status: "OPEN", balanceCents: { $gt: 0 } });
    if (!charge) throw new AppError(404, "Cuota pendiente no encontrada", "PAYMENT_NOT_FOUND");

    const result = await sendDebtReminder(actorOf(request), String(charge.studentId), `charge:${id}:${academyNow().date}`, { chargeId: id });
    response.json({ ok: result.status === "SENT", ...result });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/charges/:id/adjustments", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const input = z
      .object({
        type: z.enum(ADJUSTMENT_TYPES),
        amount: moneySchema,
        reason: z.string().trim().min(3).max(500),
        sourceChargeIds: z.array(objectIdSchema).max(60).optional()
      })
      .parse(request.body);
    const adjustment = await applyAdjustment(actorOf(request), {
      chargeId: id,
      type: input.type,
      amountCents: input.amount,
      reason: input.reason,
      sourceChargeIds: input.sourceChargeIds
    });
    const charge = await ChargeModel.findById(id).lean<ChargeView>();
    response.status(201).json({ adjustment: { ...adjustment.toObject(), amount: toPesos(adjustment.amountCents) }, charge: presentCharge(charge!) });
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Monthly fees                                                                              */
/* ----------------------------------------------------------------------------------------- */

/** What generating a period would do, without writing anything. */
adminBillingRouter.get("/monthly/:period/preview", async (request, response, next) => {
  try {
    const period = periodSchema.parse(request.params.period);
    const organizationId = request.auth!.organizationId;
    const classes = await DanceClassModel.find({ organizationId, billingMode: { $in: ["MONTHLY", "BOTH"] } }).lean();
    const classById = new Map(classes.map((item) => [String(item._id), item]));
    const enrollments = await EnrollmentModel.find({ organizationId, classId: { $in: classes.map((item) => item._id) } }).lean();
    const existing = new Set(
      (await ChargeModel.find({ organizationId, kind: "MONTHLY_FEE", period, status: { $ne: "VOID" } }).select("studentId classId").lean())
        .map((item) => `${item.studentId}:${item.classId}`)
    );
    const students = await StudentModel.find({ organizationId, _id: { $in: enrollments.map((item) => item.studentId) } })
      .select("firstName lastName")
      .lean();
    const studentById = new Map(students.map((item) => [String(item._id), item]));

    const rows = [];
    for (const enrollment of enrollments) {
      const danceClass = classById.get(String(enrollment.classId));
      if (!danceClass) continue;
      const planned = await planMonthlyCharge(organizationId, enrollment, danceClass, period);
      if (!planned.charge && planned.skip !== "NEEDS_DECISION") continue;
      const student = studentById.get(String(enrollment.studentId));
      rows.push({
        enrollmentId: String(enrollment._id),
        student: student ? `${student.firstName} ${student.lastName}` : "",
        studentId: String(enrollment.studentId),
        className: danceClass.name,
        classId: String(danceClass._id),
        amount: planned.charge ? toPesos(planned.charge.amountCents as number) : null,
        dueDate: planned.charge?.dueDate ?? null,
        status: existing.has(`${enrollment.studentId}:${enrollment.classId}`) ? "EXISTS" : planned.skip === "NEEDS_DECISION" ? "NEEDS_DECISION" : "TO_CREATE"
      });
    }
    response.json({
      period,
      toCreate: rows.filter((item) => item.status === "TO_CREATE").length,
      existing: rows.filter((item) => item.status === "EXISTS").length,
      needsDecision: rows.filter((item) => item.status === "NEEDS_DECISION").length,
      items: rows
    });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/monthly/generate", async (request, response, next) => {
  try {
    const input = z.object({ period: periodSchema, classIds: z.array(objectIdSchema).optional() }).parse(request.body);
    response.json(await generateMonthlyCharges(actorOf(request), input.period, { classIds: input.classIds }));
  } catch (error) {
    next(error);
  }
});

/** First monthly fee of a mid-month enrollment, with the administrator's decision. */
adminBillingRouter.post("/enrollments/:id/monthly-charge", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const input = z
      .object({ period: periodSchema, policy: z.enum(MID_MONTH_POLICIES).optional(), customAmount: z.number().min(0).max(100_000_000).optional() })
      .parse(request.body);
    const charge = await createMonthlyChargeForEnrollment(actorOf(request), id, input.period, {
      policy: input.policy,
      customCents: input.customAmount === undefined ? undefined : toCents(input.customAmount)
    });
    response.status(201).json(presentCharge(charge.toObject()));
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Collections                                                                               */
/* ----------------------------------------------------------------------------------------- */

const collectionSchema = z.object({
  studentId: objectIdSchema,
  amount: moneySchema,
  method: z.enum(COLLECTION_METHODS),
  receivedAt: receivedAtInputSchema.optional(),
  notes: z.string().trim().max(1000).optional(),
  allocations: z.array(z.object({ chargeId: objectIdSchema, amount: moneySchema })).max(60).optional(),
  autoAllocate: z.boolean().optional(),
  discount: z.object({ chargeId: objectIdSchema, amount: moneySchema, reason: z.string().trim().min(3).max(500) }).optional(),
  sessionId: objectIdSchema.optional(),
  idempotencyKey: z.string().trim().min(8).max(100).optional()
});

adminBillingRouter.get("/collections", async (request, response, next) => {
  try {
    const query = z
      .object({
        studentId: objectIdSchema.optional(),
        from: calendarDateSchema.optional(),
        to: calendarDateSchema.optional(),
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(200).default(50)
      })
      .parse(request.query);
    const organizationId = request.auth!.organizationId;
    const filter: Record<string, unknown> = { organizationId };
    if (query.studentId) filter.studentId = query.studentId;
    if (query.from || query.to) filter.accountingDate = { ...(query.from ? { $gte: query.from } : {}), ...(query.to ? { $lte: query.to } : {}) };
    const [items, total] = await Promise.all([
      CollectionModel.find(filter).sort({ receivedAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
      CollectionModel.countDocuments(filter)
    ]);
    const students = await StudentModel.find({ organizationId, _id: { $in: items.map((item) => item.studentId) } }).select("firstName lastName email phone").lean();
    const studentById = new Map(students.map((item) => [String(item._id), item]));
    response.json({
      items: items.map((item) => ({
        ...presentCollection(item),
        student: studentById.get(String(item.studentId)) ?? null
      })),
      total,
      page: query.page,
      limit: query.limit
    });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/collections", async (request, response, next) => {
  try {
    const input = collectionSchema.parse(request.body);
    const result = await registerCollection(actorOf(request), {
      studentId: input.studentId,
      amountCents: input.amount,
      method: input.method,
      receivedAt: input.receivedAt,
      notes: input.notes,
      allocations: input.allocations?.map((item) => ({ chargeId: item.chargeId, amountCents: item.amount })),
      autoAllocate: input.autoAllocate,
      discount: input.discount ? { chargeId: input.discount.chargeId, amountCents: input.discount.amount, reason: input.discount.reason } : undefined,
      sessionId: input.sessionId,
      idempotencyKey: input.idempotencyKey
    });
    response.status(result.replayed ? 200 : 201).json({
      collection: presentCollection(result.collection),
      allocations: result.allocations.map((item) => ({ id: String(item._id), chargeId: String(item.chargeId), amount: toPesos(item.amountCents) })),
      replayed: result.replayed
    });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.get("/collections/:id", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const organizationId = request.auth!.organizationId;
    const collection = await CollectionModel.findOne({ _id: id, organizationId }).lean();
    if (!collection) throw new AppError(404, "Cobro no encontrado", "COLLECTION_NOT_FOUND");
    const [allocations, refunds] = await Promise.all([
      PaymentAllocationModel.find({ organizationId, collectionId: collection._id }).lean(),
      RefundModel.find({ organizationId, collectionId: collection._id }).sort({ refundedAt: 1 }).lean()
    ]);
    const charges = await ChargeModel.find({ _id: { $in: allocations.map((item) => item.chargeId) } }).lean<ChargeView[]>();
    const chargeById = new Map(charges.map((item) => [String(item._id), item]));
    response.json({
      ...presentCollection(collection),
      allocations: allocations.map((item) => ({
        id: String(item._id),
        chargeId: String(item.chargeId),
        amount: toPesos(item.amountCents),
        reversed: toPesos(item.reversedCents),
        accountingDate: item.accountingDate,
        concept: chargeById.get(String(item.chargeId))?.concept ?? ""
      })),
      refunds: refunds.map((item) => ({
        id: String(item._id),
        amount: toPesos(item.amountCents),
        accountingDate: item.accountingDate,
        method: item.method,
        reason: item.reason,
        chargeId: item.chargeId ? String(item.chargeId) : null
      }))
    });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/collections/:id/apply-credit", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const input = z.object({ chargeId: objectIdSchema, amount: moneySchema }).parse(request.body);
    const allocation = await applyCredit(actorOf(request), id, input.chargeId, input.amount);
    response.status(201).json({ id: String(allocation._id), chargeId: String(allocation.chargeId), amount: toPesos(allocation.amountCents) });
  } catch (error) {
    next(error);
  }
});

/** Cancels a collection registered by mistake: out of the month's totals, charges owed again (or voided too). */
adminBillingRouter.post("/collections/:id/void", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const input = z
      .object({ reason: z.string().trim().min(3).max(500), voidCharges: z.boolean().optional() })
      .parse(request.body);
    const result = await voidCollection(actorOf(request), id, input);
    response.status(result.replayed ? 200 : 201).json({ collection: presentCollection(result.collection.toObject()), replayed: result.replayed });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/collections/:id/refunds", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const input = z
      .object({
        amount: moneySchema,
        reason: z.string().trim().min(3).max(500),
        method: z.enum(COLLECTION_METHODS),
        refundedAt: receivedAtInputSchema.optional(),
        allocationId: objectIdSchema.optional()
      })
      .parse(request.body);
    const refund = await refundCollection(actorOf(request), id, {
      amountCents: input.amount,
      reason: input.reason,
      method: input.method,
      refundedAt: input.refundedAt,
      allocationId: input.allocationId
    });
    response.status(201).json({ ...refund.toObject(), amount: toPesos(refund.amountCents) });
  } catch (error) {
    next(error);
  }
});

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_request, file, callback) => {
    const allowed = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
    if (!allowed.includes(file.mimetype)) {
      callback(new AppError(415, "El comprobante debe ser una imagen o un PDF", "UNSUPPORTED_PROOF_TYPE"));
      return;
    }
    callback(null, true);
  }
});

async function getCollectionForProof(organizationId: string, id: string) {
  const collection = await CollectionModel.findOne({ _id: id, organizationId });
  if (!collection) throw new AppError(404, "Cobro no encontrado", "COLLECTION_NOT_FOUND");
  return collection;
}

async function saveCollectionProof(
  collection: HydratedDocument<Collection>,
  actorUserId: string,
  asset: { publicId: string; resourceType: string; format?: string }
) {
  const previousPublicId = collection.proof?.publicId;
  if (asset.publicId === previousPublicId) return;
  collection.proof = { ...asset, uploadedAt: new Date() };
  await collection.save();
  await AuditLogModel.create({
    organizationId: collection.organizationId,
    actorUserId,
    action: "COLLECTION_PROOF_UPLOADED",
    entityType: "Collection",
    entityId: collection._id,
    metadata: { publicId: asset.publicId, previousPublicId }
  });
}

adminBillingRouter.post("/collections/:id/proof/signature", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const { organizationId } = request.auth!;
    const collection = await getCollectionForProof(organizationId, id);
    response.json(signCollectionProofUpload(organizationId, collection.id));
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/collections/:id/proof/complete", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const publicId = z.string().max(500).parse(request.body?.publicId);
    const { organizationId, userId } = request.auth!;
    const collection = await getCollectionForProof(organizationId, id);
    const asset = await confirmCollectionProofUpload(organizationId, collection.id, publicId);
    await saveCollectionProof(collection, userId, asset);
    response.json({ hasProof: true });
  } catch (error) {
    next(error);
  }
});

/** Transfer proof, stored as a private asset (never a public link). */
adminBillingRouter.post("/collections/:id/proof", proofUpload.single("file"), async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const organizationId = request.auth!.organizationId;
    if (!request.file) throw new AppError(422, "Seleccioná un comprobante", "PROOF_REQUIRED");
    const collection = await getCollectionForProof(organizationId, id);
    const result = await uploadPrivateBuffer(request.file.buffer, {
      folder: `mym-academia/${organizationId}/collection-proofs`,
      publicId: `collection-${collection.id}-${Date.now()}`
    });
    await saveCollectionProof(collection, request.auth!.userId, {
      publicId: result.public_id,
      resourceType: result.resource_type,
      format: result.format
    });
    response.json({ hasProof: true });
  } catch (error) {
    next(error);
  }
});

/** Short-lived link to see a proof. Legacy public links are returned as they were. */
adminBillingRouter.get("/collections/:id/proof", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const collection = await CollectionModel.findOne({ _id: id, organizationId: request.auth!.organizationId }).lean();
    if (!collection) throw new AppError(404, "Cobro no encontrado", "COLLECTION_NOT_FOUND");
    if (collection.proof?.publicId) {
      response.json({ url: privateAssetUrl(collection.proof), expiresInSeconds: 300 });
      return;
    }
    if (collection.legacyProofUrl) {
      response.json({ url: collection.legacyProofUrl, legacy: true });
      return;
    }
    throw new AppError(404, "El cobro no tiene comprobante", "PROOF_NOT_FOUND");
  } catch (error) {
    next(error);
  }
});

async function loadCollectionReceipt(organizationId: string, id: string) {
  const collection = await CollectionModel.findOne({ _id: id, organizationId }).lean();
  if (!collection) throw new AppError(404, "Recibo no disponible", "RECEIPT_NOT_FOUND");
  const [organization, student, allocations] = await Promise.all([
    OrganizationModel.findById(organizationId).select("name email phone").lean(),
    StudentModel.findById(collection.studentId).select("firstName lastName email phone").lean(),
    PaymentAllocationModel.find({ collectionId: collection._id }).lean()
  ]);
  if (!student) throw new AppError(404, "Recibo no disponible", "RECEIPT_NOT_FOUND");
  const charges = await ChargeModel.find({ _id: { $in: allocations.map((item) => item.chargeId) } }).select("concept period classId").lean();
  const chargeById = new Map(charges.map((item) => [String(item._id), item]));
  const classIds = [...new Set(charges.map((item) => item.classId).filter(Boolean).map(String))];
  const classes = classIds.length ? await DanceClassModel.find({ _id: { $in: classIds } }).select("name").lean() : [];
  const periods = [...new Set(charges.map((item) => item.period).filter(Boolean))] as string[];

  const receipt: ReceiptData = {
    receiptNumber: collection.receiptNumber,
    paidAt: new Date(collection.receivedAt),
    method: collection.method,
    period: periods.length === 1 ? periods[0] : periods.length > 1 ? periods.join(", ") : undefined,
    concepts: allocations.map((allocation) => ({
      concept: chargeById.get(String(allocation.chargeId))?.concept ?? "Cargo",
      amount: toPesos(allocation.amountCents)
    })),
    className: classes.length === 1 ? classes[0].name : undefined,
    amount: toPesos(collection.amountCents),
    credit: collection.voidedAt ? 0 : toPesos(availableCreditCents(collection)),
    voided: Boolean(collection.voidedAt)
  };
  if (!receipt.concepts.length) receipt.concepts = [{ concept: collection.notes || "Pago a cuenta" }];
  return { collection, organization, student, receipt };
}

adminBillingRouter.get("/collections/:id/receipt.pdf", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const { collection, organization, student, receipt } = await loadCollectionReceipt(request.auth!.organizationId, id);
    const document = new PDFDocument({ size: "A4", margin: 54 });
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader(
      "Content-Disposition",
      `${request.query.download === "1" ? "attachment" : "inline"}; filename="${collection.receiptNumber ?? "recibo"}.pdf"`
    );
    document.pipe(response);
    writeReceiptPdf(document, receipt, organization, student);
    document.end();
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/collections/:id/receipt/email", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const organizationId = request.auth!.organizationId;
    const { collection, organization, student, receipt } = await loadCollectionReceipt(organizationId, id);
    if (!student.email) throw new AppError(422, "El alumno no tiene email cargado", "STUDENT_EMAIL_REQUIRED");
    if (collection.voidedAt) throw new AppError(409, "El cobro está anulado: no se envía el recibo", "COLLECTION_VOIDED");

    const receiptNumber = collection.receiptNumber ?? "sin número";
    const subject = `Recibo de pago ${receiptNumber}`;
    const text = `Hola ${student.firstName}, adjuntamos el recibo ${receiptNumber} por ${formatReceiptMoney(receipt.amount)}.`;
    const log = {
      organizationId,
      actorUserId: request.auth!.userId,
      studentId: student._id,
      channel: "EMAIL" as const,
      type: "PAYMENT_RECEIPT" as const,
      destination: student.email,
      subject,
      message: text
    };

    try {
      await sendEmail({
        to: student.email,
        subject,
        text,
        attachments: [{
          filename: `${receiptNumber}.pdf`,
          content: await receiptPdfBuffer(receipt, organization, student),
          contentType: "application/pdf"
        }]
      });
      await NotificationLogModel.create({ ...log, status: "SENT", sentAt: new Date() });
    } catch (mailError) {
      await NotificationLogModel.create({
        ...log,
        status: "FAILED",
        errorMessage: mailFailureMessage(mailError)
      });
      throw mailError;
    }

    await AuditLogModel.create({
      organizationId,
      actorUserId: request.auth!.userId,
      action: "PAYMENT_RECEIPT_EMAILED",
      entityType: "Collection",
      entityId: collection._id,
      metadata: { receiptNumber, studentId: student._id, email: student.email }
    });
    response.json({ ok: true, receiptNumber });
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Session collection (collect a class from the session view)                                 */
/* ----------------------------------------------------------------------------------------- */

/**
 * Collects what a participant owes for a session in one step: the class fee (created if
 * needed) or, for monthly students, the open balance of the monthly fee of that month.
 */
adminBillingRouter.post("/sessions/:id/collect", async (request, response, next) => {
  try {
    const sessionId = objectIdSchema.parse(request.params.id);
    const input = z
      .object({
        studentId: objectIdSchema,
        method: z.enum(COLLECTION_METHODS),
        amount: moneySchema.optional(),
        receivedAt: receivedAtInputSchema.optional(),
        notes: z.string().trim().max(1000).optional(),
        idempotencyKey: z.string().trim().min(8).max(100).optional()
      })
      .parse(request.body);
    const actor = actorOf(request);
    const session = await ClassSessionModel.findOne({ _id: sessionId, organizationId: actor.organizationId }).lean();
    if (!session) throw new AppError(404, "Clase del día no encontrada", "CLASS_SESSION_NOT_FOUND");

    // A monthly student whose fee of that month was not generated yet: generate it now (the
    // mid-month rules still apply) and collect it, instead of charging a single class.
    const period = periodOf(session.sessionDate);
    const enrollment = await EnrollmentModel.findOne({ organizationId: actor.organizationId, classId: session.classId, studentId: input.studentId }).lean();
    const danceClass = await DanceClassModel.findOne({ _id: session.classId, organizationId: actor.organizationId }).lean();
    const monthlyStudent =
      enrollment &&
      danceClass &&
      (danceClass.billingMode === "MONTHLY" || (danceClass.billingMode === "BOTH" && billingModeOn(enrollment, session.sessionDate) === "MONTHLY"));
    if (monthlyStudent && !(await hasMonthlyCoverage(actor.organizationId, input.studentId, session.classId, period))) {
      await createMonthlyChargeForEnrollment(actor, String(enrollment._id), period, {});
    }

    let charge: HydratedDocument<Charge> | null;
    if (await hasMonthlyCoverage(actor.organizationId, input.studentId, session.classId, period)) {
      charge = await ChargeModel.findOne({
        organizationId: actor.organizationId,
        studentId: input.studentId,
        classId: session.classId,
        kind: "MONTHLY_FEE",
        period: periodOf(session.sessionDate),
        status: { $ne: "VOID" }
      });
      if (!charge) {
        throw new AppError(409, "La mensualidad de ese mes está registrada en el sistema anterior; cobrala desde Pagos", "LEGACY_MONTHLY");
      }
    } else {
      const result = await ensureClassCharge(actor, sessionId, input.studentId);
      if (result.covered) throw new AppError(409, "La clase ya está cubierta por la mensualidad", "COVERED_BY_MONTHLY");
      charge = result.charge;
    }
    if (charge.status !== "OPEN" || charge.balanceCents <= 0) {
      if (charge.promotionDiscountCents && charge.paidCents === 0) {
        response.json({ collection: null, charge: presentCharge(charge.toObject()), replayed: true });
        return;
      }
      throw new AppError(409, "No hay saldo pendiente para esta clase", "NOTHING_TO_COLLECT");
    }
    const amountCents = input.amount ?? charge.balanceCents;
    const result = await registerCollection(actor, {
      studentId: input.studentId,
      amountCents,
      method: input.method,
      receivedAt: input.receivedAt,
      notes: input.notes,
      allocations: [{ chargeId: String(charge._id), amountCents: Math.min(amountCents, charge.balanceCents) }],
      sessionId,
      idempotencyKey: input.idempotencyKey
    });
    const updated = await ChargeModel.findById(charge._id).lean<ChargeView>();
    response.status(result.replayed ? 200 : 201).json({ collection: presentCollection(result.collection), charge: presentCharge(updated!) });
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Class collection (collect from the class detail, with no session)                          */
/* ----------------------------------------------------------------------------------------- */

/**
 * Creates the charge (class fee of a day or monthly fee of a period) and collects it in ONE
 * transaction, so a failed collection never leaves an orphan charge. An open charge that already
 * exists for that day or period is collected instead of creating a second one. The idempotency
 * key makes a repeated request answer with the first result.
 */
adminBillingRouter.post("/classes/:id/collect", async (request, response, next) => {
  try {
    const classId = objectIdSchema.parse(request.params.id);
    const input = z
      .object({
        studentId: objectIdSchema,
        paymentType: z.enum(["PER_CLASS", "MONTHLY"]),
        serviceDate: calendarDateSchema.optional(),
        period: periodSchema.optional(),
        amount: moneySchema.optional(),
        method: z.enum(COLLECTION_METHODS),
        receivedAt: receivedAtInputSchema.optional(),
        notes: z.string().trim().max(1000).optional().or(z.literal("")),
        idempotencyKey: z.string().trim().min(8).max(100)
      })
      .superRefine((value, context) => {
        if (value.paymentType === "PER_CLASS" && !value.serviceDate) {
          context.addIssue({ code: "custom", path: ["serviceDate"], message: "Indicá la fecha de la clase" });
        }
        if (value.paymentType === "MONTHLY" && !value.period) {
          context.addIssue({ code: "custom", path: ["period"], message: "Indicá el período mensual" });
        }
      })
      .parse(request.body);
    const actor = actorOf(request);

    const replay = async () => {
      const existing = await CollectionModel.findOne({ organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey });
      if (!existing) return false;
      const allocation = await PaymentAllocationModel.findOne({ collectionId: existing._id });
      const charge = allocation ? await ChargeModel.findById(allocation.chargeId).lean<ChargeView>() : null;
      response.json({ collection: presentCollection(existing), charge: charge ? presentCharge(charge) : null, replayed: true });
      return true;
    };
    if (await replay()) return;

    const { student, danceClass, enrollment } = await loadChargeContext(actor.organizationId, { studentId: input.studentId, classId }, input.paymentType);
    const kind = input.paymentType === "MONTHLY" ? "MONTHLY_FEE" : "CLASS_FEE";
    const period = input.paymentType === "MONTHLY" ? input.period! : periodOf(input.serviceDate!);
    const receivedAt = input.receivedAt ?? new Date();

    const existingCharge = await ChargeModel.findOne({
      organizationId: actor.organizationId,
      studentId: student._id,
      classId: danceClass._id,
      kind,
      status: { $ne: "VOID" },
      ...(kind === "MONTHLY_FEE" ? { period } : { serviceDate: input.serviceDate })
    }).lean<ChargeView & { status: string; balanceCents: number; promotionDiscountCents?: number }>();
    if (existingCharge && (existingCharge.status !== "OPEN" || existingCharge.balanceCents <= 0)) {
      if (existingCharge.promotionDiscountCents && existingCharge.paidCents === 0) {
        response.json({ collection: null, charge: presentCharge(existingCharge), replayed: true });
        return;
      }
      throw duplicateChargeError(input.paymentType);
    }

    if (!existingCharge && kind === "CLASS_FEE") {
      await assertSessionPromotionRequiresSession({
        organizationId: actor.organizationId, classId: String(danceClass._id), studentId: String(student._id),
        enrollment, serviceDate: input.serviceDate!, amountCents: priceCents(danceClass, enrollment, "CLASS_FEE")
      });
    }

    const chargeCents = kind === "CLASS_FEE" ? priceCents(danceClass, enrollment, "CLASS_FEE") : 0;
    if (!existingCharge && kind === "CLASS_FEE" && chargeCents <= 0) throw new AppError(422, "La clase no tiene precio configurado", "ZERO_PRICE");

    // The receipt sequence must exist before the transaction starts (it is not visible to a snapshot taken earlier).
    await ensureReceiptSequence(actor.organizationId);
    let result;
    try {
      result = await withTransaction(async (dbSession) => {
        let created: HydratedDocument<Charge> | null = null;
        if (!existingCharge && kind === "MONTHLY_FEE") {
          await DanceClassModel.updateOne(
            { _id: danceClass._id, organizationId: actor.organizationId },
            { $inc: { lockVersion: 1 } }, { session: dbSession }
          );
          const planned = await planMonthlyCharge(actor.organizationId, enrollment.toObject(), danceClass, period, { dbSession });
          if (!planned.charge) throw new AppError(422, "Primero definí la mensualidad de este alumno", `MONTHLY_CHARGE_${planned.skip}`);
          [created] = await ChargeModel.create([{ ...planned.charge, origin: "MANUAL", createdByUserId: actor.userId }], { session: dbSession });
          await recordPromotionAdjustment(created, dbSession, actor.userId);
        } else if (!existingCharge) {
          created = await createManualCharge(actor, {
            studentId: String(student._id), classId: String(danceClass._id), kind,
            period, serviceDate: input.serviceDate,
            concept: "Clase · " + danceClass.name,
            amountCents: chargeCents, dueDate: input.serviceDate!, applyPromotions: true
          }, student.branchId, dbSession);
        }
        const chargeId = String(existingCharge?._id ?? created!._id);
        const balanceCents = existingCharge?.balanceCents ?? created!.balanceCents;
        if (balanceCents <= 0) return { collected: null, chargeId };
        const collectCents = Math.min(input.amount ?? balanceCents, balanceCents);
        try {
          const collected = await registerCollection(
            actor,
            {
              studentId: String(student._id),
              amountCents: collectCents,
              method: input.method,
              receivedAt: input.receivedAt,
              notes: input.notes || undefined,
              allocations: [{ chargeId, amountCents: collectCents }],
              idempotencyKey: input.idempotencyKey
            },
            dbSession
          );
          return { collected, chargeId };
        } catch (error) {
          // Without transactions (standalone development server) nothing rolls back by itself.
          if (!dbSession && created) await voidCharge(actor, String(created._id), "Cobro no registrado");
          throw error;
        }
      });
    } catch (error) {
      if ((error as { code?: number })?.code === 11000 && (await replay())) return;
      throw error;
    }
    const charge = await ChargeModel.findById(result.chargeId).lean<ChargeView>();
    response.status(201).json({ collection: result.collected ? presentCollection(result.collected.collection) : null, charge: presentCharge(charge!), replayed: false });
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Student account                                                                          */
/* ----------------------------------------------------------------------------------------- */

adminBillingRouter.get("/students/:id/account", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const organizationId = request.auth!.organizationId;
    const student = await StudentModel.findOne({ _id: id, organizationId }).lean();
    if (!student) throw new AppError(404, "Alumno no encontrado", "STUDENT_NOT_FOUND");
    const today = academyNow().date;

    const [charges, collections, refunds, adjustments, balances] = await Promise.all([
      ChargeModel.find({ organizationId, studentId: student._id }).sort({ dueDate: -1 }).lean<ChargeView[]>(),
      CollectionModel.find({ organizationId, studentId: student._id }).sort({ receivedAt: -1 }).lean(),
      RefundModel.find({ organizationId, studentId: student._id }).sort({ refundedAt: -1 }).lean(),
      FinancialAdjustmentModel.find({ organizationId, studentId: student._id }).sort({ createdAt: -1 }).lean(),
      studentBalances(organizationId, [student._id], today)
    ]);
    const classIds = [...new Set(charges.map((item) => item.classId).filter(Boolean).map(String))];
    const classes = await DanceClassModel.find({ organizationId, _id: { $in: classIds } }).select("name").lean();
    const classById = new Map(classes.map((item) => [String(item._id), item.name]));
    const balance = balances.get(String(student._id))!;
    // Latest collection that paid each charge, so the screen can offer its receipt.
    const allocations = await PaymentAllocationModel.find({ organizationId, studentId: student._id }).sort({ createdAt: 1 }).lean();
    const collectionById = new Map(collections.map((item) => [String(item._id), item]));
    const lastCollectionByCharge = new Map<string, { id: string; receiptNumber: string | null }>();
    for (const allocation of allocations) {
      const collection = collectionById.get(String(allocation.collectionId));
      if (collection && !collection.voidedAt) lastCollectionByCharge.set(String(allocation.chargeId), { id: String(collection._id), receiptNumber: collection.receiptNumber ?? null });
    }

    response.json({
      student: { id: String(student._id), firstName: student.firstName, lastName: student.lastName, isActive: student.isActive },
      balance: {
        pending: toPesos(balance.pendingCents),
        overdue: toPesos(balance.overdueCents),
        partialCount: balance.partialCount,
        openCount: balance.openCount,
        credit: toPesos(balance.creditCents)
      },
      charges: charges
        .map((item) => ({
          ...presentCharge(item, today),
          className: item.classId ? classById.get(String(item.classId)) ?? null : null,
          lastCollection: lastCollectionByCharge.get(String(item._id)) ?? null
        }))
        .sort((a, b) => b.dueDate.localeCompare(a.dueDate)),
      collections: collections.map(presentCollection),
      refunds: refunds.map((item) => ({
        id: String(item._id),
        collectionId: String(item.collectionId),
        amount: toPesos(item.amountCents),
        accountingDate: item.accountingDate,
        method: item.method,
        reason: item.reason
      })),
      adjustments: adjustments.map((item) => ({
        id: String(item._id),
        chargeId: String(item.chargeId),
        type: item.type,
        amount: toPesos(item.amountCents),
        reason: item.reason,
        accountingDate: item.accountingDate
      }))
    });
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Cash report                                                                               */
/* ----------------------------------------------------------------------------------------- */

/**
 * Money in and out by Argentina accounting day. Collections count on the day they came in and
 * refunds on the day they went out, so a closed day never changes afterwards.
 */
adminBillingRouter.get("/cash", async (request, response, next) => {
  try {
    const query = z.object({ from: calendarDateSchema, to: calendarDateSchema }).parse(request.query);
    if (query.to < query.from || daysBetween(query.from, query.to) > 366) {
      throw new AppError(422, "Elegí un rango de hasta 366 días", "INVALID_DATE_RANGE");
    }
    const organizationId = new Types.ObjectId(request.auth!.organizationId);
    const range = { $gte: query.from, $lte: query.to };
    const [collections, refunds] = await Promise.all([
      CollectionModel.aggregate<{ _id: { date: string; method: string }; amount: number; count: number }>([
        { $match: { organizationId, voidedAt: null, accountingDate: range } },
        { $group: { _id: { date: "$accountingDate", method: "$method" }, amount: { $sum: "$amountCents" }, count: { $sum: 1 } } }
      ]),
      RefundModel.aggregate<{ _id: { date: string; method: string }; amount: number; count: number }>([
        { $match: { organizationId, accountingDate: range } },
        { $group: { _id: { date: "$accountingDate", method: "$method" }, amount: { $sum: "$amountCents" }, count: { $sum: 1 } } }
      ])
    ]);
    const days = new Map<string, { date: string; inCents: number; outCents: number }>();
    const methods = new Map<string, { method: string; inCents: number; outCents: number }>();
    for (const row of collections) {
      const day = days.get(row._id.date) ?? { date: row._id.date, inCents: 0, outCents: 0 };
      day.inCents += row.amount;
      days.set(row._id.date, day);
      const method = methods.get(row._id.method) ?? { method: row._id.method, inCents: 0, outCents: 0 };
      method.inCents += row.amount;
      methods.set(row._id.method, method);
    }
    for (const row of refunds) {
      const day = days.get(row._id.date) ?? { date: row._id.date, inCents: 0, outCents: 0 };
      day.outCents += row.amount;
      days.set(row._id.date, day);
      const method = methods.get(row._id.method) ?? { method: row._id.method, inCents: 0, outCents: 0 };
      method.outCents += row.amount;
      methods.set(row._id.method, method);
    }
    const totalIn = collections.reduce((sum, row) => sum + row.amount, 0);
    const totalOut = refunds.reduce((sum, row) => sum + row.amount, 0);
    response.json({
      from: query.from,
      to: query.to,
      collected: toPesos(totalIn),
      refunded: toPesos(totalOut),
      net: toPesos(totalIn - totalOut),
      byDay: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((item) => ({
        date: item.date,
        collected: toPesos(item.inCents),
        refunded: toPesos(item.outCents),
        net: toPesos(item.inCents - item.outCents)
      })),
      byMethod: [...methods.values()].map((item) => ({
        method: item.method,
        collected: toPesos(item.inCents),
        refunded: toPesos(item.outCents),
        net: toPesos(item.inCents - item.outCents)
      }))
    });
  } catch (error) {
    next(error);
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Migration review                                                                          */
/* ----------------------------------------------------------------------------------------- */

adminBillingRouter.get("/migration-issues", async (request, response, next) => {
  try {
    const { status } = z.object({ status: z.enum(["OPEN", "RESOLVED"]).default("OPEN") }).parse(request.query);
    const items = await MigrationIssueModel.find({ organizationId: request.auth!.organizationId, status }).sort({ createdAt: -1 }).limit(500).lean();
    response.json({ items });
  } catch (error) {
    next(error);
  }
});

adminBillingRouter.post("/migration-issues/:id/resolve", async (request, response, next) => {
  try {
    const id = objectIdSchema.parse(request.params.id);
    const { resolution } = z.object({ resolution: z.string().trim().min(3).max(500) }).parse(request.body);
    const organizationId = request.auth!.organizationId;
    const issue = await MigrationIssueModel.findOneAndUpdate(
      { _id: id, organizationId, status: "OPEN" },
      { $set: { status: "RESOLVED", resolution, resolvedAt: new Date(), resolvedByUserId: new Types.ObjectId(request.auth!.userId) } },
      { new: true }
    );
    if (!issue) throw new AppError(404, "Observación no encontrada", "ISSUE_NOT_FOUND");
    await AuditLogModel.create({ organizationId, actorUserId: request.auth!.userId, action: "MIGRATION_ISSUE_RESOLVED", entityType: "MigrationIssue", entityId: issue._id, metadata: { resolution } });
    response.json(issue);
  } catch (error) {
    next(error);
  }
});
