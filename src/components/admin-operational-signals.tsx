"use client";

import { useCallback, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Notice } from "@/components/app-shell";
import { ApiError, apiFetch } from "@/lib/client/api";
import { useApiPoll } from "@/lib/client/use-api-poll";
import {
  SIGNAL_FAMILIES,
  operationalSignalsOverviewSchema,
  type OperationalSignalsOverview,
  type SignalDeliveryState,
  type SignalFamily,
  type SignalFamilySummary,
  type SignalSeverity,
} from "../../shared/operational-signals";

const FAMILY_LABELS: Record<SignalFamily, string> = {
  engine_errors_and_latency: "Motor e identidad",
  d1_contention: "Contención D1",
  queue_pressure: "Cola de inferencia",
  uncertain_reservations: "Reservas inciertas",
  cron_and_retention: "Cron y retención",
  ai_and_whatsapp_budget: "Presupuesto operativo",
};

const SEVERITY_META: Record<
  SignalSeverity,
  { label: string; badgeClass: string }
> = {
  ok: {
    label: "Operativo",
    badgeClass: "border-sarin-line bg-sarin-soft text-sarin-ink",
  },
  warning: {
    label: "Advertencia",
    badgeClass: "border-amber-300 bg-amber-50 text-amber-900",
  },
  critical: {
    label: "Crítico",
    badgeClass: "border-red-300 bg-red-50 text-red-800",
  },
  unknown: {
    label: "Sin datos",
    badgeClass: "border-sarin-line bg-sarin-canvas text-sarin-muted",
  },
};

const DELIVERY_LABELS: Record<SignalDeliveryState, string> = {
  disabled: "Desactivado",
  none: "Sin envíos",
  sent: "Enviado",
  failed: "Fallido",
  uncertain: "Incierto (sin reenvío automático)",
  skipped_unconfigured: "Omitido sin canal configurado",
};

const numberFormat = new Intl.NumberFormat("es-CO");

function hasAuthFailureStatus(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 401 || error.status === 403;
  }
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

function formatBogotaDateTime(timestamp: number | null): string {
  if (timestamp === null || !Number.isFinite(timestamp)) {
    return "Sin marca temporal";
  }
  return new Date(timestamp).toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    dateStyle: "short",
    timeStyle: "medium",
  });
}

function formatMetric(summary: SignalFamilySummary): string {
  if (summary.metricValue === null) return "Sin lectura";
  switch (summary.metricUnit) {
    case "ms":
      return `${numberFormat.format(summary.metricValue)} ms`;
    case "percent":
      return `${summary.metricValue.toLocaleString("es-CO", { maximumFractionDigits: 1 })} %`;
    case "age_ms": {
      const seconds = Math.round(summary.metricValue / 1000);
      if (seconds < 60) return `${numberFormat.format(seconds)} s`;
      const minutes = Math.round(summary.metricValue / 60_000);
      if (minutes < 120) return `${numberFormat.format(minutes)} min`;
      const hours = summary.metricValue / 3_600_000;
      return `${hours.toLocaleString("es-CO", { maximumFractionDigits: 1 })} h`;
    }
    case "count":
      return numberFormat.format(summary.metricValue);
    case "status":
      if (summary.code === "MAINTENANCE_PAUSED") return "En mantenimiento";
      if (summary.severity === "unknown") return "No disponible";
      return summary.code;
  }
}

export function AdminOperationalSignals({
  uid,
  headingLevel = 3,
}: {
  uid: string;
  headingLevel?: 2 | 3;
}) {
  if (!uid) return null;
  return (
    <OperationalSignalsView
      key={uid}
      uid={uid}
      headingLevel={headingLevel}
    />
  );
}

function OperationalSignalsView({
  uid,
  headingLevel,
}: {
  uid: string;
  headingLevel: 2 | 3;
}) {
  const [authLost, setAuthLost] = useState(false);

  const load = useCallback(
    async (signal: AbortSignal): Promise<OperationalSignalsOverview> => {
      try {
        const raw = await apiFetch<unknown>(
          "/api/admin/operational-signals",
          { signal },
          uid,
        );
        const parsed = operationalSignalsOverviewSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error("No se pudo validar la lectura de señales operativas.");
        }
        if (!signal.aborted) setAuthLost(false);
        return parsed.data;
      } catch (cause) {
        if (!signal.aborted && hasAuthFailureStatus(cause)) {
          setAuthLost(true);
        }
        throw cause;
      }
    },
    [uid],
  );

  const poll = useApiPoll<OperationalSignalsOverview>(
    `${uid}:operational-signals`,
    load,
    { intervalMs: 15_000 },
  );

  const { overview, invalidPayload } = useMemo(() => {
    if (authLost || poll.value === null || poll.value === undefined) {
      return {
        overview: null as OperationalSignalsOverview | null,
        invalidPayload: false,
      };
    }
    const parsed = operationalSignalsOverviewSchema.safeParse(poll.value);
    if (!parsed.success) {
      return {
        overview: null as OperationalSignalsOverview | null,
        invalidPayload: true,
      };
    }
    return { overview: parsed.data, invalidPayload: false };
  }, [authLost, poll.value]);

  const Heading = headingLevel === 2 ? "h2" : "h3";
  const overallMeta = overview ? SEVERITY_META[overview.overallSeverity] : null;
  const hasDegradation = Boolean(
    overview &&
      (overview.degradation.signalWriteFailures > 0 ||
        overview.degradation.signalReadFailures > 0 ||
        overview.degradation.unknownFamilies.length > 0),
  );

  return (
    <div
      aria-labelledby="admin-operational-signals-title"
      className="min-w-0 space-y-4 rounded-2xl border border-sarin-line bg-sarin-paper p-4 sm:p-5 [overflow-wrap:anywhere]"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Heading
              id="admin-operational-signals-title"
              className="text-lg font-semibold text-sarin-ink"
            >
              Señales operativas
            </Heading>
            {overallMeta && (
              <span
                className={`inline-flex items-center rounded-lg border px-2.5 py-0.5 text-xs font-semibold ${overallMeta.badgeClass}`}
              >
                Estado general: {overallMeta.label}
              </span>
            )}
            {overview?.maintenanceMode && (
              <span className="inline-flex items-center rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
                Modo mantenimiento
              </span>
            )}
          </div>
          <p className="text-xs leading-5 text-sarin-muted">
            Salud técnica del motor, D1, cola, reservas técnicas, Cron y
            presupuestos operativos, separada de la analítica comercial.
          </p>
          {overview && (
            <p className="text-xs tabular-nums text-sarin-muted">
              Actualizado (COT): {formatBogotaDateTime(overview.generatedAt)}
            </p>
          )}
        </div>
        <button
          type="button"
          disabled={poll.loading}
          onClick={() => poll.refresh()}
          className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-[10px] border border-sarin-line bg-sarin-paper px-3.5 py-2 text-sm font-medium text-sarin-blue hover:bg-sarin-soft disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
          {poll.loading ? "Actualizando señales…" : "Actualizar señales"}
        </button>
      </div>

      {authLost && (
        <Notice error>
          Vuelve a iniciar sesión como superadministrador para consultar las
          señales operativas.
        </Notice>
      )}
      {poll.error && !authLost && (
        <Notice error>
          {poll.error}
          {overview ? " Se conserva la última lectura válida." : ""}
        </Notice>
      )}
      {invalidPayload && (
        <Notice error>
          La respuesta de señales operativas llegó incompleta o con formato
          inválido.
        </Notice>
      )}
      {poll.loading && !overview && !authLost && (
        <p role="status" className="text-sm text-sarin-muted">
          Consultando señales operativas…
        </p>
      )}

      {overview && (
        <>
          {hasDegradation && (
            <div
              role="status"
              className="space-y-1 rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs leading-5 text-amber-900"
            >
              <p className="font-semibold">
                Degradación de observación detectada (la ausencia de lectura no
                se asume como operativa).
              </p>
              <p className="tabular-nums">
                Fallos de escritura de señales:{" "}
                {numberFormat.format(overview.degradation.signalWriteFailures)}{" "}
                · Fallos de lectura de señales:{" "}
                {numberFormat.format(overview.degradation.signalReadFailures)}
              </p>
              {overview.degradation.unknownFamilies.length > 0 && (
                <p>
                  Familias sin lectura verificable:{" "}
                  {overview.degradation.unknownFamilies
                    .map((family) => FAMILY_LABELS[family])
                    .join(", ")}
                  .
                </p>
              )}
            </div>
          )}

          <div className="space-y-1 rounded-xl border border-sarin-line bg-sarin-canvas p-3.5 text-xs leading-5 text-sarin-ink">
            <p className="font-semibold">
              Avisos externos:{" "}
              {overview.alertDelivery.enabled
                ? "Habilitados"
                : "Desactivados por defecto"}
            </p>
            <p className="text-sarin-muted">
              Estado de entrega:{" "}
              <span className="font-medium text-sarin-ink">
                {DELIVERY_LABELS[overview.alertDelivery.latestState]}
              </span>{" "}
              · Incidentes activos:{" "}
              <span className="tabular-nums font-medium text-sarin-ink">
                {numberFormat.format(
                  overview.alertDelivery.activeIncidentCount,
                )}
              </span>
            </p>
            {overview.alertDelivery.lastAlertAt !== null && (
              <p className="tabular-nums text-sarin-muted">
                Último aviso (COT):{" "}
                {formatBogotaDateTime(overview.alertDelivery.lastAlertAt)}
              </p>
            )}
            {overview.alertDelivery.lastErrorClass && (
              <p className="text-sarin-muted">
                Última clase de fallo en aviso:{" "}
                {overview.alertDelivery.lastErrorClass}
              </p>
            )}
            {overview.alertDelivery.latestState === "uncertain" && (
              <p className="font-medium text-amber-900">
                Resultado incierto registrado: no se reintenta automáticamente.
              </p>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {SIGNAL_FAMILIES.map((family) => {
              const summary = overview.families[family];
              const meta = SEVERITY_META[summary.severity];
              return (
                <article
                  key={family}
                  data-signal-family={family}
                  className="min-w-0 space-y-2 rounded-xl border border-sarin-line bg-sarin-canvas p-3.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span className="text-sm font-semibold text-sarin-ink">
                      {FAMILY_LABELS[family]}
                    </span>
                    <span
                      className={`shrink-0 rounded-lg border px-2 py-0.5 text-xs font-semibold ${meta.badgeClass}`}
                    >
                      {meta.label}
                    </span>
                  </div>
                  <p className="text-lg font-semibold tabular-nums text-sarin-ink">
                    {formatMetric(summary)}
                  </p>
                  <div className="space-y-0.5 text-xs text-sarin-muted">
                    <p className="break-words">Código: {summary.code}</p>
                    <p className="break-words">
                      Umbral: {summary.thresholdLabel}
                    </p>
                    <p className="tabular-nums">
                      Observado: {formatBogotaDateTime(summary.observedAt)}
                    </p>
                  </div>
                </article>
              );
            })}
          </div>

          <details className="rounded-xl border border-sarin-line bg-sarin-canvas px-3.5 py-2">
            <summary className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-2 py-2 text-sm font-semibold text-sarin-ink">
              <span>Últimos eventos sanitizados e incidentes</span>
              <span className="tabular-nums text-xs font-normal text-sarin-muted">
                {numberFormat.format(overview.recentErrors.length)} eventos ·{" "}
                {numberFormat.format(overview.incidents.length)} incidentes
              </span>
            </summary>
            <div className="space-y-4 pb-2 pt-1">
              {overview.recentErrors.length === 0 ? (
                <p className="text-xs text-sarin-muted">
                  Sin eventos sanitizados recientes.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-sarin-line bg-sarin-paper">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-sarin-canvas text-sarin-muted">
                      <tr>
                        <th scope="col" className="p-2.5">
                          Hora (COT)
                        </th>
                        <th scope="col" className="p-2.5">
                          Frontera
                        </th>
                        <th scope="col" className="p-2.5">
                          Clase
                        </th>
                        <th scope="col" className="p-2.5">
                          HTTP
                        </th>
                        <th scope="col" className="p-2.5">
                          Código proveedor
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-sarin-line">
                      {overview.recentErrors.map((entry, index) => (
                        <tr
                          key={`${entry.boundary}-${entry.observedAt}-${index}`}
                        >
                          <td className="whitespace-nowrap p-2.5 tabular-nums text-sarin-muted">
                            {formatBogotaDateTime(entry.observedAt)}
                          </td>
                          <td className="p-2.5 font-medium text-sarin-ink">
                            {entry.boundary}
                          </td>
                          <td className="p-2.5 text-sarin-ink">
                            {entry.errorClass}
                          </td>
                          <td className="p-2.5 tabular-nums text-sarin-muted">
                            {entry.httpStatus ?? "N/A"}
                          </td>
                          <td className="p-2.5 text-sarin-muted">
                            {entry.providerCode ?? "N/A"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {overview.incidents.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-sarin-ink">
                    Historial reciente de incidentes
                  </p>
                  <ul className="space-y-2">
                    {overview.incidents.map((incident) => (
                      <li
                        key={incident.incidentKey}
                        className="rounded-lg border border-sarin-line bg-sarin-paper p-2.5 text-xs text-sarin-muted"
                      >
                        <p className="font-medium text-sarin-ink">
                          {FAMILY_LABELS[incident.family]} · {incident.code} ·{" "}
                          {SEVERITY_META[incident.lastSeverity].label}
                        </p>
                        <p className="mt-1 tabular-nums">
                          Entrega: {DELIVERY_LABELS[incident.deliveryState]} ·
                          Última observación:{" "}
                          {formatBogotaDateTime(incident.lastSeenAt)}
                          {incident.cooldownUntil !== null
                            ? ` · Cooldown hasta: ${formatBogotaDateTime(incident.cooldownUntil)}`
                            : ""}
                          {incident.resolvedAt !== null
                            ? ` · Resuelto: ${formatBogotaDateTime(incident.resolvedAt)}`
                            : ""}
                          {incident.lastAlertErrorClass
                            ? ` · Fallo aviso: ${incident.lastAlertErrorClass}`
                            : ""}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </details>
        </>
      )}
    </div>
  );
}
