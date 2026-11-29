# Conservación y solicitudes privadas: recordatorios

Los recordatorios no tienen un cuerpo guardado ni copian servicio, contacto o respuestas. Sí conservan identificadores personales: `ownerUid`/`uid`, negocio, cita, revisiones/huellas de permisos, horario de la ocurrencia y marcas de visto o estado de despacho. Son datos privados. Las preferencias, recibos y trabajos no se incluyen en la ficha pública, logs, capturas o respuestas a terceros.

## Recordatorios in-app (`reminderPreferences` / `reminderReceipts`)

Se guardan en `businesses/{id}/reminderPreferences/{hash}` y `businesses/{id}/reminderReceipts/{hash}`. Solo hay un recibo por cuenta/cita/antelación; marcar otra ocurrencia lo sustituye. Desactivar no borra los vistos. En este incremento no hay purga automática ni TTL; un recibo acompaña la conservación de su cita. Revertir al runtime v18 deja estos documentos intactos.

## Recordatorios externos por correo (S11)

Además de las dos subcolecciones in-app anteriores, el módulo S11 incorpora cuatro ubicaciones privadas sin exposición al SDK del navegador (`firestore.rules` niega toda lectura/escritura directa y `shared/data-protocol.ts` solo las habilita para backend autorizado):

- `businesses/{id}/externalReminderSettings/current`: habilitación del negocio (`ownerUid`, `revision`, `enabled`, `noticeVersion`, `updatedAt`).
- `businesses/{id}/externalReminderPreferences/{hash}`: preferencia independiente del cliente (`uid`, `emailFingerprint` HMAC-SHA256 con subclave HKDF `external-email-contact-v1`, `authCutoff`, anclas de consentimiento vigentes y `noticeVersion`). No almacena la dirección de correo en texto plano; al desactivar permite borrar huella, anclas y cutoff.
- `externalReminderJobs/{hash}`: trabajo por ocurrencia (`businessId`, `appointmentId`, `uid`, `occurrence`, estado, `providerId`, `deliveryState`, `invalidatedAt` monotónico y marcas de purga).
- `externalReminderControl/{hash}`: unión estricta de `command_receipt` (constancia idempotente de cambios de settings/preferencia, sin TTL automático), `run_lease` (candado operativo `dispatch`) y `daily_budget` (contadores agregados por día UTC, depurables tras 30 días).

### Minimización, cifrado transitorio y purga acotada

- El payload saliente cifrado (`encryptedPayload`, AES-256-GCM con subclave HKDF `external-email-payload-v1` y AAD=`externalReminderJobs/{jobId}`) se construye únicamente al reclamar el primer intento dentro de la ventana y lleva `payloadPurgeAt = expiresAt`.
- El payload cifrado se elimina al aceptar el proveedor, al producirse un fallo terminal o invalidación antes del envío, o al vencer `payloadPurgeAt` mediante limpieza acotada (`cleanupExpiredExternalReminderData`, máximo `20` registros por ciclo, activa incluso con `SARIN_EXTERNAL_EMAIL_SEND_ENABLED=false`).
- La tumba mínima del trabajo (`purgeAt = sourceStartAt + 30d`) y los contadores `daily_budget` (`updatedAt <= now - 30d`) se purgan de forma acotada para evitar rearmar avisos ya aceptados o suprimidos dentro del ciclo de la ocurrencia.
- Las rutas de consulta (`GET .../settings`, `.../preference`, `.../status`) nunca ejecutan purgas ni mutaciones.

### Respaldo, restauración y límite del proveedor externo

- En respaldos privados (`scripts/lib/recovery-classification.mjs`), `classifyBackupDocument` exige esquema estricto en las cuatro colecciones S11 (cualquier campo inesperado falla cerrado con `D1_BACKUP_UNCLASSIFIED`), elimina `encryptedPayload`, `leaseToken` y `reason`, conserva `externalReminderSettings`, `externalReminderPreferences`, `command_receipt` y `daily_budget`, y envuelve `externalReminderJobs` y `run_lease` en `backupControl: { version: 1, executable: false }` para impedir su ejecución automática tras restaurar.
- La eliminación o purga local en D1/Firestore **no borra** correos, metadatos o eventos de supresión ya aceptados por el proveedor externo (Resend). Antes de habilitar un piloto real, el operador debe verificar la retención contractual y política de privacidad del proveedor e informar al cliente mediante el aviso vigente (`external_email_service_v1`).

### Rollback seguro sin envíos

- Para detener envíos externos sin perder integridad ni trazabilidad: fijar primero `SARIN_EXTERNAL_EMAIL_SEND_ENABLED=false` (y, si aplica, `SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED=false` y `SARIN_EXTERNAL_EMAIL_INFRA_READY=false`).
- Mantener activos los lectores privados, las bajas del cliente, los hooks de invalidación transaccional (`cancelAppointment`, reprogramación y asistencia), la reconciliación de entregas pendientes, la limpieza acotada de payloads/tumbas y los índices `0012_external_appointment_reminders.sql`.
- **No** revertir a un binario anterior que ignore invalidaciones mientras exista un runner o trabajos activos, ni restaurar citas o cuotas `paidTrial` para deshacer este módulo.

## Procedimiento operativo

Aplicar como parte de una solicitud de exportación o eliminación autorizada y verificada. Esta función no se expone al navegador y no decide si una solicitud debe atenderse. El operador debe confirmar identidad, alcance y conservación aplicable, y completar también los procedimientos existentes de citas/cuenta/negocio. Estos helpers gestionan las dos colecciones in-app y las cuatro ubicaciones S11 (`externalReminderSettings`, `externalReminderPreferences`, `externalReminderJobs` y `externalReminderControl` con `kind: 'command_receipt'`, dejando intactos `run_lease` y `daily_budget`).

1. Antes de eliminar una cuenta o negocio, poner los escritores relevantes en mantenimiento y drenar operaciones. Obtener un respaldo privado vigente con el procedimiento existente de D1. No borrar primero el negocio: sus subcolecciones sobreviven.
2. Importar `exportReminderData` y `deleteExportedReminderData` de `src/lib/server/reminder-data-maintenance.ts` en una herramienta administrativa de confianza. Pasar explícitamente la instancia `Database` autorizada; el helper no elige producción, no contiene credenciales ni tiene CLI o ruta HTTP pública.
3. Exportar el ámbito exacto. El resultado contiene versión, ámbito, documentos completos y SHA-256 de contenido. Guardarlo fuera de Git en el expediente privado; no imprimir datos personales en logs. Para una cita: `{businessId, appointmentId}` exporta sus recibos y conserva preferencias. Para una cuenta en un negocio: `{businessId, ownerUid}` exporta preferencias y recibos. Para un negocio: `{businessId}` exporta ambas colecciones completas. Los identificadores de la consulta provienen del expediente verificado, no de `visitedTenants`.
4. Para una cuenta completa, inventariar todos los negocios y también padres ausentes que tengan estas subcolecciones desde el respaldo completo de D1; ejecutar el ámbito de esa cuenta en cada negocio. No usar únicamente el historial visitado ni solo los negocios activos. En Firestore, recorrer también ancestros ausentes del exportador existente. Eliminar una cita/cuenta/negocio de la colección principal no elimina los documentos hijos.
5. Tras revisar y archivar la exportación, pasar ese objeto exacto a `deleteExportedReminderData(db, exported)`. La función relee el inventario y compara su contenido en una transacción antes de borrar. Una modificación, alta o baja concurrente produce conflicto; no se adopta automáticamente una exportación nueva ni se borra parcialmente. Revisar el nuevo estado y repetir solo tras resolverlo.
6. La transacción admite como máximo100 documentos. Si se supera, dividir primero por cuenta y, si hace falta, por cita (`ownerUid` y `appointmentId` pueden combinarse). Reexportar cada ámbito, revisarlo y borrarlo; al final, exportar otra vez el ámbito original para incluir preferencias restantes. Una lectura que exceda el límite de almacenamiento falla explícitamente; usar el inventario completo del respaldo para subdividir sin perder padres o cuentas. No añadir un `limit` que oculte datos pendientes.
7. Verificar con otra exportación que el ámbito original queda vacío y que registros vecinos conservan sus huellas. Completar la eliminación de citas/cuenta/negocio correspondiente y verificarla por separado. Conservar solo evidencia mínima de ejecución según la política del expediente; los respaldos privados siguen su propio plazo de conservación, no desaparecen con la eliminación de datos activos.

Ejemplo del núcleo, dentro de la herramienta administrativa y con `db` ya elegido y autorizado:

```ts
const exported = await exportReminderData(db, { businessId, ownerUid });
// Guardar y revisar exported en el expediente privado antes de continuar.
await deleteExportedReminderData(db, exported);
const after = await exportReminderData(db, exported.scope);
if (after.documents.length !== 0) throw new Error('Verificación de eliminación pendiente');
```

## Ensayo seguro

`tests/reminder-data-maintenance.test.ts` ejecuta exportación, borrado y verificación de ausencia para cita, cuenta y negocio en D1 real con datos sintéticos tanto para recordatorios in-app como para `externalReminderJobs`, `externalReminderPreferences`, `externalReminderSettings` y `command_receipt` (preservando `run_lease` y `daily_budget`), rechaza inventarios alterados, identidades incoherentes y lotes superiores a 100 documentos. Complementariamente, `tests/external-reminder-booking.integration.test.ts` valida el ciclo de clasificación, sanitización (`sanitizeBackupSql`) y restauración verificada (`verifyD1Backup`) sin fuga de secretos cifrados ni reactivación de jobs restaurados. Ningún ensayo usa red de producción ni realiza envíos o eliminaciones reales.
