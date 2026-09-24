# Session tracker v2

Plugin TUI para **OpenCode 1.18.32**. «v2» es la versión de nuestro tracker,
no una afirmación de compatibilidad con el nuevo motor OpenCode 2.
No requiere un daemon de tracking ni una segunda base de datos. Está conectado
al perfil personal y al módulo `i3-d9` de Polybar.

El código vive en `v2/` del repositorio `opencode-session-tracker`, junto al
plugin original. En dotfiles, `ai/opencode-plugins/session-tracker-v2` es un
enlace relativo a `session-tracker/v2`, que conserva las rutas de configuración.

## Contrato de estados

| Eje | Valores | Autoridad |
| --- | --- | --- |
| Organización | `open`, `archived`, `stashed` | Acción explícita, persistida en `session.metadata` |
| Terminal | `open`, `closed` | Intención persistida de continuar la conversación |
| Actividad | `working`, `stopped`, `asking` | Estado vivo de la conversación principal |

Abrir una conversación principal en la TUI guarda `terminal=open`. Salir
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
ninguna conversación. Esta primera prueba presupone una TUI por conversación.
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

## Persistencia y lectura

La TUI guarda sus cambios mediante `api.client.session.update`. El selector `st`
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
    "recovery": {
      "profile": "personal",
      "placement": { "slot": 3, "output": "HDMI-A-0", "monitorIndex": 0 }
    }
  }
}
```

`sessionID` evita heredar una terminal abierta al crear un fork: OpenCode copia
metadata. Se rechazan esquemas desconocidos en vez de sobrescribirlos. `priority`
es opcional y vale cero por defecto. `terminal` puede estar ausente cuando `st`
organiza una conversación que todavía no ha abierto el plugin; eso se muestra
como `—`, sin inventar un cierre. El ciclo de organización no toca ese campo.
Las consultas y publicaciones no escriben metadata. Los cambios de `st` en
organización y prioridad tampoco alteran la fecha de actividad; ésta se obtiene
de mensajes y herramientas de la conversación principal.

`/archive` guarda `archived` y `terminal=closed`; `/stash` guarda `stashed` y
`terminal=closed`. Cada comando hace una sola escritura y, después de confirmarla,
invoca la salida global de OpenCode para terminar el proceso. Si falla, conserva
la TUI abierta y permite reintentar. `/tracker-open` cambia la organización a
`open` sin salir; `Tab` en `st` tampoco cierra procesos. Son estados de este
tracker; no modifican el archivado nativo de OpenCode en esta prueba. La ruta
nativa de desarchivado necesita validación aparte.

Cada TUI serializa sus mutaciones y relee metadata antes de escribir. La API
reemplaza el objeto completo y no ofrece compare-and-swap: esto no garantiza
exclusión frente a otra TUI o plugin que escriba simultáneamente. Las operaciones
tienen un plazo de dos segundos y el cliente no repite internamente la petición;
un timeout no puede garantizar que el servidor no termine una escritura ya
recibida. Los reintentos de lectura vuelven a comprobar la intención guardada
antes de intentar marcar una conversación como abierta.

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
DB nativa, sin otra base de datos para las conversaciones. Las ubicaciones de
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
OpenCode: metadata + estado vivo → plugin TUI → snapshot descartable
                                                  ↓
                                     lector i3/X11 → JSON por slot
```

El lector:

- Repinta el foco azul inmediatamente al cambiar de workspace, reutilizando la
  última vista de actividad en memoria, sin esperar a consultar el tracker.
- Recalcula estados y ubicación al cambiar el snapshot o la distribución de
  ventanas/workspaces, sin retardo artificial. Si llegan eventos durante una
  consulta, los agrupa en una única consulta posterior.
- Mantiene una suscripción `i3-msg -m -t subscribe` y la reconecta si se interrumpe.
- Vigila la creación y sustitución del directorio de snapshots, incluso si todavía
  no existe al arrancar Polybar.
- Valida boot ID, PID y tiempo de inicio. Usa `pidfd` de Linux para recibir la salida
  de los procesos, incluyendo un crash de OpenCode que deje Kitty abierto. Un
  auxiliar Python por lector espera esos eventos del kernel sin consultar procesos
  periódicamente; muere con el lector y no requiere un servicio del sistema.
- Una conversación sin cambios no caduca por tiempo. La ausencia de eventos no
  implica que el proceso haya terminado.
- Resuelve ventanas X11 con `xdotool search --pid KITTY_PID` y su ubicación
  actual en `i3 get_tree`; no confunde el ID interno de kitty ni `node.pid`.
- Obtiene el slot con `((workspace - 1) % 10) + 1` y agrega **conversaciones
  principales distintas** con prioridad `asking > working > stopped`.
- Sólo muestra conversaciones con organización y terminal `open`.
- Relee esos dos estados de la DB nativa para las sesiones con snapshot. Los
  cambios de `st` publican únicamente una señal `catalog.changed` en el runtime;
  despierta las suscripciones existentes sin sondear ni duplicar estados. Esto
  permite reflejar `Tab` aunque la TUI abierta conserve un snapshot anterior.
- Si un proceso Kitty posee ventanas en slots distintos, omite la asignación
  ambigua. Esta prueba no resuelve pestañas/ventanas múltiples del mismo proceso.

Al morir el proceso se retira su indicador vivo; `terminal=open` sigue guardado
para consultar qué recuperar. La hibernación no altera metadata ni invalida una
observación por su edad. Los eventos pendientes y las reconexiones reconstruyen
la vista; el hook de hibernación existente también relanza Polybar al volver.
Sólo se programan reintentos después de un error real, con espera entre intentos;
en reposo no hay consultas ni repintados periódicos.

## Probar

```sh
cd ~/.dotfiles/ai/opencode-plugins/session-tracker-v2
bun install --frozen-lockfile
bun test
bun run typecheck
```

El perfil personal ya incluye esta entrada en `tui.json`, en lugar del gestor
de prioridades legacy. El symlink de auto-discovery del antiguo tracker servidor
se ha retirado de ese perfil. Para cargar el nuevo en otro perfil de prueba,
añadir esta entrada al array `plugin`, conservando las entradas existentes:

```json
{
  "plugin": [
    "file:///home/ithril/.dotfiles/ai/opencode-plugins/session-tracker-v2/tui.ts"
  ]
}
```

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

### Listado `st`

El alias de Bash y `~/.local/bin/st` apuntan a `bin/st` de este plugin:

```sh
st                          # selector: directorio actual y descendientes
st --all                    # todos los proyectos
st --project ~/projects/foo
st --restore                # terminal=open, incluso tras un cierre abrupto
st --list --all             # tabla sin selector
st --json --all             # salida estructurada
```

Sin `--all`, incluye el directorio elegido y todos sus subdirectorios, también
cuando OpenCode registró una ruta equivalente a través de un enlace simbólico.
Conserva el historial de subdirectorios eliminados y no incluye carpetas
hermanas sólo por compartir el prefijo del nombre.

Muestra actividad viva, intención de terminal, organización, última actividad,
título y ruta de proyecto. Ordena `open`, `archived`, `stash` (guardado como
`stashed`), y dentro de cada grupo por la fecha
de actualización de OpenCode. Incluye todas las conversaciones principales de la
DB nativa, aunque aún no hayan pasado por v2. En estas, terminal `—` indica que
no hay intención guardada; no se inventa un cierre ni se importa el estado legacy.
En actividad, `—` significa que no hay una observación viva válida; una terminal
guardada como `open` no se presenta como `working` por ello. `--restore` sólo
selecciona intenciones `open` guardadas por v2. Los subagentes quedan fuera.
Actividad y terminal ocupan un carácter cada una: `▶` trabajando, `■` parada,
`?` pregunta o aprobación pendiente; `●` terminal abierta y `○` cerrada. `—`
indica estado desconocido. Se conservan los colores de actividad y los nombres
de organización. En `--list`, las cabeceras de los iconos son `A` y `T`.
Cada conversación ocupa siempre una línea y las columnas se ajustan al cambiar
el ancho de la terminal. Actividad, organización y terminal se centran en sus
columnas; título y directorio conservan el principio y terminan en `...` cuando
no caben. La selección se mantiene al redimensionar.

La fecha usa el mismo formato local del selector original. La carga inicial sólo
lee el catálogo; las fechas exactas se calculan para las filas visibles en un
proceso auxiliar, sin bloquear el teclado ni recorrer todo el historial al abrir.
`--list` y `--json` calculan las fechas de todas las filas solicitadas, por lo que
un listado global puede tardar más. No hay caché persistente de fechas.

Teclas:

- Flechas o `j/k`, `g/G`: navegar.
- `/`: buscar palabras en cualquier orden entre título, ruta e ID, sin distinguir
  acentos. `Enter` termina la edición conservando coincidencias para navegar y usar
  atajos; otro `Enter` abre. `Esc` limpia la búsqueda y vuelve al principio.
- `a`: alternar todos/directorio actual; `r`: refrescar, incluyendo las fechas.
  Ambos limpian la búsqueda. `q` o `Ctrl+C`: salir.
- `Tab`: `open → archived → stash → open`, sin cambiar la intención de terminal.
  Actualiza estado y color en el sitio, conservando la posición y los separadores
  aunque lleguen notificaciones del cambio. `r` o cambiar de vista vuelve a agrupar
  por los estados actuales.
- `p`: prioridades globales de conversaciones `open`, con terminal abierta y
  proceso vivo. `Alt+j/k` o `Alt+↓/↑` mueve la seleccionada un puesto, resolviendo
  empates; `p` o `Esc` vuelve al listado. La prioridad queda en metadata nativa.
- `Enter`: reanudar directamente en el proyecto de la sesión, sin confirmación.
- `o`: trasladar la asociación nativa al directorio actual y abrir allí. El
  destino debe ser un proyecto ya registrado en OpenCode. Si la conversación
  tiene un proceso vivo detectado, debe cerrarse antes de trasladarla. Se guarda
  una copia privada de su fila original junto a la DB, en `session-move-backups/`;
  los mensajes y herramientas conservan sus IDs y contenido.

El wrapper restaura la terminal antes de lanzar `op --session ID` con el perfil
personal. Los colores de organización son verde para `open`, tenue para
`archived` y azul para `stash`. La ruta abrevia HOME como `~` y destaca el
directorio actual. Los separadores y contadores muestran grupos, resultados y
filas fuera de pantalla. No se muestra columna de slot.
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

`--list` y `--json` son de sólo lectura. También siguen disponibles
`/tracker-open`, `/stash` y `/archive` dentro de OpenCode; los dos últimos también
terminan el proceso tras guardar organización y cierre de terminal. No hay
subcomandos `st open/close/stash`. Para usar el alias nuevo en una shell ya
abierta, ejecutar `source ~/.bash_aliases`.

### Migración del histórico de `st`

`bin/migrate-lifecycle.ts` importa una sola vez la organización guardada por el
`st` antiguo en `session-reconciler.db`, tabla `intent_session`. La base anterior
`session-tracker.db` ya no es autoritativa y no se usa. Incluye todos los proyectos
y perfiles, únicamente conversaciones principales presentes en la DB nativa.
Convierte `open/reopen → open`, `closed → archived` y `stash → stashed`.

```sh
bun bin/migrate-lifecycle.ts          # vista previa sin escrituras
bun bin/migrate-lifecycle.ts --apply  # aplicar la importación explícita
```

Admite `--db RUTA` y `--source RUTA`. En las coincidencias prevalece la
organización antigua; se conservan terminal, prioridades, otros metadatos,
fechas e historial. Las conversaciones sin intención de terminal siguen sin
ella. No importa hijos ni recrea sesiones borradas. Los metadatos incompatibles
abortan la operación completa.

Antes de escribir, guarda los metadatos originales y propuestos en un JSON
privado (0600) en `lifecycle-migration-backups/`, junto a la DB nativa. Aplica
todos los cambios en una transacción y notifica al listado y a Polybar.
Repetir sin cambios resulta en cero escrituras. Es una importación manual,
sin sincronización permanente: volver a aplicarla después de organizar sesiones
en v2 impondría otra vez los estados antiguos.

### Salto de i3 con `Mod+p`

`system/i3/oc-jump-next.sh` usa `bin/jump.ts`, la DB nativa y los snapshots v2.
Excluye la ventana enfocada y exige proceso OpenCode, Kitty y ventana X11 vivos.
Conserva la regla antigua confirmada: `asking → stopped → working → desconocido`,
prioridad descendente dentro de cada grupo; entre paradas empatadas, actualización
más antigua y finalmente ID. No excluye por organización ni intención de terminal.
Sin candidato muestra una notificación; un error de lectura se distingue de una
lista vacía. El salto enfoca el monitor, sincroniza el slot lógico entre monitores
y enfoca la ventana. No necesita el reconciliador legacy.

Consultar o seguir la vista para Polybar:

```sh
bun bin/polybar.ts --once
bun bin/polybar.ts
```

Salida de ejemplo: `{"3":{"activity":"working","degraded":false}}`.
El módulo activo `i3-d9` consume directamente este stream y traduce
`working/stopped/asking` a sus colores rojo/verde/ámbar. No se escribe un segundo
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

El reconciliador antiguo sigue activo para el perfil `gen`, `sessions-track` y
`op --continue`. `st`, `Mod+p` y la recuperación manual `ws-restore` usan v2.
El reconciliador no alimenta los indicadores de Polybar ni recibe las sesiones
v2 nuevas. La restauración automática legacy se ha retirado de dotfiles.

Para OpenCode 2 habrá que adaptar la entrada TUI y `lib/source.ts`. El SDK
`@opencode-ai/sdk/v2` usado aquí es el cliente de la API actual de OpenCode 1;
el nombre de ese export no significa compatibilidad con el motor nuevo.
Las lecturas nativas viven en `lib/catalog.ts`, `lib/metadata-view.ts` y
`lib/recovery.ts`; las mutaciones del selector, en `lib/actions.ts`. Esos
adaptadores deberán revisarse si cambia el esquema nativo.
