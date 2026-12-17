# Baño Libre

Lista de espera para el baño compartido que funciona en tu **red local**, sin dominio, sin cuentas y sin conexión a internet. Cada persona entra desde el navegador de su móvil u ordenador, se apunta a la fila y recibe un aviso cuando el baño queda libre y le toca.

- **Repositorio:** [github.com/MulticoreCL/bano-libre](https://github.com/MulticoreCL/bano-libre)
- **App online:** [bano-libre.onrender.com](https://bano-libre.onrender.com) (plan gratuito de Render: puede tardar unos segundos en despertar tras inactividad y el estado, incluida la clasificación, se reinicia si el servicio se reinicia o redespliega)
- **Licencia:** [Creative Commons BY-ND 4.0](https://creativecommons.org/licenses/by-nd/4.0/) · proyecto protegido por Creative Commons

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/MulticoreCL/bano-libre)

![Vista de escritorio](docs/captura-escritorio.png)

<p align="center">
  <img src="docs/captura-movil.png" alt="Vista móvil de Baño Libre" width="300">
</p>

## Qué incluye

- **Tiempo real**: el estado del baño, el temporizador y la lista se actualizan al instante en todas las pantallas (Server-Sent Events).
- **Turnos ordenados**: solo una persona ocupa el baño a la vez. Si está libre y no hay fila, cualquiera puede ocuparlo; si hay fila, entra primero quien esté a la cabeza.
- **Aviso de turno**: cuando el baño queda libre y te toca, recibes un aviso persistente con botón «Entrar ahora», una campanilla y, si el navegador lo permite, una notificación.
- **Temporizador visible para todos**: quien ocupa el baño lo ve en grande; el resto también sabe cuánto tiempo lleva.
- **Alarmas por tiempo** (suenan en el dispositivo de quien está usando el baño):

  | Tiempo | Qué suena | Cómo se detiene |
  | --- | --- | --- |
  | **10:00** | Un pitido de unos 5 segundos | Solo |
  | **20:00** | Dos pitidos de unos 5 segundos, separados por 0,7 s | Solo |
  | **21:00** | Alarma continua: tonos alternos urgentes sin parar | Al marcar «Salir del baño» (o si alguien libera el baño) |

<p align="center">
  <img src="docs/captura-alarma.png" alt="Estado de alarma continua a los 21 minutos" width="720">
</p>

- **Salida normal con puntos**: «Salir del baño» detiene las alarmas, pasa el turno y suma puntos si llevas al menos 1 minuto dentro y sales antes de los 10.
- **Sistema de puntos**: los puntos se comienzan a generar **después de 1 minuto de uso**. Desde ahí ganas 10 pts menos 1 por cada minuto completo dentro: a los 7 min ganas 3 pts; a partir de los 10 min ya no puntúa. Antes de 1 minuto no se suma nada. La vista previa muestra una cuenta atrás («Los puntos se activan en 00:45») y luego «Si sales ahora ganas +X puntos» en directo.
- **Clasificación global**: tabla de usuarios mejor puntuados, ordenada por puntos totales (desempate por salidas anticipadas y nombre), con el puesto y los puntos propios resaltados. Se actualiza al instante en todas las pantallas.
- **Nombres únicos y cortos**: máximo **15 caracteres**; no se permiten nombres repetidos aunque cambien mayúsculas, acentos o espacios. Puedes cambiar tu nombre y conservas tus puntos.
- **Salida forzada**: «El baño ya está libre» permite liberar el baño si quien lo ocupaba olvidó marcar su salida. Pide confirmación, también detiene las alarmas del ocupante anterior y **no reparte puntos**.
- **Turno ausente**: «Saltar el turno de…» quita de la cabeza de la lista a quien no está presente cuando el baño ya está libre. Pide confirmación.
- **Persistencia**: el estado se guarda en `data/state.json`; si reinicias el servidor, el turno, el temporizador, los usuarios y sus puntos continúan donde estaban.
- **Sin dependencias externas**: solo necesitas Node.js. No hay que ejecutar `npm install`, ni fuentes, ni CDN, ni base de datos.

## Requisitos

- [Node.js](https://nodejs.org) **18 o superior** (probado con Node 26 en Windows 11).
- Que los dispositivos estén conectados a la misma red local (Wi-Fi o Ethernet).

## Cómo iniciar

1. Abre una terminal en la carpeta `bano-libre`.
2. Inicia el servidor:

   ```powershell
   npm start
   ```

   En Windows también puedes hacer doble clic en **`iniciar.bat`**.

   No hace falta `npm install`: la app no tiene dependencias.

3. Verás algo como esto:

   ```text
   Baño Libre está funcionando
   --------------------------------------------------
   En esta computadora:  http://localhost:3000
   En tu red local (comparte una de estas direcciones):
     http://192.168.1.7:3000

   Deja esta ventana abierta mientras se usa la app. Ctrl+C para detenerla.
   ```

4. Abre `http://localhost:3000` en esta computadora y comparte la dirección de **red local** (la de `192.168.x.x`, `10.x.x.x`, etc.) con las demás personas. Esa dirección es la que hay que escribir en el móvil u otro ordenador; no hace falta dominio ni internet.

5. Deja la ventana del servidor abierta mientras se use la app. Para detenerla, pulsa `Ctrl+C`.

### Firewall y red

- La primera vez, Windows Defender puede preguntar si permites el acceso a Node.js. Marca **Redes privadas** y acepta; si no, otros dispositivos no podrán entrar aunque la dirección sea correcta.
- El servidor escucha en `0.0.0.0:3000` por defecto. Si el puerto 3000 está ocupado y no indicas otro, prueba automáticamente con 3001–3010 y muestra la dirección elegida.
- Para usar otro puerto:
  - PowerShell: `$env:PORT=8080; npm start`
  - Símbolo del sistema: `set PORT=8080 && npm start`
  - macOS/Linux: `PORT=8080 npm start`
- Para ver tu IP local en Windows: `ipconfig` → Adaptador de LAN inalámbrica / Ethernet → **Dirección IPv4**. Si aparecen varias (WSL, Docker, VPN), usa la de tu Wi-Fi o Ethernet real.
- Si un dispositivo no carga la página: comprueba que está en la misma red, que el firewall permite Node.js en redes privadas y que el router no tiene activado el «aislamiento de clientes» (habitual en redes de invitados).

## Publicar en GitHub y usarla online

GitHub sirve para alojar el código y conectar el repositorio con un proveedor que ejecute Node.js. La app ya está preparada para ello (`Dockerfile`, `render.yaml` y ruta `/healthz`).

### Lo que GitHub Pages no puede hacer

GitHub Pages solo publica archivos estáticos (HTML, CSS y JavaScript). Baño Libre necesita su servidor Node para la API, el estado compartido, SSE y la persistencia. Si se sube únicamente a Pages, la interfaz carga pero no puede ocupar el baño, hacer fila ni sincronizar dispositivos. Para uso online hay que desplegar el servidor en Render, Railway, Fly.io, un VPS o similar.

### Opción recomendada: GitHub + Render

Este proyecto ya está publicado en [MulticoreCL/bano-libre](https://github.com/MulticoreCL/bano-libre). Para desplegar tu propia copia:

1. Crea un repositorio vacío en [github.com/new](https://github.com/new) llamado `bano-libre` (sin README ni plantillas), o haz un *fork* del repositorio original.
2. En la carpeta `bano-libre`, si aún no es un repositorio Git:

   ```powershell
   git config --global user.name "Tu Nombre"
   git config --global user.email "tu-correo@ejemplo.com"
   git init -b main
   git add .
   git commit -m "Baño Libre: lista de espera para el baño en red local"
   git remote add origin https://github.com/TU_USUARIO/bano-libre.git
   git push -u origin main
   ```

3. Entra en [Render](https://render.com), conecta tu cuenta de GitHub y elige **New → Blueprint**. Selecciona el repositorio `bano-libre`: Render leerá `render.yaml` y solo tendrás que pulsar **Apply**.
   - Si prefieres crear el servicio a mano (**New → Web Service**): *Runtime* Node, *Build Command* `npm install --omit=dev --no-audit --no-fund`, *Start Command* `node server.js`, *Health Check Path* `/healthz`.
4. Cuando termine el despliegue, Render te dará una URL HTTPS del tipo `https://bano-libre.onrender.com`. Esa es la dirección que compartes; funciona desde cualquier red, sin dominio propio y con HTTPS (por lo que también funcionan las notificaciones del navegador).
5. Para desplegar nuevos cambios: si el servicio está conectado al repositorio mediante la GitHub App de Render (*Settings → Build → Source → Edit*), cada `git push` a `main` se despliega automáticamente. Si se creó desde la URL pública del repositorio sin esa integración, entra en el panel del servicio y pulsa **Manual Deploy → Deploy latest commit**.

**Importante sobre el plan gratuito de Render:** el servicio se duerme tras un rato sin visitas (la primera carga puede tardar unos segundos) y no incluye disco persistente. El ocupante, la cola, los usuarios registrados y sus puntos se guardan en `data/state.json`, así que se reinician si el servicio se duerme, se reinicia o se redespliega. Para un uso diario fiable:
- usa un plan con disco persistente: añade un disco montado en `/var/data` y define la variable `DATA_FILE=/var/data/state.json`; o
- usa un VPS pequeño con Docker (`docker build -t bano-libre . && docker run -d -p 3000:3000 -v bano-data:/app/data bano-libre`), que no se duerme y conserva el volumen; o
- mantén la versión de red local, que no depende de internet ni de terceros.

### Otras plataformas

- **Railway**: crea un proyecto desde tu repositorio de GitHub; detecta el `Dockerfile`, arranca solo y puedes generar un dominio público en *Settings → Networking*. Para conservar el estado, añade un volumen montado en `/app/data` (allí apunta `DATA_FILE`).
- **Fly.io**: `fly launch` detecta el `Dockerfile`; añade un volumen y monta `/app/data` para persistencia.
- **GitHub Codespaces**: sirve para probar la app temporalmente con el puerto reenviado, pero la URL caduca, requiere iniciar sesión y no está pensada para uso diario.

### Seguridad al publicarla en internet

Baño Libre no tiene login: cualquier persona que tenga la URL puede ocupar el baño, liberarlo o saltar un turno. En una red local de confianza no supone un problema, pero en una URL pública conviene compartirla solo con las personas usuarias. Si necesitas protegerla, se puede añadir una clave de acceso opcional.

## Cómo se usa

1. **Escribe tu nombre** la primera vez: máximo 15 caracteres y no puede coincidir con el de otra persona registrada (se comparan sin mayúsculas ni acentos). Se guarda en tu navegador para las próximas visitas.
2. **Si el baño está libre y no hay fila**: pulsa «Ocupar el baño». El temporizador arranca en ese momento y verás cuántos puntos ganarías si sales ahora.
3. **Si está ocupado**: pulsa «Unirme a la lista». Verás tu posición y cuánto llevas esperando.
4. **Cuando el baño quede libre**, la primera persona de la lista recibe «¡Es tu turno!» con las opciones «Entrar al baño» o «Dejar mi turno». Las demás ven quién tiene el turno.
5. **Al terminar**, pulsa «Salir del baño». Se detienen las alarmas, la siguiente persona recibe su aviso al instante y, si llevabas más de 1 minuto y saliste antes de los 10, sumas puntos y subes en la clasificación.
6. **Si alguien no entra o no sale**:
   - Si el baño está libre pero la cabeza de la lista no aparece, cualquier otra persona puede pulsar «Saltar el turno de…».
   - Si el baño sigue ocupado pero la persona ya salió físicamente, pulsa «El baño ya está libre». Se detendrán las alarmas del ocupante anterior y no se otorgan puntos por esa salida.

## Puntos, clasificación y nombres

<p align="center">
  <img src="docs/captura-clasificacion.png" alt="Tarjeta de clasificación global con usuarios y puntos" width="820">
</p>

### Cómo se ganan puntos

- **Los puntos se comienzan a generar después de 1 minuto de uso del baño.** Si sales antes de cumplir 1 minuto (0:00–0:59), ganas **0 pts**.
- A partir del minuto 1, cada uso voluntario parte de **10 puntos** y pierdes **1 punto por cada minuto completo** que estés dentro del baño:
  - Salir antes de 1:00 (0:00–0:59): **0 pts** (uso demasiado corto).
  - Salir entre 1:00 y 1:59: **+9 pts** (los puntos ya se generan).
  - Salir a los 7 min (7:00–7:59): **+3 pts**.
  - Salir entre 9:00 y 9:59: **+1 pt**.
  - Salir a partir de 10:00: **0 pts**.
- Mientras estás dentro, la tarjeta del temporizador muestra «Los puntos se activan en mm:ss» durante el primer minuto; después, «Si sales ahora ganas +X puntos».
- Los puntos solo se otorgan al marcar **«Salir del baño»** estando registrado y habiendo usado el baño al menos 1 minuto. Las salidas forzadas desde «El baño ya está libre» no puntúan ni al ocupante ni a quien libera el baño.
- Los puntos son acumulativos entre usos y se guardan en `data/state.json` (y en el disco persistente si lo configuras en la nube).
- La tabla **Mejores puntuaciones** es global: incluye a todos los usuarios registrados, ordenados por puntos totales; en caso de empate, por número de salidas anticipadas y luego por nombre. Los usuarios con 0 puntos también aparecen.
- Cambiar de nombre **conserva los puntos** y actualiza la fila de la clasificación, el baño y la cola.

### Nombres

- Longitud máxima: **15 caracteres** (contando emojis como un solo carácter).
- Los nombres son **únicos a nivel global**: no se puede registrar ni renombrar a un nombre que ya use otra persona. La comparación ignora mayúsculas, acentos y espacios repetidos (`Ana`, `ana` y `Ána` son el mismo nombre).
- El nombre queda ligado al navegador/dispositivo mediante un identificador anónimo guardado en `localStorage`. Si borras los datos del navegador, tu nombre y tus puntos siguen en la clasificación, pero ese dispositivo tendrá que usar otro nombre.
- El nombre se sincroniza automáticamente en el baño y en la cola si cambias de nombre mientras participas.

## Sonido y notificaciones: lo que conviene saber

- **Los navegadores bloquean el audio hasta que hay una interacción.** La app desbloquea el sonido con el primer toque o clic (por ejemplo, al pulsar «Unirme a la lista» o «Activar avisos»). Si recargas la página, toca «Activar avisos» o cualquier parte de la página para volver a habilitarlo. La interfaz te lo recuerda.
- **Notificaciones nativas**: solo funcionan en *contexto seguro* (`http://localhost` o HTTPS). En una IP local por HTTP (`http://192.168.x.x:3000`), los navegadores no permiten mostrarlas; la app sigue avisando con el aviso persistente en pantalla y la campanilla, y el botón indica «Sonido activado». No es un error: es una restricción de los navegadores.
- **En móvil**, mantén la pestaña abierta y el dispositivo sin silenciar. Algunos sistemas suspenden el audio en segundo plano o con la pantalla bloqueada. Para notificaciones nativas en móviles por red local haría falta servir la app por HTTPS con un certificado de confianza (no incluido por defecto para evitar avisos de seguridad).
- **Una pestaña por dispositivo**: si abres dos pestañas en el mismo navegador, ambas reproducirán los mismos sonidos.
- La campanilla y los avisos de tiempo también se muestran como *toast* en pantalla, así que la información sigue estando visible aunque el audio esté bloqueado.

## Datos y persistencia

- El estado se guarda en `data/state.json` (versión 2; se crea automáticamente al primer cambio). Incluye el ocupante, la hora de inicio, la cola y los usuarios registrados con sus nombres, puntos y salidas anticipadas.
- Los archivos de estado antiguos (sin usuarios ni puntos) se migran automáticamente: los nombres se recortan a 15 caracteres, se deduplican y se crean las fichas de usuario.
- Si se reinicia el servidor, se recupera el estado, el temporizador sigue contando desde la hora de inicio original y la clasificación conserva todos los puntos.
- Para dejar la app como nueva (incluida la clasificación): detén el servidor, borra `data/state.json` y vuelve a iniciar.
- El nombre y el identificador anónimo del dispositivo se guardan en `localStorage` del navegador.
- No hay cuentas ni contraseñas. Está pensada para una red local de confianza.

## Configuración

| Variable | Por defecto | Descripción |
| --- | --- | --- |
| `PORT` | `3000` | Puerto HTTP. Si está ocupado y no se define `PORT`, se prueba 3001–3010. |
| `HOST` | `0.0.0.0` | Interfaz de escucha. Usa `127.0.0.1` si solo quieres acceso local. |
| `DATA_FILE` | `data/state.json` | Ruta del archivo de estado. Útil para apuntar a un disco persistente en la nube (p. ej. `/var/data/state.json`). |

La app expone `GET /healthz` para las comprobaciones de salud de las plataformas de despliegue.

Para desarrollo con recarga automática: `npm run dev`.

## Pruebas

```powershell
npm test
```

Las pruebas usan `node:test` (incluido en Node.js) y cubren:

- Flujo completo de turnos, cola, prioridad, salida forzada, saltar turno, registro y renombrado.
- Nombres únicos (sin distinguir mayúsculas, acentos ni espacios) y límite de 15 caracteres, incluidos emojis.
- Puntuación con reloj simulado: 0 pts antes de 1 minuto (incluidos 30 s y 59,999 s), 9 pts entre 1:00 y 1:59, 7 pts a los 3 min 20 s, 1 pt a los 9 min 59 s y 0 pts a los 10 min; salidas forzadas sin puntos; clasificación, desempates y renombrado conservando puntos.
- Validación de entradas, errores de la API y acciones que exigen registro.
- Persistencia en disco de usuarios y puntos, recuperación tras reiniciar, archivo corrupto y migración de estados antiguos sin usuarios.
- SSE en tiempo real: estado, clasificación, alarmas de 10/20/21 y cancelación de alarmas al salir o ser liberado.
- Archivos estáticos, cabeceras y protección contra *path traversal*.

Además, durante el desarrollo se verificó la interfaz real con Chromium/Playwright: varios usuarios simultáneos, registro con contador 15/15, rechazo de nombres duplicados, vista previa de puntos en vivo, toasts de puntuación, clasificación en escritorio y móvil (390 px y 320 px), vistas sin desbordes, recarga conservando nombre y puntos, campanilla de turno, notificaciones con permiso y el motor de sonido con reloj de audio simulado (un pitido de 5 s a los 10 min, dos pitidos de 5 s separados 0,7 s a los 20 min, alarma continua a los 21 min y corte inmediato al marcar salida).

## Estructura del proyecto

```text
bano-libre/
├─ server.js              Servidor HTTP + API + SSE + persistencia (sin dependencias)
├─ public/
│  ├─ index.html          Interfaz en español
│  ├─ styles.css          Diseño adaptable (escritorio y móvil)
│  ├─ app.js              Estado en tiempo real, turnos, puntos, sonido y notificaciones
│  ├─ icon.svg            Icono de la app
│  └─ license/            Iconos oficiales CC, BY, ND y placa BY-ND
├─ test/
│  └─ server.test.js      Pruebas del servidor con node:test
├─ docs/                  Capturas para esta documentación
├─ data/                  Se crea al guardar el estado (state.json)
├─ Dockerfile             Imagen lista para Render, Railway, Fly.io o VPS
├─ render.yaml            Blueprint de despliegue en Render
├─ .dockerignore
├─ .node-version          Node 22 para plataformas que lo detectan
├─ iniciar.bat            Arranque con doble clic en Windows
├─ package.json
└─ README.md
```

## Decisiones de diseño y límites

- **Sin login, con confianza en la red local.** Cualquiera conectado puede ocupar el baño, liberarlo o saltar un turno ausente; las acciones delicadas piden confirmación. No está pensada para exponerse directamente a internet.
- **Una persona, un estado.** Quien ocupa el baño no puede estar a la vez en la cola, y una misma persona no se duplica en la lista.
- **Puntos pensados para uso honesto.** No hay límite diario de usos: la clasificación premia salir pronto, pero alguien podría acumular puntos usando el baño muchas veces. Si se necesita un ranking anti-abuso, se puede añadir un límite de puntuación por franja horaria.
- **Nombres ligados al dispositivo.** La identidad es el identificador anónimo del navegador, no una cuenta con contraseña. En una URL pública, alguien podría usar un nombre nuevo pero no suplantar uno existente sin los datos de ese navegador. Si se borra el almacenamiento local, el nombre anterior queda reservado en la clasificación.
- **La cola no caduca sola.** Si alguien se va, puede salir de la lista o la cabeza puede saltarse manualmente. No se elimina a nadie automáticamente por cerrar la pestaña, porque los móviles desconectan en segundo plano con frecuencia.
- **Los avisos requieren la pestaña abierta.** No hay notificaciones *push* con la app cerrada ni servidor externo; eso exigiría HTTPS y un service worker.
- **La alarma continua es un tono alterno**, no un pitido plano infinito: resulta más audible y menos dañino para el oído, y se mantiene sonando sin parar hasta la salida.

## Licencia

<p>
  <a href="https://creativecommons.org/licenses/by-nd/4.0/" rel="license">
    <img src="public/license/cc.svg" alt="CC" width="40" height="40">
    <img src="public/license/by.svg" alt="BY" width="40" height="40">
    <img src="public/license/nd.svg" alt="ND" width="40" height="40">
  </a>
</p>

[![Licencia Creative Commons BY-ND 4.0](public/license/by-nd.svg)](https://creativecommons.org/licenses/by-nd/4.0/)

**Baño Libre** es un proyecto protegido por la licencia **Creative Commons Atribución-SinDerivadas 4.0 Internacional (CC BY-ND 4.0)**.

- **BY — Atribución:** debes dar el crédito correspondiente a **Multicore.cl** ([https://multicore.cl](https://multicore.cl)), proporcionar un enlace a la licencia e indicar si se realizaron cambios.
- **ND — SinDerivadas:** si remezclas, transformas o creas a partir del material, no puedes distribuir el material modificado.
- **Licencia:** https://creativecommons.org/licenses/by-nd/4.0/
- **Resumen en español:** https://creativecommons.org/licenses/by-nd/4.0/deed.es
- **Texto legal en español:** https://creativecommons.org/licenses/by-nd/4.0/legalcode.es
- El texto legal completo se incluye en el archivo [`LICENSE`](LICENSE).

Los iconos oficiales de Creative Commons (CC, BY y ND) se incluyen en `public/license/` para que la web funcione también sin conexión a internet. La misma información aparece en el pie de página de la aplicación.
