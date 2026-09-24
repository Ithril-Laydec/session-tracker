# Desarrollo

El código activo está en la raíz de este repositorio. Requiere Bun, Python 3.9 o
posterior y las dependencias fijadas en `bun.lock`.

```sh
bun install --frozen-lockfile
bun run test
bun run typecheck
```

Las pruebas de terminal usan Bash, Python, `script` y utilidades estándar de Linux.
Los tests aíslan SQLite, los procesos y el runtime en directorios temporales.
Las pruebas de integración de escritorio usan puertos simulados; no ejecutar
wrappers de i3 o restauradores contra el escritorio real al desarrollar.

Mantener las reglas siguientes:

- Organización e intención de terminal se guardan en la DB nativa. No introducir
  otra base de datos ni convertir una observación de presencia en estado duradero.
- Preservar metadata ajena, fechas e historial al escribir. Rechazar esquemas
  desconocidos antes de modificar una fila.
- Mantener `ithril.session-tracker-v2` y `opencode-session-tracker-v2` como nombres
  de compatibilidad. Renombrar el paquete no requiere migrar el estado.
- No imprimir en stdout/stderr desde el plugin TUI: corrompe el render del host.
- Separar efectos de la lógica que pueda probarse mediante puertos inyectados.
  Evitar `mock.module` para módulos con tests propios, porque afecta al proceso
  entero de Bun.
- Probar los fallos, cierres abruptos y eventos tardíos relevantes. No conectar
  los tests a la DB personal ni guardar credenciales, snapshots o runtime en git.

Una modificación de la integración TUI también necesita comprobación visual
en una conversación de prueba. La configuración del plugin se carga al abrir
una nueva TUI; no reiniciar conversaciones del usuario para ejecutar pruebas.
