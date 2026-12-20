# API Contract

## Configuracion

```
Base URL: http://localhost:3000/api
Auth: Authorization: Bearer {accessToken}
```

**Tokens:** accessToken (15 min) | refreshToken (30 dias con "Recordarme" o 7 sin él; el plazo se reinicia en cada renovación)

**Multi-tenant (regla central):**
- Cada usuario `admin` pertenece a una organización (`organizationId`). El backend **ignora** cualquier `organizationId` enviado por el frontend para un `admin` y usa el de su contexto autenticado (JWT + verificación en Firestore).
- Un `super-admin` (`organizationId: null`) puede operar sobre todas las organizaciones. Puede filtrar con `?organizationId=org_X` o indicar `organizationId` en el body al crear recursos.
- Ninguna operación de un `admin` puede cruzar el límite de su organización (previene IDOR/tenant crossing).
- Referencias cruzadas (ej: `clientId` y `planId` de organizaciones distintas en `POST /subscriptions`) se rechazan con `403 CROSS_TENANT_REFERENCE`.

**Seguridad:**
- Todas las rutas bajo `/api/*` (excepto `/api/auth/login`, `/api/auth/refresh`, `/api/auth/logout`, `/api/auth/invite/*`, `/api/public/*` y webhooks Twilio) requieren JWT de admin/super-admin.
- Access y refresh tokens incluyen claims `type` (`access` | `refresh`), `sub` (userId), `role` y `organizationId`; no son intercambiables.
- El refresh token es de un solo uso: cada `POST /auth/refresh` rota a un token nuevo y revoca el anterior (sesión persistida en `refreshTokenSessions`).
- Si se reutiliza un refresh token ya rotado/revocado, se revocan todas las sesiones del usuario (`REFRESH_TOKEN_REVOKED`). Excepción: durante los 60 s posteriores a la rotación, y mientras el sucesor siga vigente, se tolera como reintento (la respuesta pudo perderse) y se entregan tokens nuevos.
- `POST /auth/logout` revoca el refresh token presentado (logout por sesión).
- Rate limits: `POST /api/auth/login` (20 intentos / 15 min por IP), `POST /api/auth/refresh` (60 / 15 min por IP) e invitaciones `/api/auth/invite/*` (30 / 15 min por IP). Portal publico `/api/public/*` (60 / 15 min por IP).
- Alta conjunta de organización y administrador: `POST /api/organizations/onboard` (10 intentos / 15 min por IP). El alta crea una invitación de un solo uso (7 días) en vez de exigir contraseña; también acepta `password` por compatibilidad.
- Un administrador con `mustChangePassword: true` solo puede usar `/api/auth/me` y `/api/auth/change-password` hasta cambiar su contraseña inicial (`403 PASSWORD_CHANGE_REQUIRED` en el resto).
- Una organización desactivada (`active: false`) responde `403 ORGANIZATION_INACTIVE` al iniciar sesión, renovar sesión, aceptar invitaciones y en cualquier escritura. Un access token ya emitido conserva la lectura hasta expirar. Su Daily Job no se ejecuta.
- En clientes, planes, suscripciones y períodos, un campo con tipo o longitud incorrectos responde `400 INVALID_DATA`. Una fecha inexistente (`2026-02-31`) responde `400 INVALID_DATE_FORMAT` y una fecha de pago futura `400 INVALID_PAYMENT_DATE`.
- Una organización vencida o suspendida permanece en solo lectura: el backend bloquea sus escrituras y conserva las lecturas. `/api/public/*` mantiene su acceso normal.
- Headers de seguridad HTTP vía Helmet.
- `POST /communications/webhook` (público) valida firma Twilio (obligatoria en production).

**Paginacion:** Todos los endpoints de lista devuelven:
```typescript
{
  [entidad]: T[];
  pagination: { total: number; limit: number; offset: number; hasMore: boolean; }
}
```

---

## Tipos

```typescript
type UserRole = 'super-admin' | 'admin';

enum PaymentMethod { CASH, TRANSFER, USDT, CARD, OTHER }
// INITIAL_PAYMENT ya no se crea en el registro; se conserva por compatibilidad con períodos existentes

enum SubscriptionStatus { ACTIVE, SUSPENDED }

enum BillingPeriodStatus { PENDING, PAID, OVERDUE }

enum PaymentReportStatus { PENDING, APPROVED, REJECTED }
```

### Teléfonos

- Para teléfonos de contacto de clientes y usuarios se admiten Colombia (+57), Brasil (+55), Argentina (+54), Venezuela (+58), Bolivia (+591) y Chile (+56).
- El frontend solicita el país, valida el número y envía el valor en E.164 (`+` + código de país + número nacional).
- El backend valida y normaliza el E.164; conserva el código internacional recibido y acepta también el prefijo `00`.
- Los números nacionales sin código siguen interpretándose como venezolanos por compatibilidad con integraciones anteriores. Los números de contacto de países no admitidos se rechazan.
- La validación comprueba números válidos según el plan nacional de cada país; no garantiza que el número tenga WhatsApp habilitado.

### Entidades

```typescript
interface Organization {
  id: string; name: string; slug?: string; active: boolean;
  plan: 'basico' | 'pro' | 'negocio' | 'a-medida';
  clientLimit: number;
  planStatus: 'prueba' | 'activo' | 'vencido' | 'suspendido';
  billingDay: number; // día de corte mensual (1-30), derivado de la fecha de alta; cambia al reactivar un plan sin tiempo vigente
  trialEndsAt: string | null;
  planExpiresAt: string | null;
  clientCount: number;
  createdAt: string; createdBy?: string;
}

// Máximo de usuarios con rol admin por organización (incluye al administrador inicial):
// Básico: 1 | Pro: 3 | Negocio: 5 | A medida: 5.

interface User {
  id: string; name: string; email: string;
  role: UserRole;
  organizationId: string | null; // null => super-admin; requerido para admin
  organization?: Organization; // incluido en login/me para admins; omitido para super-admin
  phone?: string; // normalizado a E.164 para cualquiera de los seis países admitidos
  lastLoginAt?: string;
  mustChangePassword?: boolean; // true => debe cambiar la contraseña inicial antes de operar
  createdAt: string;
}

interface OrganizationPlanPayment {
  id: string;
  organizationId: string;
  paidAt: string;
  amount: number;
  method: 'transferencia' | 'usdt' | 'efectivo';
  plan: 'basico' | 'pro' | 'negocio' | 'a-medida';
  months?: number; // meses renovados; en pagos antiguos puede faltar
  newPlanExpiresAt: string;
  notes?: string;
  createdBy: string;
  createdAt: string;
}

interface RefreshTokenSession {
  id: string; // jti
  userId: string;
  tokenHash: string; // sha256 del refresh token (interno, no se expone)
  createdAt: string; expiresAt: string; lastUsedAt: string;
  revokedAt?: string; replacedBy?: string;
}

interface Client {
  id: string; organizationId: string;
  firstName: string; lastName: string; phone: string;
  dni?: string; // Cédula de identidad (única POR organización, formato canónico "V-2769383" o "J-123456789")
  email?: string; address?: string; notes?: string;
  createdAt: string;
}

interface Plan {
  id: string; organizationId: string;
  name: string; price: number;
  description: string; active: boolean; createdAt: string;
}

interface Subscription {
  id: string; organizationId: string;
  clientId: string; planId: string; kitNumber: string;
  accountNumber?: string; nickname?: string;
  billingDay: number; status: SubscriptionStatus;
  suspensionSource?: 'AUTOMATIC' | 'MANUAL'; // solo con status SUSPENDED. AUTOMATIC: por deuda, se levanta al saldarla. MANUAL: solo la levanta un admin. Sin valor en documentos anteriores: se trata como AUTOMATIC
  maxOverduePeriods: number; activationDate?: string; createdAt: string;
}

interface SchedulerConfig {
  id: string; // organizationId de la org; la configuración siempre es por organización (no existe configuración global)
  enabled: boolean;
  cronSchedule: string;
  lastRun?: string;
  updatedAt: string;
}

interface BillingPeriod {
  id: string; organizationId: string;
  subscriptionId: string; periodLabel: string;
  startDate: string; endDate: string; amount: number;
  status: BillingPeriodStatus;
  paidAt?: string; paymentMethod?: PaymentMethod; notes?: string;
  createdAt: string;
}

type MessageDirection = 'INBOUND' | 'OUTBOUND';
type MessageStatus = 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

interface WhatsAppMessage {
  id: string;
  organizationId?: string;
  clientId?: string;
  phone: string;
  direction: MessageDirection;
  messageSid: string;
  body: string;
  templateName?: string;
  status: MessageStatus;
  errorMessage?: string;
  profileName?: string;
  createdAt: string;
}
```

### Tipos Enriquecidos (respuestas de GET)

```typescript
interface ClientWithStats extends Client {
  subscriptionStatus: 'ACTIVE' | 'SUSPENDED' | 'MIXED' | 'NONE';
  hasDebt: boolean; overdueCount: number; totalSubscriptions: number;
}

interface SubscriptionWithDetails extends Subscription {
  client: Pick<Client, 'id' | 'firstName' | 'lastName' | 'phone' | 'dni' | 'email'>;
  plan: Pick<Plan, 'id' | 'name' | 'price'>;
  currentPeriod?: BillingPeriod;
  totalPeriods: number; overduePeriods: number;
  pendingPeriods: number; hasDebt: boolean;
}

interface BillingPeriodWithDetails extends BillingPeriod {
  subscription: Pick<Subscription, 'id' | 'kitNumber' | 'nickname' | 'status'>;
  client: Pick<Client, 'id' | 'firstName' | 'lastName' | 'phone' | 'dni' | 'email'>;
  plan: Pick<Plan, 'id' | 'name' | 'price'>;
}

interface DashboardSummary {
  clients: { total: number };
  plans: { total: number; active: number };
  subscriptions: { total: number; active: number; suspended: number };
  billingPeriods: { total: number; paid: number; pending: number; overdue: number };
  financial: {
    monthlyIncome: number; totalIncome: number;
    totalPending: number; totalOverdue: number; totalDebt: number;
  };
  generatedAt: string;
}

interface DashboardAlerts {
  generatedAt: string;
  expiringSoon: { count: number; description?: string; hasMore: boolean; items: AlertItem[] };
  overdueDebt: { count: number; description?: string; totalAmount: number; hasMore: boolean; items: AlertItem[] };
  overdue: { totalOverduePeriods: number; totalOverdueAmount: number; suspendedSubscriptions: number };
  suspended: { count: number; description?: string };
  topDebtors: { count: number; description?: string; items: DebtorItem[] };
}

interface AlertItem {
  periodId: string; periodLabel: string; amount: number; endDate: string;
  subscriptionId: string; kitNumber: string; clientName: string; clientPhone: string;
  clientDni?: string;
}

interface DebtorItem {
  clientId: string; clientName: string; clientPhone: string; clientDni?: string;
  totalDebt: number; overdueCount: number;
}
```

---

## Endpoints

### Auth

| Metodo | Path | Auth | Descripcion |
|--------|------|------|-------------|
| POST | /auth/setup | Header `X-Setup-Key` | Crear el PRIMER usuario (super-admin) (solo sin usuarios existentes) |
| POST | /auth/register | Bearer admin/super-admin | Crear un admin adicional (o super-admin si lo hace un super-admin) |
| POST | /auth/login | - | Login |
| POST | /auth/refresh | - | Renovar tokens (rota refresh token) |
| POST | /auth/logout | - | Revocar refresh token (logout por sesión) |
| GET | /auth/me | Bearer admin/super-admin | Perfil del usuario logueado |
| PUT | /auth/me | Bearer admin/super-admin | Editar name/email/phone |
| POST | /auth/change-password | Bearer admin/super-admin | Cambiar contraseña |

<!-- Cédula (por organización) y email son únicos también ante altas simultáneas: 409 DNI_TAKEN | 409 EMAIL_TAKEN. -->

**POST /auth/setup**
```typescript
// Header: X-Setup-Key: {SETUP_KEY}
// Request
{ name: string; email: string; password: string; phone?: string }
// password: mínimo 8 caracteres, letras y números
// Response 201
{ message: string; user: User }
// Crea el PRIMER super-admin (organizationId: null)
// Solo funciona mientras NO exista ningún usuario
// Errors: 403 SETUP_DISABLED (no configurado o ya hay usuario) | 403 INVALID_SETUP_KEY
//         400 INVALID_EMAIL | 400 WEAK_PASSWORD | 400 INVALID_PHONE | 409 EMAIL_TAKEN
// Rate limit: 5 intentos / 15 min por IP
```

**POST /auth/register**
```typescript
// Header: Authorization: Bearer {accessToken} (admin o super-admin)
// Request
{ name: string; email: string; password: string; phone?: string; role?: 'admin' | 'super-admin'; organizationId?: string }
// - Un admin solo puede crear admins dentro de SU organización (role y organizationId se ignoran).
// - Un super-admin puede crear admins (requiere organizationId) o super-admins (organizationId: null).
// Response 201
{ message: string; user: User }
// Errors: 401 UNAUTHORIZED | 400 INVALID_EMAIL | 400 WEAK_PASSWORD | 400 INVALID_PHONE
//         403 TENANT_REQUIRED | 404 ORGANIZATION_NOT_FOUND | 409 EMAIL_TAKEN
//         409 ADMIN_LIMIT_REACHED (incluye adminCount y adminLimit)
```

**POST /auth/login**
```typescript
// Request
{ email: string; password: string }
// Response 200
{ accessToken: string; refreshToken: string; user: User }
// Para admin, user.organization incluye los datos del plan de su organización; para super-admin se omite.
// Actualiza lastLoginAt del usuario
```

**POST /auth/refresh**
```typescript
// Request
{ refreshToken: string }
// Response 200
{ accessToken: string; refreshToken: string }
// Rota el refresh token (revoca el anterior)
// Error 401: UNAUTHORIZED (inválido/expirado) | REFRESH_TOKEN_REVOKED (reuso detectado)
```

**POST /auth/logout**
```typescript
// Request
{ refreshToken: string }
// Response 204
// Revoca la sesión asociada al refresh token. Idempotente.
```

**GET /auth/me**
```typescript
// Header: Authorization: Bearer {accessToken}
// Response 200
{ user: User }
// Para admin, incluye la organización y su estado de plan actualizados.
// Error 404: USER_NOT_FOUND | Error 401: UNAUTHORIZED
```

**PUT /auth/me**
```typescript
// Header: Authorization: Bearer {accessToken}
// Request (parcial, al menos un campo)
{ name?: string; email?: string; phone?: string; currentPassword?: string }
// currentPassword es obligatorio SOLO si email cambia
// phone se normaliza a E.164 para los países admitidos, preservando el código internacional
// Si email cambia, se revocan todas las sesiones y la respuesta incluye accessToken/refreshToken nuevos
// Response 200
{ user: User; accessToken?: string; refreshToken?: string }
// Para admin, incluye la organización y sus datos de plan actualizados; organizationId no es editable.
// Errors: 400 INVALID_EMAIL | 400 INVALID_PASSWORD | 400 INVALID_PHONE | 409 EMAIL_TAKEN
```

**GET /auth/invite/:token**
```typescript
// Público. Rate limit 30 / 15 min por IP.
// Response 200
{
  invite: {
    email: string;
    organizationName: string;
    expiresAt: string;
  };
}
// Errors: 404 INVITE_NOT_FOUND | 409 INVITE_ALREADY_USED | 410 INVITE_EXPIRED
```

**POST /auth/invite/accept**
```typescript
// Público. Un solo uso.
// Request
{ token: string; password: string; name?: string }
// password: mínimo 8 caracteres, letras y números
// Response 200
{ message: string; accessToken: string; refreshToken: string; user: User }
// Configura la contraseña, marca la invitación como usada, revoca sesiones
// anteriores y deja mustChangePassword en false.
// Errors: 400 INVALID_DATA | 400 WEAK_PASSWORD | 404 INVITE_NOT_FOUND
//        | 409 INVITE_ALREADY_USED | 410 INVITE_EXPIRED
```

**POST /auth/change-password**
```typescript
// Header: Authorization: Bearer {accessToken}
// Request
{ currentPassword: string; newPassword: string }
// newPassword: mínimo 8 caracteres, letras y números
// Revoca todas las sesiones y emite un par de tokens nuevo para la sesión actual
// Response 200
{ message: string; accessToken: string; refreshToken: string; user: User }
// Deja mustChangePassword en false.
// Errors: 400 INVALID_PASSWORD (actual incorrecta) | 400 WEAK_PASSWORD
```

---

### Administradores

| Metodo | Path | Auth | Descripcion |
|--------|------|------|-------------|
| GET | /admins | Bearer admin | Listar admins |
| GET | /admins/:id | Bearer admin | Detalle de admin |
| PUT | /admins/:id | Bearer admin | Editar otro admin |
| DELETE | /admins/:id | Bearer admin | Eliminar admin |

**GET /admins**
```typescript
// Query params
{ search?: string; limit?: number; offset?: number }
// search filtra por name, email o phone
// Response 200
{ admins: User[]; pagination }
// Ordenados por createdAt ascendente. Sin campo password.
```

**GET /admins/:id**
```typescript
// Response 200
{ admin: User }
// Error 404: NOT_FOUND | Error 401: UNAUTHORIZED
```

**PUT /admins/:id**
```typescript
// Header: Authorization: Bearer {accessToken} (admin)
// Request (parcial, al menos un campo)
{ name?: string; email?: string; phone?: string; newPassword?: string }
// No requiere currentPassword del admin editado (lo hace otro admin)
// El propio admin no puede cambiar aquí su email ni su contraseña → 403 FORBIDDEN; se hace con PUT /auth/me y POST /auth/change-password
// newPassword: mínimo 8 caracteres, letras y números
// phone se normaliza a E.164 para los países admitidos, preservando el código internacional
// Si email o newPassword cambian, se revocan todas las sesiones del admin editado
// Si el admin editado es el mismo logueado, la respuesta incluye accessToken/refreshToken nuevos
// Response 200
{ admin: User; accessToken?: string; refreshToken?: string }
// Errors: 400 INVALID_EMAIL | 400 WEAK_PASSWORD | 400 INVALID_PHONE | 409 EMAIL_TAKEN
```

**DELETE /admins/:id**
```typescript
// Header: Authorization: Bearer {accessToken} (admin o super-admin)
// Response 204
// Revoca las sesiones del admin y lo elimina de Firestore y Firebase Auth
// Un admin solo puede eliminar admins de SU organización. No puede eliminar super-admins.
// Errors: 403 CANNOT_DELETE_SELF | 409 LAST_ADMIN (único admin del sistema)
//         404 NOT_FOUND | 401 UNAUTHORIZED
```

---

### Organizaciones

> Solo `super-admin`. Un `admin` no tiene endpoints de organizaciones (usa su propio contexto).

| Metodo | Path | Auth | Descripcion |
|--------|------|------|-------------|
| GET | /organizations | Bearer super-admin | Listar organizaciones |
| GET | /organizations/:id | Bearer super-admin | Detalle de organización (incluye usuarios) |
| POST | /organizations | Bearer super-admin | Crear organización |
| PUT | /organizations/:id | Bearer super-admin | Actualizar organización |
| DELETE | /organizations/:id | Bearer super-admin | Eliminar organización (solo sin usuarios) |

Endpoints adicionales (solo super-admin): `GET /organizations/check-slug`,
`POST /organizations/onboard`, `POST /organizations/:id/invitations` y
`POST /organizations/:id/plan-payments`.

**POST /organizations**
```typescript
// Request
{
  name: string;
  slug?: string;
  active?: boolean;
  twilio?: { accountSid?: string; authToken?: string; phoneNumber?: string; enabled?: boolean }
}
// slug se normaliza a minúsculas con guiones (ej: "Org A" -> "org-a"). Si ya existe, el servidor agrega un sufijo (-2, -3...).
// twilio.phoneNumber se normaliza sin prefijo "whatsapp:" (formato E.164, ej: +584223552626).
// Si se envía configuración Twilio, debe venir completa (accountSid AC + 32 hex, authToken, phoneNumber) y enabled=true;
// si falta algún dato, responde 400 INVALID_TWILIO_CONFIG.
// Response 201 → Organization (DTO: ver nota de masking abajo)
// El servidor asigna plan Básico, límite 30, prueba de 14 días, clientCount 0 y planExpiresAt null.
// No acepta campos de plan en este alta.
// Errors: 400 INVALID_DATA (nombre obligatorio, slug duplicado)
```

**GET /organizations/check-slug**
```typescript
// Query: { slug: string }
// Response 200
{
  slug: string | null;        // slug normalizado
  available: boolean;
  suggestion: string | null;  // alternativa libre cuando no está disponible
  message?: string;
}
```

**POST /organizations/onboard**
```typescript
// Request
{
  organization: { name: string; slug?: string; twilio?: TwilioConfig };
  admin: { name: string; email: string; invite?: boolean; password?: string };
}
// Response 201
{
  organization: Organization;
  admin: User;
  invite?: { token: string; expiresAt: string };
}
// Con invite: true (o sin password) crea una invitación de un solo uso de 7 días
// y NO devuelve contraseña. `token` solo se muestra en esta respuesta.
// Con password mantiene el alta directa por compatibilidad.
// El usuario nace con mustChangePassword: true.
// Requiere email válido; si se envía contraseña, mínimo 8 caracteres con letras y números.
// El plan Básico de prueba, límite 30 y clientCount 0 se asignan en servidor.
// Errores revierten la creación asociada en Firestore y Firebase Auth.
// Rate limit: 10 intentos / 15 min por IP.
```

**POST /organizations/:id/invitations**
```typescript
// Request
{ userId?: string } // por defecto, el primer admin de la organización
// Response 201
{ invite: { token: string; expiresAt: string }; userId: string; email: string }
// Reemplaza invitaciones anteriores del usuario, genera una contraseña temporal
// nueva, revoca sus sesiones y exige cambiar la contraseña al aceptar.
// Errors: 404 ORGANIZATION_NOT_FOUND | 404 NOT_FOUND (sin admin)
```

**GET /organizations**
```typescript
// Query params
{ search?: string; limit?: number; offset?: number; filter?: 'trial-expiring' | 'expired' | 'near-limit' }
// Filtros se aplican antes de paginar: prueba por vencer (próximos 3 días),
// vencidas (estado o fecha vencida), cerca del límite (uso >= 80%).
// Response 200
{ organizations: Organization[]; pagination }
```

**GET /organizations/:id**
```typescript
// Response 200
{ organization: Organization; users: Array<{ id, name, email, role, createdAt }> }
// Error 404: ORGANIZATION_NOT_FOUND
```

**PUT /organizations/:id**
```typescript
// Request (partial)
{
  name?: string;
  slug?: string;
  active?: boolean;
  plan?: 'basico' | 'pro' | 'negocio' | 'a-medida';
  clientLimit?: number;
  planStatus?: 'prueba' | 'activo' | 'vencido' | 'suspendido';
  trialEndsAt?: string | null;
  planExpiresAt?: string | null;
  twilio?: { accountSid?: string; authToken?: string; phoneNumber?: string; enabled?: boolean } | null
}
// Solo super-admin puede cambiar el plan. Límites fijos: Básico 30, Pro 75, Negocio 150.
// En planes fijos el servidor deriva clientLimit del plan e ignora el valor enviado.
// A medida requiere un clientLimit explícito de al menos 151.
// No se reduce clientLimit por debajo de clientCount.
// Mientras la suscripción esté vigente solo se permite renovar o subir de plan.
// prueba requiere trialEndsAt y solo permite Básico; activo requiere planExpiresAt.
// Fechas ISO 8601 UTC; el cambio de plan no elimina clientes.
// twilio se combina con el existente:
// - authToken vacío/ausente => conserva el actual; string => lo reemplaza; null => lo borra.
// - accountSid/phoneNumber con string vacío => borran el campo.
// - twilio: null => elimina toda la configuración Twilio de la organización.
// Response 200 → Organization (DTO)
```

**POST /organizations/:id/plan-payments**
```typescript
// Request
{
  paidAt: string; amount: number; // en planes fijos el servidor ignora el enviado
  method: 'transferencia' | 'usdt' | 'efectivo';
  plan: 'basico' | 'pro' | 'negocio' | 'a-medida';
  clientLimit?: number; // requerido para A medida (>= 151); ignorado en planes fijos
  months: number; // obligatorio, 1-12; el servidor calcula newPlanExpiresAt con el día de corte
  notes?: string;
}
// Response 201 → { payment: OrganizationPlanPayment; organization: Organization }
// Guarda el pago externo y activa/renueva el plan en una transacción. No procesa cobros.
// Monto: en planes fijos es priceUsdMonthly × months (total); en A medida es el amount enviado.
// Meses: mismo plan → se suman al vencimiento actual.
// Cambio entre planes fijos con tiempo vigente → el saldo se convierte en días del plan nuevo:
// días restantes × precio actual ÷ precio nuevo, hacia arriba. Los meses se suman al terminar esos
// días y billingDay pasa a ese día (max. 30). Hacia A medida se conserva el vencimiento y se suman los meses.
// Tope: el vencimiento resultante no puede superar 12 meses desde hoy, o desde el fin de una prueba vigente (PREPAID_LIMIT_REACHED).
// El tope de clientes siempre se deriva del plan en los planes fijos.
// El vencimiento se calcula desde el fin de prueba o el vencimiento vigente + meses, anclado al billingDay.
// Sin plan vigente (vencido, suspendido) el ciclo empieza el dia del pago y billingDay pasa a ese dia (max. 30).
// En una prueba vigente los meses corren desde su fin y billingDay pasa a ese dia, salvo el pago del alta (signupPayment), que conserva el corte del alta.
// Si planExpiresAt se edito a mano (PUT /organizations/:id con plan activo), billingDay pasa al dia de esa fecha (max. 30).
// Errors: 400 INVALID_PAYMENT_AMOUNT | INVALID_PAYMENT_METHOD | INVALID_PLAN_DATE
//         403 FORBIDDEN | 404 ORGANIZATION_NOT_FOUND | 409 CLIENT_LIMIT_BELOW_USAGE
//         409 ADMIN_LIMIT_BELOW_USAGE (incluye adminCount y adminLimit)
//         409 PLAN_DOWNGRADE_NOT_ALLOWED (la suscripción vigente solo permite renovar o subir)
//         409 PREPAID_LIMIT_REACHED (el vencimiento resultante supera 12 meses desde hoy)
```

**Organization DTO (responses GET/POST/PUT):**
```typescript
{
  id: string; name: string; slug?: string; active: boolean;
  plan: 'basico' | 'pro' | 'negocio' | 'a-medida';
  clientLimit: number;
  planStatus: 'prueba' | 'activo' | 'vencido' | 'suspendido';
  billingDay: number; // día de corte mensual (1-30)
  trialEndsAt: string | null; planExpiresAt: string | null; clientCount: number;
  createdAt: string; createdBy?: string;
  twilioConfigured: boolean; // true si accountSid+authToken+phoneNumber presentes y enabled !== false
  twilio?: {
    accountSid?: string;
    phoneNumber?: string;
    enabled: boolean;
    authTokenSet: boolean; // el authToken NUNCA se retorna
  }
}
```

**DELETE /organizations/:id**
```typescript
// Response 204
// Elimina también sus usuarios y todos los datos de la organización, y detiene su cron.
// Errors: 404 ORGANIZATION_NOT_FOUND
```

---

### Clientes

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /clients | Listar clientes |
| GET | /clients/:id | Detalle de cliente |
| POST | /clients | Crear cliente |
| PUT | /clients/:id | Actualizar cliente |
| DELETE | /clients/:id | Eliminar cliente |

**GET /clients**
<!-- Con subscriptionStatus o hasOverdue, los filtros se aplican antes de paginar: total y hasMore son exactos. -->
```typescript
// Query params
{ search?: string; include?: 'subscriptions'; subscriptionStatus?: SubscriptionStatus | 'MIXED' | 'NONE'; hasOverdue?: boolean; limit?: number; offset?: number }
// Response 200
{ clients: ClientWithStats[]; pagination }
// Si include=subscriptions: ClientWithSubscriptions[]
```

**GET /clients/:id**
```typescript
// Response 200
{
  client: Client;
  subscriptions: SubscriptionWithDetails[];
  summary: { totalSubscriptions: number; activeSubscriptions: number; suspendedSubscriptions: number; totalOverdue: number; hasDebt: boolean };
}
```

**POST /clients**
```typescript
// Request
{ firstName: string; lastName: string; phone: string; dni?: string; email?: string; address?: string; notes?: string }
// phone admite E.164 de los seis países soportados; los números locales sin código se interpretan como venezolanos.
// dni se normaliza a formato canónico con guion (ej: "v.12.345.678" -> "V-12345678", "V12345678" -> "V-12345678")
// dni: opcional, SOLO "V-" o "J-" + 7 a 9 dígitos numéricos. Otros formatos se rechazan (ej: "9279238239" -> INVALID_DNI)
// Response 201 → Client
// Creación y clientCount se incrementan en una operación atómica.
// Errors: 400 INVALID_DNI | 409 DNI_TAKEN | CLIENT_LIMIT_REACHED
// CLIENT_LIMIT_REACHED incluye clientCount y clientLimit actuales.
```

**PUT /clients/:id**
```typescript
// Request (partial)
{ firstName?: string; lastName?: string; phone?: string; dni?: string | null; email?: string; address?: string; notes?: string }
// dni: null o "" elimina la cédula del cliente
// Errors: 400 INVALID_DNI | 409 DNI_TAKEN
// Response 200 → Client
```

**DELETE /clients/:id** → Response 204
// El borrado y decremento de clientCount son atómicos e idempotentes.
// Errors: 409 CLIENT_HAS_ACTIVE_SUBSCRIPTIONS | 409 CLIENT_HAS_SUBSCRIPTIONS (suspendidas: conservan deuda; hay que eliminarlas primero)

---

### Planes

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /plans | Listar planes |
| GET | /plans/:id | Detalle de plan |
| POST | /plans | Crear plan |
| PUT | /plans/:id | Actualizar plan |
| DELETE | /plans/:id | Eliminar plan |

**GET /plans**
```typescript
// Query params
{ search?: string; active?: boolean; limit?: number; offset?: number }
// Response 200
{ plans: Plan[]; pagination }
```

**GET /plans/:id** → Response 200 → `Plan`

**POST /plans**
```typescript
// Request
{ name: string; price: number; description?: string; active?: boolean }
// Response 201 → Plan
// description puede omitirse y se guarda como cadena vacía
```

**PUT /plans/:id**
```typescript
// Request (partial)
{ name?: string; price?: number; description?: string; active?: boolean }
// Response 200 → Plan
```

**DELETE /plans/:id** → Response 204

---

### Suscripciones

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /subscriptions | Listar suscripciones |
| GET | /subscriptions/:id | Detalle con periodos |
| POST | /subscriptions | Crear suscripcion |
| PUT | /subscriptions/:id | Actualizar suscripcion |
| POST | /subscriptions/:id/pay-advance | Cobrar por adelantado el siguiente ciclo (solo al día) |
| DELETE | /subscriptions/:id | Eliminar suscripcion |

**GET /subscriptions**

Lista por defecto todas las suscripciones de la organización, ordenadas alfabéticamente por el nombre del cliente (campo denormalizado `clientSortName`, con desempate por `createdAt`). El orden por nombre también aplica cuando se envía `search`.

`expiring=true` devuelve las suscripciones activas cuyo ciclo actual sigue pendiente y vence en los próximos 7 días, de la más próxima a la más lejana. `pending=true` devuelve las activas con períodos pendientes. El filtrado ocurre en el servidor, así que `pagination.total` cuenta todas las coincidencias.

```typescript
// Query params
{ clientId?: string; status?: SubscriptionStatus; search?: string; hasOverduePeriods?: boolean; expiring?: boolean; pending?: boolean; limit?: number; offset?: number; cursor?: string }
// Response 200
{ subscriptions: SubscriptionWithDetails[]; pagination }
```

**GET /subscriptions/:id**
```typescript
// Response 200
{
  subscription: SubscriptionWithDetails & {
    plan: Plan;
    lastNotification?: {
      type: 'reminder' | 'dueDateWarning' | 'suspensionNotice';
      status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
      attemptedAt: string;
      updatedAt?: string;
      errorMessage?: string;
    };
  };
  billingPeriods: BillingPeriod[];
  summary: {
    totalPeriods: number; paidPeriods: number; pendingPeriods: number;
    overduePeriods: number; totalPaid: number; totalPending: number; // suma de PENDING + OVERDUE
    hasDebt: boolean;
  };
}
```

**POST /subscriptions**
```typescript
// Request
{
  clientId: string;
  planId: string;
  kitNumber: string;           // Codigo del servicio en formato libre (kit, ONT, contrato...); se convierte a UPPERCASE automaticamente
  accountNumber?: string;      // Cuenta en el proveedor, formato libre (ej: "ACC-8381534-78084-24")
  nickname?: string | null;    // Apodo opcional de esta suscripción, máximo 100 caracteres
  billingDay: number;          // 1-30
  maxOverduePeriods: number;   // minimo 1
  activationDate?: string;     // Formato YYYY-MM-DD, no futura
  historicalPayments?: HistoricalPaymentDto[];
}
// Response 201
{ subscription: Subscription; billingPeriods: BillingPeriod[]; summary: SubscriptionSummary }
```

**PUT /subscriptions/:id**
```typescript
// Request (partial)
{ planId?: string; kitNumber?: string; accountNumber?: string; nickname?: string | null; billingDay?: number; maxOverduePeriods?: number; status?: SubscriptionStatus }
// status: pasar de ACTIVE a SUSPENDED fija suspensionSource = MANUAL; volver a ACTIVE lo limpia y, si ningún período cubre el ciclo de hoy, crea uno PENDING (los meses suspendida no generan deuda)
// billingDay: rige desde el ciclo siguiente, sin prorrateo. El ciclo de transición termina en el nuevo día de corte del mes siguiente, aunque dure menos de 28 días (de 20 a 5: 16 días en agosto). Nunca salta un mes calendario.
// kitNumber se convierte a UPPERCASE automaticamente
// nickname se recorta; null, vacío o solo espacios eliminan el apodo. Si se omite, se conserva.
// Response 200 → Subscription
```

**POST /subscriptions/:id/pay-advance** (solo suscripcion ACTIVE y al día)
```typescript
// Request (amount lo fija el backend = plan.price vigente)
{ paymentMethod: PaymentMethod; paidAt: string; notes?: string; anchorPeriodId?: string }
// paidAt formato YYYY-MM-DD
// anchorPeriodId: último período que vio el cliente. Si ya cambió → 409 PERIOD_ALREADY_EXISTS, para que un doble envío no cobre dos meses
// Response 200
{
  billingPeriod: BillingPeriod; // ciclo futuro generado ya en PAID (start = fin del ancla, +1 mes)
  subscription: { id: string; status: SubscriptionStatus; previousStatus: SubscriptionStatus; reactivated: false };
}
// Precondiciones: sin PENDING/OVERDUE (si hay deuda → 409 HAS_UNPAID_PERIODS),
// ancla (último periodo) en PAID, sin ciclo siguiente existente (→ 409 PERIOD_ALREADY_EXISTS),
// plan vigente activo. Con SUSPENDED → SUBSCRIPTION_SUSPENDED.
// Errors: 404 NOT_FOUND | 404 NO_PERIODS | 404 PLAN_NOT_FOUND | 409 HAS_UNPAID_PERIODS | 409 PERIOD_ALREADY_EXISTS | 409 INVALID_PERIOD_STATE | 400 INVALID_DATE_FORMAT | 400 INVALID_DATA
```

**DELETE /subscriptions/:id** → Response 204
// Elimina de forma atómica la suscripción, sus períodos y sus reportes de pago, y registra subscription.deleted.
> Elimina tambien todos los periodos de facturacion asociados a la suscripcion.

---

### Periodos de Facturacion

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /billing-periods | Listar periodos |
| GET | /billing-periods/:id | Detalle de periodo |
| PUT | /billing-periods/:id | Editar datos de pago |
| POST | /billing-periods/:id/pay | Registrar pago |

**GET /billing-periods**
```typescript
// Query params
{ subscriptionId?: string; clientId?: string; status?: BillingPeriodStatus; search?: string; expiresBefore?: string; limit?: number; offset?: number }
// Response 200
{ periods: BillingPeriodWithDetails[]; pagination }
```

**GET /billing-periods/:id** → Response 200 → `BillingPeriodWithDetails`

**PUT /billing-periods/:id** (solo periodos PAID)
```typescript
// Request (partial)
{ paymentMethod?: PaymentMethod; amount?: number; paidAt?: string; notes?: string }
// paidAt formato YYYY-MM-DD
// Response 200 → BillingPeriodWithDetails
```

**POST /billing-periods/:id/pay** (periodos PENDING/OVERDUE)
```typescript
// Request
{ paymentMethod: PaymentMethod; amount: number; paidAt: string; notes?: string }
// paidAt formato YYYY-MM-DD
// Los reportes pendientes de ese periodo se cierran como REJECTED, porque ya no se podrian aprobar
// Response 200
{
  billingPeriod: BillingPeriod;
  currentPeriod?: BillingPeriod; // período creado al reactivar; ausente si otro período ya cubre el ciclo de hoy
  subscription: { id: string; status: SubscriptionStatus; previousStatus: SubscriptionStatus; reactivated: boolean };
}
```

---

### Portal Publico de Consulta y Reportes (`/public`, sin auth)

Link por organizacion: `/consulta/:orgSlug`. Rate limit: 60 req / 15 min por IP.
Privacidad: error 404 generico (`NOT_FOUND` — "No encontramos registros con esos datos") sin revelar si fallo dni o telefono; telefonos/emails solo enmascarados (`phoneMasked`, `emailMasked`); no exponer `createdBy*`.

```typescript
interface PaymentReport {
  id: string; organizationId: string; clientId: string;
  subscriptionId: string; billingPeriodId: string;
  amount: number; paymentMethod: PaymentMethod; paidAt: string;
  notes?: string; status: PaymentReportStatus;
  createdAt: string; reviewedAt?: string; reviewedByUserId?: string; reviewNotes?: string;
}

interface BusinessPlanCatalogItem {
  key: 'basico' | 'pro' | 'negocio' | 'a-medida';
  label: string;
  priceUsdMonthly: number | null; // 15, 25, 40, null (A medida)
  clientLimit: number | null;
  adminLimit: number;
  trialDays: number;
}
```

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /public/org/:slug | Datos minimos de la organizacion (id, name, slug). 404 si inexistente/inactiva |
| POST | /public/org/:slug/lookup | Consulta con cedula+telefono: detalle completo + totales + reportes en verificacion |
| POST | /public/org/:slug/reports | Crear reporte de pago (monto = `period.amount`; periodo sigue PENDING/OVERDUE hasta aprobacion) |
| GET | /public/business-plans | Catalogo publico de planes: precios fijos, limites y dias de prueba |

**Protecciones del portal publico (lookup y reports)**
- Limite por IP: 60 solicitudes / 15 min (`RATE_LIMITED`).
- Limite por cedula con bloqueo progresivo: intentos configurados via `PUBLIC_DNI_MAX_ATTEMPTS` (default 5) por `PUBLIC_DNI_WINDOW_MS` (default 15 min); al superarlo responde `429 RATE_LIMITED` con `Retry-After` y bloquea 5 min, duplicando en cada reincidencia hasta `PUBLIC_DNI_MAX_BLOCK_MS` (default 1 h).
- CAPTCHA Cloudflare Turnstile: si el backend define `TURNSTILE_SECRET_KEY`, ambos endpoints exigen `turnstileToken` valido (accion `public_consulta`). Sin el token: `CAPTCHA_REQUIRED`; token invalido: `CAPTCHA_FAILED`; fallo de sitio/red: `CAPTCHA_UNAVAILABLE`. Si no hay secreto configurado, no se exige.

**POST /public/org/:slug/lookup**
```typescript
// Request
{ dni: string; phone: string; turnstileToken?: string }
// dni: formato V-/J- + 7-9 digitos (se normaliza); phone: se compara normalizando ambos lados (legacy no-E.164)
// turnstileToken: obligatorio solo cuando el backend tiene TURNSTILE_SECRET_KEY configurado
// Response 200
{
  organization: { id: string; name: string; slug?: string };
  client: { id: string; firstName: string; lastName: string; dni?: string; phoneMasked: string; emailMasked?: string };
  subscriptions: { id: string; kitNumber: string; accountNumber?: string; billingDay: number; status: SubscriptionStatus; plan: { id: string; name: string; price: number } | null }[];
  periods: { id: string; subscriptionId: string; periodLabel: string; startDate: string; endDate: string; amount: number; status: BillingPeriodStatus; hasPendingReport: boolean; paymentMethod?: PaymentMethod; paidAt?: string; reference?: string }[];
  // paymentMethod/paidAt solo presentes en periodos PAID. reference: la que dio el cliente en un reporte aprobado; nunca las notas internas del periodo
  pendingReports: { id: string; billingPeriodId: string; amount: number; status: PaymentReportStatus; createdAt: string }[];
  totals: { totalDebt: number; pendingCount: number; overdueCount: number; pendingVerificationCount: number; pendingVerificationAmount: number };
}
// Errors: 404 NOT_FOUND (generico) | 404 ORGANIZATION_NOT_FOUND | 429 RATE_LIMITED | 403 CAPTCHA_REQUIRED | 403 CAPTCHA_FAILED | 503 CAPTCHA_UNAVAILABLE
```

**POST /public/org/:slug/reports**
```typescript
// Request
{ dni: string; phone: string; billingPeriodId: string; paymentMethod: PaymentMethod (sin INITIAL_PAYMENT); paidAt: string; notes?: string; turnstileToken?: string }
// paidAt formato YYYY-MM-DD, >= startDate del periodo, no futura
// turnstileToken: obligatorio solo cuando el backend tiene TURNSTILE_SECRET_KEY configurado
// Response 201
{ report: { id: string; billingPeriodId: string; amount: number; paymentMethod: PaymentMethod; paidAt: string; status: PaymentReportStatus; createdAt: string } }
// Errors: 404 NOT_FOUND (generico, credenciales o periodo ajeno) | 400 INVALID_PAYMENT_METHOD | 400 INVALID_DATE_FORMAT | 400 INVALID_PAYMENT_DATE | 400 PERIOD_ALREADY_PAID | 409 PAYMENT_REPORT_ALREADY_EXISTS (ya hay reporte PENDING para ese periodo) | 429 RATE_LIMITED | 403 CAPTCHA_REQUIRED | 403 CAPTCHA_FAILED | 503 CAPTCHA_UNAVAILABLE
```

---

### Alta autoservicio y cotizaciones (`/public` y `/plan-quote-requests`)

Permiten contratar desde `/planes` sin intervencion del super-admin. El alta crea la
organizacion en plan Basico de prueba; si el plan es Pro o Negocio deja ademas un
`OrganizationPlanPaymentReport` PENDING con el precio fijado por el servidor. A medida solo
crea una solicitud de cotizacion.

**Protecciones**
- `POST /public/signup`: 5 intentos / 15 min por IP, CAPTCHA accion `public_signup`.
- `POST /public/plan-quote-requests`: 10 intentos / 15 min por IP, CAPTCHA accion `public_quote`.
- El CAPTCHA se omite si `TURNSTILE_SECRET_KEY` no esta configurado.

**GET /public/payment-instructions** (sin auth)
```typescript
// Response 200
{
  bankTransfer: { bankName: string; accountHolder: string; accountNumber: string; accountType: string; rif: string; notes?: string } | null;
  usdt: { network: string; address: string; notes?: string } | null;
}
// Cada bloque es null si falta configuracion en PAYMENT_* del backend.
```

**POST /public/signup**
```typescript
{
  plan: 'basico' | 'pro' | 'negocio';
  organization: { name: string };
  admin: { name: string; email: string; password: string; phone?: string };
  payment?: { method: 'transferencia' | 'usdt'; reference: string; notes?: string }; // obligatorio en pro/negocio
  turnstileToken?: string;
}
// Response 201
{
  accessToken: string; refreshToken: string;
  user: User & { organization: Organization };
  organization: Organization;
  paymentReport?: OrganizationPlanPaymentReport;
}
// La organizacion nace en Basico/prueba con trialEndsAt = alta + dias de prueba.
// Pro/negocio calculan amount = precio mensual x 1 y clientLimit del plan.
// Errors: 400 INVALID_DATA | 400 INVALID_EMAIL | 400 WEAK_PASSWORD | 409 EMAIL_TAKEN
//         400 INVALID_PAYMENT_METHOD | 409 PREPAID_LIMIT_REACHED | 429 RATE_LIMITED
//         403 CAPTCHA_REQUIRED | 403 CAPTCHA_FAILED | 503 CAPTCHA_UNAVAILABLE
```

**POST /public/plan-quote-requests**
```typescript
{ name: string; email: string; phone?: string; organizationName?: string; estimatedClients: number; message?: string; turnstileToken?: string }
// Response 201 → { request: { id: string; createdAt: string } }
// Errors: 400 INVALID_DATA | 400 INVALID_EMAIL | 400 INVALID_PHONE | 429 RATE_LIMITED
//         403 CAPTCHA_REQUIRED | 403 CAPTCHA_FAILED | 503 CAPTCHA_UNAVAILABLE
```

**POST /public/page-views** (sin auth; sujeto al límite general del portal público: 60 solicitudes / 15 min por IP)
```typescript
{ sessionId: string; source?: string; medium?: string; campaign?: string }
// Response 202 → { recorded: boolean }
// Registra una sesión de /planes una sola vez por día UTC. sessionId debe ser UUID.
// No persiste IP, MAC ni el User-Agent completo: guarda solo su categoría de dispositivo/navegador.
// Guarda el host del Referer (sin ruta ni parámetros), datos UTM limitados y caduca a los 90 días.
// Errores: 400 INVALID_DATA | 429 RATE_LIMITED
```

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /page-views?days=7\|30\|90 | Solo super-admin: totales diarios y agrupaciones por fuente, dispositivo y navegador |

```typescript
// Response 200
{
  days: 7 | 30 | 90;
  totalVisits: number;
  daily: { date: string; visits: number }[];
  sources: { label: string; visits: number }[];
  campaigns: { label: string; visits: number }[];
  devices: { label: string; visits: number }[];
  browsers: { label: string; visits: number }[];
  truncated: boolean; // true si se alcanzó el límite de 5.000 registros
}
// Cada visita representa una sesión de navegador por día; la sesión se almacena como hash diario.
// Errors: 403 FORBIDDEN | 400 INVALID_FILTER
```

```typescript
interface PlanQuoteRequest {
  id: string;
  name: string;
  email: string;
  phone?: string;
  organizationName?: string;
  estimatedClients: number;
  message?: string;
  status: 'NEW' | 'CONTACTED' | 'CLOSED';
  reviewNotes?: string;
  createdAt: string;
  updatedAt: string;
  handledBy?: string;
  handledAt?: string;
}
```

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /plan-quote-requests?status=NEW\|CONTACTED\|CLOSED\|ALL&limit=&offset= | Super-admin lista solicitudes (orden `createdAt` desc) |
| PATCH | /plan-quote-requests/:id | Super-admin marca `CONTACTED`/`CLOSED`, guarda `reviewNotes` y `handledBy` |

```typescript
// PATCH /plan-quote-requests/:id
{ status: 'CONTACTED' | 'CLOSED'; reviewNotes?: string }
// Response 200 → { request: PlanQuoteRequest }
// Errors: 404 NOT_FOUND | 400 INVALID_DATA
```

---

### Reportes de pago de plan de organizacion (`/organization-plan-payment-reports`, auth)

El admin reporta el pago de su propia organizacion; el super-admin lo revisa. El monto de
los planes fijos lo define el servidor como `BUSINESS_PLAN_PRICES[plan] × months` (total),
no el cliente. Mismo plan suma meses al vencimiento. Un cambio entre planes fijos con tiempo vigente
convierte el saldo en dias del plan nuevo (`dias restantes × precio actual ÷ precio nuevo`, hacia
arriba), suma los meses al terminar esos dias y mueve `billingDay` a ese dia. El saldo se calcula al
aprobar el reporte. Hacia A medida se conserva el vencimiento. El vencimiento resultante no puede superar
12 meses desde hoy, o desde el fin de una prueba vigente (`PREPAID_LIMIT_REACHED`). El reporte creado por
el alta de Pro o Negocio lleva `signupPayment: true` y conserva el corte del alta.

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /organization-plan-payment-reports/quote | Cotiza bloqueo de plan, vencimientos y monto (fuente unica del backend) |
| POST | /organization-plan-payment-reports | Admin reporta pago (plan actual o superior, meses 1-12) |
| GET | /organization-plan-payment-reports/mine | Admin lista sus reportes |
| GET | /organization-plan-payment-reports?status=PENDING | Super-admin lista reportes y los enriquece con `organizationName` |
| POST | /organization-plan-payment-reports/:id/review | Super-admin aprueba (aplica el pago del plan) o rechaza |

```typescript
// GET /organization-plan-payment-reports/quote?organizationId=&plan=pro&paidAt=2026-10-27
// organizationId solo lo usa el super-admin; el admin cotiza su propia organizacion.
// Respuesta 200
{
  quote: {
    organizationId: string;
    plan: 'basico' | 'pro' | 'negocio' | 'a-medida';
    billingDay: number;
    planLocked: boolean;       // plan/trial vigente: no permite bajar de plan ni de tope
    planChanged: boolean;
    planChangeCreditDays: number; // dias del plan nuevo por el saldo convertido; 0 si no aplica
    extendsCurrent: boolean;      // los meses se suman al vencimiento vigente
    currentExpiry: string | null;
    paidAt: string;
    maxPlanExpiresAt: string;  // tope de prepago (12 meses desde hoy o desde el fin de una prueba vigente)
    expirations: Array<{
      months: number;          // 1-12
      newPlanExpiresAt: string;
      exceedsPrepaidLimit: boolean;
      amount: number | null;   // null para A medida
    }>;
  };
}
// Errors: 400 TENANT_REQUIRED | 404 ORGANIZATION_NOT_FOUND | 400 INVALID_DATA
//         400 INVALID_PAYMENT_DATE
// El frontend no debe recalcular vencimientos ni bloqueo de plan por su cuenta.
```

```typescript
// POST /organization-plan-payment-reports
{
  plan: 'basico' | 'pro' | 'negocio' | 'a-medida';
  months: number; // 1-12
  method: 'transferencia' | 'usdt' | 'efectivo';
  paidAt: string;
  amount?: number; // requerido solo para A medida; monto total acordado
  clientLimit?: number; // opcional; en A medida debe ser >= 151
  reference?: string; notes?: string;
}
// Response 201 → { report: OrganizationPlanPaymentReport }
// Errors: 409 PLAN_PAYMENT_REPORT_ALREADY_EXISTS | 409 CLIENT_LIMIT_BELOW_USAGE
//         409 PLAN_DOWNGRADE_NOT_ALLOWED | 409 PREPAID_LIMIT_REACHED
//         400 INVALID_PAYMENT_DATE | INVALID_PLAN_MONTHS
```

```typescript
// POST /organization-plan-payment-reports/:id/review
{ action: 'approve' | 'reject'; notes?: string; clientLimit?: number }
// approve → registra OrganizationPlanPayment y actualiza la organización
// Response 200 → { report, organization, payment }
// Errors: 404 PLAN_PAYMENT_REPORT_NOT_FOUND | 409 PLAN_PAYMENT_REPORT_ALREADY_REVIEWED
```

### Bandeja de Reportes de Pago (admin, con auth)

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /payment-reports?status=PENDING&limit=&offset= | Listar reportes (enriquecidos con cliente/suscripcion/periodo) |
| GET | /payment-reports/count | Contador de pendientes (`{ pending: number }`) para badge del sidebar |
| GET | /payment-reports/:id | Detalle de un reporte |
| POST | /payment-reports/:id/review | Aprobar (aplica pago con el flujo de `POST /pay`) o rechazar con motivo |

**POST /payment-reports/:id/review**
```typescript
// Request
{ action: 'approve' | 'reject'; notes?: string }
// notes obligatorio al rechazar (motivo)
// Response 200 (approve)
{
  report: PaymentReport;
  billingPeriod: BillingPeriod;
  currentPeriod?: BillingPeriod;
  subscription: { id: string; status: SubscriptionStatus; previousStatus: SubscriptionStatus; reactivated: boolean } | null;
}
// Response 200 (reject)
{ report: PaymentReport }
// Errors: 404 PAYMENT_REPORT_NOT_FOUND | 409 PAYMENT_REPORT_ALREADY_REVIEWED (segundo admin concurrente) | 400 PERIOD_ALREADY_PAID | 400 PAYMENT_REPORT_INVALID_STATE
```

---

### Badges (admin, con auth)

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /badges | Ambos contadores de la barra de navegacion en una sola llamada |

**GET /badges** (requiere `Authorization: Bearer {accessToken}`)
```typescript
// Response 200
{
  unreadChats: number;    // conversaciones con entrantes sin leer (agregacion count())
  pendingReports: number; // reportes de pago PENDING (agregacion count())
  generatedAt: string;
}
// Error 400: TENANT_REQUIRED (el super-admin debe enviar ?organizationId=)
```

Se calcula con agregaciones `count()` de Firestore sobre `whatsappConversations`
(campo `hasUnread`) y `paymentReports` (campo `status`), sin leer documentos.
Reemplaza las llamadas separadas del frontend (`/payment-reports/count` +
coleccion completa de conversaciones solo para contar).
`unreadChats` cuenta conversaciones, no mensajes: se activa con un mensaje entrante
real y permanece activa aunque el bot o un admin responda después. Se limpia al
marcar la conversación como leída o al eliminarla. No se activa por mensajes salientes.

---

### Dashboard

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /dashboard/summary | Resumen general |
| GET | /dashboard/alerts | Alertas y datos accionables |

**GET /dashboard/summary** → Response 200 → `DashboardSummary` (1 lectura a `organizationStats`; `generatedAt` = `updatedAt` del doc; `monthlyIncome` cortado en mes calendario UTC)

**GET /dashboard/alerts** → Response 200 → `DashboardAlerts`
- `expiringSoon`: ciclos `PENDING` de suscripciones `ACTIVE` con `endDate` en `[hoy UTC, hoy+7d UTC]`. Los ciclos `PAID` (incluidos los pagados por adelantado) no aparecen porque ya no son cobros pendientes. Un ciclo por suscripción (el que vence primero), `orderBy endDate asc`, `limit 50` + `hasMore`.
- `overdueDebt.items`: períodos `OVERDUE` de suscripciones `ACTIVE`, `orderBy endDate asc`, `limit 100` + `hasMore`. `overdue.*` es el resumen agregado para el contrato legacy.
- `topDebtors`: top 5 por `overdueCount desc, oldestOverdueEnd asc`, solo `ACTIVE`.
- Requiere `organizationId` efectivo (admin: su org; super-admin: `?organizationId=org_X`), si no `403 TENANT_REQUIRED`.

---

### Scheduler

| Metodo | Path | Descripcion |
|--------|------|-------------|
| GET | /scheduler/config | Obtener configuración del scheduler (**requiere `?organizationId=org_X`**) |
| PUT | /scheduler/config | Actualizar configuración (reprograma el cron en caliente) (**requiere `?organizationId=org_X`**) |
| POST | /scheduler/run | Ejecutar Daily Job manualmente (**requiere `?organizationId=org_X`**) |
| GET | /scheduler/logs | Histórico de ejecuciones (por org, **requiere `?organizationId=org_X`**) |

El scheduler es siempre por organización: no existe una configuración global ni un run "global". Para todos los endpoints de scheduler, un `admin` usa su organización del contexto autenticado y un `super-admin` debe enviar `?organizationId=org_X`. Si el `super-admin` no lo envía, la API responde `400` con `code: 'TENANT_REQUIRED'`.

**GET /scheduler/config**
```typescript
// Query: ?organizationId=org_X (obligatorio para super-admin)
// Response 200 → SchedulerConfig
```

**PUT /scheduler/config**
```typescript
// Query: ?organizationId=org_X (obligatorio para super-admin)
// Request (partial)
{ enabled?: boolean; cronSchedule?: string }
// cronSchedule indica una hora diaria: minuto y hora fijos (ej: "30 2 * * *"). Otro formato → 400 INVALID_CRON
// Response 200 → SchedulerConfig
// Reprograma el cron de la organización indicada automáticamente (en caliente)
```

**GET /scheduler/logs**
```typescript
// Query: ?organizationId=org_X (obligatorio para super-admin) & ?limit=50
// Response 200
{
  logs: SchedulerLog[];
  total: number;
  limit: number;
}

// SchedulerLog
{
  id: string;
  organizationId: string;
  triggeredBy: 'scheduled' | 'manual';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'success' | 'error' | 'skipped';
  overdue: number;
  generated: number;
  suspended: number;
  notifications: number;
  notificationErrors: number;
  error?: string;
}
```

**POST /scheduler/run**
```typescript
// Query: ?organizationId=org_X (obligatorio para super-admin; valida que la org exista y esté activa)
// Ejecuta el Daily Job de la organización indicada inmediatamente (independiente del estado enabled)
// Response 200
{
  success: true,
  message: string,
  result: {
    overdue: number;       // períodos marcados vencidos
    generated: number;     // períodos de cobro generados
    suspended: number;     // suscripciones suspendidas
    notifications: number; // notificaciones WhatsApp enviadas OK
    errors: NotificationFailure[]; // errores al enviar notificaciones (vacío si todo OK)
  }
}

// NotificationFailure
{
  type: 'reminder' | 'dueDateWarning' | 'suspensionNotice';
  subscriptionId: string;
  kitNumber: string;
  clientName: string;
  phone: string;
  errorCode?: number;    // código de error de Twilio (ej: 63017, 21211)
  errorMessage: string;  // mensaje legible del error
}
// Subscription.lastNotification también se actualiza con el resultado más reciente.
// SENT significa que WhatsApp aceptó el mensaje, no que confirmó su entrega;
// DELIVERED/READ/FAILED se actualizan con los callbacks de estado de WhatsApp.

// Errores posibles
// 409 { code: 'JOB_ALREADY_RUNNING' } → el job ya estaba en ejecución
// 502 { code: 'TWILIO_ERROR', twilioCode, moreInfo } → error de Twilio
```

---

### WhatsApp

| Metodo | Path | Auth | Descripcion |
|--------|------|------|-------------|
| GET | /api/whatsapp/config | ****** | Obtener configuración Twilio, plantillas, reglas y estado de preparación de la organización |
| PUT | /api/whatsapp/config | ****** | Actualizar parcialmente la configuración WhatsApp de la organización |

**GET /api/whatsapp/config**
```typescript
// El super-admin indica ?organizationId=org_X; el admin usa su organización.
{
  organizationId: string;
  twilio: {
    accountSid?: string;
    phoneNumber?: string;
    enabled?: boolean;
    authTokenConfigured: boolean; // El secreto nunca se devuelve.
  };
  rules: {
    reminderDaysBefore: number[]; // Solo 3, 5 o 7, sin repetir; [] desactiva recordatorios previos. Otro valor → 400 INVALID_DATA; los guardados antes se ignoran.
    dueDateWarningEnabled: boolean;
    suspensionNoticeEnabled: boolean;
  };
  templates: Partial<Record<WhatsAppTemplateKey, string>>;
  readiness: { ready: boolean; missing: string[]; usingLegacyTemplates: boolean };
  mode: 'platform' | 'own'; // Con qué cuenta envía: la de la plataforma (por defecto) o la suya
  platform: {               // null al consultar la propia cuenta de la plataforma
    available: boolean;     // La plataforma tiene su cuenta de Twilio lista
    phoneNumber: string | null;
    usage: { month: string; used: number; limit: number }; // Cupo del mes (YYYY-MM, UTC)
    templates: {
      key; label; body?: string; contentSid: string | null; activeContractStored?: boolean;
      variables: { placeholder; description; sample; scope: 'body' | 'button' }[];
    }[];
  } | null;
  webhooks: { inbound: string; status: string } | null; // null si BASE_URL no es https
  lastTestAt: string | null; // Último mensaje de prueba enviado desde la configuración (ISO 8601)
}
```

**PUT /api/whatsapp/config**
```typescript
{
  mode?: 'platform' | 'own';
  twilio?: {
    accountSid?: string;
    authToken?: string | null; // Omitido conserva el existente; null o "" lo elimina.
    phoneNumber?: string | null;
    enabled?: boolean;
  };
  templates?: Partial<Record<WhatsAppTemplateKey, string | null>>;
  rules?: {
    reminderDaysBefore?: number[];
    dueDateWarningEnabled?: boolean;
    suspensionNoticeEnabled?: boolean;
  };
}
```

Actualización parcial por organización. Content SID vacío o null elimina esa plantilla.
La respuesta incluye el mismo estado `readiness` que GET. La configuración WhatsApp
es independiente de `scheduler/config`: si Twilio o una plantilla no están listos, el
Daily Job continúa procesando períodos y estados, pero no envía los mensajes afectados.

| Metodo | Path | Auth | Descripcion |
|--------|------|------|-------------|
| POST | /api/whatsapp/send | Bearer admin | Enviar mensaje (texto o template) |
| GET | /api/whatsapp/conversations | Bearer admin | Conversaciones agrupadas por teléfono (incluye números sin cliente) |
| POST | /api/whatsapp/conversations/:phone/read | Bearer admin | Marca la conversación como leída (actualiza el contador global de chats sin leer) |
| POST | /api/whatsapp/conversations/:phone/assign | Bearer super-admin | Asigna a una organización un chat de la bandeja sin asignar |
| GET | /api/whatsapp/messages/:phone | Bearer admin | Historial de mensajes por teléfono |
| DELETE | /api/whatsapp/messages/batch | Bearer admin | Eliminar hasta 100 chats, requiere contraseña actual |
| DELETE | /api/whatsapp/messages/:phone | Bearer admin | Eliminar todo el chat, requiere contraseña actual |
| POST | /communications/webhook | Firma Twilio | Webhook para recibir mensajes de Twilio |

**POST /api/whatsapp/send** (requiere `Authorization: Bearer {accessToken}`)
```typescript
// Request (mensaje de texto libre - solo dentro de ventana de 24h)
{ to: string; body: string }

// Request (template aprobado - fuera de ventana de 24h)
{ 
  to: string; 
  templateName: string;
  variables?: Record<string, string> // Variables posicionales: {"1": "valor", "2": "valor"}
}

// Response 201
{
  success: boolean;
  messageSid: string;
  message: string;
}
// Error 401: UNAUTHORIZED
```

**GET /api/whatsapp/conversations** (requiere `Authorization: Bearer {accessToken}`)
```typescript
// Response 200
{
  conversations: {
    phone: string;
    clientId?: string;   // undefined si el número no pertenece a un cliente registrado
    profileName?: string; // nombre que Twilio reportó del remitente
    lastMessage: WhatsAppMessage;
    messageCount: number;
    hasUnread: boolean;  // estado compartido de la organización; independiente de la dirección del último mensaje
  }[];
  total: number;
}
// Error 401: UNAUTHORIZED
```

**POST /api/whatsapp/conversations/:phone/read** devuelve `{ success: true, read: boolean }`.
`read` es `false` si no existe una conversación. Marca como leída la conversación de
la organización, sin borrar mensajes ni reordenar el listado; los demás administradores
ven el mismo estado. Un nuevo entrante vuelve a activarla.

**GET /api/whatsapp/messages/:phone** (requiere `Authorization: Bearer {accessToken}`)
```typescript
// Response 200
{
  messages: WhatsAppMessage[];
  total: number;
}
// Error 401: UNAUTHORIZED
```

**DELETE /api/whatsapp/messages/batch** (requiere `Authorization: Bearer admin`)
```typescript
// Query (obligatorio para super-admin)
{ organizationId?: string }

// Request
{
  phones: string[]; // entre 1 y 100 números
  password: string; // contraseña actual del usuario autenticado
}

// Response 200
{
  success: boolean;
  deleted: number; // mensajes eliminados
  chatsDeleted: number;
  message: string;
}
// Error 401: INVALID_CREDENTIALS si la contraseña es incorrecta
// Error 404: NOT_FOUND si alguno de los chats ya no existe
```

**DELETE /api/whatsapp/messages/:phone** (requiere `Authorization: Bearer admin`)
```typescript
// Query (obligatorio para super-admin)
{ organizationId?: string }

// Request
{ password: string; } // contraseña actual del usuario autenticado

// Response 200
{ success: boolean; deleted: number; message: string; }
// Error 401: INVALID_CREDENTIALS si la contraseña es incorrecta
```

**POST /communications/webhook** (interno - Twilio)
```typescript
// Webhook configurado en Twilio Console
// No usa JWT de admin
// Valida firma X-Twilio-Signature (obligatoria en NODE_ENV=production)
// En development se puede desactivar con TWILIO_WEBHOOK_VALIDATION=false
// Guarda mensajes entrantes en Firestore
// Error 403: INVALID_WEBHOOK
```
---

## Casos de Uso

### 1. Crear suscripcion nueva (cliente nuevo)

```
POST /subscriptions
{ clientId, planId, kitNumber, billingDay: 5, maxOverduePeriods: 2 }
```
- Crea suscripcion `ACTIVE` + 1 periodo actual `PENDING` (segun fecha de corte)
- No se generan periodos anteriores a la fecha de registro
- El pago del periodo inicial se registra despues con `POST /billing-periods/:id/pay`

### 2. Crear suscripcion retroactiva (cliente antiguo, sin comprobantes)

```
POST /subscriptions
{ clientId, planId, kitNumber, billingDay: 6, maxOverduePeriods: 2, activationDate: "2026-01-05" }
```
- Genera periodos desde activationDate hasta hoy
- El primer periodo termina en el siguiente dia de corte; si este cae en el mismo mes de activación y duraría menos de 28 días, se usa el corte del mes siguiente, porque se cobra completo. Si el siguiente corte ya cae en el mes siguiente, nunca se salta ese mes aunque sea corto (ej.: 28 Noviembre → 5 Diciembre → 5 Enero)
- Si la activación cae en el día de corte, el primer período termina en el corte del mes siguiente. Los cortes 29 y 30 se ajustan al último día de febrero; ese día inicia el nuevo ciclo y marzo vuelve al día configurado.
- El primer mes de activacion siempre nace `PENDING` (el cliente pago para activar, aunque el pago no este registrado aun)
- Periodos siguientes pasados → `OVERDUE`, periodo actual → `PENDING` (maximo `maxOverduePeriods` vencidos)
- Si overdueCount >= maxOverduePeriods → suscripcion `SUSPENDED` y NO se genera el periodo actual (los meses durante la suspension no generan deuda)
- El primer mes de activacion nunca pasa a `OVERDUE`, ni siquiera por el Daily Job. Si sigue impago al terminar, el Daily Job genera igual el siguiente periodo
- Al pagar todos los vencidos, la suscripcion se reactiva y se genera el periodo actual desde hoy + billingDay
- Frontend muestra periodos vencidos con boton "Registrar Pago"

### 3. Crear suscripcion retroactiva (cliente antiguo, con comprobantes)

```
POST /subscriptions
{
  clientId, planId, kitNumber, billingDay: 6, maxOverduePeriods: 3,
  activationDate: "2026-01-05",
  historicalPayments: [
    { periodLabel: "Enero - Febrero", startDate: "2026-01-05", endDate: "2026-02-06", amount: 50, paidAt: "2026-02-04", paymentMethod: "CASH" },
    { periodLabel: "Febrero - Marzo", startDate: "2026-02-06", endDate: "2026-03-06", amount: 50, paidAt: "2026-03-03", paymentMethod: "TRANSFER" }
  ]
}
```
- Genera periodos, marca como `PAID` los que coinciden con pagos historicos
- El primer mes de activacion sin pago historico queda `PENDING` (regla de activacion)
- Resto: `OVERDUE` o `PENDING` segun fecha
- amount debe ser igual al precio del plan

### 4. Registrar pago en periodo pendiente/vencido

```
POST /billing-periods/:id/pay
{ paymentMethod: "CASH", amount: 50, paidAt: "2026-07-31" }
```
- amount debe coincidir con el amount del periodo
- Un periodo sigue `PENDING` durante su dia de corte y pasa a `OVERDUE` desde el dia siguiente (dias UTC)
- La reactivacion requiere pagar TODOS los periodos vencidos (overdueCount === 0)
- Una suspension con `suspensionSource: MANUAL` no se levanta al pagar: se reactiva con `PUT /subscriptions/:id`
- Si la suscripcion estaba `SUSPENDED` y se reactiva → `reactivated: true`
- Al reactivar se genera el periodo actual `PENDING` desde hoy + billingDay (respuesta: `currentPeriod`), salvo que otro periodo ya cubra ese ciclo

### 5. Editar datos de pago de periodo ya pagado

```
PUT /billing-periods/:id
{ paymentMethod: "TRANSFER", paidAt: "2026-07-15" }
```
- Solo funciona en periodos `PAID`
- Actualizacion parcial (solo campos enviados)
- Caso principal: corregir datos de pago de periodos existentes (incluye periodos antiguos con `INITIAL_PAYMENT`)

### 6. Registrar el pago de un período pendiente o vencido

```
POST /billing-periods/:id/pay
{ paymentMethod: "CASH", amount: 50, paidAt: "2026-07-31" }
```
- El período pasa de `PENDING`/`OVERDUE` a `PAID`
- Si era el último vencido de una suscripcion `SUSPENDED`, se reactiva y se genera el período actual `PENDING`
- Ver Caso de Uso 4

### 9. Cobrar por adelantado el siguiente ciclo

```
POST /subscriptions/:id/pay-advance
{ paymentMethod: "CASH", paidAt: "2026-08-02", notes: "Adelanto agosto" }
```
- Solo si la suscripcion esta `ACTIVE` y al dia (0 `PENDING` y 0 `OVERDUE`); con deuda → `409 HAS_UNPAID_PERIODS`
- Genera el siguiente ciclo encadenado (`startDate` = fin del ultimo periodo, `+1 mes`) ya en `PAID` con `amount = plan.price` vigente
- Solo 1 mes por operacion; para varios meses se repite la operacion (cada llamada ancla sobre el ultimo periodo)
- Si el siguiente ciclo ya existe (doble clic o carrera con el cron) → `409 PERIOD_ALREADY_EXISTS`
- El cron posterior no lo duplica (el `endDate` queda en futuro y hay chequeo de existencia) ni lo notifica (los avisos `reminder`/`suspension-warning` solo aplican a periodos `PENDING`; `markPendingPeriodsOverdue` no toca `PAID`)

### 7. Enviar mensaje de WhatsApp desde perfil de cliente

> Requiere header `Authorization: Bearer {accessToken}` en send e historial.

**Opción A: Mensaje libre (solo si cliente escribió en últimas 24h)**
```
POST /api/whatsapp/send
Authorization: Bearer {accessToken}
{ to: "+584123456789", body: "Hola, tu pago fue recibido correctamente" }
```
- Solo funciona si el cliente inició la conversación en las últimas 24 horas
- Si falla, usar template

**Opción B: Template aprobado (siempre funciona)**
```
POST /api/whatsapp/send
Authorization: Bearer {accessToken}
{ 
  to: "+584123456789",
  templateName: "subscription_reminder_3days_2v_hxfcc8ae438db9df662a0e1f7d801e946b",
  variables: { "1": "Juan Pérez", "2": "2026-02-29" }
}
```
- Funciona en cualquier momento
- Usar cuando el cliente no ha escrito recientemente

**Ver historial de conversación:**
```
GET /api/whatsapp/messages/+584123456789
Authorization: Bearer {accessToken}
```
- Mostrar en perfil del cliente
- Ordenado por fecha (más reciente primero)
- Diferenciar visualmente mensajes entrantes vs salientes
### 8. Templates de WhatsApp disponibles

**Template 1: Recordatorio de pago (3 días antes)**
- **Nombre:** `subscription_reminder_3days_2v_hxfcc8ae438db9df662a0e1f7d801e946b`
- **Variables:**
  - `{1}` = Nombre del cliente (string)
  - `{2}` = Fecha de vencimiento (YYYY-MM-DD)
- **Uso:** Enviar 3 días antes del vencimiento del período

**Template 2: Advertencia de suspensión**
- **Nombre:** `subscription_suspension_warning_1day_2v_hxfcc8ae438db9df662a0e1f7d801e946b`
- **Variables:**
  - `{1}` = Nombre del cliente (string)
  - `{2}` = Código del servicio, `kitNumber` (string)
  - `{3}` = Fecha de vencimiento (YYYY-MM-DD)
- **Uso:** Enviar cuando la suscripción está por vencer o vencida

**Nota:** El scheduler envía estos templates automáticamente. El frontend solo necesita mostrar el historial.

---

## Reglas Rapidas

| Regla | Detalle |
|-------|---------|
| billingDay | 1-30 |
| kitNumber | Código del servicio, formato libre. Se convierte a UPPERCASE automaticamente |
| accountNumber | Formato libre (ej: "ACC-8381534-78084-24") |
| activationDate | Formato YYYY-MM-DD, no futura |
| paidAt | Formato YYYY-MM-DD (solo fecha, sin hora) |
| historicalPayments | Requiere activationDate |
| amount (pagos historicos) | Igual al precio del plan |
| paymentMethod (pagos historicos) | No INITIAL_PAYMENT |
| POST /pay (amount) | Debe coincidir con amount del periodo |
| PUT /billing-periods/:id | Solo periodos PAID |
| DELETE /subscriptions/:id | Elimina suscripcion y sus periodos de facturacion |
| cronSchedule | Expresion cron valida (ej: "0 0 * * *" = medianoche diario) |
| scheduler enabled | Si es false por org, el cron automático no se programa para esa org; el Daily Job se ejecuta por la programación `cronSchedule` de cada org |
| POST /scheduler/run | Ejecuta el job manualmente sin importar enabled (por org). Requiere `?organizationId=org_X`; no existe run global |
| GET/PUT /scheduler/config, GET /scheduler/logs | Siempre por organización; `?organizationId=org_X` obligatorio para super-admin (400 `TENANT_REQUIRED` si falta). No existe configuración global |
| Daily Job idempotente | Lock transaccional por org en `jobLocks/{orgId}` (TTL 15 min); si otra instancia esta ejecutando la org, se omite (409 `JOB_ALREADY_RUNNING` en el run manual) |
| dni | Opcional; SOLO "V-" o "J-" + 7-9 digitos numericos con guion (ej: V-2769383); unico |
| PUT /clients/:id dni | null o "" elimina la cedula |
| Suscripcion SUSPENDED | overdueCount >= maxOverduePeriods |
| Suscripcion reactivada | overdueCount === 0 al pagar (todos los vencidos) |
| Periodo actual al reactivar | Se genera desde hoy + billingDay como PENDING |
| Adelanto (pay-advance) | Solo al dia, 1 mes por operacion, genera futuro PAID con plan.price; cron lo salta sin duplicar ni notificar; con deuda 409 HAS_UNPAID_PERIODS |

---

## Formato de Error

```typescript
{
  error: {
    code: string;
    message: string;
    clientCount?: number; clientLimit?: number;
    adminCount?: number; adminLimit?: number;
  }
}
```

Codigos principales: `NOT_FOUND` | `INVALID_DATA` | `INVALID_DNI` | `DNI_TAKEN` | `INVALID_PERIOD_STATE` | `PERIOD_ALREADY_PAID` | `INVALID_PAYMENT_AMOUNT` | `CLIENT_HAS_ACTIVE_SUBSCRIPTIONS` | `PLAN_HAS_SUBSCRIPTIONS` | `CANNOT_DELETE_SELF` | `LAST_ADMIN` | `CLIENT_LIMIT_REACHED` (409, incluye conteo y límite)

Codigos de planes: `PLAN_READ_ONLY` (403) | `PLAN_NOT_CONFIGURED` (409) | `CLIENT_LIMIT_BELOW_USAGE` (409) | `ADMIN_LIMIT_REACHED` (409) | `ADMIN_LIMIT_BELOW_USAGE` (409) | `INVALID_CLIENT_LIMIT` | `INVALID_PLAN` | `INVALID_PLAN_STATUS` | `INVALID_PLAN_DATE` | `INVALID_PAYMENT_METHOD` | `PLAN_CONCURRENT_UPDATE` (409)

Codigos multi-tenant: `TENANT_REQUIRED` (403) | `ORGANIZATION_NOT_FOUND` (404) | `CROSS_TENANT_REFERENCE` (403) | `FORBIDDEN_CROSS_TENANT` (403)

Codigos WhatsApp: `WHATSAPP_LIMIT_REACHED` (409) — la organización agotó su cupo mensual de mensajes con la cuenta de la plataforma. `WHATSAPP_NOT_CONFIGURED` (503) — no está disponible la cuenta Twilio que requiere el modo activo. `TWILIO_NUMBER_IN_USE` (409) — el número de WhatsApp ya pertenece a otra organización o cuenta. `TWILIO_NUMBER_AMBIGUOUS` (409) — el número resuelve a varias organizaciones en el webhook.

Codigos portal/reportes: `PAYMENT_REPORT_NOT_FOUND` (404) | `PAYMENT_REPORT_ALREADY_EXISTS` (409) | `PAYMENT_REPORT_ALREADY_REVIEWED` (409) | `PAYMENT_REPORT_INVALID_STATE` (400)

Codigos adelanto: `HAS_UNPAID_PERIODS` (409) | `PERIOD_ALREADY_EXISTS` (409) | `NO_PERIODS` (404)

## WhatsApp por Organización (Twilio multi-tenant)

- `GET/PUT /api/whatsapp/config` permite al administrador administrar las credenciales, Content SID de plantillas y reglas de recordatorio/vencimiento/suspensión de su propia organización. La respuesta nunca incluye `authToken`.
- `GET /api/whatsapp/config` incluye `webhooks: { inbound, status } | null` (`null` si `BASE_URL` no es https). `PUT` rechaza con `400 INVALID_TWILIO_CREDENTIALS` las credenciales nuevas que Twilio niegue; si Twilio no responde, guarda igualmente.
- `GET /api/whatsapp/config/connection` comprueba con Twilio la cuenta y el número: `{ status: 'not_configured' | 'invalid_credentials' | 'sender_not_found' | 'sender_offline' | 'unverified' | 'ok', message, inboundWebhookConnected: boolean | null, inboundWebhookUrl: string | null }`. `inboundWebhookUrl` es la URL a la que el número entrega hoy las respuestas.
- `POST /api/whatsapp/config/webhooks/connect` (sin cuerpo) configura en Twilio la URL de mensajes entrantes del número, conservando el resto de su webhook, y responde como `GET /api/whatsapp/config/connection`. Reemplaza la URL que tuviera el número. Errores: `503 WHATSAPP_NOT_CONFIGURED`, `400 INVALID_DATA` si `BASE_URL` no es https, `400 INVALID_TWILIO_CONFIG` si el número no está en la cuenta, `400 INVALID_TWILIO_CREDENTIALS`, `502 TWILIO_ERROR`.
- `GET /api/whatsapp/config/templates` devuelve `{ key, label, defaultName, defaultBody, variables, availableVariables, activeBody, activeContractStored, required, activeContentSid, request }`. `variables` describe el contrato posicional del SID activo; `availableVariables` contiene solo los datos que la aplicación puede proporcionar para esa plantilla. `request` incluye el cuerpo, modo y contrato ordenado del borrador. `activeContractStored` indica si ese contrato fue guardado junto con el SID o se infiere por compatibilidad para una plantilla antigua. No consulta estados de aprobación en Twilio.
- `POST /api/whatsapp/config/templates/:key/prepare` con `{ name?, body?, variables? }` guarda un borrador con su contrato ordenado para copiarlo y crearlo manualmente en Meta Business Manager. El frontend puede añadir, quitar y reordenar datos compatibles; los marcadores del cuerpo deben corresponder al orden enviado. No crea contenido en Twilio ni solicita aprobación. Responde `201` con las plantillas. Errores: `400 INVALID_WHATSAPP_TEMPLATE`, `409 WHATSAPP_TEMPLATE_PENDING`.
- `POST /api/whatsapp/config/templates/prepare-missing` crea borradores con el texto sugerido para claves sin SID activo ni borrador. Responde `{ templates, prepared }`; `201` si preparó alguna, `200` si no faltaba ninguna.
- `POST /api/whatsapp/config/templates/:key/review` recibe `{ status: 'approved' | 'rejected', rejectionReason? }` después de revisar manualmente el resultado en Meta. Con `approved`, registra el contenido en Twilio, guarda el Content SID junto con el cuerpo y el contrato de variables, y activa esa versión. Con `rejected`, conserva la plantilla activa anterior. Si la operación de Twilio falla, el borrador sigue pendiente y no se cambia el SID activo. Error: `409 WHATSAPP_TEMPLATE_NOT_PENDING`.
- `POST /whatsapp/send` acepta `{ to, templateKey, context }` como alternativa a `templateName` + `variables`: el servidor usa el SID activo de la organización y ordena las variables. Errores: `409 WHATSAPP_TEMPLATE_REQUIRED` si no está activa, `400 INVALID_DATA` si la clave no existe o faltan datos.
- `POST /api/whatsapp/config/test-message` con `{ to }` envía una plantilla activa con datos de ejemplo (`201 { messageSid, templateKey }`) y registra `lastTestAt`. Error: `409 WHATSAPP_TEMPLATE_REQUIRED`.
- `GET /api/whatsapp/config/failures` devuelve `{ failures: [{ message, errorCode?, count, lastAt, recipients }] }`: envíos fallidos de los últimos 7 días agrupados por causa.
- **Dos modos de envío.** `mode: 'platform'` (por defecto): los avisos salen por la cuenta de WhatsApp de la plataforma, sin que la organización configure nada, con un cupo mensual de mensajes según su plan (Básico 120, Pro 300, Negocio 600, A medida 4 por cliente contratado). `mode: 'own'`: la organización usa su propia cuenta de Twilio, sin cupo. Una organización sin `whatsappMode` guardado usa `own` si ya tenía Account SID y `platform` si no. En modo `platform`, el bloque `twilio` de la organización describe sus credenciales propias (vacías tras migrar); `platform` describe la cuenta y plantillas efectivamente usadas.
- El cupo cuenta todo mensaje enviado por la cuenta de la plataforma (avisos automáticos, envíos manuales, respuestas del chat y pruebas) y se reinicia el día 1 (UTC). Agotado, `POST /whatsapp/send` y `POST /api/whatsapp/config/test-message` responden `409 WHATSAPP_LIMIT_REACHED`, y el Daily Job registra cada aviso no enviado como fallo.
- Las plantillas nuevas de la plataforma incluyen el nombre del negocio como variable adicional (`platform.templates`). Al enviar con `templateKey`, el servidor pone ese nombre: `context.organizationName` se ignora. Al migrar se conservan las plantillas aprobadas y su orden original de variables; al reemplazarlas por plantillas de plataforma, se usa el orden nuevo. En modo `platform` hay que enviar con `templateKey`; `templateName` + `variables` exige conocer el SID y el orden de la cuenta central.
- Un mensaje al número de la plataforma se asigna así: (1) si el teléfono es cliente de una sola organización activa en modo `platform`, a esa; (2) si es cliente de varias, a la que conversó con él más recientemente; (3) si no es cliente de ninguna, a la organización en modo `platform` que conversó con él más recientemente. Si ninguna regla resuelve, queda en la bandeja sin asignar.
- **Bandeja sin asignar.** Los chats sin organización se guardan con `organizationId: "__unassigned__"` y solo los ve el super-admin, con los mismos endpoints de chats y `?organizationId=__unassigned__` (listar, leer, marcar leído y eliminar; no se puede enviar). El push de esos mensajes va solo a los super-admins, con `data.url = "/chats?inbox=unassigned"`.
- `POST /api/whatsapp/conversations/:phone/assign` con `{ organizationId }` (solo super-admin; `403 FORBIDDEN` para un admin) pasa el chat sin asignar a esa organización con todo su historial y responde `{ success, organizationId, clientId? }`. Errores: `404 ORGANIZATION_NOT_FOUND`, `403 ORGANIZATION_INACTIVE`, `400 INVALID_DATA` si la organización usa su propio número, `404 NOT_FOUND` si el chat ya no está sin asignar.
- Al crear un cliente o cambiar su teléfono (`POST /clients`, `PUT /clients/:id`), si ese número tiene un chat sin asignar y la organización está en modo `platform`, el chat pasa a ella con su historial. No se mueve si otra organización en modo `platform` tiene el mismo teléfono como cliente: lo decide el super-admin.
- La cuenta de la plataforma la administra el super-admin con estos mismos endpoints y `?organizationId=__platform__` (credenciales, plantillas, conexión, webhook, prueba y fallos). Un admin de organización no puede acceder a ella.
- `GET /public/plans` incluye `whatsappMonthlyLimit: number | null` por plan (`null` en A medida) y las organizaciones devuelven `whatsappMode`.
- Las organizaciones creadas guardan su configuración de notificaciones desde el inicio y no usan los Content SID de entorno.
- Defaults: recordatorio a 3 días, aviso de vencimiento habilitado y aviso de suspensión habilitado. El recordatorio y el aviso de vencimiento se envían a suscripciones activas cuando el fin del período vigente PAID o PENDING cae dentro de los días configurados y todos los demás períodos están pagados. Si hay un período siguiente pagado por adelantado, su fecha de fin es la próxima fecha de pago y no se recuerda el vencimiento anterior que ya cubre. Los Content SID de entorno antiguos se usan solo como fallback hasta que la organización guarde su configuración.
- `readiness.ready` y `readiness.missing` describen los requisitos activos pendientes. La falta de configuración WhatsApp no detiene el cron ni el ciclo de negocio.
- La cuenta compartida de Twilio se guarda en `platform/whatsapp`; las credenciales propias opcionales de una organización viven en `organizations/{id}.twilio`.
- Unicidad del número: un `phoneNumber` pertenece a una sola organización o a `__platform__`. Al crear o cambiar el número (`POST /organizations`, `POST /organizations/onboard`, `PUT /organizations/:id`, `PUT /api/whatsapp/config`) el backend reserva `twilioPhoneNumbers/{phoneNumber}` dentro de una transacción y rechaza con `409 TWILIO_NUMBER_IN_USE` si otra cuenta lo usa. La migración transfiere la reserva a `__platform__` atómicamente. Las reservas no son accesibles desde clientes (`firestore.rules`).
- Si un número resuelve a más de una organización (datos previos a la reserva), el webhook rechaza el mensaje con `409 TWILIO_NUMBER_AMBIGUOUS`. Ejecutar `npm run backfill:twilio-phone-claims` (dry-run por defecto, `--apply` para escribir) crea las reservas de los números sin conflicto y reporta los duplicados.
- Resolución de credenciales: en modo `own` se usan las de la organización; en modo `platform`, las de `platform/whatsapp`. Si la cuenta activa está incompleta o deshabilitada, no hay credenciales (`WHATSAPP_NOT_CONFIGURED`).
- `POST /whatsapp/send` usa las credenciales de la cuenta efectiva según el modo. Requiere contexto de organización (`TENANT_REQUIRED` si un super-admin no indica `?organizationId=`).
- Webhook inbound (`POST /communications/webhook`): para un número propio valida con el Auth Token de la organización; para el número compartido, con el Auth Token de `platform/whatsapp`, y asigna la conversación según los clientes y conversaciones recientes. Si el número no se resuelve, el webhook se rechaza. Fallback histórico: match por teléfono del cliente (solo con validación desactivada en development).
- El `authToken` nunca se retorna en la API (solo `authTokenSet` / `authTokenConfigured: boolean`).
- Los Content SID deben existir en la cuenta Twilio efectiva (organización o plataforma) y sus variables deben coincidir con el orden asociado a cada plantilla.

## Multi-Tenant: Reglas de Alcance por Endpoint

| Endpoint | admin | super-admin |
|----------|-------|-------------|
| GET/POST/PUT/DELETE /clients, /plans, /subscriptions, /billing-periods | Solo su organización. `?organizationId` y `body.organizationId` son **ignorados** | Todas, o filtradas con `?organizationId=org_X`. Al crear, debe indicar `organizationId` (body o query) |
| GET /dashboard/summary, /alerts | Solo su organización | Todas o filtradas |
| GET/PUT /scheduler/config | Su organización | `?organizationId=org_X` (obligatorio; `TENANT_REQUIRED` si falta). No existe configuración global. |
| POST /scheduler/run | Su organización (ignora enabled) | `?organizationId=org_X` (obligatorio; `TENANT_REQUIRED` si falta). Ejecuta solo esa org. |
| GET/PUT/DELETE /admins | Solo admins de su organización | Todos o filtrados |
| POST /auth/register | Crea admin en su organización | Crea admin (con org) o super-admin |
| POST /subscriptions | Valida que `clientId` y `planId` pertenezcan a su organización (`CROSS_TENANT_REFERENCE` si no) | Igual validación contra la org indicada |
| POST /billing-periods/:id/pay | Solo períodos de su organización | Todos o filtrados |
| POST /subscriptions/:id/pay-advance | Solo suscripciones de su organización | Todas o filtradas |
| GET/POST /public/org/:slug | **Público (sin auth)** por slug; solo org activa | N/A (sin auth) |
| GET /payment-reports, /payment-reports/count, /payment-reports/:id | Solo su organización | Todas o filtradas |
| POST /payment-reports/:id/review | Solo reportes de su organización | Todos o filtrados |
| GET /badges | Solo su organización | Todas o filtradas (?organizationId=) |

## Migración (single-tenant → multi-tenant)

```bash
npm run migrate:tenant                # asigna todo a org_default
npm run migrate:tenant -- --promote-super-admin  # además promueve al primer admin a super-admin
```
Crea `organizations/org_default` si no existe, asigna `organizationId` a `clients`, `plans`, `subscriptions`, `billingPeriods`, `whatsappMessages`, `pushSubscriptions` y `users` (admins). Valida que no queden huérfanos. Los super-admin quedan con `organizationId: null`.
