import { IrProject } from "./model";

// Último uso → movimiento (#351). Con semántica de valores, leer una variable
// local la copia. Si nadie vuelve a leerla, la copia es innecesaria: el `load`
// se convierte en `move` y el valor se traslada (en C++, `take()` en vez de
// `get()`). Sin esto, pasar el grafo de módulos de una fase a otra lo copiaba
// entero cada vez.
//
// Solo se aplica a variables locales enteras (no proyecciones, globales,
// capturas ni readonly) que nunca se prestan en la función, salvo a su constructor, y de tipos que no
// son escalares (salvo string), referencias, funciones ni recursos. La verificación de la IR
// rechaza cualquier lectura posterior de un place movido, así que un error aquí
// no produce código incorrecto: se detecta como IR_INVALID.
const fixedKinds: string[] = ["scalar","literal","ref","constRef","ptr","constPtr","readonly","rc","constRc","function","enum","parameter","invalid","pending","Promise","iterator"];

export function moveLastUses(project: ref<IrProject>): void {
  for (let f: number = 0; f < project.functions.length; f = f+1) if (!project.functions[f].asynchronous) moveInFunction(project,f);
}

function moveInFunction(project: ref<IrProject>, f: number): void {
  const places: number = project.functions[f].places.length; const blocks: number = project.functions[f].blocks.length;
  if (places == 0 || blocks == 0) return;
  // Raíz de cada place y variables candidatas.
  let root: number[] = []; let candidate: boolean[] = [];
  for (let p: number = 0; p < places; p = p+1) {
    let at: number = p; let steps: number = 0;
    while (project.functions[f].places[at].base >= 0 && project.functions[f].places[at].base < at && steps < places) { at = project.functions[f].places[at].base; steps = steps+1; }
    root.push(project.functions[f].places[at].base >= 0 ? -1 : at);
    const typeId: number = project.functions[f].places[p].typeId;
    const movable: boolean = typeId >= 0 && typeId < project.typeDefinitions.length && !project.typeDefinitions[typeId].resource && (project.types[typeId] == "string" || !fixedKinds.includes(project.typeDefinitions[typeId].kind));
    candidate.push(project.functions[f].places[p].kind == "local" && project.functions[f].places[p].base < 0 && project.functions[f].places[p].global < 0 && !project.functions[f].places[p].readOnly && movable);
  }
  for (let b: number = 0; b < blocks; b = b+1) for (let at: number = 0; at < project.functions[f].blocks[b].instructions.length; at = at+1) {
    const place: number = project.functions[f].blocks[b].instructions[at].place; if (place < 0 || place >= places || root[place] < 0) continue;
    const op: string = project.functions[f].blocks[b].instructions[at].op;
    if (op == "load" || op == "store") continue;
    if (op == "address" && place == root[place] && candidate[place] && constructed(project,f,project.functions[f].blocks[b].instructions[at].result) && !keepsAddress(project,project.functions[f].places[place].typeId,[])) continue;
    candidate[root[place]] = false; // préstamos, iteradores, movimientos...
  }
  // Solo las variables candidatas tienen columna; slot[p] es la de la raíz de p (o -1).
  let columns: number[] = []; let count: number = 0;
  for (let p: number = 0; p < places; p = p+1) { columns.push(candidate[p] ? count : -1); if (candidate[p]) count = count+1; }
  if (count == 0) return;
  let slot: number[] = []; for (let p: number = 0; p < places; p = p+1) slot.push(root[p] < 0 ? -1 : columns[root[p]]);
  // Vivacidad hacia atrás hasta el punto fijo: live[b*count+c] = c vivo a la entrada
  // de b. Un bloque se repite solo si ha cambiado alguno de sus sucesores.
  let live: boolean[] = []; for (let at: number = 0; at < blocks*count; at = at+1) live.push(false);
  let predecessors: number[][] = []; let dirty: boolean[] = []; for (let b: number = 0; b < blocks; b = b+1) { predecessors.push([]); dirty.push(true); }
  for (let b: number = 0; b < blocks; b = b+1) for (let t: number = 0; t < project.functions[f].blocks[b].targets.length; t = t+1) { const target: number = project.functions[f].blocks[b].targets[t]; if (target >= 0 && target < blocks) predecessors[target].push(b); }
  let changed: boolean = true;
  while (changed) {
    changed = false;
    for (let b: number = blocks-1; b >= 0; b = b-1) if (dirty[b]) {
      dirty[b] = false; let current: boolean[] = liveOut(project,f,b,live,count);
      for (let at: number = project.functions[f].blocks[b].instructions.length-1; at >= 0; at = at-1) step(project,f,b,at,root,slot,current);
      let grown: boolean = false;
      for (let c: number = 0; c < count; c = c+1) if (current[c] && !live[b*count+c]) { live[b*count+c] = true; grown = true; }
      if (grown) { changed = true; for (const predecessor of predecessors[b]) dirty[predecessor] = true; }
    }
  }
  // Un `load` de la variable entera es su último uso si no está viva justo después.
  for (let b: number = 0; b < blocks; b = b+1) {
    let current: boolean[] = liveOut(project,f,b,live,count);
    for (let at: number = project.functions[f].blocks[b].instructions.length-1; at >= 0; at = at-1) {
      const place: number = project.functions[f].blocks[b].instructions[at].place;
      if (project.functions[f].blocks[b].instructions[at].op == "load" && place >= 0 && place < places && root[place] == place && slot[place] >= 0 && !current[slot[place]]) {
        project.functions[f].blocks[b].instructions[at].op = "move"; project.functions[f].blocks[b].instructions[at].effects = ["transfer"];
      }
      step(project,f,b,at,root,slot,current);
    }
  }
}

// `new C(...)` presta el objeto a su constructor y a nadie más: el préstamo acaba con la llamada.
function constructed(project: constRef<IrProject>, f: number, value: number): boolean {
  let calls: number = 0;
  for (const place of project.functions[f].places) if (place.index == value) return false;
  for (const block of project.functions[f].blocks) {
    if (block.value == value) return false;
    for (const i of block.instructions) for (let k: number = 0; k < i.operands.length; k = k+1) if (i.operands[k] == value) {
      if (i.op != "call" || k != 0 || project.functions[i.callee].name != "constructor" || project.types[project.functions[i.callee].returns] != "void") return false;
      calls = calls+1;
    }
  }
  return calls == 1;
}
// ¿Puede el constructor dejar guardada en el objeto su propia dirección? Una closure en un
// campo captura `this`: ese objeto no se mueve.
function keepsAddress(project: constRef<IrProject>, typeId: number, seen: number[]): boolean {
  if (typeId < 0) return true; if (seen.includes(typeId)) return false;
  const kind: string = project.typeDefinitions[typeId].kind;
  if (!["scalar","literal","enum","array","fixedArray","tuple","record","Optional","Result","Map","Set","WeakMap","WeakSet","union","variant","sum","rc","constRc","weak"].includes(kind)) return true;
  let visited: number[] = [...seen,typeId];
  for (const part of project.typeDefinitions[typeId].arguments) if (keepsAddress(project,part,visited)) return true;
  for (const part of project.typeDefinitions[typeId].fields) if (keepsAddress(project,part,visited)) return true;
  for (const part of project.typeDefinitions[typeId].variants) if (keepsAddress(project,part,visited)) return true;
  return false;
}

function liveOut(project: constRef<IrProject>, f: number, b: number, live: constRef<boolean[]>, count: number): boolean[] {
  let current: boolean[] = []; for (let c: number = 0; c < count; c = c+1) current.push(false);
  for (let t: number = 0; t < project.functions[f].blocks[b].targets.length; t = t+1) {
    const target: number = project.functions[f].blocks[b].targets[t]; if (target < 0 || target >= project.functions[f].blocks.length) continue;
    for (let c: number = 0; c < count; c = c+1) if (live[target*count+c]) current[c] = true;
  }
  return current;
}

// Efecto de una instrucción sobre la vivacidad (de abajo arriba): una escritura
// de la variable entera la mata; cualquier otro acceso a ella o a una de sus
// proyecciones la usa.
function step(project: constRef<IrProject>, f: number, b: number, at: number, root: constRef<number[]>, slot: constRef<number[]>, current: ref<boolean[]>): void {
  const place: number = project.functions[f].blocks[b].instructions[at].place;
  if (place < 0 || place >= slot.length || slot[place] < 0) return;
  if (project.functions[f].blocks[b].instructions[at].op == "store" && root[place] == place) current[slot[place]] = false;
  else current[slot[place]] = true;
}
