# Diseño del sistema de gestión de suscripciones

> **Anexo Multi-Tenant (2026):** el sistema soporta múltiples organizaciones aisladas.
> Ver sección "13. Multi-Tenant por Organización" al final.

1. Objetivo del sistema

El sistema tiene como objetivo administrar clientes con servicios de suscripción, permitiendo:

Registrar clientes.
Administrar suscripciones asociadas.
Controlar períodos de servicio.
Registrar el estado de pago de cada período.
Consultar rápidamente historial de servicio.
Automatizar generación de nuevos períodos.
Controlar suspensión y reactivación de servicios.

El sistema no es un sistema contable ni de pagos.

No administra:

Bancos.
Facturas fiscales.
Conciliaciones.
Métodos complejos de pago.
Pagos parciales.

Su función principal es responder:

¿Qué cliente tiene qué servicio y cuál es su situación actual?

2. Modelo de entidades
User

Representa al usuario administrador del sistema.

Responsabilidades:

Acceder al dashboard.
Administrar clientes.
Crear suscripciones.
Registrar pagos de períodos.

Campos:

User {
 id: string
 name: string
 email: string
 role: "super-admin" | "admin"

 organizationId: string | null
 createdAt: Date
}
Client

Representa al cliente que contrata el servicio.

Reglas:

Puede existir sin suscripciones.
Puede tener una o varias suscripciones.

Campos:

Client {

 id: string

 firstName: string

 lastName: string

 phone: string

 dni?: string

 email?: string

 address?: string

 notes?: string

 createdAt: Date
}

Relación:

Client
 |
 |-- Subscription
 |-- Subscription
Plan

Representa un producto comercial.

No tiene historial.

No pertenece a clientes.

Campos:

Plan {

 id:string

 name:string

 price:number

 description:string

 active:boolean

}

Ejemplos:

Residencial
35$

Itinerante
50$

Pausado
10$
Subscription

Representa el servicio contratado por un cliente.

Es la entidad principal del sistema.

Campos:

Subscription {

id:string

clientId:string

planId:string


kitNumber:string

nickname?:string

billingDay:number


status:
 "ACTIVE"
 "SUSPENDED"


createdAt:Date

}
El apodo es opcional y pertenece a la suscripción, no al cliente. En mensajes de esa
suscripción sustituye al nombre del cliente; sin apodo se usa el nombre del cliente.
Estados de Subscription
ACTIVE

Servicio operativo.

Puede tener períodos:

Pagados.
Pendientes.
Vencidos.
SUSPENDED

Servicio suspendido.

Reglas:

No genera nuevos períodos.
Mantiene deuda pendiente.
Puede volver a ACTIVE.

Proceso:

Suspended

↓

Cliente paga deuda completa

↓

Active
3. Billing Period

Representa un ciclo de servicio.

No representa una factura.

No representa contabilidad.

Representa:

El período de tiempo que el cliente tiene derecho al servicio.

Campos:

BillingPeriod {

id:string

subscriptionId:string


periodLabel:string

"Julio - Agosto"


startDate:Date

endDate:Date


amount:number


status:

"PENDING"

"PAID"

"OVERDUE"


paidAt?:Date


paymentMethod?:string


notes?:string

}
Estados del Billing Period
Pending

El período está vigente y todavía no ha sido pagado.

Ejemplo:

5 Agosto
-
5 Septiembre

Pending
Paid

El cliente pagó ese período.

Información adicional:

paidAt

paymentMethod

amount

Ejemplo:

Pagado:

20 Agosto

Método:

USDT
Overdue

El período terminó y no fue pagado. Sigue Pending durante todo su día de corte (en día UTC) y pasa a Overdue desde el día siguiente. Excepción: el primer período de una suscripción retroactiva nunca pasa a Overdue, pero si sigue impago al terminar se genera igual el siguiente.

Ejemplo:

5 Julio
-
5 Agosto

Overdue
4. Reglas del negocio
Creación de cliente

Permitido sin suscripción.

Creación de suscripción

Cuando se crea:

Siempre:

Subscription.status = ACTIVE

y

Primer BillingPeriod = PENDING

Porque el período se registra pendiente de pago; el pago se confirma después.

Ejemplo:

Registro:

20 Julio

Fecha corte:

5

Sistema calcula:

5 Julio
-
5 Agosto

Crea:

BillingPeriod

Julio-Agosto

PENDING
5. Fecha de corte

La fecha de corte determina los períodos.

No depende de la fecha de registro.

Ejemplo:

Cliente registrado:

20 Julio

Corte:

5

Período:

5 Julio
-
5 Agosto
Primer período de una suscripción retroactiva

Va de la activación al siguiente día de corte. Si ese corte cae en el mismo mes de la activación y duraría menos de 28 días, se usa el corte del mes siguiente, porque se cobra completo. Si el siguiente corte ya cae en el mes siguiente, nunca se salta ese mes, aunque el período sea corto. Si la activación cae en el día de corte, termina en el corte del mes siguiente.

Ejemplo:

Activación 28 Noviembre, corte 5:

28 Noviembre
-
5 Diciembre

El siguiente período va del 5 Diciembre al 5 Enero. Si la activación es 4 Julio y el corte es 5, el primer período termina el 5 Agosto (el corte de Julio está en el mismo mes y duraría un solo día).

Cambio de fecha de corte

Rige desde el ciclo siguiente, sin prorrateo. El ciclo de transición va del fin del actual al nuevo día de corte del mes siguiente, aunque dure menos de 28 días. No se salta ningún mes calendario.

Ejemplo:

Corte de 20 a 5, ciclo actual termina el 20 Agosto:

20 Agosto
-
5 Septiembre

Los cortes 29 y 30 se ajustan al último día de febrero si no existen. Ese día inicia el nuevo ciclo (por ejemplo, 28 Febrero - 30 Marzo); marzo vuelve al día configurado.

6. Generación automática de períodos

Los períodos no son creados manualmente.

Un proceso automático revisa diariamente.
Reglas:

Si el período actual finalizó (PAID u OVERDUE)

Cuando llega su fecha final:

Julio-Agosto

PAID

↓

Crear

Agosto-Septiembre

PENDING

Si el período actual finalizó sin pagar:

Julio-Agosto

OVERDUE

↓

Crear

Agosto-Septiembre

PENDING

(Se permite acumular deuda hasta el límite de la política del servicio.)

Si el período no está pagado

Cuando vence:

PENDING

↓

OVERDUE

Se permite acumular deuda según política del servicio.

Ejemplo:

Starlink:

Máximo períodos vencidos:

2
7. Política de suspensión

Cada servicio puede definir límite de deuda.

Ejemplo:

Subscription {

maxOverduePeriods:2

}

Proceso:

Overdue >= limite

↓

Suspended

Ejemplo:

Junio-Julio

Overdue


Julio-Agosto

Overdue


=

Suspended

Durante la suspensión:

No se generan períodos vencidos nuevos.

Los meses que transcurren suspendida no generan deuda.

No existe período actual mientras está suspendida.

Al pagar TODOS los períodos vencidos:

Suspended
→
Active

Se genera el período actual desde hoy + fecha de corte como PENDING, salvo que otro período ya cubra ese ciclo.

Origen de la suspensión (suspensionSource):

AUTOMATIC: por deuda. Se levanta sola al pagar todos los períodos vencidos.

MANUAL: la aplicó un administrador. Pagar no la levanta; solo otro cambio manual a ACTIVE, que también retoma desde el ciclo de hoy.

Los documentos anteriores sin este campo se tratan como AUTOMATIC.

8. Cambio de plan

Permitido solo cuando la suscripción no tiene períodos pendientes ni vencidos.

El cambio aplica al siguiente período.

Nunca modifica historial.

Ejemplo:

Julio-Agosto

Plan Residencial

35$

(Permanece)


Agosto-Septiembre

Plan Nuevo

50$
9. Registro de pago

No crea una entidad Payment.

El pago pertenece al BillingPeriod.

Solo guarda información mínima:

Fecha de pago.
Monto.
Método.
Nota.

Ejemplo:

BillingPeriod

Julio-Agosto


Estado:

PAID


Pago:

Fecha:
20 Julio


Monto:
35$


Método:
USDT
10. Automatizaciones necesarias
Daily Job

Responsable de:

Revisar períodos vencidos.
Crear nuevos períodos.
Suspender servicios.
Reactivar servicios cuando corresponda (la reactivación se dispara al registrar el pago que salda toda la deuda).
11. Colecciones Firebase propuestas
Núcleo: users, clients, plans, subscriptions, billingPeriods.

Soporte: organizations, organizationStats, paymentReports, organizationPlanPayments, organizationPlanPaymentReports, planQuoteRequests, adminInvites, refreshTokenSessions, schedulerConfig, schedulerLogs, jobLocks, domainEvents, whatsappMessages, whatsappConversations, pushSubscriptions, twilioPhoneNumbers.

12. Filosofía del sistema

El administrador no debe tomar decisiones innecesarias.

El sistema debe calcular:

Qué período corresponde.
Cuándo crear uno nuevo.
Cuándo marcar vencido.
Cuándo suspender.
Cuándo reactivar.

El administrador solamente:

Registra clientes.
Crea servicios.
Cambia planes.
Confirma pagos.
13. Multi-Tenant por Organización

El sistema es multi-tenant: cada organización (tenant) tiene sus propios clientes, planes, suscripciones, períodos, mensajes y suscripciones push. Un admin solo opera sobre su organización; un super-admin opera globalmente.

AuthContext

Todo request autenticado resuelve:

AuthContext {
  userId: string;
  role: 'super-admin' | 'admin';
  organizationId: string | null; // null solo para super-admin
}

El backend ignora el organizationId que envíe el frontend para un admin y usa el de su contexto autenticado (JWT + verificación en Firestore). Esto impide acceso cruzado entre tenants (IDOR).

Entidades

- Organization: id, name, slug, active, plan, clientLimit, planStatus, billingDay, trialEndsAt, planExpiresAt, clientCount, createdAt, createdBy.
- User: agrega role ('super-admin' | 'admin') y organizationId (null para super-admin).
- Client, Plan, Subscription, BillingPeriod, PushSubscription: agregan organizationId obligatorio.
- WhatsAppMessage: organizationId opcional (un inbound sin organización solo puede llegar con la validación de firma desactivada).
- BillingPeriod conserva organizationId desnormalizado para filtros directos sin joins.
- domainEvents: colección de auditoría con organizationId, type, entity, entityId, payload.
- Payment: sigue siendo un value object embebido en BillingPeriod (paidAt, paymentMethod, amount, notes).

Alcance por rol

| Operación | admin | super-admin |
|-----------|-------|-------------|
| CRUD clientes/planes/suscripciones/períodos | Solo su org | `?organizationId=org_X` (obligatorio) |
| POST /subscriptions | Valida clientId y planId en su org (CROSS_TENANT_REFERENCE si no) | Idem contra la org indicada |
| Dashboard | Solo su org | `?organizationId=org_X` (obligatorio) |
| Scheduler | Su org | `?organizationId` (obligatorio) |
| Admins | Solo su org | Todos |
| Organizations | - | CRUD completo |

Daily Job

- El canal WhatsApp se configura independientemente en `GET/PUT /api/whatsapp/config`: cada org define credenciales Twilio, Content SID, días de recordatorio (3, 5 o 7), aviso el día de corte y aviso al suspender. Los defaults conservan el comportamiento de 3 días, aviso de vencimiento y aviso de suspensión. El recordatorio y el aviso de corte requieren que la suscripción esté activa, el período vigente (PAID o PENDING) venza dentro de los días configurados y todos los demás períodos estén pagados. Si ya hay un período siguiente pagado por adelantado, se usa su fin como próxima fecha de pago; no se recuerda el vencimiento anterior ya cubierto.
- Cada versión de plantilla aprobada se registra en Twilio y guarda su Content SID junto con el orden exacto de variables y el cuerpo usado para registrarla. Los envíos resuelven variables por ese contrato versionado; una nueva revisión no reemplaza la versión activa hasta completar el registro en Twilio. Los SID anteriores al contrato versionado conservan el mapeo de compatibilidad del catálogo y se muestran como no confirmados.
- Si Twilio o una plantilla requerida no está configurada, el Daily Job sigue procesando períodos y estados; se omite solo el envío afectado y `readiness` explica los requisitos pendientes.

El cron **no es global**: al iniciar el servidor (`startScheduler` en `src/infrastructure/scheduler.ts`) se lista cada organización activa y se registra un `cron.schedule` **individual** con la expresión `cronSchedule` propia de cada org (`schedulerConfig/{orgId}`) y el timezone de `SCHEDULER_TIMEZONE`. Cada tick ejecuta `runDailyJobForOrganization(orgId)` de forma aislada, escaneando solo los datos de esa org y enviando notificaciones (WhatsApp/Push) dentro de la org. Se respeta el `enabled` de cada org: si una org está desactivada (`enabled=false`) o su expresión cron es inválida, no se programa cron para ella. Los cambios en `PUT /scheduler/config` reprograman el cron de la org en caliente (sin reiniciar). El run manual (`POST /scheduler/run`) ejecuta por org sin importar `enabled`. La configuración del scheduler **siempre es por organización**: no existe una configuración global y `POST /scheduler/run` requiere indicar la org destino (`?organizationId=org_X`), devolviendo `TENANT_REQUIRED` si falta.

Histórico de ejecuciones: cada ejecución (programada o manual) se registra en la colección Firestore `schedulerLogs` con `startedAt`, `finishedAt`, `durationMs`, `status` (success/error/skipped), `triggeredBy`, y el detalle del resultado (overdue, generated, suspended, notifications, notificationErrors, error). Se consulta con `GET /scheduler/logs`. Cada suscripción se guarda en su propia transacción (períodos, radar y eventos juntos). Si una falla, no se notifica por ella, el job sigue con las demás y la ejecución queda con `status: error` y los contadores de lo que sí se guardó. Si una suscripción cambió mientras el job corría (un pago, una edición), se omite sin escribir nada y se reevalúa en la siguiente ejecución.

Firebase Auth

El login valida contra el hash de Firestore. Firebase Auth solo conserva la identidad y los custom claims: el backend no le envía contraseñas. Las guardadas anteriormente se reemplazan con `npm run rotate:firebase-passwords`.

Ciclo de vida del cron

Crear o activar una organización programa su cron; desactivarla o eliminarla lo detiene, sin reiniciar el servidor. Esto afecta a la instancia que atiende la petición: con varias instancias, las demás lo aplican al reiniciarse, aunque el job de una organización desactivada no procesa nada en ninguna.

Consistencia de escrituras

Los pagos de períodos, la revisión de reportes, los pagos adelantados y la edición de suscripciones se ejecutan en una transacción que relee la suscripción y todos sus períodos (`src/infrastructure/billing-transactions.ts`). Dos operaciones simultáneas no pueden validar contra el mismo estado. El ID de un período se deriva de su suscripción y fecha de inicio, de modo que una suscripción no puede tener dos períodos que empiecen el mismo día. Un pago de plan y la aprobación de su reporte se guardan juntos, y se rechazan con `PLAN_CONCURRENT_UPDATE` si el plan cambió desde que se calculó el vencimiento.

Migración

npm run migrate:tenant crea organizations/org_default, asigna organizationId a todos los documentos existentes y valida que no queden huérfanos. Con --promote-super-admin promueve al primer admin a super-admin.

14. Planes de negocio

Cada organización contrata un plan del sistema (no confundir con Plan, que es lo que ella vende a sus clientes).

| Plan | Precio mensual | Clientes | Administradores | Prueba |
|------|----------------|----------|-----------------|--------|
| basico | 15 USD | 30 | 1 | 14 días |
| pro | 25 USD | 75 | 3 | - |
| negocio | 40 USD | 150 | 5 | - |
| a-medida | acordado | 151 o más | 5 | - |

Los valores viven en `src/domain/business-plan.ts`, que también define las reglas de vencimiento, prepago (hasta 12 meses) y conversión de saldo al cambiar de plan. Estados: prueba y activo permiten escribir; vencido y suspendido dejan la organización en solo lectura.

Fechas

Las fechas de períodos se guardan y comparan en días UTC. La hora del Daily Job se interpreta en `SCHEDULER_TIMEZONE`.

## Estado de implementación

El backend incluye operaciones CRUD para las entidades principales, automatización de períodos y pagos, autenticación y aislamiento multi-tenant. Las pruebas automatizadas se ejecutan con `npm test`; `npm run test:emulator` ejecuta las de concurrencia contra el emulador de Firestore (requiere Java 21 y `firebase-tools`, y usa un proyecto `demo-` que no accede a datos reales; el emulador no exige índices compuestos); el contrato de endpoints está en `api-contract.md`, las instrucciones de despliegue en `deployment.md`, y las integraciones de WhatsApp y los requisitos de notificaciones push tienen guías propias.