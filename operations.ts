// Las operaciones del IR, una fila por operación (estatic_ts#511). Es la única lista: de
// ella salen los efectos que pone el lowering, las comprobaciones comunes del verificador
// y lo que admite un backend. Para añadir una operación, empieza aquí.
export class IrOperation {
  name: string;
  // Número de operandos; maximum -1 = sin límite.
  minimum: number; maximum: number;
  // "yes" siempre da un valor, "no" nunca, "maybe" salvo que el tipo sea void.
  result: string;
  // Lleva un lugar (place) / el índice de una función (callee) / un tipo aunque no dé valor.
  place: boolean; callee: boolean; typed: boolean;
  // Sobre su lugar: "", "read", "write" (lo modifica o lo vacía) o "borrow".
  access: string;
  // Efectos que se anotan en la instrucción.
  effects: string[];
  // Construye un valor sin leer ni escribir nada: sobra si nadie lo usa.
  pure: boolean;
  // Solo mira sus operandos: no los guarda ni los devuelve.
  inspects: boolean;
  constructor(name: string, minimum: number, maximum: number, result: string, traits: string, access: string, effects: string[]) {
    this.name = name; this.minimum = minimum; this.maximum = maximum; this.result = result; this.access = access; this.effects = effects;
    this.place = access != ""; this.callee = traits.includes("callee"); this.typed = !traits.includes("untyped"); this.pure = traits.includes("pure"); this.inspects = traits.includes("inspects");
  }
}
export const irOperations: rc<IrOperation>[] = [
  //               nombre          mín máx resultado rasgos     acceso   efectos
  // Lugares
  new IrOperation("load",           0,  0, "yes",   "",         "read",   ["read"]),
  new IrOperation("store",          1,  1, "no",    "untyped",  "write",  ["write","drop-previous"]),
  new IrOperation("move",           0,  0, "yes",   "",         "write",  ["transfer"]),
  new IrOperation("borrow",         0,  0, "yes",   "",         "borrow", ["borrow"]),
  new IrOperation("address",        0,  0, "yes",   "",         "borrow", ["borrow"]),
  // Celda nueva para una variable compartida con closures ("copy": con el valor que tenía).
  new IrOperation("cell",           0,  0, "no",    "untyped",  "write",  ["allocate"]),
  // La celda misma, para una closure que la comparte: no es un préstamo.
  new IrOperation("share",          0,  0, "yes",   "",         "read",   ["read"]),
  new IrOperation("dropRemaining",  0,  0, "no",    "untyped",  "write",  ["destroy"]),
  new IrOperation("iterator",       0,  0, "yes",   "",         "read",   []),
  new IrOperation("endBorrow",      0,  0, "no",    "untyped",  "",       []),
  // Valores
  new IrOperation("constant",       0,  0, "yes",   "pure",     "",       []),
  new IrOperation("convert",        1,  1, "yes",   "pure",     "",       []),
  new IrOperation("unary",          1,  1, "yes",   "inspects", "",       []),
  new IrOperation("binary",         2,  2, "yes",   "inspects", "",       []),
  new IrOperation("own",            1,  1, "yes",   "",         "",       ["allocate"]),
  new IrOperation("dropValue",      1,  1, "no",    "untyped",  "",       ["destroy"]),
  // Estructuras
  new IrOperation("aggregate",      0, -1, "yes",   "pure",     "",       []),
  new IrOperation("record",         0, -1, "yes",   "",         "",       []),
  new IrOperation("variant",        0, -1, "yes",   "",         "",       []),
  new IrOperation("emptyRecord",    0,  0, "yes",   "pure",     "",       []),
  new IrOperation("collection",     0,  1, "yes",   "",         "",       []),
  new IrOperation("property",       1,  1, "yes",   "inspects", "",       []),
  new IrOperation("extractIndex",   2,  2, "yes",   "",         "",       []),
  new IrOperation("none",           0,  0, "yes",   "pure",     "",       []),
  new IrOperation("some",           1,  1, "yes",   "pure",     "",       []),
  new IrOperation("result",         1,  1, "yes",   "",         "",       []),
  new IrOperation("isPresent",      1,  1, "yes",   "inspects", "",       []),
  new IrOperation("unwrap",         1,  1, "yes",   "",         "",       ["inspect"]),
  new IrOperation("typeTag",        0,  0, "yes",   "inspects", "",       []),
  new IrOperation("typeTest",       1,  1, "yes",   "inspects", "",       ["inspect"]),
  new IrOperation("iterHasNext",    1,  1, "yes",   "",         "",       []),
  new IrOperation("iterNext",       1,  1, "yes",   "",         "",       []),
  // Llamadas
  new IrOperation("call",           0, -1, "maybe", "callee",   "",       ["invoke"]),
  new IrOperation("callIndirect",   1, -1, "maybe", "",         "",       ["invoke"]),
  new IrOperation("interfaceCall",  1, -1, "maybe", "",         "",       ["invoke"]),
  new IrOperation("runtimeCall",    0, -1, "maybe", "",         "",       ["runtime"]),
  new IrOperation("intrinsic",      0, -1, "no",    "inspects", "",       []),
  new IrOperation("backendEscape",  0, -1, "no",    "callee",   "",       ["opaque","backend:cpp"]),
  new IrOperation("closure",        0, -1, "yes",   "callee pure", "",    []),
  // Async y generadores
  new IrOperation("taskCreate",     0, -1, "maybe", "callee",   "",       ["allocate","defer"]),
  new IrOperation("resume",         0,  0, "maybe", "",         "",       []),
  new IrOperation("dropFrame",      0,  0, "no",    "untyped",  "",       ["destroy"]),
  new IrOperation("yield",          1,  1, "maybe", "",         "",       []),
  // Excepciones: el error que llega al destino de una región try (text = número de región).
  new IrOperation("caught",         0,  0, "yes",   "",         "",       []),
];
let operationIndex: Map<string,number> = new Map<string,number>();
// Posición en irOperations, o -1 si no existe.
export function irOperationIndex(name: string): number {
  if (operationIndex.size == 0) for (let at: number = 0; at < irOperations.length; at = at+1) operationIndex.set(irOperations[at].name,at);
  return operationIndex.get(name) ?? -1;
}
export function irOperation(name: string): rc<IrOperation> | undefined { const at: number = irOperationIndex(name); if (at < 0) return undefined; return irOperations[at]; }
// Lo que la tabla exige a una instrucción; "" si cumple.
export function irOperationProblem(name: string, operands: number, hasResult: boolean, voidResult: boolean, place: number, callee: number): string {
  const at: number = irOperationIndex(name); if (at < 0) return "Opcode desconocido: "+name; const op: rc<IrOperation> = irOperations[at];
  if (operands < op.minimum || (op.maximum >= 0 && operands > op.maximum)) return name+": número de operandos incorrecto ("+numberToString(operands)+")";
  if (op.result == "yes" ? !hasResult : op.result == "no" ? hasResult : hasResult == voidResult) return name+": resultado incorrecto";
  if (op.place && place < 0) return name+": falta su lugar"; if (!op.place && place != -1) return "Place inesperado";
  if (op.callee && callee < 0) return name+": falta su función"; if (!op.callee && callee != -1) return "Callee inesperado";
  return "";
}
