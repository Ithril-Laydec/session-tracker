# Arquitectura

Session tracker es un plugin TUI de OpenCode y varios consumidores de su estado.
La base nativa de OpenCode es la única autoridad persistente de las conversaciones.

```text
OpenCode TUI ── eventos/API ── source + tracker ── session.metadata
                                    │
                                    └── snapshot JSON descartable
                                                  │
                  DB nativa + procesos + i3/X11 ────┤
                                                  ├── st
                                                  ├── Polybar
                                                  ├── Mod+p
                                                  └── captura/restauración del escritorio
```

## Escrituras duraderas

- `lib/model.ts` define organización, intención de terminal y actividad. La clave
  `ithril.session-tracker-v2` conserva el esquema de la implementación promovida.
- `lib/source.ts` adapta la API actual de OpenCode; `lib/tracker.ts` serializa
  cambios de metadata y resuelve la conversación principal.
- `tui.ts` registra comandos y eventos, observa la ruta visible y publica cambios.
  Los cierres explícitos esperan a confirmar la escritura antes de salir.
- `lib/catalog.ts` y `lib/metadata-view.ts` leen la DB nativa.
  `lib/actions.ts` cambia organización, prioridad o directorio en transacciones.
- `lib/recovery.ts` conserva perfil y última posición para `ws-restore`, cuya
  implementación pertenece a `system/session-restore` en dotfiles.

La metadata no almacena presencia física. `terminal=open` es la intención de
retomar la conversación y sobrevive apagones. Actividad, proceso y ubicación
actual son observaciones vivas. Los hijos no se agregan al estado de actividad de
su conversación principal.

## Observación y consumidores

`lib/snapshot.ts` publica mediante reemplazo atómico en
`$XDG_RUNTIME_DIR/opencode-session-tracker-v2`. Ese nombre se mantiene para que los
consumidores actuales lean las sesiones que ya estaban abiertas. Los snapshots
son descartables y no contienen transcripciones.

`lib/desktop.ts` comprueba boot ID, PID y tiempo de inicio, relaciona Kitty con su
ventana X11 y calcula el slot desde el workspace de i3. `lib/process-watch.ts` y
`bin/watch-processes.py` reciben salidas de procesos mediante `pidfd` de Linux.

`bin/polybar.ts` combina snapshots, cambios de catálogo, salida de procesos y
eventos i3. Los cambios de foco se reflejan inmediatamente. Las consultas que se
solapan se agrupan sin añadir un retardo y los fallos generan reintentos acotados.
No hay sondeos periódicos en reposo.

`bin/st.ts` usa `lib/listing.ts` para construir el catálogo y `lib/st-ui.ts` para
el selector. `bin/st` restaura la terminal y entrega la sesión al launcher de
OpenCode. `bin/jump.ts` aplica la selección de `Mod+p`; el wrapper de i3 realiza
el cambio de monitor y slot.

## Compatibilidad

Las dependencias TUI/SDK están fijadas para OpenCode 1.18.32. El export
`@opencode-ai/sdk/v2` es la API de esa versión, no una garantía de compatibilidad
con el motor OpenCode 2. Un cambio de host debe revisar la entrada TUI, el
adaptador SDK y las lecturas/mutaciones del esquema nativo.

Los tests usan DB temporales, puertos de escritorio simulados y procesos de
prueba; nunca necesitan mover ventanas de la sesión real.
