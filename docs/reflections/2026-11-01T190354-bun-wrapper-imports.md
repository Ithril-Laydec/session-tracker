# Imports explícitos cuando un wrapper comparte nombre con un módulo

- Kind: workflow
- Topic: bun-module-resolution
- Context: Refactor compartido de Session Tracker
- Likely authority: instrucciones de tests del proyecto

## Observation

Un ejecutable shell y un módulo TypeScript con el mismo basename pueden producir una resolución inesperada en Bun cuando el import omite la extensión.

## Evidence

El agente de Session Tracker informó de que un test que importaba `./tracker-command` resolvió el wrapper Bash en vez de `tracker-command.ts`, mostrando errores de sintaxis engañosos. El import se corrigió y la suite final pasó.

## Smallest improvement

Documentar que los tests y módulos deben usar la extensión `.ts` explícita cuando haya un wrapper homónimo.

## Expected prevention

Evitar diagnósticos de sintaxis que ocultan un error de resolución, especialmente al extraer entrypoints compartidos.

## Why deferred

El import actual está corregido. La propuesta es una instrucción preventiva para futuros wrappers, no un defecto pendiente.
