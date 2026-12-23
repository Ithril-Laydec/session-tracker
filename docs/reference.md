# Referencia de Session Tracker

Session Tracker comparte listado, organización e integración de escritorio entre
**OpenCode 1.18.32**, **Codex CLI** y **Claude Code**. OpenCode conserva su plugin
TUI; Codex usa hooks y la API nativa de attachments; Claude Code, hooks y una base
local propia ([detalle](claude.md)). La integración Codex se distribuye como
plugin **2.1.0**. Esto no implica compatibilidad con el nuevo motor OpenCode 2.
No requiere un daemon permanente de tracking ni una segunda base de conversaciones.
Está conectado a `op`, `gen`, `codex-tracked` y al módulo `i3-d9` de Polybar.

El código vive en la raíz del repositorio `opencode-session-tracker`, integrado
en dotfiles bajo `ai/opencode-plugins/session-tracker`. La implementación anterior,
el reconciliador y su base de datos independiente ya no forman parte del plugin.
La clave `ithril.session-tracker-v2` y el directorio runtime
`opencode-session-tracker-v2` conservan sus nombres para reutilizar los estados
guardados y las observaciones de las sesiones abiertas; no hay migración de datos
al promover esta versión.

## Contrato de estados

| Eje | Valores | Autoridad |
| --- | --- | --- |
| Organización | `open`, `archived`, `stashed` | Acción explícita o nueva interacción, en la DB nativa del cliente |
| Terminal | `open`, `closed` | Intención persistida de continuar la conversación |
| Actividad | `working`, `stopped`, `asking` | Estado vivo de la conversación principal |

En OpenCode, abrir una conversación principal en la TUI guarda `terminal=open`. Salir
deliberadamente con el comando global de OpenCode (`/exit`, `/quit`, `/q` o su
atajo) espera a guardar `closed` antes de salir. `/tracker-close` hace lo mismo.
`/archive` y `/stash` guardan también su organización antes de terminar el proceso.
Si la escritura falla, se muestra el error y la aplicación permanece abierta.
Antes de cambiar la organización o salir, el comando vuelve a resolver la
conversación visible y su raíz. Si cambia la selección durante esa consulta o
no puede leerse, no modifica ni cierra la conversación anterior.

Un apagón, un crash, la recarga del plugin, una señal o el cierre externo del
proceso **conservan `open`**. Desde dentro del plugin no se puede distinguir de
forma fiable un `kill` manual del cierre del sistema; para cerrar la intención
de recuperación hay que usar la salida dentro de la TUI. No hay un cuarto estado
de recuperación ni un campo duradero de presencia física.

Cambiar de conversación o ir al inicio tampoco cierra la anterior: el catálogo
conserva las conversaciones pendientes de retomar. El cierre explícito afecta a
la conversación principal seleccionada. Si se sale desde el inicio, no se cierra
ninguna conversación. La integración presupone una TUI por conversación.
Al inspeccionar un subagente, se resuelve su cadena de padres y se sigue
observando la principal; no se escribe metadata en el hijo.

Actividad:

- `busy` o `retry` de la principal → `working`.
- Pregunta o permiso pendiente **de esa principal** → `asking`, con prioridad.
- `idle`, o ausencia en una respuesta válida de `session.status` → `stopped`.
- El trabajo, las preguntas y los permisos de los hijos no se agregan. Si la
  principal sigue ocupada esperando su tarea, permanece `working` por su propio
  estado nativo; un hijo en segundo plano no cambia una principal parada.
- Un error de consulta produce `activity=null` y una marca de degradación en la
  vista. Es falta de información, no otro estado de la conversación ni `stopped`.

Enviar un nuevo mensaje a una conversación principal la devuelve a `open`, tanto
desde `archived` como desde `stashed`. Se guarda en la DB nativa y conserva su
prioridad, posición de recuperación y demás metadata. También funciona si se ha
cambiado la organización desde `st` mientras la conversación seguía abierta.
Abrir o consultar el historial conserva la organización; los mensajes internos,
la actividad de fondo y los subagentes tampoco la reactivan. Un cierre explícito
prevalece frente a interacciones pendientes de procesar en esa TUI.

En OpenCode, `server.ts` detecta el envío mediante `chat.message` y comunica sólo
el ID a la TUI usando la API pública de comandos. La TUI aplica la reactivación
a su conversación principal y serializa la escritura con los comandos de cierre.
También reconoce respuestas a preguntas y permisos. Así no confunde los mensajes
internos de compactación con una interacción del usuario.

## Persistencia y lectura

La TUI de OpenCode guarda sus cambios mediante `api.client.session.update`. El selector `st`
usa transacciones sobre la misma DB nativa para organización y prioridad, incluso
sin un servidor OpenCode abierto. Ambas vías conservan las otras propiedades de
metadata:

```json
{
  "ithril.session-tracker-v2": {
    "schemaVersion": 1,
    "sessionID": "ses_...",
    "lifecycle": "open",
    "terminal": "open",
    "priority": 0,
    "directoryPriority": { "directory": "/projects/idea", "revision": 1, "value": 0 },
    "recovery": {
      "profile": "personal",
      "placement": { "slot": 3, "output": "HDMI-A-0", "monitorIndex": 0 }
    }
  }
}
```

`sessionID` evita heredar una terminal abierta al crear un fork: OpenCode copia
metadata. Se rechazan esquemas desconocidos en vez de sobrescribirlos. `priority`
es el valor numérico local, opcional y cero por defecto; `directoryPriority` es
la preferencia compartida descrita abajo. `terminal` puede estar ausente cuando `st`
organiza una conversación que todavía no ha abierto el plugin; eso se muestra
como una celda vacía, sin inventar un cierre. El ciclo de organización no toca ese campo.
Las consultas y publicaciones no escriben metadata. Los cambios de `st` en
organización y prioridad tampoco alteran la fecha de actividad; ésta se obtiene
de mensajes y herramientas de la conversación principal.

`/archive` guarda `archived` y `terminal=closed`; `/stash` guarda `stashed` y
`terminal=closed`. Cada comando hace una sola escritura y, después de confirmarla,
invoca la salida global de OpenCode para terminar el proceso. Si falla, conserva
la TUI abierta y permite reintentar. `/tracker-open` cambia la organización a
`open` sin salir; `Tab` en `st` tampoco cierra procesos. Son estados de este
tracker; no modifican el archivado nativo de OpenCode.

Cada TUI serializa sus mutaciones y relee metadata antes de escribir. La API
reemplaza el objeto completo y no ofrece compare-and-swap: esto no garantiza
exclusión frente a otra TUI o plugin que escriba simultáneamente. Las operaciones
tienen un plazo de dos segundos y el cliente no repite internamente la petición;
un timeout no puede garantizar que el servidor no termine una escritura ya
recibida. Los reintentos de lectura vuelven a comprobar la intención guardada
antes de intentar marcar una conversación como abierta.

### Codex: hooks, persistencia y cierre explícito

Los hooks de `hooks/hooks.json` registran sólo conversaciones principales. Un
subagente no se añade al listado ni modifica el estado de su principal. El
adaptador comprueba el ID nativo, el origen de la conversación y las relaciones
de creación; no supone que heredar `CODEX_THREAD_ID` convierta a un hijo en raíz.
No guarda prompts, respuestas ni argumentos de herramientas en el tracker.

La primera observación válida guarda `terminal=open`. **Codex puede diferir
`SessionStart` hasta el primer envío**. Al reanudar un ID explícito sin prompt,
`codex-tracked` ejecuta una observación inicial: verifica el proceso Codex, su
Kitty y la raíz nativa, y publica `stopped`. Así las conversaciones recuperadas
por `ws-restore` o abiertas desde `st` aparecen en Polybar antes del primer mensaje.
Conserva su organización y sólo guarda `terminal=open` si hacía falta.

Esta observación usa el mismo bloqueo que los hooks y no reemplaza un estado que
ya hayan publicado, incluido un cierre explícito. El auxiliar es silencioso,
tiene un plazo de ocho segundos y termina tras el arranque; no hay un sondeo
periódico. Las conversaciones nuevas, los selectores y las reanudaciones cuyo
ID o configuración no pueden verificarse siguen dependiendo del primer hook.

`UserPromptSubmit` reactiva la organización a `open`. También lo hacen la respuesta
a `request_user_input` y una compactación solicitada manualmente. Publicar un
selector con `request_user_input_async` no es una respuesta y no reactiva la organización. Un evento de
herramienta normal, una compactación automática o `SessionStart` por sí solo
conservan la organización anterior. Si ya estaba abierta, no se añade una escritura
de metadata por cada mensaje. Codex no ofrece un hook específico de respuesta a
aprobaciones; el siguiente envío sí garantiza la reactivación.

La actividad de Codex se aproxima mediante estos eventos:

| Evento | Actividad observada |
| --- | --- |
| Reanudación explícita verificada, sin prompt | `stopped` |
| `SessionStart` normal | `stopped` |
| `UserPromptSubmit` | `working`; limpia las preguntas pendientes |
| Otras herramientas y compactación | `working`, salvo que quede una pregunta pendiente |
| `PermissionRequest`, `request_user_input` o `request_user_input_async` | `asking` |
| `Stop` | `stopped`, salvo que quede un selector asíncrono pendiente |
| `Interrupt` | `stopped`; limpia las preguntas pendientes |
| `PostCompact` | Restaura la actividad anterior a la compactación |

No hay un hook dedicado que confirme todas las respuestas a permisos. Tras
responder o rechazar uno, `asking` puede mantenerse hasta el siguiente evento
de herramienta, parada o envío. Son observaciones de hooks, con menos precisión
que los estados consultados directamente en OpenCode.

Los selectores guardan sólo su identificador de llamada y si son asíncronos en
el estado runtime descartable. Así una herramienta paralela no borra el amarillo.
Una pregunta síncrona se retira al terminar esa misma llamada. La asíncrona
devuelve `accepted: true` al publicarse, antes de recibir la respuesta; ese resultado
no la retira, ni tampoco una parada normal o una compactación. `accepted: false`
sí retira la publicación rechazada. Codex no ofrece un hook específico de respuesta
o cancelación del selector asíncrono: se limpia con el siguiente `UserPromptSubmit`,
`Interrupt` o inicio normal de sesión. El amarillo puede durar hasta ese evento
si contestar o cerrar el selector no lo genera. No se leen transcripciones ni se
guardan preguntas, respuestas o argumentos para deducirlo. Los permisos conservan
su comportamiento anterior y los subagentes siguen excluidos.

Dentro de Codex, escribir como comandos de shell de la TUI:

```text
!archive
!stash
!keep
```

`!archive` y `!stash` guardan, respectivamente, `archived` o `stashed` junto con `terminal=closed`, y
después solicitan el cierre del proceso Codex comprobado mediante su identidad
de proceso. Si la escritura falla, no lo cierran. El prefijo `!` ejecuta el
comando local; no envía al modelo una petición de archivado. En OpenCode siguen
siendo **`/archive` y `/stash`**, con su comportamiento anterior.
El launcher añade `~/.local/bin` al entorno de las TUI cuando falta, también
al abrirlas desde un enlace de Kitty. Así los comandos manuales se resuelven
sin depender de una shell interactiva. Las sesiones ya abiertas deben volver
a iniciarse para heredar el entorno actualizado.

La skill compartida `auto-archive` (de los dotfiles, no incluida aquí) permite
pedir el archivado al terminar un trabajo, por ejemplo `commit, deploy y archive`
o `commit, sync y archive`, sin necesidad de escribir `$auto-archive`. El agente
puede seleccionarla solo cuando el usuario pida archivar la conversación;
un commit, sync o deploy por sí solo no la activa. El agente verifica el trabajo,
ejecuta `bin/codex-auto-archive.ts`
y termina su resumen con una línea literal `Auto-archivando...`.

El helper solo prepara una petición temporal ligada a la conversación principal,
identidad de proceso y turno activo. El hook `Stop` verifica el transcript nativo,
turno y marcador final antes de guardar `archived` y `terminal=closed`. Después
retira la presencia y cierra el proceso local verificado, igual que `!archive`.
Conserva prioridad, posición y archivado nativo. El texto
final no se persiste en el runtime: solo se deriva un booleano del payload del
hook. Sin petición previa, el marcador no tiene efecto. Un nuevo prompt,
interrupción, compactación o inicio/fin de sesión cancela la petición; un Stop
del turno sin marcador o con preguntas pendientes la descarta. Los subagentes y
eventos de otros turnos no pueden consumirla. Los hooks tardíos no reabren la
terminal cerrada. Al reanudar en otra TUI, la siguiente interacción explícita
vuelve a `open`, como en el resto del tracker. Requiere los hooks actualizados y
habilitados; el helper falla si no puede verificar una TUI local y su turno.

Al cerrar una conversación identificada por el tracker, tanto con `/exit` o
Ctrl+D como con auto-archive, `!archive`, `!stash` o `!keep`, el launcher imprime:

```text
co resume <ID>
<título>
```

El ID y el título usan el color de identidad compartido con `st` (Codex 0.163.0,
Catppuccin Mocha). Solo el cierre solicitado por la skill auto-archive antepone
`Auto-archived.` en gris. El comando manual `!archive` antepone `Archived.` en
el mismo gris. Estos avisos dependen de la acción de cierre, no se deducen del
estado archivado de la conversación.
Respeta `NO_COLOR` y elimina controles del título. El cierre normal obtiene el
título actualizado del catálogo nativo; los cierres explícitos lo guardan antes
de terminar el proceso. Solo se utiliza el estado de la identidad del proceso
que el launcher acaba de esperar. Los hooks permanecen silenciosos.

Dentro de Kitty, `co resume <ID>` se emite como enlace OSC 8 a
`codex-session:///<UUID>`. La configuración de dotfiles
`system/terminal/kitty-open-actions.conf` lo abre al hacer clic en un overlay de
la misma ventana, con las opciones del alias `co`. Al salir vuelve al programa
anterior; no envía texto ni Enter a una shell o TUI existente. El enlace cubre
solo el comando y conserva sus colores; el subrayado aparece al pasar el ratón.
Fuera de Kitty se imprime texto normal. `NO_COLOR` suprime colores, no el enlace.
El launcher y la API local de los hooks buscan el ejecutable en `PATH`, con
fallback a `~/.local/bin/codex` cuando Kitty hereda un entorno de escritorio
sin las rutas añadidas por la shell.

Para sustituir el bloque nativo de consumo de tokens y reanudación sin duplicarlo,
el launcher interpone una PTY solo en stdout. Stdin y stderr conservan su terminal
original; los cambios de tamaño se propagan a stdout y al proceso. La salida de
la TUI se transmite directamente. Tras desactivar bracketed paste, solo se retiene
un posible bloque final conocido, con un máximo de 64 KiB, y se sustituye al salir
si hay un resumen verificado. Salidas inesperadas, errores y cierres sin identidad
se conservan. Al reactivar los modos de entrada se vacía cualquier bloque pendiente,
para respetar las vueltas de un editor o shell. Los subcomandos y ejecuciones sin
terminal no usan este filtro. Un launcher que ya estaba en marcha necesita un nuevo
arranque de Codex para incorporar el formato.

`!keep` guarda `terminal=open` y cierra Codex para que `ws-restore` lo recupere
la próxima vez. Conserva la organización, prioridad y posición. Confirma la
escritura antes de salir, y su intención explícita impide que el cierre normal
del launcher o un hook pendiente la cambien a `closed`.

Salir normalmente de Codex mediante `Ctrl+D`, `/exit`, `/quit` o el `Ctrl+C` que
termina la TUI guarda `terminal=closed`, conservando organización, prioridad y
posición. Un `Ctrl+C` que sólo interrumpe una respuesta mantiene la terminal
abierta. El launcher confirma la salida normal del proceso que arrancó, usando
su PID, instante de inicio y arranque del sistema; no deduce cierres por ausencia
de ventanas o procesos. Necesita que los hooks o la observación inicial hayan
identificado la conversación.

El hook [`SessionEnd`](https://learn.chatgpt.com/docs/hooks#sessionend) puede
aparecer por varios motivos y no permite distinguir por sí solo un cierre manual.
Sólo retira la presencia si su transcript coincide con el registrado para la raíz;
un hijo puede compartir su `session_id`, pero no puede finalizar la observación
principal. Conserva la identidad temporal hasta que el launcher confirme la salida.
Si una TUI viva quedó marcada como finalizada, un `UserPromptSubmit` de esa raíz
o un `SessionStart` de tipo `startup`/`resume`, con transcript e identidad de proceso
verificados, recupera su presencia. Las herramientas pendientes y la compactación
no la recuperan; los marcadores de `!archive`, `!stash`, `!keep` y del cierre normal
confirmado tienen prioridad y nunca se revierten por esta vía.
Las señales externas, cerrar Kitty, un crash o un apagón conservan la
intención de recuperar, igual que `!keep`. `!archive`/`!stash` guardan el cierre
antes de terminar el proceso; los hooks pendientes no lo revierten. `Tab` en `st` sólo cambia la
organización, sin cerrar la terminal ni modificar el archivado nativo de Codex.

`codex-tracked` envuelve el ejecutable nativo para restaurar el modo de la
terminal al terminar, incluido el cierre solicitado por esos comandos. Restablece
los protocolos de teclado en ambos buffers y descarta la entrada pendiente antes
de devolver la terminal a la shell: evita que eventos de soltar teclas de Kitty
aparezcan como texto (`…;133:3u`) en el siguiente prompt. Esto descarta también
teclas escritas anticipadamente antes de que vuelva el prompt; no lee ni espera
entrada después del cierre, por lo que no consume el siguiente comando. Usa
`--no-daemon` para las TUIs locales, de modo que los hooks puedan relacionarlas
con Kitty. Los demás subcomandos se delegan al binario nativo. En los dotfiles,
el alias `codex` apunta a este wrapper; no se sustituye el ejecutable instalado.
`st` y `ws-restore` también usan el wrapper.

Para todas las TUIs locales, el wrapper añade
`-c tui.disable_paste_burst=true`: desactiva la detección de pegado por ráfagas
para el texto seguido de Enter que envía SparkType. Se aplica tanto al abrir
con `co` como al reanudar desde `st` o restaurar sesiones. Una opción explícita
posterior con la misma clave tiene precedencia; los procesos ya abiertos
conservan su configuración hasta el próximo arranque.

El auxiliar de cierre tiene un plazo de ocho segundos y utiliza la misma API
nativa y el mismo bloqueo que el resto del tracker. Si falla, la shell queda
utilizable y muestra un aviso de que la conversación podría volver a recuperarse.
No intenta cerrar en bloque las conversaciones históricas sin proceso: podrían
corresponder a un apagón. Tras actualizar esta integración, hay que volver a
abrir las TUIs que arrancaron con el launcher anterior para usar el nuevo cierre
normal; `!archive`/`!stash` siguen disponibles para cerrarlas explícitamente.

Los estados se guardan en attachments bajo `ithril.session-tracker-v2`, dentro
de la propia DB de Codex, mediante su API experimental. Cada escritura confirma
la revisión nueva antes de retirar revisiones antiguas, conserva campos ajenos
y evita heredar la intención de terminal de un fork. El cliente RPC temporal
se usa sólo para metadata; no reanuda la conversación ni participa en aprobaciones.
El lector respeta `CODEX_HOME`, `CODEX_SQLITE_HOME` y `sqlite_home` de la configuración.
La implementación actual lee `state_5.sqlite`; un cambio de esquema o de API
de Codex exige revisar el adaptador.

La prioridad pertenece al **directorio exacto**, compartida por todas sus
conversaciones de OpenCode y Codex. Subdirectorios y worktrees hermanos son
independientes; se normalizan segmentos y barras finales, sin resolver symlinks
ni agrupar por raíz Git. El catálogo completo aporta la preferencia antes de
filtrar por estado o terminal, de modo que archivar una conversación no la pierde
y una conversación nueva la hereda al leer, sin hooks ni escrituras adicionales.

`directoryPriority` contiene `{directory, revision, value}` en la metadata nativa
de una conversación representante por cliente. Gana la revisión más reciente,
incluso cuando el valor es cero: una conversación antigua no puede resucitar una
prioridad rebajada. Mientras no exista preferencia de directorio, se toma el máximo
de las prioridades antiguas de esa carpeta como migración de lectura. El primer
ajuste guarda la preferencia explícita. No se reescribe todo el histórico con cada
tecla; las demás conversaciones muestran el valor compartido. Borrar todas las
conversaciones que guardan la preferencia la elimina; archivar o stash la conserva.
Al trasladar una conversación se conserva la prioridad de su carpeta anterior
mientras queden otras conversaciones en ella.

Un bloqueo y un pequeño
archivo de intención en `$XDG_STATE_HOME/session-tracker/priority-intent.json`
(por defecto `~/.local/state/session-tracker/`) permiten recuperar una escritura
interrumpida entre sus almacenes nativos. Sólo contiene los cambios de prioridad,
no conversaciones. Las lecturas proyectan el orden completo pendiente sin escribir;
abrir `st` interactivo o cambiar prioridades completa la operación y elimina ese
archivo. La versión 2 del archivo guarda número y revisión de directorio y evita
que un `st` antiguo aplique una operación incompleta; también se recuperan
intenciones pendientes de la versión 1. Cierra y vuelve a abrir `st` tras actualizar.
Los valores finales permanecen en las DB nativas. Si un catálogo configurado no
puede leerse, se rechaza la modificación para no ignorar preferencias más recientes.

### Posición para recuperación manual

La integración `system/session-restore` de dotfiles guarda el perfil y el último
slot/monitor en el campo opcional `recovery`, mediante `lib/recovery.ts`. No cambia
la actividad, las fechas ni los estados de la conversación. El perfil admite
`personal` o `gentle-ai`; datos anteriores sin perfil usan `personal`. Los
snapshots nuevos publican el perfil elegido por `OC_PROFILE`, conservando la
compatibilidad de lectura con los snapshots anteriores.

`ws-restore` recupera todas las raíces con `terminal=open`, incluidas `archived`
y `stashed`, y omite las que siguen ejecutándose. La captura de posiciones escucha
eventos; la restauración sólo se ejecuta manualmente. Su persistencia sigue en la
DB nativa de cada cliente, sin otra base de datos para las conversaciones. Codex
conserva su directorio de configuración y la ubicación de su DB al recuperar;
el launcher abre `codex-tracked resume --yolo ID` en el directorio original. Las ubicaciones de
Telegram y ZapZap pertenecen a la integración del escritorio.

`saveRecoveryInfoResult` distingue `changed`, `unchanged` y `untracked`: el
capturador puede recordar los dos primeros resultados sin repetir transacciones
en cada evento. El tercero permite reintentar cuando el snapshot precede a la
primera escritura del tracker. Los metadatos ajenos y campos futuros se conservan;
una actualización de perfil sin posición tampoco borra la ubicación anterior.

## Polybar

La TUI consulta las APIs nativas y publica una vista JSON mediante reemplazo
atómico bajo `$XDG_RUNTIME_DIR/opencode-session-tracker-v2/`. Es una caché
descartable, no otra base de datos. No contiene transcripciones.
La selección de conversación es reactiva. Al abrirla se hace una lectura inicial;
después se consulta al recibir eventos de actividad, preguntas, permisos o cambios
de la principal, y al reconectar OpenCode. No hay sondeos periódicos. Una
observación idéntica a la publicada no vuelve a escribir el snapshot.

```text
OpenCode: metadata + estado vivo → plugin TUI ─┐
Codex: attachments + eventos     → hooks ─────┴→ snapshots descartables
                                                    ↓
                                       lector i3/X11 → JSON por slot
```

El lector:

- Repinta el foco azul inmediatamente al cambiar de workspace, reutilizando la
  última vista de actividad en memoria, sin esperar a consultar el tracker.
- Recalcula estados y ubicación al cambiar el snapshot o la distribución de
  ventanas/workspaces, sin retardo artificial. Si llegan eventos durante una
  consulta, los agrupa en una única consulta posterior.
- Si el sistema sólo notifica la creación del temporal de una publicación atómica,
  sigue ese archivo brevemente hasta el rename y vuelve a consultar. No retrasa
  la primera actualización ni deja un sondeo funcionando en reposo.
- Mantiene una suscripción `i3-msg -m -t subscribe` y la reconecta si se interrumpe.
- Vigila la creación y sustitución del directorio de snapshots, incluso si todavía
  no existe al arrancar Polybar.
- Valida boot ID, PID y tiempo de inicio. Usa `pidfd` de Linux para recibir la salida
  de los procesos, incluyendo un crash de cualquiera de los clientes que deje Kitty abierto. Un
  auxiliar Python por lector espera esos eventos del kernel sin consultar procesos
  periódicamente; muere con el lector y no requiere un servicio del sistema.
- Una conversación sin cambios no caduca por tiempo. La ausencia de eventos no
  implica que el proceso haya terminado.
- Resuelve ventanas X11 con `xdotool search --pid KITTY_PID` y su ubicación
  actual en `i3 get_tree`; no confunde el ID interno de kitty ni `node.pid`.
- Obtiene el slot con `((workspace - 1) % slotsPerMonitor) + 1` y agrega **conversaciones
  principales distintas de ambos clientes** con prioridad `asking > working > stopped`.
- Sólo muestra conversaciones con organización y terminal `open`.
- Relee esos dos estados de la DB nativa para las sesiones con snapshot. Los
  cambios de `st` publican únicamente una señal `catalog.changed` en el runtime;
  despierta las suscripciones existentes sin sondear ni duplicar estados. Esto
  permite reflejar `Tab` aunque la TUI abierta conserve un snapshot anterior.
- Si un proceso Kitty posee ventanas en slots distintos, omite la asignación
  ambigua. La integración no resuelve pestañas/ventanas múltiples del mismo proceso.

La capacidad máxima es 100 slots por monitor. `lib/workspace-layout.ts` comparte
el contrato con dotfiles y lo relee cuando calcula posiciones: `WS_SLOT_CAPACITY`
tiene prioridad sobre `WORKSPACE_LAYOUT_FILE`, seguido del estado activo
`${XDG_STATE_HOME:-$HOME/.local/state}/dotfiles/workspace-layout.json`, el archivo
`system/wm/workspace-layout.json` de dotfiles y, para instalaciones independientes,
el valor 100. El JSON utiliza `{ "schemaVersion": 1, "slotsPerMonitor": 100 }`.
Un override explícito o un archivo presente inválido produce un error.

Durante una migración, la existencia de `WORKSPACE_MIGRATION_MARKER` (por defecto
`${XDG_RUNTIME_DIR:-/tmp}/dotfiles-workspace-migration-UID.json`, con el UID numérico)
bloquea la lectura de posiciones. La activación prepara el estado activo antiguo
antes de instalar el código, pausa los lectores de escritorio, renumera y publica
el estado nuevo. Los snapshots y las conversaciones continúan vivos: este cambio
no requiere reabrir las TUIs. Las posiciones persistidas conservan su slot lógico.

Al morir el proceso se retira su indicador vivo; `terminal=open` sigue guardado
para consultar qué recuperar. La hibernación no altera metadata ni invalida una
observación por su edad. Los eventos pendientes y las reconexiones reconstruyen
la vista; el hook de hibernación existente también relanza Polybar al volver.
Sólo se programan reintentos después de un error real, con espera entre intentos;
en reposo no hay consultas ni repintados periódicos.

El mismo slot puede contener conversaciones OpenCode y Codex: se aplica una sola
regla de colores a todas. Los IDs se identifican por cliente para evitar unir
conversaciones de distinto origen. Un catálogo Codex ausente no impide utilizar
OpenCode; una fuente incompatible se señala como degradada sin borrar la otra.

## Instalación y pruebas

```sh
cd ~/.dotfiles/ai/opencode-plugins/session-tracker
bun install --frozen-lockfile
bun test
bun run typecheck
```

### Activar Codex

El marketplace personal ya apunta a `./plugins/session-tracker`. El siguiente
script valida ese origen y prepara enlaces al repositorio existente:

```sh
python3 scripts/install-codex.py --dry-run
python3 scripts/install-codex.py
codex plugin add session-tracker@personal
```

Crea `~/.local/bin/archive`, `stash`, `keep` y `codex-tracked`, y el enlace de origen
`~/plugins/session-tracker`. Codex resuelve `./plugins/session-tracker` del
marketplace personal desde HOME, aunque el manifiesto del marketplace viva en
`~/.agents/plugins/marketplace.json`. Es idempotente y rechaza archivos o
enlaces ajenos antes de instalar nada; no edita el marketplace, no reemplaza el
binario Codex ni modifica bases de datos o servicios.

Abrir una nueva TUI y revisar **`/hooks`** para habilitar/confiar los hooks del
plugin. Instalarlo no equivale a autorizar sus hooks. Si ya había una shell con
el alias anterior, `source ~/.bash_aliases` recoge el wrapper de los dotfiles.
Tras cambiar una copia fuente, Codex puede necesitar reinstalación del plugin
para renovar su caché. Reinstalar la misma versión con `codex plugin add
session-tracker@personal` sustituye el código en la misma ruta: los hooks ya
cargados ejecutan ese código actualizado en su siguiente invocación, sin cerrar
la TUI. Un cambio de versión o de las definiciones de hooks requiere cargarlas
de nuevo; una conversación abierta no recibe automáticamente hooks que no tenía.

### Activar OpenCode

Los perfiles configurados cargan la TUI desde `tui.json` y el detector de envíos
desde `opencode.json`. Para añadirlo a otro perfil, conservar las entradas
existentes y añadir en `tui.json`:

```json
{
  "plugin": [
    "file:///path/to/session-tracker/tui.ts"
  ]
}
```

Y en el array `plugin` de `opencode.json`:

```json
{
  "plugin": [
    "file:///path/to/session-tracker/server.ts"
  ]
}
```

El componente de servidor sólo comunica el ID del envío a la TUI; no lee ni
escribe estados, y un fallo de comunicación no impide enviar el mensaje.

En una conversación de prueba, comprobar `/tracker-open` y, en aperturas
separadas, `/archive` y `/stash`, que guardan y salen. `/tracker-close` sólo cierra
la intención de terminal. Reiniciar la TUI permite contrastar el caso normal
con una interrupción sin cierre explícito, siempre en una conversación de prueba.
El plugin usa el cliente que le entrega la TUI; no presupone un servidor HTTP
en el puerto 4096 ni crea otro cliente perdiendo el transporte interno.

Consultar metadata persistida, incluso sin OpenCode ejecutándose:

```sh
bun bin/list.ts                         # conversaciones registradas
bun bin/list.ts --restore               # terminal=open, cualquier organización
bun bin/list.ts --db /ruta/prueba.db     # lectura exclusivamente read-only
```

La ruta por defecto respeta `XDG_DATA_HOME`, y en su ausencia usa
`~/.local/share/opencode/opencode.db`. No crea una DB si no existe, no abre
terminales ni restaura sesiones por sí mismo.


Para ocultar sesiones de trabajos automáticos en el listado de `st`, crea un archivo
`.st-ignore` en su directorio de ejecución o en un padre. Se aplica también a
sesiones históricas, subcarpetas y alias mediante symlinks, incluso con `--all`.
No modifica ni elimina sesiones; la recuperación conserva su catálogo completo.
Eliminar el marcador vuelve a mostrarlas.

### Listado `st`

El alias de Bash y `~/.local/bin/st` apuntan a `bin/st` de este plugin:

```sh
st                          # selector: directorio actual y descendientes
st --all                    # todos los proyectos
st --project ~/projects/foo
st --restore                # terminal=open, incluso tras un cierre abrupto
st --list --all             # tabla sin selector
st --json --all             # salida estructurada de ambos clientes
st --db /ruta/opencode.db --list  # sólo esa base OpenCode
st --db /ruta/opencode.db --codex-db /ruta/state_5.sqlite --list
```

Sin `--all`, incluye el directorio elegido y todos sus subdirectorios, también
cuando OpenCode registró una ruta equivalente a través de un enlace simbólico.
Conserva el historial de subdirectorios eliminados y no incluye carpetas
hermanas sólo por compartir el prefijo del nombre.

Muestra actividad viva, intención de terminal, organización, última actividad,
título, ruta de proyecto y **cliente como última columna**. Ordena `open`, `archived`, `stash` (guardado como
`stashed`), y dentro de cada grupo por la fecha
de actualización del cliente. Incluye las conversaciones principales de
ambas DB nativas, aunque aún no hayan pasado por el tracker, salvo las entradas
Codex confirmadas como vacías. En estas conversaciones sin tracker, terminal vacía
indica que no hay intención guardada; no se inventa un cierre.
En actividad, una celda vacía significa que no hay una observación viva válida; una terminal
guardada como `open` no se presenta como `working` por ello. `--restore` sólo
selecciona intenciones `open` guardadas por el tracker. Los subagentes quedan fuera.
Actividad y terminal ocupan un carácter cada una: `▶` trabajando, `■` parada,
`?` pregunta o aprobación pendiente; `●` azul claro indica terminal abierta.
Las terminales cerradas y las que no tienen intención guardada se muestran vacías,
manteniendo distintos sus estados internos. Se conservan los colores de actividad y los nombres
de organización. En `--list`, las cabeceras de los iconos son `A` y `T`.
Cada conversación ocupa siempre una línea y las columnas se ajustan al cambiar
el ancho de la terminal. Actividad, organización y terminal se centran en sus
columnas; título y directorio conservan el principio y terminan en `...` cuando
no caben. La selección se mantiene al redimensionar.

El listado normal de `st`, `--list` y `--json` oculta las sesiones Codex sin
mensajes, título, nombre elegido ni contenido útil. Al enviar el primer mensaje
aparecen en la siguiente actualización; también se conservan las renombradas y
las que contienen comandos `!`, aunque no hayan consumido tokens. No se borra
ninguna conversación. `--restore`, el modo `p` y su selector por directorio
conservan todas las intenciones `terminal=open`, incluidas las guardadas con
`!keep`. Este filtro no cambia Polybar, Mod+p, los comandos de cierre ni
`ws-restore`; las prioridades se calculan con el catálogo completo.

En Claude, `/rename` no dispara ningún hook, así que el título guardado en el
tracker puede quedarse atrás. Al listar, `st` lee el último `custom-title` del
final del `.jsonl` principal de cada conversación y lo muestra si difiere; no
reescribe la base ni afecta a Polybar, Mod+p ni `ws-restore`.

La comprobación de vacío usa metadatos de `state_5.sqlite` y el índice paginado
`thread_history_1.sqlite` adyacente. Sólo oculta si no hay elementos de historial
y la proyección alcanza exactamente el tamaño del rollout; no lee sus textos
ni las transcripciones. Si falta información, el índice va retrasado o el
formato no es compatible, mantiene visible la conversación. No utiliza
`has_user_event`, que puede seguir a cero en conversaciones con mensajes.

La fecha usa el mismo formato local del selector original. La carga inicial sólo
lee el catálogo; las fechas exactas se calculan para las filas visibles en un
proceso auxiliar, sin bloquear el teclado ni recorrer todo el historial al abrir.
`--list` y `--json` calculan las fechas de todas las filas solicitadas, por lo que
un listado global puede tardar más. En Codex se utiliza la fecha nativa de
recencia/actualización; no se recorren sus transcripciones. No hay caché persistente de fechas.

Teclas:

- Flechas o `j/k`, `g/G`: navegar.
- `/`: buscar palabras en cualquier orden entre título, ruta, ID y cliente, sin distinguir
  acentos. `Enter` termina la edición conservando coincidencias para navegar y usar
  atajos; otro `Enter` abre. `Esc` limpia la búsqueda y vuelve al principio.
- `a`: alternar todos/directorio actual; `r`: refrescar, incluyendo las fechas.
  Ambos limpian la búsqueda. `q` o `Ctrl+C`: salir.
- `Tab`: `open → archived → stash → open`, sin cambiar la intención de terminal.
  Actualiza estado y color en el sitio, conservando la posición y los separadores
  aunque lleguen notificaciones del cambio. `r` o cambiar de vista vuelve a agrupar
  por los estados actuales.
- `p`: prioridades globales con **una fila por directorio con terminales abiertas**,
  incluyendo intenciones conservadas tras un apagón. Si sólo hay una conversación,
  muestra su título; si hay varias, su número. Incluye ambos clientes sin excluir
  por organización. `Alt+k/↑` suma 1 y `Alt+j/↓` resta 1 a la prioridad del
  directorio seleccionado, con mínimo 0 y sin límite ligado al número de
  directorios. No modifica otras prioridades ni elimina huecos o empates:
  puedes subir de 5 a 6 o 7 dejando intacto otro directorio con 9. Así puedes
  reservar niveles para otras ideas, incluidas las que retomes más adelante.
  `Enter` abre la conversación única o permite elegir entre las terminales abiertas
  de ese directorio exacto; `Esc` vuelve al grupo. En la vista de directorios,
  `Tab` y `o` no actúan sobre una conversación arbitraria. `p` o `Esc` sale del modo.
- `Enter`: reanudar directamente en el proyecto de la sesión, sin confirmación. Si
  su directorio ya no existe (p. ej. un worktree borrado), abre en el ancestro
  existente más cercano; Codex pregunta entonces qué directorio usar.
- `o`: en OpenCode, trasladar la asociación nativa al directorio actual y abrir allí. El
  destino debe ser un proyecto ya registrado en OpenCode. Si la conversación
  tiene un proceso vivo detectado, debe cerrarse antes de trasladarla. Se guarda
  una copia privada de su fila original junto a la DB, en `session-move-backups/`;
  los mensajes y herramientas conservan sus IDs y contenido. En Codex reanuda
  desde el directorio actual sin tocar el catálogo: Codex ofrece usar el directorio
  actual y lo adopta (sirve también si el original ya no existe). En Claude muestra
  que el traslado no está soportado y permite continuar en el selector.
- `f`: en Claude, bifurcar la conversación como el alias `fk`: abre en su directorio
  `claude --resume ID --fork-session --name "<título> (fork)"`. La copia es una
  conversación nueva desde que envías el primer mensaje; la original no cambia. En
  OpenCode y Codex muestra que no está soportado y permite continuar en el selector.

El wrapper restaura la terminal antes de lanzar `op --session ID` con el perfil
personal o `codex-tracked resume --yolo ID`, según la conversación. Si la DB nativa
de Codex indica el proveedor `ollama` o `lmstudio`, la columna CLIENT muestra
`Local` y `st` reanuda con `--oss --local-provider` y el mismo `--model`. Si falta
el modelo, rechaza la apertura para evitar cambiar de proveedor. El alias
`loc` inicia Codex con Ollama y `qwen3-loc:14b`, acepta los demás argumentos de Codex
y deja la conversación visible en `st` como `Local`. Codex requiere Ollama 0.13.4
o posterior y el modelo descargado para usarlo. Tanto `st` como
`ws-restore` reanudan Codex en modo YOLO, sin sandbox ni aprobaciones. El wrapper
conserva `--no-daemon` y la restauración de la terminal. Los colores de organización son verde para `open`, tenue para
`archived` y azul para `stash`. La ruta abrevia HOME como `~` y destaca el
directorio actual. Los separadores y contadores muestran grupos, resultados y
filas fuera de pantalla. No se muestra columna de slot.
Los títulos Codex conservan el color de identidad de Codex 0.163.0 con el tema
oscuro predeterminado Catppuccin Mocha: hash FNV-1a de 64 bits del UUID y los 14
acentos en el orden de two-face 0.5.1. También se aplica en prioridades cuando
el directorio tiene una sola conversación. La selección conserva el color y las
archivadas lo atenúan; la salida sin color sigue siendo texto plano. Los temas
Codex alternativos o claros no se sincronizan automáticamente.
La vista interactiva conserva la presentación del selector antiguo: `Sessions
for …` o `All sessions`, atajos arriba con las teclas destacadas, búsqueda junto
a la cabecera y un contador sencillo al pie. Los indicadores `↑/↓ … more` sólo
aparecen si hay sesiones fuera de pantalla. Los atajos se distribuyen en varias
líneas cuando el ancho lo exige.

Mientras está abierto, el selector sigue eventos de snapshots, procesos y
ubicación; conserva la selección al actualizar. `r` también recoge cambios
hechos en la DB por herramientas externas al tracker. No sondea por tiempo ni
consulta SQLite por cada token escrito por OpenCode. Con salida redirigida o
sin TTY usa automáticamente la tabla, sin intentar abrir una sesión.

`--codex-db` sirve para consultar o diagnosticar una base alternativa. Si difiere
de la que usaría Codex con el entorno actual, `st` rechaza abrirla para no reanudar
otra conversación por error. Para trabajar con ese almacén, configurar también
`CODEX_SQLITE_HOME` para Codex y el tracker; los enlaces equivalentes a la misma
DB se aceptan. `--db` explícito aísla OpenCode salvo que se añada `--codex-db`.

`--list` y `--json` son de sólo lectura. También siguen disponibles
`/tracker-open`, `/stash` y `/archive` dentro de OpenCode; los dos últimos también
terminan el proceso tras guardar organización y cierre de terminal. No hay
subcomandos `st open/close/stash`. Para usar el alias nuevo en una shell ya
abierta, ejecutar `source ~/.bash_aliases`.

### Salto de i3 con `Mod+p`

`system/i3/oc-jump-next.sh` usa `bin/jump.ts`, ambas DB nativas y los snapshots del tracker.
Excluye la conversación enfocada y exige proceso del cliente, Kitty y ventana X11 vivos.
Conserva la regla antigua confirmada: `asking → stopped → working → desconocido`,
prioridad compartida del directorio descendente dentro de cada grupo; entre paradas empatadas, actualización
más antigua y finalmente ID. No excluye por organización ni intención de terminal.
Sin candidato muestra una notificación; un error de lectura se distingue de una
lista vacía. El salto enfoca el monitor, sincroniza el slot lógico entre monitores
y enfoca la ventana.

Consultar o seguir la vista para Polybar:

```sh
bun bin/polybar.ts --once
bun bin/polybar.ts
```

Salida de ejemplo: `{"3":{"activity":"working","degraded":false}}`.
El módulo activo `i3-d9` consume directamente este stream y traduce
`working/stopped/asking` a sus colores rojo/verde/ámbar. Polybar no pinta
`activity=null` ni `degraded`: ese slot conserva su último color conocido y, si
no tenía ninguno, queda sin indicador. No se escribe un segundo
snapshot agregado ni se añade un servicio: el lector vive con el módulo de
Polybar y se reinicia si termina; primero se retiran sus indicadores antiguos.
Un stream silencioso es normal y no se reinicia por tiempo. Requiere Linux con
`pidfd_open`, Python 3.9 o posterior, i3, Kitty, `xdotool` y `XDG_RUNTIME_DIR`.
`--runtime-dir DIRECTORY` selecciona explícitamente el directorio de snapshots.

## Alcance y validación

Las pruebas usan SQLite temporal, el SDK real con fetch simulado, el keymap real
con renderer de prueba, y árboles i3/procesos simulados. No ejecutan comandos
contra la sesión gráfica ni abren la DB personal. Cubren pérdidas abruptas,
cierre confirmado, hijos, forks, fallos de API, lecturas tardías, procesos
reutilizados, movimientos de slot, publicaciones atómicas y notificaciones de
salida de procesos temporales creados por los propios tests.

La revisión de tipos y los tests no sustituyen una prueba visual cargando el
plugin en una TUI. OpenCode sólo carga esta configuración al arrancar una nueva
TUI; las conversaciones existentes no se reinician automáticamente.

Para OpenCode 2 habrá que adaptar la entrada TUI y `lib/source.ts`. El SDK
`@opencode-ai/sdk/v2` usado aquí es el cliente de la API actual de OpenCode 1;
el nombre de ese export no significa compatibilidad con el motor nuevo.
Las lecturas nativas viven en `lib/catalog.ts`, `lib/metadata-view.ts` y
`lib/recovery.ts`; las mutaciones del selector, en `lib/actions.ts`. Esos
adaptadores deberán revisarse si cambia el esquema nativo.

## Claude Code

Claude Code dispone de adaptador por hooks, metadata local privada, comandos
`archive`/`stash`/`keep`, listado `st`, prioridades e integración de escritorio.
Ver [instalación, estados y límites](claude.md).

## Núcleo compartido y adaptadores

OpenCode, Codex y Claude usan el mismo núcleo de estados, prioridades, snapshots,
identidad de procesos y presentación. Cada adaptador conserva únicamente sus
contratos nativos de eventos y persistencia. Ver [arquitectura y límites](architecture.md).
