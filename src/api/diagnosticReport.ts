import type { Express } from "express";
import type { DiagnosticReports } from "../services/diagnosticReport.ts";

export function registerDiagnosticReportApi(
  app: Express,
  reports: Pick<DiagnosticReports, "send">,
): void {
  app.get("/api/diagnostic-report", async (_req, res) => {
    if (await reports.send(res)) return;
    res.status(409).json({
      error:
        "A diagnostic report is already being prepared or downloaded. Try again when it is done.",
    });
  });
}
