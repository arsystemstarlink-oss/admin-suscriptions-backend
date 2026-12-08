# Integración de WhatsApp: plantillas y notificaciones

## Dos modos de envío

| | WhatsApp de la plataforma (`platform`, por defecto) | Número propio (`own`) |
|---|---|---|
| Cuenta de Twilio y de Meta | La de la plataforma, que paga los mensajes | La de la organización |
| Qué configura la organización | Nada: solo cuándo avisar | Credenciales, plantillas y webhook |
| Remitente que ve el cliente | El número de la plataforma; el nombre del negocio va en el texto | El número de la organización |
| Límite | Cupo mensual según el plan | Sin cupo |

El super-admin configura la cuenta de la plataforma en **Configuración › WhatsApp de la plataforma**
(los mismos endpoints con `?organizationId=__platform__`); se guarda en `platform/whatsapp`, fuera
de las organizaciones. Sus plantillas (`platform` en `src/domain/whatsapp-templates.ts`) llevan el
nombre del negocio como variable adicional y se configuran una sola vez para todas las organizaciones.
El texto sugerido termina con la firma `A|R SYSTEM` y aclara que es una notificación automática
que no requiere respuesta. Para actualizar una plantilla, prepara una versión en la app, la crea y
aprueba manualmente en Meta Business Manager y luego confirma la aprobación en la app. La app la
registra en Twilio y activa su Content SID; la versión anterior permanece activa hasta ese momento.

Para trasladar una cuenta Twilio existente de una organización (caso de migración inicial a
multi-tenant), usa el script de una sola vez:

```powershell
npm run migrate:whatsapp-to-platform -- org_X
npm run migrate:whatsapp-to-platform -- org_X --apply
```

La primera ejecución es solo una validación: comprueba las credenciales y conflictos sin escribir.
La segunda transfiere atómicamente la cuenta, las plantillas y la reserva del número a
`platform/whatsapp`, elimina las credenciales propias de la organización y la pone en modo
`platform`, conservando sus reglas de notificación. No sobrescribe otra cuenta ni SIDs distintos
ya configurados en la plataforma. Los Content SID existentes mantienen su orden original de
variables; al preparar versiones nuevas se usa el texto de plataforma con el nombre del negocio.

`toSendingOrganization` (`src/infrastructure/whatsapp-platform.ts`) resuelve con qué cuenta envía
cada organización; el job diario, `POST /whatsapp/send`, el mensaje de prueba y los webhooks pasan
por ahí. El cupo (`BUSINESS_PLAN_WHATSAPP_LIMITS`) se cuenta en `organizations/{id}.whatsappUsage`.

Las respuestas al número de la plataforma se asignan a la organización que conversó más
recientemente con ese teléfono. Si un mismo teléfono es cliente de dos organizaciones en modo
`platform`, la respuesta llega a la última que le escribió.

## Configuración por organización

En modo `own`, el administrador lo configura en **Configuración › WhatsApp** (`/config/whatsapp`):
conecta su cuenta, prepara las plantillas, las crea y aprueba en Meta Business Manager, confirma
la aprobación para registrarlas en Twilio, conecta la recepción de respuestas y envía una prueba.
En modo `platform`, la organización mantiene sus reglas; las credenciales y plantillas las gestiona
el super-admin desde la configuración de WhatsApp de la plataforma.

La recepción de respuestas se conecta con un botón: `POST /api/whatsapp/config/webhooks/connect`
escribe en el número de Twilio la URL de mensajes entrantes y conserva el resto de su webhook.
Copiar la URL a mano en la consola de Twilio sigue siendo válido, y es la única opción si los
mensajes entrantes se gestionan desde un Messaging Service.

Las credenciales, Content SID y reglas se administran desde `GET/PUT /api/whatsapp/config`.
En los avisos automáticos de suscripción, `clientName` usa el apodo de esa suscripción
si existe; de lo contrario usa el nombre completo del cliente.
La cuenta propia y sus reglas quedan en el documento de la organización; la cuenta compartida y
sus plantillas se guardan en `platform/whatsapp`. El Auth Token nunca se devuelve en la respuesta
(solo `authTokenConfigured`). Un administrador solo puede modificar su organización; el
super-admin es quien administra la cuenta de plataforma.

El scheduler es independiente: sigue ejecutando las reglas de suscripciones y pagos
aunque Twilio esté deshabilitado o incompleto. En ese caso no se envía WhatsApp y
`readiness` indica los requisitos pendientes.

Configuración inicial del comportamiento:

- Recordatorio de pago: 3 días antes.
- Aviso de vencimiento: habilitado para el día de corte.
- Aviso de suspensión: habilitado al pasar de `ACTIVE` a `SUSPENDED`.

Estas reglas se pueden cambiar por organización. `reminderDaysBefore` acepta una
lista de días entre 3, 5 y 7; una lista vacía desactiva los recordatorios previos.
El catálogo automático conserva únicamente estos tres disparadores. No se envían avisos
automáticos por primer día de mora ni confirmaciones de pago.

### Añadir una plantilla nueva

1. Añade una entrada en `TEMPLATES` (`src/domain/whatsapp-templates.ts`) con su nombre sugerido,
   texto y variables en el orden que espera Twilio. Con eso aparece en Configuración › WhatsApp y
   se puede preparar para crearla manualmente en Meta. En el frontend, añade la clave a
   `WhatsAppTemplateKey` si la usarás desde el código. Incluye también su texto `platform`, con la
   variable `organizationName`.
2. Si una regla automática la necesita para enviar, define `requiredWhen`; aparecerá en los
   requisitos pendientes de `readiness`.
3. Para usarla, envíala por su clave. El servidor resuelve el SID activo de la organización y el
   orden de las variables:

```json
POST /api/whatsapp/send
{
  "to": "+584123456789",
  "templateKey": "dueDateWarning",
  "context": { "clientName": "Ana López", "serviceCode": "KIT1", "dueDate": "2026-12-01" }
}
```

Si necesita un dato nuevo, añádelo a `TEMPLATE_VARIABLES` en el mismo archivo. Los envíos
automáticos del job diario siguen necesitando una regla en `scheduler.ts`, que decide cuándo enviar.

### Preparación y aprobación manual de plantillas

La app no solicita aprobación a Twilio ni consulta su estado. `POST
/api/whatsapp/config/templates/:key/prepare` guarda el nombre, texto y variables ordenadas como
borrador. La interfaz permite copiar estos datos para crear la plantilla en Meta Business Manager.

La aprobación se revisa manualmente en Meta. Cuando Meta la muestra como aprobada, el administrador
lo confirma en `POST /api/whatsapp/config/templates/:key/review` con `{ "status": "approved" }`.
Entonces el backend crea el contenido equivalente en la cuenta Twilio efectiva, obtiene su Content
SID y lo activa para los envíos. No se llama a la API de aprobación de Twilio. Si Meta rechaza la
plantilla, se confirma con `{ "status": "rejected", "rejectionReason": "..." }`; la plantilla activa
anterior no cambia.

Cuando la plantilla ya fue creada directamente en Twilio y se dispone de su Content SID aprobado,
el super-admin puede registrarlo desde la vista de plantillas con **Ya tengo el SID aprobado**.
El backend recibe `POST /api/whatsapp/config/templates/:key/activate-sid` con
`{ "contentSid": "HX..." }`, valida el formato, conserva el contrato de texto y variables preparado
y activa el SID sin modificar el disparador ni las reglas de esa plantilla.

`POST /api/whatsapp/config/templates/prepare-missing` prepara borradores con el texto sugerido para
las plantillas que no tengan SID activo ni borrador. No contacta a Twilio ni a Meta. Las reglas de
notificación son independientes y continúan usando la versión activa durante la revisión manual.

En la configuración del super-admin, las plantillas se muestran agrupadas por los tres avisos
actuales; cada aviso contiene las variantes con y sin botón. Preparar una versión cambia el
contenido de una variante, no el evento ni cuándo se envía. El calendario de los avisos se configura
por organización en **Configuración › Cuándo avisar**. La vista de plantillas que ven las
organizaciones usando la cuenta de plataforma es informativa y muestra qué variantes tienen un SID
activo en Twilio. El super-admin puede definir para cada versión qué datos compatibles utiliza y en
qué orden; la interfaz renumera los marcadores `{{1}}`, `{{2}}`, etc. al cambiar el orden y muestra
qué dato corresponde a cada posición. En las plantillas con botón, `portalSlug` se conserva como
último parámetro porque Twilio lo necesita en la URL.

Al aprobar una versión en la app, el backend registra en Twilio el contenido y guarda el Content SID
junto con el cuerpo, modo y contrato exacto de variables de esa versión. Los envíos automáticos,
manuales y de prueba usan ese contrato asociado al SID, no vuelven a inferir el orden desde el
disparador. Mientras la nueva versión está pendiente o falla el registro en Twilio, la anterior sigue
activa. Twilio no expone aquí el contrato de un SID creado fuera de la app: para esos SID antiguos se
mantiene el mapeo de compatibilidad del catálogo y la interfaz lo identifica como no confirmado.

La app prepara y copia los datos para Meta, pero no crea allí la plantilla ni consulta su aprobación:
ese paso se realiza manualmente en Meta Business Manager.

### Plantillas disponibles

Los Content SID deben corresponder a plantillas aprobadas y disponibles en la cuenta Twilio
efectiva: la de la organización en modo `own` o la de la plataforma en modo `platform`. El catálogo
(`src/domain/whatsapp-templates.ts`) también define las variables que envía el scheduler; para
plantillas migradas se conserva el orden que ya tenía cada SID.

#### Recordatorio de pago

Variables: `{1}` nombre completo del cliente, `{2}` fecha de vencimiento (`YYYY-MM-DD`), `{3}` número de kit.
En la cuenta de la plataforma, `{1}` es el nombre del cliente, `{2}` el del negocio, `{3}` la fecha y `{4}` el número de kit.
Las plantillas de recordatorio ya aprobadas deben solicitarse de nuevo para incluir esta variable; la vigente sigue activa hasta que se apruebe la nueva.

#### Aviso de vencimiento

Variables: `{1}` nombre completo, `{2}` código del servicio (`kitNumber`), `{3}` fecha de vencimiento (`YYYY-MM-DD`).

#### Aviso de suspensión

- Variables: `{1}` nombre completo, `{2}` código del servicio (`kitNumber`).

## Resumen de Lógica de Notificaciones

| Condicion | Tipo | Template | Variables |
|---|---|---|---|
| Suscripción activa + período pendiente + uno de los días configurados | `reminder` | Recordatorio de pago | Variables posicionales de la variante activa |
| Suscripción activa + período pendiente con vencimiento hoy, si la regla está habilitada | `dueDateWarning` | Aviso de vencimiento | Variables posicionales de la variante activa |
| Cambio de `ACTIVE` a `SUSPENDED`, si la regla está habilitada | `suspensionNotice` | Aviso de suspensión | Variables posicionales de la variante activa |
| `SUSPENDED` (sin cambio) | — | Silencio | — |

---

## Uso en el Codigo

Las variables de entorno antiguas `TWILIO_TEMPLATE_*` se leen como compatibilidad para
organizaciones que todavía no han guardado configuración de notificaciones. Al guardar
reglas o plantillas, la configuración queda explícita por organización.

### Enviar Template Manualmente

**Endpoint:** `POST /api/whatsapp/send`  
**Auth:** `Authorization: Bearer {accessToken}` (admin JWT obligatorio)

**Ejemplo de request (Recordatorio):**
```json
{
  "to": "+584123456789",
  "templateName": "HX_REMINDER_CONTENT_SID",
  "variables": {
    "1": "Adrianfer",
    "2": "2026-02-29"
  }
}
```

En esta API, `templateName` debe contener el Content SID de Twilio, no el nombre visible de Meta.

**Ejemplo de request (Aviso de Suspension):**
```json
{
  "to": "+584123456789",
  "templateName": "HX_SUSPENSION_CONTENT_SID",
  "variables": {
    "1": "Adrianfer",
    "2": "KIT28J720NS8"
  }
}
```

**Ejemplo de response:**
```json
{
  "success": true,
  "messageSid": "SM1234567890abcdef",
  "message": "Mensaje enviado correctamente."
}
```

### Envio Automatico (Scheduler)

El scheduler (`src/infrastructure/scheduler.ts`) envia automaticamente los templates:

```typescript
// Recordatorio (los días previos definidos en reminderDaysBefore)
await sendWhatsAppNotification(client, subscription, currentPeriod, 'reminder');

// Advertencia de vencimiento (dia exacto)
await sendWhatsAppNotification(client, subscription, currentPeriod, 'suspension-warning');

// Aviso de suspension (cuando cambia a SUSPENDED)
await sendWhatsAppNotification(client, subscription, currentPeriod, 'suspended-notice');
```

---

## Reglas de WhatsApp/Twilio

### Ventana de 24 horas
- **Dentro de las 24 horas:** Puedes enviar mensajes libres si el usuario inicio la conversacion
- **Fuera de las 24 horas:** Solo puedes enviar mensajes usando **templates aprobados**

### Templates Aprobados
- Las plantillas deben estar aprobadas en Meta y registradas en la cuenta Twilio efectiva antes de usarlas
- Cada template tiene un `contentSid` unico
- Las variables son posicionales: `{1}`, `{2}`, `{3}`, etc.
- Las variables se pasan como un objeto JSON con claves string: `{"1": "valor", "2": "valor"}`

---

## Historial de Mensajes

Todos los mensajes (entrantes y salientes) se guardan en Firestore en la coleccion `whatsappMessages`.

**Ver historial de un cliente:**
```
GET /api/whatsapp/messages/:phone
Authorization: Bearer {accessToken}
```

**Webhook entrante (Twilio):**
```
POST /communications/webhook
```
- Público (sin JWT admin)
- Valida firma `X-Twilio-Signature` (obligatoria en production)
- Requiere `BASE_URL` coincidente con la URL configurada en Twilio Console
- En development se puede desactivar con `TWILIO_WEBHOOK_VALIDATION=false`
- Es idempotente: un reintento de Twilio con el mismo `MessageSid` no duplica el mensaje ni la notificacion

**Status callback (Twilio):**
```
POST /communications/status
```
- Publico (sin JWT admin); envia `MessageStatus` y `MessageSid` en el body
- Actualiza el estado del mensaje (`SENT`, `DELIVERED`, `READ`, `FAILED`) y guarda `errorMessage`. Un estado atrasado no pisa uno mas avanzado
- Se pide en cada mensaje cuando `BASE_URL` es https; no hace falta configurarlo en Twilio Console
- Valida firma con el `authToken` de la organizacion a la que pertenece el mensaje

---

## Notas Importantes

- Los templates usan variables **posicionales**, no por nombre
- El formato de fecha debe ser `YYYY-MM-DD`
- El numero de telefono debe incluir el codigo de pais (ej: `+584123456789`)
- Todos los mensajes se guardan en Firestore para auditoria
- El scheduler se ejecuta una vez al dia, a la hora configurada por cada organizacion (`PUT /scheduler/config`)
- `send` e historial requieren JWT de admin; solo el webhook de Twilio es público
