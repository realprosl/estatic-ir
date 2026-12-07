# estatic-ir

Parte del compilador de [Estatic](https://github.com/realprosl/estatic_ts): se monta como submódulo en `compiler/ir`.
No se construye solo; depende de las capas inferiores de estatic_ts (véase `docs/repositories.md`).

## Versiones

La versión está en `package.json`. Cada PR fusionada en `main` sube un minor y crea el tag `vX.Y.Z`
(workflow `auto-version.yml`, el mismo sistema que estatic_ts). `estatic_ts` fija el commit exacto en su submódulo.
