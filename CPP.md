# C++20 desde `ets-ir-2`

El emisor `compiler/backend/cpp/generator.ts` consume exclusivamente el IR nativo
verificado y no reconstruye un AST. Va dentro de `etsc`, que no ejecuta Node.

```sh
etsc run examples/hello.ts -o build/hello-ir.cpp
# Entrada alternativa: JSON de un productor nativo de confianza ya verificado.
etsc --from-ir build/project.ir.json -o build/app-ir.cpp
npm run test:bootstrap:ir:cpp
```

`--cxx` selecciona el compilador y `--help`
documenta los argumentos. Una capacidad no implementada produce
`IR_CPP_UNSUPPORTED`, con archivo/offset cuando hay procedencia. El emisor
termina antes de escribir el resultado; no deja C++ parcial al fallar.
`success:true` es un requisito del productor, no una firma criptográfica: los
chequeos estructurales de esta frontera no sustituyen al verificador nativo ni
convierten `--from-ir` en un deserializador para entradas hostiles.

API pública del backend:

```ts
const { cpp, headers, runtimeBackends, capabilities } = generateCppFromIr(project);
```

## Interfaces y HTTP

El productor publica `methods`/`methodTypes` en las shapes y una tabla
`dispatches` con la interfaz, tipo concreto, nombre, firma y función IR de cada
implementación. `interfaceCall` usa estos IDs; el backend no vuelve al AST ni
resuelve métodos por nombres de clases. El verificador comprueba destinos,
receptores, firmas y cobertura de cada llamada. Los métodos genéricos se
especializan por firma de llamada; el checker compara sus parámetros genéricos
por equivalencia de nombres ligados, conservando sus restricciones.

La representación C++ es una variante cerrada de boxes de los tipos concretos
que realmente se convierten a cada interfaz. Los boxes copian su contenido por
valor, permiten containers recursivos y no convierten owners en shared pointers.
Se conservan métodos, campos de representación uniforme, intersecciones,
arrays heterogéneos, conversiones entre interfaces y clases genéricas. Las
reglas conservadoras de efectos/préstamos del frontend siguen vigentes:
un `E4104` no se transforma en una autorización para invocar efectos opacos.
Tampoco se permite borrar ownership al convertir un recurso a una interfaz
que el frontend declara copiable.

HTTP reutiliza `ets_http_httplib.hpp` por defecto y `ets_http_drogon.hpp` al importar
`estatic:http/drogon`. Se usa un solo wrapper por unidad generada. Ambos admiten registro de rutas, parámetros, headers,
consulta de request, respuestas encadenadas y `listen(port)`/`listen(host,port)`.
`Server` es move-only en el contrato nativo y se presta para invocar sus métodos.
Los adapters retienen el callback por valor y pasan vistas de Request/Response
válidas durante el handler síncrono; no duplican peticiones ni respuestas.

`http.get/post` reutiliza el cliente async de libcurl, con `Task<Result<...>>`,
status, body y headers. La creación fallida de un handle produce `Result::failure`
sin exigir excepciones de C++. Se preserva la diferencia existente de queries:
httplib URL-decodea y Drogon consulta el texto crudo. Las pruebas HTTP ejercitan
ambos comportamientos reales en loopback, no un sustituto del runtime.

El [driver `etsc`](../CLI.md) conecta el recorrido completo:

```sh
etsc run examples/interface.ts
etsc build examples/express-style-server.ts
etsc run --config estatic.config.json
```

## Reutilización

El backend usa los servicios del runtime (`ets_runtime.hpp`, `ets_string.hpp`,
`ets_collections.hpp`, `ets_optional.hpp`, `ets_async.hpp`, `ets_file.hpp`…) y
`ets::Task`/`syncWait` sobre libuv.

`runtime/ets_ir.hpp` sólo adapta almacenamiento, flags de inicialización y
operaciones numéricas del IR. No implementa otro scheduler, filesystem ni
biblioteca de colecciones. `Slot<T>` utiliza `std::optional<T>` para soportar
valores sin constructor por defecto y no asignables, como `Task<T>`. Los campos
son slots independientes: mover un campo no destruye sus hermanos y el drop
posterior sólo destruye subobjetos vivos. Los índices y préstamos son vistas
sin ownership. `boolean[]` usa un bool direccionable en lugar del proxy de
`std::vector<bool>`, para preservar `ref<boolean>`.

Las variables y temporales de una función usan `Local<T>`, y los campos de clases e
interfaces, `Field<T>`: guardan un tipo trivial (escalares, punteros y structs de
ellos) tal cual, sin esa marca, porque el verificador y el checker garantizan que se
escribe antes de leerse. El resto se comporta como `Slot<T>`.

## Recorrido soportado

CFG por bloques y saltos; escalares y enteros exactos de 64 bits; promociones,
conversión y wrapping entero sin overflow con signo de C++; agregados, clases,
campos, constructores, métodos resueltos, genéricos especializados, defaults,
closures, capturas por valor/referencia y llamadas indirectas (directas si se
conoce la closure, véase `direct-calls.ts`); Optional/Result,
variantes y sum types; bucles, switch, match y cortocircuito; moves parciales,
préstamos y limpieza; async, await y for-await; inicialización y finalización
de módulos. Los contratos runtime soportados usan sus implementaciones originales.

El frame físico de una función async es la corutina C++. Sus parámetros se
transportan antes del arranque diferido, y sus slots se destruyen al cancelar
por destrucción del handle, incluso antes del primer resume. Las continuaciones
normales siguen el CFG del IR. El cancelador/event loop es el del runtime;
este backend no añade cancelación dura de I/O ni ejecución paralela.
`drainDetached()` termina las tareas que el loop posee (spawn y perdedoras de
race) usando `runOne()`. No llama al loop permanente `run()` después de un await
normal ni deja las tareas desacopladas sin ejecutar al terminar main.

Los helpers Optional/Result reciben sus conversiones de argumento en el IR,
incluida la creación explícita de owners. `Optional.value()` tiene sobrecargas
por categoría de valor, equivalentes a las de `Result.value()`, para extraer un
payload propietario de un contenedor consumido.

## Límites explícitos

- `@cpp_name`, `@cpp_type`, `cpp_header`, `cpp_link` y `cpp_include` (ABI externa)
  se rechazan con `ABI externo no implementado`.
- Las capacidades runtime sin binding explícito, como `io_uring`, se rechazan.
  La existencia de una API en el frontend no demuestra por sí sola su soporte.

## Dependencias y verificación

GCC/Clang C++20. Los programas síncronos básicos no enlazan libuv. Async,
Result y archivos usan las dependencias habituales del runtime. El adaptador
prefiere `build/libs/libuv/{include,lib/libuv.a}` y utiliza `-luv` si no existe
esa instalación local. TLS y curl requieren además sus bibliotecas cuando se
seleccionan. No se instalan paquetes del sistema implícitamente.

Las pruebas generan IR nativo, emiten C++, compilan y ejecutan el binario,
comparando stdout. Comprueban determinismo, callbacks, parámetros prestados,
slots booleanos, owners, async, módulos y rechazos.
La prueba de ASan/UBSan activa LeakSanitizer normalmente. En entornos sin `/proc`
o con ptrace puede repetirse con `ESTATIC_TEST_DISABLE_LSAN=1`: esto desactiva
sólo el comprobador de fugas dentro de ese binario de pruebas. No modifica el
C++ entregado por el backend ni demuestra ausencia de fugas.

## Pruebas

```sh
npm run test:bootstrap:ir
npm run test:bootstrap:ir:cpp
```
