# Gate local S11 y contrato de piloto apagado (`R1-S11-05`)

> **Estado real del módulo:** **Implementación verificable localmente, piloto externo no habilitado.** No existe cuenta, dominio verificado, clave activa ni envío real acreditado en este gate; no debe presentarse como recordatorios externos funcionando en producción.

- **Tarea:** `R1-S11-05` (Gate local S11 y contrato de piloto apagado)
- **Especificación:** [2026-10-22-external-appointment-reminders-design.md](../superpowers/specs/2026-10-22-external-appointment-reminders-design.md)
- **Plan normativo:** [2026-10-22-external-appointment-reminders.md](../superpowers/plans/2026-10-22-external-appointment-reminders.md) y [01-nucleo-restante.md](../implementation/fresha/plans/01-nucleo-restante.md#r1-s11-05)
- **Requisitos Fresha parciales cubiertos por S11:** `A06.04`, `A08.01`, `A08.02`, `A08.03`, `A08.04`, `A08.05` (permanecen `implementationResolved=false` / `status=pending` hasta completar R5 y la campaña integral Playwright MCP posterior a `BUILD-FREEZE`).
- **Ancestros integrados en `main`:**
  - `R1-S11-01`: `6652838` (`feat: add verified email reminder preferences and private receipts`)
  - `R1-S11-02`: `c5e7527` (`feat: add occurrence external reminder jobs and transactional hooks`) y `b17e4f4` (`test: include 0012 external reminder migration in recovery drill`)
  - `R1-S11-03`: `1797346` (`feat: add signed external reminder runner and recoverable Resend transport`)
  - `R1-S11-04`: `a84c6ae` (`feat: add external email reminder consent and opt-out UI`)

## Revisión independiente de rama compuesta (`S07 / S09 / S10 / Attendance / S11`)

1. **Primitiva única transaccional:** `prepareAppointmentInTransaction` en `src/lib/server/bookings.ts` conserva una sola ruta de preparación con `apply()` síncrono sin lecturas posteriores, reutilizada por `createAppointmentInTransaction` y `confirmClientWaitlistOffer` (`src/lib/server/waitlist-offers.ts`).
2. **Lectura antes de escritura (`read-before-write`):** comprobado por auditoría estática y por el proxy `assertReadBeforeWrite` en `tests/external-reminder-booking.integration.test.ts` sobre creación de cita, reprogramación cliente (`S07`), reprogramación del dueño, asistencia (`Attendance`), cancelación y confirmación de oferta en lista de espera (`S10`), sin violaciones tras escribir locks, cuota `paidTrial` o proyección pública `publicBusinesses`.
3. **Aislamiento con banderas apagadas:** con `SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED=false`, `SARIN_EXTERNAL_EMAIL_SEND_ENABLED=false` y `SARIN_EXTERNAL_EMAIL_INFRA_READY=false`, el flujo completo de reserva, reprogramación, asistencia, `waitlistOffers` y recordatorios in-app (`reminderPreferences` / `reminderReceipts`) opera sin crear documentos en `externalReminderJobs` ni realizar llamadas HTTP externas (`0` peticiones fuera de loopback).
4. **Índices D1 y límites de transporte:** la migración `cloudflare/migrations/0012_external_appointment_reminders.sql` y las consultas reales en `cloudflare/src/data.ts` respetan los límites del protocolo (`<= 100` escrituras por transacción en backfill de hasta `50` citas, rechazo `413` en `51` sin parciales, y limpieza acotada a `20` registros por tick).
5. **Privacidad en Firestore Rules:** `firestore.rules` y `tests/firestore.rules.test.ts` verifican denegación total de lectura y escritura desde navegador (anónimo, cliente, dueño, tercero y claim forjado `superadmin`) sobre `externalReminderSettings`, `externalReminderPreferences`, `externalReminderJobs` y `externalReminderControl`.

## Banderas, variables y estado de infraestructura (sin secretos)

En `cloudflare/wrangler.jsonc`, todas las banderas del módulo permanecen explícitamente deshabilitadas (`"false"`):

| Variable | Valor en código/despliegue | Naturaleza |
| --- | --- | --- |
| `SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED` | `"false"` | Bandera booleana estricta (preparación de jobs) |
| `SARIN_EXTERNAL_EMAIL_SEND_ENABLED` | `"false"` | Bandera booleana estricta (despacho HTTP al proveedor) |
| `SARIN_EXTERNAL_EMAIL_INFRA_READY` | `"false"` | Constancia operativa explícita de infraestructura lista |
| `SARIN_EXTERNAL_EMAIL_FROM` | Sin configurar | Remitente técnico fijo autorizado (`Sarin <...>`) |
| `SARIN_EXTERNAL_EMAIL_ORIGIN` | Sin configurar | Origen HTTPS allowlisted para enlace seguro `/b/{slug}#mis-citas` |
| `SARIN_RESEND_API_KEY` | Sin configurar (server-only) | Secreto de API de envío Resend |
| `SARIN_EXTERNAL_EMAIL_RUN_KEY` | Sin configurar (server-only) | Secreto HMAC para `POST /api/internal/external-reminders/run` |
| `SARIN_EXTERNAL_EMAIL_CONTENT_KEY` | Sin configurar (server-only) | Clave maestra de 32 bytes base64 (subclaves HKDF contacto/payload) |

No se encontró ninguna cuenta Resend, dominio verificado ni secreto operativo en el repositorio; la integración en código usa exclusivamente `fetch` simulado y llaves sintéticas locales en pruebas.

## Requisitos previos obligatorios antes de habilitar piloto externo

1. Cuenta Resend autorizada con alcance y presupuesto verificados (tarifa, límite diario/mensual y cupos operativos `100` global / `20` por negocio por día UTC).
2. Dominio propio verificado en Resend y dirección `SARIN_EXTERNAL_EMAIL_FROM` permitida bajo identidad técnica `Sarin` (sin suplantar marca o `reply-to` del centro).
3. Clave API de envío `SARIN_RESEND_API_KEY` con permisos mínimos y origen `SARIN_EXTERNAL_EMAIL_ORIGIN` allowlisted HTTPS.
4. Secretos independientes server-only `SARIN_EXTERNAL_EMAIL_RUN_KEY` y `SARIN_EXTERNAL_EMAIL_CONTENT_KEY` (32 bytes) provisionados en Worker/Container (nunca `NEXT_PUBLIC_*`).
5. Documentación de tratamiento/retención del proveedor externo y revisión del aviso versionado `external_email_service_v1`.
6. Autorización explícita e independiente posterior a este gate para ejecutar una única prueba real sobre un destinatario demo verificado y cita sintética, comprobando: recepción e ID sanitizado, distinción entre `accepted` y `delivered`, baja inmediata, cancelación y reprogramación antes de ampliar alcance.

## Respaldo, restauración y rollback sin envíos

- **Respaldo y restauración verificados (`tests/external-reminder-booking.integration.test.ts` y `tests/reminder-data-maintenance.test.ts`):** `classifyBackupDocument`, `sanitizeBackupSql` y `verifyD1Backup` sobre D1/Miniflare preservan configuraciones, preferencias, recibos de comando (`command_receipt`), presupuestos (`daily_budget`), citas y cuotas `paidTrial`, eliminan `encryptedPayload` y `leaseToken` del SQL sanitizado, rechazan campos no clasificados (`D1_BACKUP_UNCLASSIFIED`) y marcan `externalReminderJobs` y `run_lease` con `backupControl: { version: 1, executable: false }` para impedir reenvíos automáticos al restaurar.
- **Rollback ensayado (`tests/external-reminder-runner.integration.test.ts`):** pasar `SARIN_EXTERNAL_EMAIL_SEND_ENABLED=false` (junto a `PREPARE_ENABLED=false` e `INFRA_READY=false`) detiene todo `POST` (`attempted=0`, `accepted=0`) manteniendo activos los lectores privados (`readExternalReminderStatus`), la baja del cliente, la reconciliación pasiva de entregas ya aceptadas, la purga acotada de payloads vencidos, los índices `0012` y la invalidación transaccional al cancelar citas, sin restaurar citas ni cuotas `paidTrial` y sin revertir a un binario anterior que ignore invalidaciones.

## Comprobaciones ejecutadas en el worktree aislado (`E:/Proyectos/SarinBot-worktrees/r1-s11-05`)

| Comprobación | Resultado observado | Código |
| --- | --- | --- |
| `pnpm run typecheck` (`tsc --noEmit`) | Limpio, sin diagnósticos de TypeScript | `0` |
| Suite focal S11 y regresiones D1 (10 archivos Vitest) | `10 passed (10)` archivos, `150 passed (150)` pruebas, `0` omitidas (`67.99s`; incluye sonda `assertReadBeforeWrite`, `flags=false` + in-app con `0` fetch externos, ciclo completo `sanitizeBackupSql` -> `verifyD1Backup`, rollback sin envío y `tests/reminder-data-maintenance.test.ts`) | `0` |
| `pnpm --filter sarin-cloudflare-host run check` (`TEMP`/`TMP` en `E:`) | `219 passed, 0 failed, 0 skipped`, `tsc --noEmit` limpio y `wrangler deploy --dry-run` (`Total Upload: 1119.73 KiB / gzip: 204.63 KiB`, `SARIN_EXTERNAL_EMAIL_*` en `"false"`) | `0` |
| `pnpm run test:rules` (emulador oficial Firestore + Auth, JRE 21) | `10 passed (10)` archivos, `119 passed (119)` pruebas (`131.79s`; incluye `18/18` en `tests/firestore.rules.test.ts` con denegación total al SDK navegador sobre las 4 colecciones S11) | `0` |
| `pnpm run build` (Next.js `16.4.3`, Turbopack) | `21/21` páginas estáticas generadas sin errores tras reintento por aviso de seguridad agente en local | `0` |
| `pnpm test` (`vitest run` en host Windows Node `v26.13.1`) | `350 passed, 11 skipped, 3 failed (364)` archivos, `5107 passed, 125 skipped, 3 failed (5235)` pruebas (`259.33s`). `tests/recovery-drill.test.ts` falló en local únicamente por `RECOVERY_DRILL_PNPM_11_REQUIRED` bajo Node `v26.13.1` (validado en CI sobre Node `24.22.1` / `pnpm@11.23.0`). Las otras 2 suites D1 de WhatsApp afectadas por contención/timeout bajo 364 workers (`tests/platform-whatsapp-admin-d1.integration.test.ts` y `tests/platform-whatsapp-automation-d1.integration.test.ts`) pasaron `2/2` archivos (`40/40` pruebas, `65.43s`, código `0`) en reejecución directa | `1` (local host; verificado en CI) |

## Alcance excluido y trabajo diferido

- **Excluido de S11:** casos de salud y menores representados (`health` / `represented_minor`), consentimientos y envíos de marketing, SMS/WhatsApp/voz, webhooks en tiempo real, remitente propio por negocio y orquestador conversacional.
- **Diferido al tramo final:** campaña visual integral con Playwright MCP tras `BUILD-FREEZE` (incluyendo vistas `320px`, `390px`, `1280px` y zoom nativo `200%`), así como el puerto de UI/gateway correspondiente en `E:/Proyectos/AgendIA`.
