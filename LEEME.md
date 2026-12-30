# Pacífico Cargo USA — plataforma propia

Funciona sin Claude. Cuentas propias (correo y clave), base de datos propia, sin dependencias que instalar.

## 1. Probarla en tu computador (5 minutos)

1. Instala **Node 22.5 o superior**: https://nodejs.org (botón "LTS" o el más nuevo).
2. Abre una terminal dentro de esta carpeta.
3. Escribe (cambia el correo y la clave por los tuyos; la clave mínimo 10 caracteres):

   Windows (PowerShell):
   ```
   $env:ADMIN_EMAIL="tucorreo@gmail.com"; $env:ADMIN_PASSWORD="UnaClaveLarga2026"; node --no-warnings server.js
   ```
   Mac / Linux:
   ```
   ADMIN_EMAIL=tucorreo@gmail.com ADMIN_PASSWORD=UnaClaveLarga2026 node --no-warnings server.js
   ```
4. Abre http://localhost:3000
   - Con ese correo y clave entras como **empresa** (ves el panel).
   - Cualquier otra persona se registra con "Regístrate gratis" y entra como **cliente**.

Los datos quedan en la carpeta `data/`. Haz copia de esa carpeta seguido.

## 2. Que otras personas la prueben

- Misma red Wi-Fi: que abran `http://IP-DE-TU-COMPUTADOR:3000`.
- Desde cualquier lugar: súbela a un servicio con servidor Node y disco que no se borre (el `Dockerfile` ya viene listo). Hay que montar un disco en `/data`.

## 3. Cuando tengas el dominio .com

1. Apunta el dominio (o `app.tudominio.com`) al servicio donde la subiste.
2. Activa HTTPS (casi todos los servicios lo dan gratis).
3. Pon la variable `TRUST_PROXY=1`.
Nada del programa cambia.

## 4. Primero configura (menú Ajustes del panel de empresa)

Tarifa por libra real, dirección de Miami, tu WhatsApp, cómo cobras.

## 5. La IA (opcional, viene apagada)

Sin IA la plataforma ya avisa y calcula todo con reglas fijas (peso, arancel, prohibidos, "qué sigue").
Para encender el asistente usa cualquier proveedor compatible con el formato "chat completions" y define estas variables antes de iniciar:
`AI_URL`, `AI_KEY`, `AI_MODEL`. Tiene costo por uso según el proveedor.

## 6. Instalar en el celular

Abre la dirección en Chrome (Android) o Safari (iPhone) → "Agregar a pantalla de inicio". Necesita HTTPS (o localhost).

## 7. Correo (recuperar clave y avisos por correo)

Necesitas una cuenta de correo con acceso SMTP (tu proveedor del dominio, Gmail con "contraseña de aplicación", Zoho, etc.). Antes de iniciar define:

| Variable | Ejemplo |
|---|---|
| `SMTP_HOST` | `smtp.tuproveedor.com` |
| `SMTP_PORT` | `465` (o `587`) |
| `SMTP_USER` | `no-responder@tudominio.com` |
| `SMTP_PASS` | la clave del correo |
| `MAIL_FROM` | `Pacífico Cargo USA <no-responder@tudominio.com>` |
| `BASE_URL` | `https://app.tudominio.com` (sin esto los enlaces de recuperar clave apuntan a localhost) |

- Sin correo configurado, el enlace para recuperar clave **sale en la consola del servidor** y tú se lo pasas al cliente.
- Si el cliente olvida la clave: "Ya tengo casillero" → "¿Olvidaste tu clave?". El enlace vale 1 hora, sirve una sola vez y cierra sus otras sesiones.

## 8. Avisos automáticos por WhatsApp

Cada vez que **tú** cambias la ubicación, el estado, la llegada estimada o el pago de un paquete, el cliente recibe un mensaje (por WhatsApp y por correo si están configurados). Lo que ve el cliente, por ejemplo: *"Hola Ana, tu paquete "Zapatos" llegó a nuestra bodega en Miami. Peso: 3.5 lb."*

Se usa la **API oficial de WhatsApp Business (Meta)**. Lo que tienes que tener tú:
1. Cuenta de Meta Business y un número de WhatsApp Business registrado en la API (el número no puede estar en la app normal de WhatsApp).
2. Una **plantilla de mensaje aprobada** por Meta con un solo campo `{{1}}` en el cuerpo (ejemplo de cuerpo: `Novedad de tu envío: {{1}}`). Meta exige plantilla para escribirle primero a un cliente.
3. Definir antes de iniciar: `WA_TOKEN` (token permanente), `WA_PHONE_ID` (id del número), `WA_TEMPLATE` (nombre de la plantilla) y, si tu plantilla no es en español, `WA_LANG` (ej. `es_CO`).

El cliente acepta recibir avisos al registrarse (el texto está en la pantalla de registro). En **Ajustes → Avisos automáticos** ves qué canales están activos y los últimos 30 envíos, con el error si alguno falló.

## 9. Facturas como archivo

En un artículo que lo necesite (valor mayor a USD 200), el cliente sube foto o PDF (máx. 5 MB). Tú lo ves con el botón "Ver factura" en el paquete. Solo el dueño y la empresa pueden abrirla.

## Qué NO hace todavía

- Pagos en línea (PSE, tarjeta, Nequi automático). Necesita una pasarela de pagos (por ejemplo Wompi, PayU o Mercado Pago) y que tu SAS ya esté constituida con cuenta bancaria. El cobro lo marcas tú a mano.
- Apps en Play Store / App Store (sí queda instalable desde el navegador).
- Respuestas de los clientes por WhatsApp dentro de la plataforma: los avisos son de ida.

## Pruebas automáticas

`npm test` (reglas de seguridad y cuentas) y `node --no-warnings test/canales.test.js` (correo, WhatsApp, recuperar clave y facturas, con servidores simulados).

## Subir a Render sin instalar nada en tu computador

1. Crea un repositorio **privado** en GitHub y arrastra a la página todos los archivos y la carpeta `public` de esta carpeta (botón "Add file" > "Upload files").
2. En Render: New > **Blueprint**, conecta ese repositorio. Render lee `render.yaml` y crea el servicio y el disco de 1 GB.
3. Render te pide 3 valores: `ADMIN_EMAIL`, `ADMIN_PASSWORD` (mínimo 10 caracteres) y `BASE_URL` (por ahora escribe la dirección `onrender.com` que te asignen, o déjala vacía y edítala después).
