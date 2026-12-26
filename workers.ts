import { IrFunction, IrIssue, IrProject, IrSource, IrType } from "./model";
import { workerPrefix } from "../modules/index";

// Workers (#445): enlaza cada `new Worker(fichero)` con su punto de entrada y comprueba
// que los tipos que se envían se pueden copiar y encajan con los que espera el otro hilo.
// Las funciones nativas de runtime/lib/worker_threads.ts dicen qué hace cada método:
// workerSend y portSend envían, workerListen y portListen reciben, workerStart arranca.
class WorkerUse {
  role: string; typeId: number; source: rc<IrSource>;
  // Entradas que pueden ejecutar esta llamada; -1 es el programa principal.
  threads: number[]; target: number;
  constructor(role: string, typeId: number, source: rc<IrSource>) { this.role = role; this.typeId = typeId; this.source = source; this.threads = []; this.target = -1; }
}
class WorkerLinker {
  project: IrProject; library: string; uses: WorkerUse[]; roles: string[]; types: number[]; pairs: Set<string>;
  constructor(project: IrProject, library: string) { this.project = project; this.library = library; this.uses = []; this.roles = []; this.types = []; this.pairs = new Set<string>(); }
  shape(id: number): rc<IrType> { return this.project.typeDefinitions[id]; }
  // Qué hace cada método de la librería, por la nativa a la que llama.
  classify(): void {
    for (const f of this.project.functions) {
      let role: string = ""; let typeId: number = -1;
      if (f.source.file == this.library) for (const b of f.blocks) for (const i of b.instructions) if (i.op == "call" && i.callee >= 0) {
        const name: string = this.project.functions[i.callee].name; const parameters: number[] = this.project.functions[i.callee].parameterTypes;
        if (["workerStart","workerSend","portSend"].includes(name)) { role = name; typeId = parameters[parameters.length-1]; }
        else if (name == "workerListen" || name == "portListen") { role = name; typeId = this.shape(parameters[parameters.length-1]).arguments[0]; }
      }
      this.roles.push(role); this.types.push(typeId);
    }
  }
  threadsOf(moduleId: string): number[] {
    let threads: number[] = []; let initializer: number = -1;
    for (const module of this.project.modules) if (module.id == moduleId) initializer = module.initializer;
    if (this.project.initializationOrder.includes(initializer)) threads.push(-1);
    for (let w: number = 0; w < this.project.workers.length; w = w+1) if (this.project.workers[w].initializationOrder.includes(initializer)) threads.push(w);
    return threads;
  }
  // El texto literal que llega a un operando, o "".
  constant(f: rc<IrFunction>, value: number): string {
    for (const b of f.blocks) for (const i of b.instructions) if (i.result == value) {
      if (i.op == "constant") return i.text;
      if ((i.op == "convert" || i.op == "borrow") && i.operands.length == 1) return this.constant(f,i.operands[0]);
    }
    return "";
  }
  collect(): void {
    for (const f of this.project.functions) {
      if (f.source.file == this.library) continue;
      for (const b of f.blocks) for (const i of b.instructions) {
        if (i.op == "runtimeCall" && i.contract >= 0 && this.project.runtimeContracts[i.contract].name == "worker.data") { let use: WorkerUse = new WorkerUse("workerData",i.typeId,i.source); use.threads = this.threadsOf(f.source.moduleId); this.uses.push(use); }
        if (i.op != "call" || i.callee < 0 || this.roles[i.callee] == "") continue;
        let use: WorkerUse = new WorkerUse(this.roles[i.callee],this.types[i.callee],i.source); use.threads = this.threadsOf(f.source.moduleId);
        if (use.role == "workerStart") {
          const path: string = this.constant(f,i.operands[1]); const file: string = path.startsWith(workerPrefix()) ? path.slice(workerPrefix().length,path.length) : "";
          for (let w: number = 0; w < this.project.workers.length; w = w+1) if (this.project.workers[w].file == file) use.target = w;
          if (use.target < 0) { this.error(i.source,"E2110: la ruta de un Worker tiene que conocerse al compilar\nayuda: importa Worker de estatic:worker_threads en este fichero y escribe la ruta como texto literal"); continue; }
          const options: rc<IrType> = this.shape(use.typeId); use.typeId = -1; for (let k: number = 0; k < options.names.length; k = k+1) if (options.names[k] == "workerData") use.typeId = options.fields[k];
        }
        this.uses.push(use);
      }
    }
    for (const f of this.project.functions) for (const b of f.blocks) for (const i of b.instructions) if (i.op == "constant" && i.text.startsWith(workerPrefix())) {
      for (let w: number = 0; w < this.project.workers.length; w = w+1) if (i.text == workerPrefix()+this.project.workers[w].file) i.text = workerPrefix()+numberToString(w);
    }
  }
  error(source: rc<IrSource>, message: string): void { this.project.diagnostics.push(new IrIssue("worker",message,source)); }
  // Nombre legible de un tipo: los nominales se llaman "#123" en el IR.
  label(id: number): string {
    const shape: rc<IrType> = this.shape(id); const args: number[] = shape.arguments;
    if (["record","interface"].includes(shape.kind)) { let fields: string[] = []; for (let k: number = 0; k < shape.names.length; k = k+1) fields.push(shape.names[k]); return "{ "+fields.join(", ")+" }"; }
    if (shape.kind == "array") return this.label(args[0])+"[]";
    if (shape.kind == "Optional") return this.label(args[0])+" | undefined";
    if (shape.kind == "sum") { let parts: string[] = []; for (const part of args) parts.push(this.label(part)); return parts.join(" | "); }
    if (shape.kind == "literal") return shape.discriminatorValue;
    if (shape.kind == "scalar" && shape.numericKind != "none") return "number";
    return this.project.types[id];
  }
  // Por qué un valor de este tipo no se puede copiar a otro hilo, o "".
  obstacle(id: number, seen: ref<number[]>): string {
    if (seen.includes(id)) return ""; seen.push(id); const shape: rc<IrType> = this.shape(id);
    if (shape.kind == "function") return "una función";
    if (["rc","ptr","ref","constRef","Promise","WeakMap","WeakSet","Generator","dynamic"].includes(shape.kind)) return this.project.types[id];
    if (shape.kind == "runtime" && this.project.types[id] != "JsonValue") return this.project.types[id];
    if (shape.resource) return "un recurso (dueño único)";
    for (let k: number = 0; k < shape.fields.length; k = k+1) { const inner: string = this.obstacle(shape.fields[k],seen); if (inner != "") return inner+(k < shape.names.length ? " (campo "+shape.names[k]+")" : ""); }
    for (const part of shape.arguments) { const inner: string = this.obstacle(part,seen); if (inner != "") return inner; }
    return "";
  }
  // Si todo valor de `from` se puede leer como `to`. Compara la forma, no el nombre: cada
  // fichero puede declarar su propia interfaz.
  accepts(from: number, to: number): boolean {
    if (from == to) return true;
    const key: string = numberToString(from)+">"+numberToString(to); if (this.pairs.has(key)) return true; this.pairs.add(key);
    const a: rc<IrType> = this.shape(from); const b: rc<IrType> = this.shape(to);
    if (a.kind == "sum") { for (const part of a.arguments) if (!this.accepts(part,to)) return this.reject(key); return true; }
    if (b.kind == "Optional") { if (a.kind == "undefined" || this.project.types[from] == "undefined") return true; return this.accepts(a.kind == "Optional" ? a.arguments[0] : from,b.arguments[0]) ? true : this.reject(key); }
    if (b.kind == "sum") { for (const part of b.arguments) if (this.accepts(from,part)) return true; return this.reject(key); }
    if (a.kind == "Optional") return this.reject(key);
    if (b.kind == "literal") return a.kind == "literal" && a.discriminatorValue == b.discriminatorValue ? true : this.reject(key);
    if (a.kind == "literal") return this.accepts(a.discriminatorType,to) ? true : this.reject(key);
    if (a.numericKind != "none" && b.numericKind != "none") return true;
    if (["record","interface"].includes(a.kind) && ["record","interface"].includes(b.kind)) {
      for (let k: number = 0; k < b.names.length; k = k+1) {
        const at: number = a.names.indexOf(b.names[k]); if (at < 0) { if (this.shape(b.fields[k]).kind == "Optional") continue; return this.reject(key); }
        if (!this.accepts(a.fields[at],b.fields[k])) return this.reject(key);
      }
      return true;
    }
    if (a.kind != b.kind || a.arguments.length != b.arguments.length || (a.arguments.length == 0 && this.project.types[from] != this.project.types[to])) return this.reject(key);
    for (let k: number = 0; k < a.arguments.length; k = k+1) if (!this.accepts(a.arguments[k],b.arguments[k])) return this.reject(key);
    return true;
  }
  reject(key: string): boolean { this.pairs.delete(key); return false; }
  // Cada receptor debe entender lo que le llega. Con varios workers no se sabe a cuál
  // pertenece cada variable: basta con que alguno encaje.
  match(send: string, receive: string, what: string): void {
    for (const listener of this.uses) if (listener.role == receive) {
      let total: number = 0; let fits: number = 0; let other: number = -1;
      for (const sender of this.uses) if (sender.role == send && sender.typeId >= 0 && this.related(sender,listener)) { total = total+1; if (this.accepts(sender.typeId,listener.typeId)) fits = fits+1; else if (other < 0) other = sender.typeId; }
      const single: boolean = this.project.workers.length == 1 || send == "workerStart";
      if (total > 0 && (single ? fits < total : fits == 0)) this.error(listener.source,"E2112: "+what+" es '"+this.label(other)+"' y aquí se espera '"+this.label(listener.typeId)+"'\nayuda: usa el mismo tipo en los dos hilos, o una unión si llegan varios");
    }
  }
  related(sender: constRef<WorkerUse>, listener: constRef<WorkerUse>): boolean {
    if (sender.role == "workerStart") return listener.threads.includes(sender.target);
    // workerSend -> portListen: el puerto vive en un worker; portSend -> workerListen: al revés.
    const port: number[] = sender.role == "portSend" ? sender.threads : listener.threads;
    for (const thread of port) if (thread >= 0) return true;
    return false;
  }
  run(): IrProject {
    this.classify(); this.collect();
    for (const use of this.uses) if (use.typeId >= 0) { let seen: number[] = []; const why: string = this.obstacle(use.typeId,seen); if (why != "") this.error(use.source,this.project.refObjects && why.startsWith("rc<") ? "E2113: no se puede pasar a otro hilo un objeto compartido\nayuda: con --ref-objects solo pasan textos, números y booleanos: envía JSON.stringify(valor) y léelo con JSON.parse<T>(texto)" : "E2113: no se puede pasar a otro hilo "+why+"\nayuda: los mensajes se copian: usa números, textos, booleanos, arrays, Map, Set y objetos con esos campos"); }
    if (this.project.diagnostics.length == 0) { this.match("portSend","workerListen","el mensaje que envía el worker"); this.match("workerSend","portListen","el mensaje que envía el programa"); this.match("workerStart","workerData","workerData"); }
    return this.project;
  }
}
export function linkWorkers(project: IrProject, library: string): IrProject { let linker: WorkerLinker = new WorkerLinker(project,library); return linker.run(); }
