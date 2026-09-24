# Changelog

## 2.0.0

La implementación probada bajo `v2/` pasa a ser el único Session tracker, en la
raíz del repositorio original.

- Estados de organización e intención de terminal en la DB nativa de OpenCode;
  actividad de la conversación principal observada por eventos.
- `st` con catálogo nativo, búsqueda, prioridades, organización y reanudación.
- Polybar y selección para `Mod+p` con snapshots descartables, i3/X11 y salida
  de procesos; sin sondeo periódico ni daemon de tracking.
- Perfil y posición de recuperación para la restauración manual `ws-restore`.
- Retirados el publisher anterior, el reconciliador Rust, la CLI RPC y el
  importador histórico ya ejecutado. Su código sigue disponible en git.

Las claves persistentes y el directorio de snapshots conservan su nombre con
`v2` para mantener estados e interoperar con sesiones abiertas. Esta promoción
no modifica las bases de datos del usuario. Compatibilidad probada con
OpenCode 1.18.32; el número 2.0.0 corresponde al tracker.
