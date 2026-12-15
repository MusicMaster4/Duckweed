import { projectLabels, uniqueProjectPaths } from "./recentProjects";
import { projectKey } from "./threads";

export interface ProjectSearchEntry {
  description?: string;
  readme?: string;
  languages?: { name: string; count: number }[];
  keywords?: string[];
}

function fold(text: string) {
  return text.normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").toLowerCase().replace(/\\/g, "/");
}

function words(text: string) {
  return fold(text).match(/[\p{L}\p{N}\p{M}]+(?:\+\+|#)?/gu) ?? [];
}

function singular(word: string) {
  if (word.length < 4 || /(?:ss|us|sis)$/.test(word)) return word;
  return word.replace(/oes$/, "ao").replace(/gens$/, "gem").replace(/ies$/, "y").replace(/s$/, "");
}

// Compact offline vocabulary for common product queries. Generated keywords
// can supply other languages and project-specific equivalents without a key.
const concepts = new Map<string, string>();
for (const group of [
  "agent agente", "ai ia", "assistant assistente asistente",
  "chat conversa conversacion", "message mensagem mensaje",
  "schedule scheduling agenda agendamento agendar programar calendario calendar",
  "task tarefa tarea", "track tracker tracking monitor monitoring monitoramento acompanhar controle",
  "expense spending gasto despesa", "budget orcamento presupuesto", "invoice billing fatura factura cobranca",
  "payment pagamento pago", "sale venda venta", "store shop loja tienda", "inventory estoque inventario",
  "file arquivo ficheiro archivo", "folder pasta carpeta", "search busca buscar pesquisa pesquisar procurar busqueda",
  "download baixar descargar", "convert converte converter convertir conversao conversion",
  "image imagem imagen imagenes photo foto", "edit editing editor edita editar edicao edicion",
  "record recording recorder grava gravar gravacao graba grabar grabacion", "screen tela pantalla",
  "voice voz", "music musica", "transcribe transcription transcrever transcricao transcripcion",
  "report relatorio informe", "dashboard painel tablero", "data dado dato", "chart graph grafico",
  "browser navegador", "extension extensao", "mobile celular movel movil", "game jogo juego",
  "notification alerta notificacao notificacion", "automation automate automated automacao automatizar automatizacion",
]) {
  const aliases = group.split(" ");
  for (const alias of aliases) concepts.set(singular(alias), aliases[0]);
}

function concept(word: string) {
  const key = singular(word);
  return concepts.get(key) ?? key;
}

const filler = new Set(words(
  "a o as os de do da dos das em um uma uns umas no na com por para que e ou meu meus minha minhas qual " +
  "onde eu uso faz quero serve projeto aplicativo ferramenta sistema pra the an for to that which with on and " +
  "my project tool el la los las del en un una mi y proyecto aplicacion",
));

function field(tokens: string[]) {
  const keys = new Set<string>();
  for (const word of new Set(tokens)) keys.add(concept(word));
  return { text: " " + tokens.join(" ") + " ", concepts: keys };
}

// Tokenize long descriptions once while the catalog retains the entry.
const cache = new WeakMap<ProjectSearchEntry, {
  source?: string;
  labels: string;
  tags: ReturnType<typeof field>;
  body: ReturnType<typeof field>;
}>();

function metadata(entry: ProjectSearchEntry) {
  const labels = [entry.keywords?.join(" "), entry.languages?.map(language => language.name).join(" ")].join(" ");
  const source = entry.description || entry.readme;
  const previous = cache.get(entry);
  if (previous && previous.source === source && previous.labels === labels) return previous;
  const indexed = { source, labels, tags: field(words(labels)), body: field(words(source ?? "")) };
  cache.set(entry, indexed);
  return indexed;
}

// Prepare long descriptions a few milliseconds at a time so the first
// keystroke need not tokenize the whole library.
export function prepareProjectSearch(entries: ReadonlyMap<string, ProjectSearchEntry>) {
  if (typeof requestIdleCallback !== "function") return;
  const iterator = entries.values();
  let handle = requestIdleCallback(prepare);
  function prepare(deadline: IdleDeadline) {
    const until = performance.now() + 5;
    do {
      const next = iterator.next();
      if (next.done) return;
      if ((next.value.description || next.value.readme) && !cache.has(next.value)) metadata(next.value);
    } while (deadline.timeRemaining() > 1 && performance.now() < until);
    handle = requestIdleCallback(prepare);
  }
  return () => cancelIdleCallback(handle);
}

function weight(index: ReturnType<typeof field>, word: string, key: string) {
  if (index.text.includes(" " + word + " ")) return 3;
  if (index.concepts.has(key)) return 2;
  if (word.length >= 5 && index.text.includes(" " + word)) return 1;
  if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(word) && index.text.includes(word)) return 1;
  return 0;
}

/** Exact paths always win. Equal scores retain pin and recency order. */
export function rankProjects(
  paths: readonly string[], query: string, entries: ReadonlyMap<string, ProjectSearchEntry> = new Map(),
  appearance?: ReadonlyMap<string, { name?: string }>,
): string[] {
  const folders = uniqueProjectPaths(paths);
  const literal = fold(query.trim()).replace(/\s+/g, " ");
  if (!literal) return folders;
  const fragments = literal.split(" ");
  const tokens = words(literal);
  const terms = new Map<string, string>();
  for (const token of tokens) {
    if (!filler.has(token) && (token !== "app" || tokens.length === 1)) terms.set(concept(token), token);
  }
  // A lone incidental word in a long summary should not satisfy a multi-term request.
  const minimum = Math.min(terms.size, Math.max(2, Math.ceil(terms.size * .6)));
  const phrase = " " + tokens.join(" ") + " ";
  const matches: { path: string; score: number }[] = [];
  for (const path of folders) {
    const full = fold(path);
    const name = fold(appearance?.get(projectKey(path))?.name ?? projectLabels(path).name);
    if (fragments.every(part => full.includes(part) || name.includes(part))) {
      const score = name === literal || full === literal ? 100 :
        name.startsWith(literal) ? 90 : name.includes(literal) ? 80 :
          fragments.every(part => name.includes(part)) ? 70 : 60;
      matches.push({ path, score });
      continue;
    }
    if (!terms.size || literal.includes("/")) continue;
    const entry = entries.get(projectKey(path));
    const info = entry && (entry.description || entry.readme || entry.keywords?.length || entry.languages?.length) ? metadata(entry) : null;
    const title = field(words(name));
    let hits = 0;
    let relevance = 0;
    for (const [key, word] of terms) {
      const best = Math.max(
        3 * weight(title, word, key),
        info ? 2 * weight(info.tags, word, key) : 0,
        info && word.length > 1 ? weight(info.body, word, key) : 0,
      );
      if (best > 0) hits++;
      relevance += best;
    }
    if (hits < minimum) continue;
    const together = terms.size > 1 && info?.body.text.includes(phrase);
    matches.push({ path, score: (hits * 20 + relevance) / terms.size + (together ? 3 : 0) });
  }
  return matches.sort((a, b) => b.score - a.score).map(match => match.path);
}
