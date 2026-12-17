# Threat model: DObet
<!-- threat-model-format: 1 -->

Borrador escrito por un agente a partir del código (2026-12-15). Lo marcado `(assumed)` lo debe confirmar el dueño.

## System
DObet administra consorcios de lotería en República Dominicana: bancas (sucursales), terminales POS que venden e
imprimen tickets, resultados, premios, límites por número y cuadre de caja. Partes que se publican: el servidor
Node.js/Express (`backend/src/**`) con PostgreSQL en Render, el panel web estático (`backend/panel/**`) servido por el
mismo servidor, y la app POS Android (Capacitor, `apk/app/src/**`, compilada a `apk/app/www/app.js`). Un solo servidor
sirve a varios consorcios (multi-tenant); el superadministrador es el dueño de la plataforma. Las pruebas (`backend/test/**`),
la carpeta `src/` y `panel/` de la raíz (copia vieja, no se publica (assumed)) y los scripts de compilación no se publican.
El servidor está expuesto a internet en `api.dobetx.com` (también `dobet-api.onrender.com`), detrás del proxy de Render (assumed: sin otro proxy).

## Principals
- P1 Persona anónima de internet: cualquiera que llega a la API, al panel o al webhook. Controls: toda petición HTTP sin token. Trusted for: nothing.
- P2 Cliente de una banca con un ticket impreso: ve el número de ticket y el QR (serial) de su propio ticket. Controls: lo que dicta al cajero, el QR. Trusted for: cobrar su propio ticket ganador.
- P3 Cajero con una terminal POS: tiene usuario y clave de una terminal enlazada a un teléfono. Controls: jugadas, montos, números de ticket y serial, textos libres, mensajes. Trusted for: vender, pagar y anular en su banca dentro de las reglas del grupo.
- P4 Cobrador/mensajero: tiene un token de cobrador. Controls: el token que escribe en la POS para cuadre, efectivo y gasto. Trusted for: recibir el cuadre de las bancas que le tocan.
- P5 Administrador de un consorcio: usuario del panel de UN consorcio. Controls: todo formulario del panel, nombres y textos que luego ven otros (bancas, loterías, mensajes). Trusted for: administrar solo su consorcio.
- P6 Superadministrador: dueño de la plataforma, con doble verificación por WhatsApp. Controls: consorcios, opciones de cada consorcio, loterías, resultados, versión de la app. Trusted for: todo.
- P7 Meta/WhatsApp: llama al webhook `/api/whatsapp`. Trusted for: entregar mensajes firmados con el secreto de la app.

## Assets
- A1 Dinero de premios: pagar un ticket que no ganó, pagarlo dos veces, o cobrar el ticket de otra persona.
- A2 Integridad de tickets y resultados: vender después del cierre, cambiar jugadas o resultados después de la venta.
- A3 Límites por número: vender por encima del tope expone al consorcio a pérdidas grandes.
- A4 Aislamiento entre consorcios: un consorcio no debe ver ni cambiar datos de otro.
- A5 Cuentas: claves, tokens JWT, códigos de doble verificación, secretos en variables de entorno de Render.
- A6 Disponibilidad en los minutos antes de cada cierre de sorteo.

## Wanted
- W1 Un administrador de un consorcio lee o cambia datos de otro consorcio. Where: S2. Why: es multi-tenant (assumed: prioridad 1).
- W2 Un cajero paga, anula o reimprime como original un ticket que no le corresponde, o cobra un premio que no existe o dos veces. Where: S1. Why: pérdida directa de dinero (assumed).
- W3 Una venta pasa por encima de la hora de cierre, del tope por número o del límite diario. Where: S1. Why: riesgo financiero (assumed).
- W4 Entrar al panel o a una terminal sin credenciales válidas, o seguir usando un token que debía dejar de valer (clave cambiada, terminal desactivada, consorcio apagado, opción Terminales POS apagada). Where: S1, S2, S3. Why: control de acceso (assumed).
- W5 Texto guardado por un principal que se ejecuta como script en el panel de otro (XSS almacenado). Where: S2, S4. Why: el panel maneja dinero (assumed).
- W6 Un administrador cambia resultados o premios de OTRO consorcio, o la configuración global de loterías, sin ser superadministrador (cada consorcio digita su propia pizarra). Where: S2. Why: integridad de premios.

## Not wanted
(Vacío en este borrador: el dueño debe decir qué reportes no le interesan.)

## Validation
- V1 Un hallazgo nombra la petición, el principal que la envía (P1 a P7) y el camino en el código hasta la operación, con archivo y función.
- V2 Las pruebas del servidor están en `backend/test/api.test.js` (`npm test` con `TEST_DATABASE_URL`); sirven de referencia para escribir una prueba que demuestre el hallazgo.

## Surfaces
### S1 API de las terminales POS
- paths: `backend/src/routes/pos.js`, `backend/src/auth.js`, `backend/src/device-code.js`, `backend/src/settle.js`, `backend/src/recharge-provider.js`
- reached by: P1 (login, app/update, app/check), P3, P4 (token de cobrador escrito en la POS)
- input: usuario, clave, deviceId, jugadas y montos, número de ticket y serial, textos libres, mensajes, tokens de cobrador
- invariants:
  - I1 Toda ruta de la POS salvo login, app/update y app/check exige un token de terminal válido, enlazado al mismo dispositivo, con terminal, banca, grupo y consorcio activos y sin la opción `terminales` apagada. Enforced: `backend/src/auth.js` `requireTerminal`.
  - I2 Pagar o anular exige el número de ticket y el serial correctos; 5 fallos bloquean 15 minutos. Enforced: `backend/src/routes/pos.js` `checkPayCode`.
  - I3 Una venta revisa lotería abierta, producto único, monto máximo, tope por número y límite diario, con bloqueo de fila al vender. Enforced: `backend/src/routes/pos.js` `validatePlays`, `checkNumberLimits`.
  - I4 Una banca sin Pagos o Límites asignados no vende. Enforced: `backend/src/routes/pos.js` `requireProfiles`.
  - I5 Las opciones apagadas del consorcio (recargas, cobrador, mensajes) no se pueden usar desde la POS. Enforced: `backend/src/routes/pos.js` `feat`.
- sinks: inserción de tickets y pagos, cambio de estado de tickets, movimientos de caja

### S2 API del panel de administración
- paths: `backend/src/routes/admin.js`, `backend/src/reports.js`, `backend/src/results-approve.js`, `backend/src/results-reader.js`, `backend/src/results-ai.js`, `backend/src/assistant.js`, `backend/src/twofa.js`
- reached by: P1 (login, verificación 2FA), P5, P6
- input: credenciales, códigos 2FA, todo formulario del panel, parámetros de reportes, textos para el asistente IA
- invariants:
  - I6 Toda ruta del panel salvo login y verificación exige un token de administrador válido y emitido después del último cambio de clave. Enforced: `backend/src/auth.js` `requireAdmin`.
  - I7 Cada consulta de datos de un consorcio filtra por `req.cid`, el consorcio del administrador. Enforced: `backend/src/routes/admin.js` (cada ruta), `backend/src/auth.js` `requireAdmin`.
  - I8 Consorcios, loterías, versión de la app, WhatsApp y opciones de consorcio solo los cambia el superadministrador. Enforced: `backend/src/auth.js` `requireSuper`.
  - I9 El superadministrador con doble verificación activa entra solo con el código enviado por WhatsApp. Enforced: `backend/src/twofa.js` `checkCode`.
- sinks: SQL con datos del formulario, aprobación de resultados y cálculo de premios, llamadas a la IA y a WhatsApp

### S3 Webhook de WhatsApp y API de cobradores
- paths: `backend/src/whatsapp.js`, `backend/src/routes/collector.js`
- reached by: P1, P7, P4
- input: cuerpo del webhook, cabecera de firma, token de verificación; peticiones de cobradores
- invariants:
  - I10 El webhook rechaza un cuerpo sin firma válida del secreto de la app. Enforced: `backend/src/whatsapp.js` `verifySignature`.
  - I11 La API de cobradores solo existe con `COLLECTOR_API=on`. Enforced: `backend/src/server.js`.
- sinks: mensajes guardados que luego ve el panel

### S4 Panel web y app POS (cliente)
- paths: `backend/panel/**`, `apk/app/src/**`
- reached by: P3, P5, P6 (y el contenido que guardó cualquier principal)
- input: datos de la API que vienen de otros principals (nombres, mensajes, monitor)
- invariants:
  - I12 Todo texto de la API se escapa antes de ponerlo en el HTML del panel. Enforced: `backend/panel/adapter.js` `esc`, `safeText`.
- sinks: innerHTML del panel y de la POS, impresión del ticket

## Global invariants
- G1 Los tokens se firman con `JWT_SECRET` y llevan el tipo (`admin`, `terminal`, `collector`); una ruta no acepta el token de otro tipo. Enforced: `backend/src/auth.js` `bearer`, `requireAdmin`, `requireTerminal`, `requireCollector`.
- G2 Las claves se guardan con bcrypt y el acceso se bloquea tras 8 fallos por 15 minutos. Enforced: `backend/src/auth.js` `guardedLogin`.
