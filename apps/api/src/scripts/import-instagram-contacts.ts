import "dotenv/config";
import mongoose from "mongoose";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

export function parseImportArgs(args: string[]) {
  const { values } = parseArgs({ args: args.filter((arg) => arg !== "--"), options: {
    file: { type: "string" }, organization: { type: "string" }, branch: { type: "string" }, report: { type: "string" },
    actor: { type: "string" }, execute: { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false },
    opportunities: { type: "boolean", default: false }, help: { type: "boolean", default: false }
  } });
  if (values.help) return { help: true as const };
  if (!values.file || !values.organization || !values.branch) throw new Error("REQUIRED: --file --organization --branch");
  for (const id of [values.organization, values.branch, ...(values.actor ? [values.actor] : [])]) {
    if (!/^[a-f\d]{24}$/i.test(id)) throw new Error("INVALID_OBJECT_ID_ARGUMENT");
  }
  if (values.execute && values["dry-run"]) throw new Error("EXECUTE_AND_DRY_RUN_ARE_MUTUALLY_EXCLUSIVE");
  if (values.execute && !values.actor) throw new Error("EXECUTE_REQUIRES_EXISTING_ADMIN_ACTOR");
  return { help: false as const, file: resolve(values.file), report: resolve(values.report || `artifacts/instagram-import-${Date.now()}.json`),
    organizationId: values.organization, branchId: values.branch, actorUserId: values.actor,
    execute: values.execute, opportunities: values.opportunities };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseImportArgs(args);
  if (options.help) {
    console.log("import-instagram-contacts --file <xlsx> --organization <id> --branch <id> [--report <json>] [--dry-run | --execute --actor <admin-id>] [--opportunities]");
    return;
  }
  // Must precede model imports: even dry-run model initialization must not create indexes/collections.
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  const { readInstagramWorkbook, importInstagramRows, hash } = await import("./instagram-import");
  const { env } = await import("../config/env");
  const { mongoConnectOptions } = await import("../database/connect");
  const fileHash = hash(await readFile(options.file));
  const rows = await readInstagramWorkbook(options.file);
  await mkdir(dirname(options.report), { recursive: true });
  // Confirm the report can be saved before authorizing any row transactions.
  await writeFile(options.report, JSON.stringify({ mode: options.execute ? "EXECUTE" : "DRY_RUN", status: "STARTED", fileHash }, null, 2), { mode: 0o600 });
  try {
    await mongoose.connect(env.MONGODB_URI, { ...mongoConnectOptions(env), autoIndex: false, autoCreate: false });
    const report = await importInstagramRows(rows, { ...options, fileHash });
    await writeFile(options.report, JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ mode: report.mode, summary: report.summary, report: options.report }, null, 2));
    if (report.summary.errors) process.exitCode = 1;
  } catch (error) {
    // Do not print driver errors, connection strings, workbook contents or validation values.
    const errorName = error instanceof Error ? error.name : "UnknownError";
    await writeFile(options.report, JSON.stringify({ mode: options.execute ? "EXECUTE" : "DRY_RUN", status: "FAILED", errorName, fileHash }, null, 2));
    throw new Error(`IMPORT_FAILED (${errorName}); revisar conectividad, destino y actor. Informe: ${options.report}`);
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "IMPORT_FAILED");
  process.exitCode = 1;
});
