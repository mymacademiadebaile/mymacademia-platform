# Despliegue en Vercel Services

## Arquitectura

```
1 repositorio de GitHub
        ↓
1 proyecto de Vercel
        ↓
Vercel Services
├── web  → apps/web (Next.js)
└── api  → apps/api (Express)
```

Los dos services se construyen y despliegan en forma coordinada, con un único
dominio público. La configuración está en [`../vercel.json`](../vercel.json) y
usa el modelo actual `services`; no usa el modelo obsoleto
`experimentalServices` ni dos proyectos independientes.

## Routing

### Trabajo diario programado

`vercel.json` declara `GET /api/internal/jobs/daily` con cron `0 9 * * *`: 09:00 UTC, aproximadamente 06:00 en Argentina. Configurar `CRON_SECRET` (mínimo 16 caracteres) en el entorno del proyecto antes de esperar ejecuciones; Vercel lo entrega como `Authorization: Bearer <secreto>`. Sin el secreto, el endpoint responde 401 y no toca la base. El job genera sesiones futuras y mensualidades del mes con las reglas comerciales existentes, y procesa recordatorios de deuda sólo cuando ambos interruptores están habilitados. Una marca persistida por organización y día impide dos ejecuciones simultáneas y permite reintentar una corrida fallida. Los cargos mantienen una clave única por alumno, clase y período. Revisar los logs `daily-job-completed`/`daily-job-failed` y las decisiones pendientes del primer mes parcial después del despliegue. En el plan Hobby, la hora efectiva de una programación diaria puede variar dentro de la hora indicada; esta configuración no garantiza puntualidad a las 06:00 exactas. La ejecución local y el archivo de configuración no prueban que el job haya corrido en producción.

Las reglas de nivel superior se evalúan en este orden:

| Solicitud pública | Service | Ruta que recibe el service |
| --- | --- | --- |
| `/api/*` | `api` | `/api/*` |
| `/*` | `web` | la ruta original |

Por ejemplo, `GET /api/health` llega a la ruta Express existente
`/api/health`. Los requests del navegador usan `/api` relativo al mismo origen:
no hay una URL ni un dominio público independiente para la API.

El service `web` también declara un binding privado hacia `api`. Vercel inyecta
`API_INTERNAL_URL` en el runtime de Next.js para que los Server Components
consulten el catálogo público sin salir a Internet. Esa variable es generada
por Vercel, no se carga manualmente ni se expone al navegador.

## Crear el proyecto

1. Abrí el [proyecto histórico `mymacademia-platform`](https://vercel.com/mymacademiadebaile-9145/mymacademia-platform) en el equipo de la academia.
   Si el proyecto se eliminó, importá
   `mymacademiadebaile/mymacademia-platform` con ese nombre.
2. Confirmá la conexión a ese repositorio, `main` como rama de producción y
   **Root Directory** en la raíz del repositorio. Vercel detecta Services a
   partir de `vercel.json`.
3. El proyecto histórico usa Node.js 24.x. Usá el pnpm que fija
   `packageManager`. Dejá la instalación y el build en manos de los comandos
   de cada servicio en `vercel.json`. La API se empaqueta desde la raíz del
   workspace e incluye `@mym/shared`.
4. Revisá las variables existentes antes del despliegue. Configurá **Production**
   con las integraciones actuales y **Preview** con una base y credenciales de
   prueba. Quitá del entorno de Vercel los overrides de Render y Netlify
   `API_INTERNAL_URL`, `PUBLIC_BUILD_API_URL` y `NEXT_PUBLIC_API_URL`.
   El binding de Services inyecta `API_INTERNAL_URL` en cada despliegue.
5. Desplegá una rama de prueba desde GitHub y comprobá el checklist de abajo.
   Prepará después el build de producción para `main` y verificá la URL del
   despliegue antes de cambiar el dominio.

El build de Next.js puede ejecutarse con el backend apagado. El catálogo, el
sitemap y las páginas públicas consultan el binding al recibir una solicitud.
Next.js revalida los datos públicos cacheados cada 300 segundos. Consultá
[`public-isr.md`](public-isr.md) para el comportamiento de la caché.

## Regreso del dominio a Vercel

1. En **Settings → Domains** del proyecto, agregá o confirmá
   `www.mymacademiadebaile.com.ar` como dominio de producción. Configurá
   `mymacademiadebaile.com.ar` como redirección permanente a `www`.
   Conservá `mymacademia-platform.vercel.app` como alias técnico.
2. En Cloudflare, guardá los registros web actuales del dominio raíz y `www`.
   Aplicá los destinos A/CNAME que muestra Vercel para este proyecto en modo
   **DNS only** y esperá la verificación y la emisión de TLS. Conservá los
   registros de correo y de verificación ajenos al cambio.
3. Confirmá que `www` sirve el sitio y `/api`, que el dominio raíz redirige a
   `www` y que el navegador mantiene la cookie en el host canónico. El
   dominio técnico conserva acceso a las rutas operativas como `/login`.
4. Confirmá en Vercel que el cron diario quedó registrado y revisá su primera
   ejecución. Si existía un programador externo, deshabilitalo al pasar el
   trabajo a Vercel.

MongoDB Atlas, Cloudinary y Gmail SMTP siguen siendo los proveedores de datos,
archivos y correo. Usá la base y las credenciales de producción existentes.
Conservá `JWT_ACCESS_SECRET` si querés mantener las sesiones vigentes. El
cambio de hosting no requiere seeds ni migraciones de datos. Si el build
nuevo causa una regresión, usá un despliegue sano anterior de Vercel. Volver
a los registros de Render solo recupera el servicio si allí están activas la
web y la API.

Referencias de plataforma. [Vercel Services](https://vercel.com/kb/guide/vercel-services) ·
[Dominios personalizados](https://vercel.com/docs/domains/set-up-custom-domain).

## Variables de entorno de producción

### Obligatorias

| Variable | Uso |
| --- | --- |
| `APP_ORIGIN` | En producción, `https://www.mymacademiadebaile.com.ar`. En Preview, el origen del entorno de prueba. Define los enlaces de recuperación y el origen permitido por CORS. |
| `MONGODB_URI` | URI de MongoDB Atlas u otra base de datos de producción. |
| `JWT_ACCESS_SECRET` | Secreto aleatorio de al menos 32 caracteres para firmar sesiones. |
| `CRON_SECRET` | Secreto de al menos 16 caracteres para que Vercel ejecute el trabajo diario en producción. |

### Opcionales con valores por defecto

El origen SEO público está fijado en `apps/web/src/lib/public-site/site.ts` a
`https://www.mymacademiadebaile.com.ar`. `NEXT_PUBLIC_SITE_URL` es una variable
legada que ya no se consulta; no es necesario configurarla. Canonical,
`metadataBase`, Open Graph, sitemap, robots y JSON-LD usan ese mismo origen.
`APP_ORIGIN` sigue siendo independiente y conserva su función operativa:
no cambiarlo para corregir SEO sin validar CORS y recuperación de contraseña.

| Variable | Valor por defecto | Uso |
| --- | --- | --- |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Ventana del rate limit. |
| `RATE_LIMIT_MAX` | `120` | Máximo de requests por ventana. |
| `AUTH_RATE_LIMIT_WINDOW_MS` | `900000` | Ventana de los cupos independientes de login, recuperación y restablecimiento. |
| `AUTH_RATE_LIMIT_MAX` | `10` | Fallos de login por IP + usuario/email; solicitudes de recuperación por IP + email; restablecimientos por IP + token. Los ingresos exitosos no consumen el cupo de fallos. |
| `TRUST_PROXY_HOPS` | `1` en producción, `0` fuera de producción | Cantidad de proxies confiables delante de Express. En Vercel mantener `1`; no usar `true`. |
| `MONGODB_MAX_POOL_SIZE` | `5` | Máximo de sockets de MongoDB por instancia cálida de la API. |
| `MONGODB_MIN_POOL_SIZE` | `0` | No reserva sockets en instancias inactivas. |
| `MONGODB_MAX_CONNECTING` | `2` | Limita handshakes simultáneos del driver por instancia. |
| `MONGODB_MAX_IDLE_TIME_MS` | `30000` | Cierra sockets de pool inactivos después de 30 segundos. |
| `MONGODB_SERVER_SELECTION_TIMEOUT_MS` | `10000` | Límite de selección de servidor de MongoDB. |
| `MONGODB_CONNECT_TIMEOUT_MS` | `10000` | Límite de establecimiento de conexión TCP/TLS. |
| `MONGODB_WAIT_QUEUE_TIMEOUT_MS` | `5000` | Backpressure cuando el pool se encuentra ocupado. |
| `PUBLIC_ORGANIZATION_SLUG` | `mym-academia` | Organización cuyo catálogo público muestra la web. |
| `SMTP_HOST` | `smtp.gmail.com` | Host SMTP. |
| `SMTP_PORT` | `465` | Puerto SMTP. |
| `SMTP_SECURE` | `true` | TLS SMTP. |
| `MAIL_FROM_NAME` | `M&M Academia` | Nombre remitente. |

El límite estricto de login no se comparte entre usuarios de una misma conexión
ni con recuperación de contraseña. Solo las respuestas de credenciales incorrectas
(401) consumen ese cupo; los errores de validación o del servidor no lo consumen.
Los identificadores se normalizan igual que en el login, incluido el campo legado
`email`. El límite general `RATE_LIMIT_*` sigue contando todas las solicitudes por
IP y se aplica antes de leer el cuerpo; los límites de credenciales se aplican
después de leerlo y antes de acceder a MongoDB. Los contadores siguen en memoria
por instancia y no constituyen una cuota distribuida entre instancias de Vercel.

### Integraciones que habilitan funcionalidades

| Variables | Funcionalidad |
| --- | --- |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Carga de imágenes y archivos. |
| `SMTP_USER`, `SMTP_PASSWORD` | Recuperación de contraseña por email. `SMTP_PASSWORD` es una contraseña de aplicación de Google. |

### Solo seed inicial

`ADMIN_PASSWORD` es requerido únicamente por `pnpm --filter @mym/api
seed:initial`. `ADMIN_EMAIL` es opcional y, si falta, el seed utiliza
`SMTP_USER`. No cargues `ADMIN_PASSWORD` como variable permanente de runtime
en Vercel.

### Desarrollo local

Copiá `apps/api/.env.example` como `apps/api/.env` y
`apps/web/.env.example` como `apps/web/.env.local`. Para el desarrollo
separado, `NEXT_PUBLIC_API_URL=http://localhost:4000/api` mantiene:

- Web: `http://localhost:3000`
- API: `http://localhost:4000`
- Health: `http://localhost:4000/api/health`

### Variables que no hay que cargar manualmente en Vercel

- `PORT` y `NODE_ENV`: Vercel las administra.
- `NEXT_PUBLIC_API_URL`: en producción la app usa `/api` same-origin. Solo es
  necesaria para el desarrollo local separado.
- `API_INTERNAL_URL`: la genera el binding de Services para el runtime web.
- `PUBLIC_BUILD_API_URL`: variable retirada junto con la consulta de catálogo en el build.
- `PUBLIC_DATA_SOURCE`: omitila para usar el catálogo real. `mock` está previsto para desarrollo y pruebas.
- `ADMIN_PASSWORD`: salvo una ejecución puntual y controlada del seed.
- Cualquier secreto con prefijo `NEXT_PUBLIC_`.

## Cookies, autenticación y CORS

La sesión sigue usando una cookie `HttpOnly` con `Path=/`, `SameSite=Lax` y
`Secure` en producción. No se fija `Domain`, por lo que el navegador la asocia
correctamente al único dominio público. El cliente conserva
`credentials: "include"` para login, logout y sesión persistente.

La API mantiene `APP_ORIGIN` y CORS para el desarrollo local
`localhost:3000 → localhost:4000`; en producción frontend y API comparten
origen, por lo que no hay dependencia de una segunda URL de API.

## Verificación de producción

Después del deploy, comprobá:

- [ ] `/` carga el sitio.
- [ ] `/api/health` responde correctamente.
- [ ] `/api/public/catalog` devuelve el catálogo publicado y las páginas públicas y `/sitemap.xml` lo reflejan.
- [ ] Login, logout y sesión persistente.
- [ ] Recuperación de contraseña y envío de email.
- [ ] Navegación de administración.
- [ ] Navegación del portal de profesor.
- [ ] Carga y visualización de imágenes de Cloudinary.
- [ ] Una foto de profesor y un comprobante de cobro de entre 4 y 5 MiB funcionan. La foto se reduce en el navegador y el comprobante usa una carga privada directa a Cloudinary.
- [ ] Conexión a MongoDB y catálogo público publicado.
- [ ] El cron diario aparece en **Settings → Cron Jobs** y su primera ejecución figura en los logs.

## Controles de capacidad y abuso

La API reutiliza el pool de Mongoose dentro de cada instancia cálida, pero una
plataforma serverless puede crear varias instancias y cada una conserva su propio
pool. Por eso, los límites de la aplicación son una primera barrera, no un límite
global de tráfico. Antes de producción:

- Configurá `MONGODB_MAX_POOL_SIZE=5` como punto de partida para Atlas M0 y no
  aumentes el valor sin revisar la métrica de conexiones, los cold starts y la
  concurrencia real de Vercel.
- Mantené activo Vercel Firewall/WAF y agregá reglas de rate limit o challenge
  para rutas públicas anormalmente solicitadas si la telemetría lo justifica.
  Es la capa compartida entre instancias; el store de `express-rate-limit` es
  intencionalmente local a cada instancia.
- Si el plan de Vercel lo permite, ubicá el servicio `api` en `gru1` para
  acercarlo a Atlas en `sa-east-1`; verificá primero que no cambie el alcance de
  regiones contratado.
- No cargues secretos ni datos de estudiantes en logs. Cada respuesta de API
  devuelve `X-Request-Id`, útil para correlacionar los logs seguros con Atlas.

## Desarrollo y validación

El flujo local existente no cambia:

```bash
pnpm dev
```

Para simular la tabla de routing de Services localmente, con una versión actual
del CLI de Vercel, se puede usar desde la raíz:

```bash
vercel dev -L
```

Antes de publicar cambios, ejecutar:

```bash
pnpm typecheck
pnpm build
pnpm test
```
