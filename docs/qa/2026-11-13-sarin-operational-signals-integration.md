# Reporte QA de integracion: senales operativas (`R0-OBS-I`)

- **Tarea:** `R0-OBS-I` (Integrar senales operativas, sanitizacion negativa, D1 y Firestore)
- **Repositorio:** `Sarin Bot` (rama base `main`: `1e85053804b9cb09011d8b1d58284008033c1b0b`)
- **Especificacion:** [2026-10-30-sarin-operational-signals-design.md](../superpowers/specs/2026-10-30-sarin-operational-signals-design.md) (`sha256=e4a3e58af27f4141891aed81e1351b6cf2ec986ff9a10aaa475b0019d4f869c5`)
- **Plan de implementacion:** [2026-10-30-sarin-operational-signals.md](../superpowers/plans/2026-10-30-sarin-operational-signals.md) (`sha256=3b9885a2216486423d59b6f241205ed758b5c6f8032ba746a2460040b2f7711a`)
- **Ancestros integrados (`R0-OBS-B1..B4`):**
  - `R0-OBS-B1`: `32d299c0532511fe68a42ec235a0e6d800167a79`
  - `R0-OBS-B2`: `d307d1b9e72e53830424fa8d7fe4d3a39df91eb4`
  - `R0-OBS-B3`: `da880819e0e89f6ae95a00f099991c3c6bc146ec`
  - `R0-OBS-B4`: `1e85053804b9cb09011d8b1d58284008033c1b0b`

## Entregables del gate (`R0-OBS-I`)

1. [tests/operational-signals.integration.test.ts](../../tests/operational-signals.integration.test.ts): 9 pruebas de integracion sobre runtime Workerd (Miniflare), bases SQLite/D1 reales (`SARIN_DB` y `SARIN_RECOVERY_DB`), clasificacion completa de respaldo D1 (`classifyBackupDocument`), manejadores reales Next (`GET /api/admin/operational-signals` y `POST /api/internal/operational-signals`) y componente `<AdminOperationalSignals />`.
2. [tests/operational-signals-firestore.test.ts](../../tests/operational-signals-firestore.test.ts): 2 pruebas contra el emulador oficial de Firestore y `firestore.rules` (sin indices compuestos adicionales).
3. [scripts/firestore-emulator-tests.mjs](../../scripts/firestore-emulator-tests.mjs): registro de `tests/operational-signals-firestore.test.ts` en `pnpm run test:rules`.
4. [docs/qa/2026-11-13-sarin-operational-signals-integration.md](./2026-11-13-sarin-operational-signals-integration.md): este informe QA.

## Matriz de cobertura `OBS-01` .. `OBS-10`

| Requisito | Alcance verificado | Evidencia directa en pruebas |
| --- | --- | --- |
| `OBS-01` | Seis familias tecnicas (`engine_errors_and_latency`, `d1_contention`, `queue_pressure`, `uncertain_reservations`, `cron_and_retention`, `ai_and_whatsapp_budget`) con transiciones `ok`, `warning`, `critical` y `unknown` en ventanas `5m`/`15m`/`60m` | `tests/operational-signals.integration.test.ts` (pruebas 1 a 6 y 8), `tests/operational-signals-model.test.ts`, `tests/operational-signals-server.test.ts` |
| `OBS-02` | Separacion estricta frente a metricas comerciales S17/R5 | `tests/operational-signals.integration.test.ts` (prueba 9: DOM sin `conversiones`, `ingresos`, `citas por negocio` ni `retención de clientes`), `tests/admin-operational-signals.test.tsx` |
| `OBS-03` | `observability.*` apagado en `cloudflare/wrangler.jsonc` y compatibilidad de despliegue | `cloudflare/wrangler.jsonc` (`enabled: false`, `logs.enabled: false`, `traces.enabled: false`) y `pnpm --filter sarin-cloudflare-host run check` (214/214 pruebas + `wrangler deploy --dry-run`) |
| `OBS-04` | Sanitizacion negativa con canarios sintéticos (`sk-canary-999`, `Bearer jwt-canary`, `jwt-canary`, `+573005550199`, `persona@ejemplo.test`, `cuerpo de cita confidencial`) en SQLite, JSON HTTP, DOM y alerta | `tests/operational-signals.integration.test.ts` (pruebas 1 y 9), `tests/operational-signals-firestore.test.ts` (prueba 1), `tests/operational-signals-model.test.ts` |
| `OBS-05` | Clasificacion integral de documentos D1 (`classifyBackupDocument`) sin `D1_BACKUP_UNCLASSIFIED` y paridad con Firestore/reglas | `tests/operational-signals.integration.test.ts` (prueba 5e), `tests/operational-signals-firestore.test.ts` (pruebas 1 y 2), `tests/recovery-backup-classification.test.ts`, `pnpm run test:rules` |
| `OBS-06` | Huella `incidentKey` (`sha256`), cooldown 6h en `warning` y `critical`, escalada inmediata y `uncertain` sin reintento automatico (+7h) | `tests/operational-signals.integration.test.ts` (prueba 9), `tests/operational-signals-model.test.ts`, `tests/operational-signals-server.test.ts` |
| `OBS-07` | Canal externo apagado por defecto (`SARIN_OPERATIONAL_ALERTS_ENABLED="false"`), plantilla `[Sarin Ops]` con `alsdevstudio.com` y omision en mantenimiento | `cloudflare/wrangler.jsonc`, `tests/operational-signals.integration.test.ts` (pruebas 5d, 7 y 9), `cloudflare/tests/router.test.mjs`, `tests/operational-signals-server.test.ts` |
| `OBS-08` | Lista blanca estricta en mantenimiento (`GET /api/admin/operational-signals` con `Bearer`, rechazo `503` para query/hash/slash/sin token/no-`GET`), remocion de `x-sarin-ops-*`, cabeceras `no-store`, `401`/`403` y `/api/internal/*` cerrado (`404`) | `tests/operational-signals.integration.test.ts` (prueba 7), `cloudflare/tests/router.test.mjs` |
| `OBS-09` | Degradacion segura ante `operationalSignalsWorker` corrupto y fallos D1 de lectura/escritura (`unknown`, contadores `signalReadFailures`/`signalWriteFailures`, trafico D1 y `completeChat` sin bloqueo) | `tests/operational-signals.integration.test.ts` (prueba 8), `cloudflare/tests/operational-signals.test.mjs` |
| `OBS-10` | Panel `<AdminOperationalSignals />` conectado mediante `apiFetch` -> proxy Worker en mantenimiento -> Next `/api/admin/operational-signals` | `tests/operational-signals.integration.test.ts` (prueba 9: `Contención D1`, `Incierto`, 6 `[data-signal-family]`), `tests/admin-operational-signals.test.tsx`, `tests/admin-modules.test.tsx` |

## Paridad D1 vs Firestore oficial y respaldo

- **Miniflare Workerd + SQLite (`tests/operational-signals.integration.test.ts`):** ejercita migraciones reales de `SARIN_DB` y `SARIN_RECOVERY_DB`, conflictos CAS reales (5 reintentos y agotamiento 409), limite `413` (`DATA_LIMIT`), cierre de recuperacion (`DATA_RECOVERY_CLOSED` `503`), cola `PriorityFifoQueue` con `waitP95` y rechazos `429`, ciclo Cron completo (`recoverWorkerResponseQuota`, `recovery_backup`, `admin_payment_retention`, `platform_whatsapp_retention`) y clasificacion de todas las filas persistidas en `app_documents` con `classifyBackupDocument` sin emitir `D1_BACKUP_UNCLASSIFIED`.
- **Emulador oficial de Firestore + `firestore.rules` (`tests/operational-signals-firestore.test.ts`):** valida lectura y escritura entre dos instancias Admin independientes sin nuevos indices compuestos, lectura en `SARIN_RECOVERY_MODE="recovery"` sin `runTransaction`, sanitizacion de `providerCode` y bloqueo completo en `firestore.rules` para acceso anonimo, cliente, propietario y reclamo forjado `{ isSuperadmin: true }` sobre `serverSettings/operationalSignals` y `serverSettings/operationalSignalsWorker`.

## Verificaciones ejecutadas (worktree `E:/Proyectos/SarinBot-worktrees/r0-obs-i`)

| Comprobacion | Resultado observado | Codigo |
| --- | --- | --- |
| `pnpm run typecheck` | Limpio sin errores de TypeScript | `0` |
| Suite focal `R0-OBS` (7 archivos Vitest con `SARIN_TEST_AGE_PATH`) | `7 passed (7)` archivos, `65 passed (65)` pruebas (`89.41s`; incluye `9/9` en `tests/operational-signals.integration.test.ts`) | `0` |
| `pnpm run test:rules` (emulador Firestore + JRE 21 portable) | `10 passed (10)` archivos, `118 passed (118)` pruebas (`161.21s`; incluye `2/2` en `tests/operational-signals-firestore.test.ts` en `1901ms`) | `0` |
| `pnpm --filter sarin-cloudflare-host run check` (`TEMP`/`TMP` local) | `214 passed, 0 failed, 0 skipped`, `tsc --noEmit` limpio, `wrangler deploy --dry-run` (`Total Upload: 1113.35 KiB / gzip: 203.07 KiB`) | `0` |
| `pnpm test` (`vitest run` con `SARIN_TEST_AGE_PATH`) | `344 passed, 11 skipped (355)` archivos, `5054 passed, 116 skipped (5170)` pruebas (`220.34s`). Omitidos: 9 suites de emulador Firestore cubiertas por `test:rules`, `tests/local-journey.integration.test.ts` (`1 skipped`) y `tests/deepseek-intent.live.test.ts` (`1 skipped`) | `0` |
| `pnpm run build` (Next.js `16.4.3`, Turbopack, `20/20` paginas estaticas) | Superado tras el reintento local por aviso agente `SecurityFatalError` de Next.js `16.4.3` | `0` |
| `pnpm run build:landing` y `pnpm run check:landing` | Landing compilado y verificado (`41 public files`, sin configuracion backend) | `0` |
| `pnpm run build:pages` | Artefacto Pages preparado tras reintento por aviso agente en `landing/` | `0` |
| `node --test pages-gateway/tests/*.test.mjs` | `25 passed, 0 failed` | `0` |
| `node --test .agents/skills/avanzar/scripts/*.test.mjs` | `35 passed, 0 failed` | `0` |
| `pnpm audit --audit-level=high` | `10 vulnerabilities found` (`1 low`, `9 moderate`, `0` altas/criticas) | `0` |

## Confirmacion de aislamiento, banderas y brechas conocidas

- **Banderas por defecto preservadas:** `cloudflare/wrangler.jsonc` conserva `observability.enabled = false`, `observability.logs.enabled = false`, `observability.traces.enabled = false` y `SARIN_OPERATIONAL_ALERTS_ENABLED = "false"`. No se modificaron archivos de aplicacion ni configuracion en `R0-OBS-I`.
- **Cero efectos externos:** todas las pruebas usan proyectos e IDs sinteticos `demo-*`, dominio permitido `alsdevstudio.com`, envio YCloud simulado por doble de prueba, cero envios reales y cero inferencia pagada.
- **Limites honestos y trabajo diferido:**
  - La inspeccion visual en navegador vivo con Playwright MCP (incluyendo zoom al 200%, estados reales de carga y recorrido de foco) queda diferida para la fase posterior a `BUILD-FREEZE`; en este gate la interfaz `<AdminOperationalSignals />` se valido con `react-test-renderer` conectada al proxy Worker y al endpoint Next real.
  - La jornada local interactiva (`test:local` / `test:journey` / `tests/local-journey.integration.test.ts`) y la prueba viva de DeepSeek (`tests/deepseek-intent.live.test.ts`) quedaron omitidas al requerir servidor local levantado o credenciales externas.
  - El aviso `SecurityFatalError` de Next.js `16.4.3` aplica unicamente a ejecuciones bajo deteccion de agente local sin bloqueos en `CI=true`; actualizar Next.js queda fuera de `R0-OBS-I` para preservar `pnpm-lock.yaml`.
