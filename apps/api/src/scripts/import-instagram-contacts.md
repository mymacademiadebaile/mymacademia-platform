# Importación administrativa de contactos de Instagram

El comando usa `src/scripts`, la ubicación de los scripts administrativos de la API. Lee `01_CONTACTS`, detecta su fila de encabezados y contrasta los conflictos `IDENTITY` de `04_CONFLICTS`. Las celdas se tratan como datos. No ejecuta fórmulas ni instrucciones del archivo. El Excel original permanece intacto.

Usa `exceljs`, ya instalado. Comparte los esquemas Zod de recepción (`contact-validation.ts`), valida documentos Mongoose y reutiliza `assertDniAvailable`, bloqueos de identidad, `withRequiredTransaction` y `AuditLogModel`. No modifica las validaciones generales.

## Preparación y dry-run

Desde la raíz del repositorio, con las dependencias instaladas:

```powershell
pnpm --filter @mym/shared build
pnpm --filter @mym/api import:instagram -- --file 'C:\Users\HP\Downloads\MYM_ACADEMIA_INSTAGRAM_CONTACTS (2).xlsx' --organization 6abbc45c7678e47e5e342f37 --branch 6abbc45d7678e47e5e342f38 --dry-run --opportunities --report '../../artifacts/instagram-import/dry-run.json'
```

La conexión utiliza `MONGODB_URI` y la configuración existente de `apps/api/.env`. Los argumentos `--organization` y `--branch` son ObjectId explícitos. Se verifican la organización activa, la sede activa y su pertenencia a la organización. Las rutas relativas de este comando se resuelven desde `apps/api`.

`--dry-run` es opcional: es el comportamiento predeterminado. Este modo no guarda contactos, oportunidades, auditorías ni bloqueos. La inicialización automática de colecciones e índices está deshabilitada en ambos modos. `--execute` y `--dry-run` son incompatibles.

Para ejecutar sin el wrapper de pnpm, desde `apps/api`:

```powershell
node --import tsx src/scripts/import-instagram-contacts.ts --file 'C:\Users\HP\Downloads\MYM_ACADEMIA_INSTAGRAM_CONTACTS (2).xlsx' --organization 6abbc45c7678e47e5e342f37 --branch 6abbc45d7678e47e5e342f38 --dry-run --opportunities --report '../../artifacts/instagram-import/dry-run.json'
```

## Reglas y alcance

- Los campos opcionales desconocidos quedan ausentes. DNI y teléfono se normalizan según las reglas existentes. Los correos se guardan en minúsculas.
- Los contactos nuevos tienen `source.platform=INSTAGRAM`, `isActive=true` y ambas preferencias de comunicación en `false`. Las celdas `TRUE` del archivo no se consideran prueba de autorización. Las preferencias preexistentes se preservan.
- `source.externalId` conserva el identificador suministrado o una referencia estable al hilo de Instagram. Si solo existe usuario, usa `instagram:user:<usuario>`. El usuario y la referencia original también se guardan en notas. La clave de creación es determinista y no depende del nombre del archivo ni de la sede.
- `source.firstContactAt` solo se carga con una fecha completa válida. Una fecha como `2026-11` permanece como texto en notas. El importador suprime el valor automático `Date.now` del modelo para fechas históricas desconocidas.
- Compara DNI, email, teléfono normalizado, nombre completo, identificador externo, clave de creación y referencias explícitas al usuario en notas. La búsqueda abarca toda la organización, incluidas otras sedes y registros inactivos.
- DNI o referencia externa coincidente requieren nombres compatibles. Un nombre junto con un teléfono/email coincidente puede corroborar una identidad única. Un nombre solo, canales compartidos, datos incompatibles o varias identidades quedan en conflicto. No hay fusiones automáticas.
- Antes de escribir, detecta colisiones dentro del mismo archivo y bloquea sus participantes importables. También considera identificadores compartidos con filas excluidas o incompletas.
- Un alumno existente se informa y permanece intacto. No crea un contacto puente ni modifica el alumno. Un contacto existente se completa únicamente con campos faltantes. Las notas se agregan una sola vez cuando hace falta, sin truncar contenido. Si no caben, queda pendiente de revisión.
- Un nombre o apellido de menos de dos caracteres queda incompleto. Nombres inferidos exclusivamente del usuario y conflictos de identidad quedan pendientes. Los conflictos de horario se conservan como información comercial.
- Excluye las marcas comerciales de exclusión, `doNotContact`, los roles explícitos de personal/proveedor/spam y las coincidencias con usuarios y docentes de la academia. Cristian Suarez se excluye cuando la conversación es solo sobre la inauguración.
- Tamara Ledesma conserva la reserva pendiente de verificación en notas. No se registra una reserva ni se presume inscripción, asistencia o pago.
- `--opportunities` habilita oportunidades `OPEN` solo cuando existe una única clase activa de la sede con nombre exacto o disciplina exacta del catálogo. No interpreta sinónimos ni elige entre grupos o intereses múltiples. No crea clases ni cambia oportunidades existentes. Sin coincidencia inequívoca, mantiene el interés en notas.
- No escribe alumnos, inscripciones, reservas, asistencias, pagos, cuotas, beneficios ni credenciales.

Cada fila ejecutable vuelve a consultar identidades y destino dentro de una transacción. La creación/actualización, su auditoría y las oportunidades se confirman juntas. Las transacciones son obligatorias: no hay alternativa de escritura sin atomicidad. Los índices únicos de identidad y oportunidades deben estar instalados según los modelos existentes. Una colisión concurrente de índice se informa para reintentar; el importador no elimina índices.

## Informe

`--report <ruta.json>` genera un resumen y un resultado por fila, con fila Excel, stagingId, estado, motivos, campos inválidos, identidad existente, oportunidades y datos originales. Sin este argumento se genera `artifacts/instagram-import-<timestamp>.json` desde el directorio de ejecución.

Los informes contienen datos personales necesarios para revisar las filas y están bajo `artifacts/`, ignorado por Git. La consola muestra únicamente contadores y la ruta del informe. Las auditorías guardan actor, fila, hash SHA-256 del archivo, clave de creación y campos modificados, sin copiar el contenido de las conversaciones.

Los estados son `NEW`, `EXISTING`, `UPDATED`, `STUDENT`, `INCOMPLETE`, `EXCLUDED`, `CONFLICT` y `ERROR`. `existingContacts` incluye los actualizados; `updatedContacts` es su subconjunto. `existingStudents` también incluye alumnos detectados en coincidencias ambiguas, sin afirmar que se resolvió su identidad. `skipped` suma alumnos, incompletos, excluidos, conflictos y errores. Un error por fila no impide procesar las restantes; produce código de salida 1. Una falla global deja un informe `FAILED`.

## Resultado del dry-run real del 26/11/2026

Destino verificado: M&M Academia de Baile, sede La Plata.

| Resultado | Cantidad |
|---|---:|
| Registros procesados | 43 |
| Contactos nuevos previstos | 29 |
| Contactos existentes | 0 |
| Contactos actualizados | 0 |
| Alumnos existentes detectados | 0 |
| Oportunidades OPEN previstas | 8 |
| Incompletos | 9 |
| Conflictos de identidad | 4 |
| Excluidos | 1 |
| Errores | 0 |
| Registros omitidos | 14 |

El resumen decorativo del Excel no determina la importabilidad: los resultados se calculan desde las 43 filas reales y la base consultada. Tres de las nueve filas incompletas también tienen conflictos de identidad de origen; cada fila se cuenta una sola vez en el motivo principal.

Informe individual: `artifacts/instagram-import/dry-run.json` desde la raíz del repositorio. Las cantidades pueden cambiar al repetir la consulta si cambian la base o el Excel.

## Pruebas

Desde `apps/api`, estos comandos no usan las credenciales de producción para las pruebas de integración: las pruebas crean un replica set temporal.

```powershell
node node_modules/vitest/vitest.mjs run src/scripts/instagram-import.test.ts src/modules/admin/contacts.delete.test.ts
node node_modules/vitest/vitest.mjs run
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```

Las pruebas del importador verifican creación, duplicados, idempotencia, concurrencia, normalización, datos opcionales, incompletos, alumnos existentes, conflictos, exclusiones, consentimiento, oportunidades, reversión de transacciones y preservación de registros académicos y financieros. También verifican el formato Excel y el CLI.

Verificación realizada el 26/11/2026: las 533 pruebas de los 53 archivos de la API pasaron, incluidas 23 pruebas nuevas del importador. El typecheck de la API y `git diff --check` también pasaron. El informe final contiene 43 resultados individuales y su hash coincide con el SHA-256 del archivo original.

## Ejecución real, únicamente después de autorización explícita

La importación real se ejecutó el 26/11/2026 después de la autorización explícita del usuario en la conversación. La auditoría utilizó la cuenta administrativa de M&M configurada en el entorno, verificada como activa y con acceso a la sede La Plata.

Resultado confirmado en MongoDB: 29 contactos nuevos, 8 oportunidades `OPEN`, 37 eventos de auditoría y cero errores. Quedaron fuera 9 incompletos, 4 conflictos de identidad y 1 excluido. La simulación posterior detectó los 29 contactos existentes y propuso cero altas, cero actualizaciones y cero oportunidades nuevas. Los hashes y cantidades de las 17 colecciones protegidas de datos académicos y financieros permanecieron idénticos.

Informes locales desde la raíz del repositorio: `artifacts/instagram-import/execute.json`, `artifacts/instagram-import/post-execute-dry-run.json` y `artifacts/instagram-import/verification.json`.

Para futuras ejecuciones, el responsable debe proporcionar el ID de un usuario activo ADMIN con acceso a La Plata o SUPER_ADMIN.

Después de autorizar, desde la raíz, establecer `INSTAGRAM_IMPORT_ACTOR_ID` con ese ID y ejecutar:

```powershell
pnpm --filter @mym/api import:instagram -- --file 'C:\Users\HP\Downloads\MYM_ACADEMIA_INSTAGRAM_CONTACTS (2).xlsx' --organization 6abbc45c7678e47e5e342f37 --branch 6abbc45d7678e47e5e342f38 --execute --actor $env:INSTAGRAM_IMPORT_ACTOR_ID --opportunities --report '../../artifacts/instagram-import/execute.json'
```

El CLI exige `--actor` para ejecutar y valida su acceso antes de escribir. Repetir el mismo archivo reutiliza las identidades importadas y las oportunidades existentes.
