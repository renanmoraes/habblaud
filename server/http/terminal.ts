// Terminal (Server-Sent Events) em GET /api/agents/:id/terminal: a conversa da sessão
// (prompts, respostas, ferramentas e resultados) reconstruída do transcript JSONL por sources/terminal.ts.
// Eventos nomeados: init | append (o `data` é o de TerminalMessage em shared/types.ts). A rota
// (http/app.ts) já conferiu que o recurso está ligado e que o acesso é local.
//
// Cada conexão tem o próprio FileTail e o próprio parser (o da ferramenta do agente: SourceSet.parserFor; o do
// Claude Code por padrão): ao conectar, lê o fim do transcript (≈4 MB, últimas 500 entradas) e manda `init`;
// depois, polling de ~400 ms manda `append` com o que for novo.
// Transcript truncado/substituído (ou trocado por /clear no mesmo processo) = parser novo e `init` de
// novo. Agentes do demo não têm transcript: a conversa fictícia sai de demoTerminalEntries a cada ~500 ms.
// Sessões do histórico (GET /api/sessions/:conta/:sessionId/terminal, http/sessions.ts) usam o mesmo
// leitor sobre o transcript já validado pela rota, com polling mais espaçado (~2 s).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { demoTerminalEntries } from '../../shared/demo/terminal';
import type { Activity, AgentInfo, MosaicAppend, TerminalEntry, TerminalInit } from '../../shared/types';
import { errMsg, log } from '../log';
import type { Office } from '../model/office';
import { FileTail } from '../sources/tail';
import { createTerminalParser, type TerminalParser } from '../sources/terminal';
import { sendJson } from './app';
import { frame } from './sse';
import { tr } from '../../shared/i18n';

/** Terminais abertos ao mesmo tempo (cada um lê o transcript por conta própria). */
export const MAX_STREAMS = 8;
/** Mosaico: agentes por conexão (cada um com o próprio leitor do transcript). */
export const MOSAIC_MAX_AGENTS = 12;
/** Mosaico: cada quadro mostra só o fim da conversa. */
export const MOSAIC_INIT_ENTRIES = 40;
/** 2 MB: transcripts com imagens (prints em base64) enchem 512 KB com poucas entradas. */
export const MOSAIC_INIT_TAIL_BYTES = 2 * 1024 * 1024;
/** Quanto do fim do transcript é lido para o `init`. */
export const INIT_TAIL_BYTES = 4 * 1024 * 1024;
/** Entradas mandadas no `init` (as mais recentes). */
export const INIT_ENTRIES = 500;
export const POLL_MS = 400;
export const DEMO_POLL_MS = 500;
/** Sessão do histórico: quase sempre encerrada (o polling só pega uma retomada com /resume). */
export const SESSION_POLL_MS = 2_000;
const PING_MS = 15_000;
/** Cliente lento demais (buffer acumulado acima disto) é desconectado; o EventSource reconecta. */
const MAX_BUFFERED = 8 * 1024 * 1024;
/** Leituras (de até 8 MB cada) por ciclo de polling: o resto fica para o próximo. */
const READS_PER_POLL = 4;
const MAX_INIT_READS = 64;
/** Prefixo dos ids dos agentes de demonstração (ver Office.setDemo). */
const DEMO_PREFIX = 'demo:';

export interface TerminalOptions {
  office: Office;
  /** Caminho do transcript de um agente real (SourceSet.transcriptPathOf). */
  transcriptPathOf: (agentId: string) => string | undefined;
  /**
   * Parser da conversa de um agente real (SourceSet.parserFor): um NOVO a cada chamada. Ausente, ou undefined,
   * = createParser.
   */
  parserFor?: (agentId: string) => TerminalParser | undefined;
  /** Fábrica do parser padrão (testes); padrão: createTerminalParser (o do Claude Code). */
  createParser?: () => TerminalParser;
  /** Conversa fictícia dos agentes do demo (testes); padrão: demoTerminalEntries. */
  demoEntries?: (agent: AgentInfo, history: Activity[]) => TerminalEntry[];
  maxStreams?: number;
  initTailBytes?: number;
  initEntries?: number;
  pollMs?: number;
  demoPollMs?: number;
  sessionPollMs?: number;
  pingMs?: number;
}

/** O que mudou desde o último ciclo: `init` substitui tudo; `stop` = não há mais o que acompanhar. */
interface PollResult {
  init?: TerminalInit;
  append?: TerminalEntry[];
  stop?: boolean;
}

/** De onde vem a conversa de uma conexão. */
interface ConversationSource {
  readonly intervalMs: number;
  /** Conversa recente, para o `init`. */
  load(): TerminalInit;
  poll(): PollResult;
}

/** Passa as linhas pelo parser; uma linha que o faça falhar é pulada sem perder o resto do lote. */
function parseInto(parser: TerminalParser, lines: readonly string[], out: TerminalEntry[]): void {
  for (const line of lines) {
    let entries: TerminalEntry[];
    try {
      entries = parser.push(line);
    } catch (err) {
      log.warnOnce(`terminal-parse:${errMsg(err)}`, tr('Terminal: linha do transcript ignorada ({0}).', [errMsg(err)]));
      continue;
    }
    for (const e of entries) out.push(e);
  }
}

/**
 * Agente real (ou sessão do histórico): lê o transcript JSONL com um FileTail próprio. `transcriptPathOf`
 * informa a troca de transcript do principal (/clear); numa sessão do histórico ele nunca muda.
 */
class TranscriptSource implements ConversationSource {
  private tail: FileTail;
  /** Criado em load(), que sempre roda antes do primeiro poll(). */
  private parser!: TerminalParser;

  constructor(
    private readonly agentId: string,
    path: string,
    private readonly o: Required<Pick<TerminalOptions, 'transcriptPathOf' | 'createParser' | 'initTailBytes' | 'initEntries'>>,
    readonly intervalMs: number,
  ) {
    this.tail = new FileTail(path);
  }

  load(): TerminalInit {
    this.parser = this.o.createParser();
    const offset = this.tail.seekTail(this.o.initTailBytes);
    const keep = this.o.initEntries;
    let entries: TerminalEntry[] = [];
    let dropped = false;
    for (let i = 0; i < MAX_INIT_READS; i++) {
      const r = this.tail.read();
      parseInto(this.parser, r.lines, entries);
      // Descarta o excesso pelo caminho (transcript com muitas entradas pequenas).
      if (entries.length > keep * 2) {
        entries = entries.slice(-keep);
        dropped = true;
      }
      if (!r.more) break;
    }
    if (entries.length > keep) {
      entries = entries.slice(-keep);
      dropped = true;
    }
    return { agentId: this.agentId, entries, truncated: offset > 0 || dropped };
  }

  poll(): PollResult {
    // /clear ou /resume no mesmo processo: o principal continua o mesmo, o transcript é outro.
    const path = this.o.transcriptPathOf(this.agentId);
    if (path && path !== this.tail.path) {
      this.tail = new FileTail(path);
      return { init: this.load() };
    }
    const fresh: TerminalEntry[] = [];
    for (let i = 0; i < READS_PER_POLL; i++) {
      // Arquivo sumido: `missing`, sem linhas; continua tentando nos próximos ciclos.
      const r = this.tail.read();
      if (r.reset) return { init: this.load() };
      parseInto(this.parser, r.lines, fresh);
      if (!r.more) break;
    }
    return { append: fresh };
  }
}

/** Agente do demo: conversa fictícia montada do título e das atividades simuladas. */
class DemoSource implements ConversationSource {
  /** Ids da última lista gerada (o que o cliente já tem). */
  private sent = new Set<string>();

  constructor(
    private readonly agentId: string,
    private readonly o: { office: Office; demoEntries: NonNullable<TerminalOptions['demoEntries']>; initEntries: number },
    readonly intervalMs: number,
  ) {}

  private list(): TerminalEntry[] | undefined {
    const d = this.o.office.detail(this.agentId);
    return d ? this.o.demoEntries(d.agent, d.history) : undefined;
  }

  load(): TerminalInit {
    const all = this.list() ?? [];
    this.sent = new Set(all.map((e) => e.id));
    const entries = all.slice(-this.o.initEntries);
    return { agentId: this.agentId, entries, truncated: entries.length < all.length };
  }

  poll(): PollResult {
    const all = this.list();
    if (!all) return { stop: true };
    const fresh = all.filter((e) => !this.sent.has(e.id));
    this.sent = new Set(all.map((e) => e.id));
    return { append: fresh };
  }
}

interface Stream {
  res: ServerResponse;
  timer: ReturnType<typeof setInterval> | null;
}

export class TerminalStreams {
  private streams = new Set<Stream>();
  private pinger: ReturnType<typeof setInterval> | null = null;
  private readonly createParser: () => TerminalParser;
  private readonly demoEntries: NonNullable<TerminalOptions['demoEntries']>;
  private readonly maxStreams: number;
  private readonly initTailBytes: number;
  private readonly initEntries: number;
  private readonly pollMs: number;
  private readonly demoPollMs: number;
  private readonly sessionPollMs: number;
  private readonly pingMs: number;

  constructor(private readonly opts: TerminalOptions) {
    this.createParser = opts.createParser ?? createTerminalParser;
    this.demoEntries = opts.demoEntries ?? demoTerminalEntries;
    this.maxStreams = opts.maxStreams ?? MAX_STREAMS;
    this.initTailBytes = opts.initTailBytes ?? INIT_TAIL_BYTES;
    this.initEntries = opts.initEntries ?? INIT_ENTRIES;
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.demoPollMs = opts.demoPollMs ?? DEMO_POLL_MS;
    this.sessionPollMs = opts.sessionPollMs ?? SESSION_POLL_MS;
    this.pingMs = opts.pingMs ?? PING_MS;
  }

  get size(): number {
    return this.streams.size;
  }

  stop(): void {
    for (const s of [...this.streams]) {
      this.drop(s);
      s.res.end();
    }
  }

  /**
   * Abre o terminal de um agente: `init` com a conversa recente, depois `append` com as novidades.
   * Antes do stream, erros respondem JSON `{error}`: 404 (agente ou transcript desconhecido),
   * 429 (terminais abertos demais) ou 500 (transcript ilegível).
   */
  attach(req: IncomingMessage, res: ServerResponse, agentId: string): void {
    const source = this.sourceFor(agentId);
    if (typeof source === 'string') return sendJson(res, 404, { error: source });
    this.serve(req, res, agentId, source);
  }

  /**
   * Abre a conversa de uma sessão do histórico pelo transcript `path` (a rota já validou conta, id e caminho).
   * `streamId` vai no `init` (ex.: "session:<conta>:<sessionId>"); `createParser` é o da ferramenta da sessão
   * (HistorySession.createParser; padrão: o do Claude Code). Mesmos erros de attach (429/500).
   */
  attachSession(req: IncomingMessage, res: ServerResponse, streamId: string, path: string, createParser?: () => TerminalParser): void {
    const o = { transcriptPathOf: () => undefined, createParser: createParser ?? this.createParser, initTailBytes: this.initTailBytes, initEntries: this.initEntries };
    this.serve(req, res, streamId, new TranscriptSource(streamId, path, o, this.sessionPollMs));
  }

  /**
   * Mosaico: a conversa de vários agentes numa conexão só (o navegador limita as conexões abertas por endereço, e
   * cada terminal aberto já é uma). Um `init` (TerminalInit, com o agentId) por agente; depois, `append` com
   * MosaicAppend. Só o fim de cada conversa (MOSAIC_INIT_ENTRIES). Agentes desconhecidos ou de transcript ilegível
   * ficam de fora; conta como um terminal só no limite.
   */
  attachMosaic(req: IncomingMessage, res: ServerResponse, ids: readonly string[]): void {
    if (this.streams.size >= this.maxStreams) return this.tooMany(res);
    const units: { id: string; source: ConversationSource; init: TerminalInit }[] = [];
    for (const id of [...new Set(ids)].slice(0, MOSAIC_MAX_AGENTS)) {
      const source = this.sourceFor(id, { initEntries: MOSAIC_INIT_ENTRIES, initTailBytes: MOSAIC_INIT_TAIL_BYTES });
      if (typeof source === 'string') continue;
      try {
        units.push({ id, source, init: source.load() });
      } catch (err) {
        log.warnOnce(`terminal-load:${id}:${errMsg(err)}`, tr('Terminal de {0}: não foi possível ler o transcript ({1}).', [id, errMsg(err)]));
      }
    }
    const s = this.open(req, res);
    for (const u of units) this.write(s, frame('init', u.init));
    const live = new Set(units);
    s.timer = setInterval(() => {
      for (const u of [...live]) {
        const r = this.pollOf(u.source, u.id);
        if (!r) continue;
        if (r.init) this.write(s, frame('init', r.init));
        if (r.append?.length) this.write(s, frame('append', { agentId: u.id, entries: r.append } satisfies MosaicAppend));
        if (r.stop) live.delete(u);
      }
    }, this.pollMs);
    s.timer.unref?.();
  }

  private tooMany(res: ServerResponse): void {
    sendJson(res, 429, { error: tr('terminais abertos demais (máximo de {0}); feche algum e tente de novo', [this.maxStreams]) });
  }

  /** Limite de terminais, `init` e o stream SSE de uma fonte já escolhida. */
  private serve(req: IncomingMessage, res: ServerResponse, id: string, source: ConversationSource): void {
    if (this.streams.size >= this.maxStreams) return this.tooMany(res);
    let init: TerminalInit;
    try {
      init = source.load();
    } catch (err) {
      log.warnOnce(`terminal-load:${id}:${errMsg(err)}`, tr('Terminal de {0}: não foi possível ler o transcript ({1}).', [id, errMsg(err)]));
      return sendJson(res, 500, { error: tr('não foi possível ler o transcript') });
    }
    const s = this.open(req, res);
    this.write(s, frame('init', init));
    s.timer = setInterval(() => this.pump(s, source, id), source.intervalMs);
    s.timer.unref?.();
  }

  /** Cabeçalhos do SSE, registro da conexão e os pings (o timer do polling fica com quem chama). */
  private open(req: IncomingMessage, res: ServerResponse): Stream {
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const s: Stream = { res, timer: null };
    this.streams.add(s);
    const drop = () => this.drop(s);
    req.on('close', drop);
    res.on('close', drop);
    res.on('error', drop);
    if (!this.pinger) {
      this.pinger = setInterval(() => {
        for (const c of [...this.streams]) this.write(c, ': ping\n\n');
      }, this.pingMs);
      this.pinger.unref?.();
    }
    return s;
  }

  /** Fonte da conversa do agente, ou a mensagem do 404. `limits` = janela menor do `init` (mosaico). */
  private sourceFor(agentId: string, limits?: { initEntries: number; initTailBytes: number }): ConversationSource | string {
    const initEntries = limits?.initEntries ?? this.initEntries;
    const initTailBytes = limits?.initTailBytes ?? this.initTailBytes;
    const office = this.opts.office;
    if (office.has(agentId)) {
      const path = this.opts.transcriptPathOf(agentId);
      if (!path) return tr('transcript do agente não encontrado');
      const parserFor = this.opts.parserFor;
      const createParser = parserFor ? () => parserFor(agentId) ?? this.createParser() : this.createParser;
      const o = { transcriptPathOf: this.opts.transcriptPathOf, createParser, initTailBytes, initEntries };
      return new TranscriptSource(agentId, path, o, this.pollMs);
    }
    // Os agentes do demo não estão entre os reais do Office, mas office.detail os encontra.
    if (agentId.startsWith(DEMO_PREFIX) && office.detail(agentId)) {
      return new DemoSource(agentId, { office, demoEntries: this.demoEntries, initEntries }, this.demoPollMs);
    }
    return tr('agente não encontrado');
  }

  /** Um ciclo de polling; undefined = falhou (ex.: transcript sem permissão de leitura): tenta no próximo. */
  private pollOf(source: ConversationSource, agentId: string): PollResult | undefined {
    try {
      return source.poll();
    } catch (err) {
      log.warnOnce(`terminal:${agentId}:${errMsg(err)}`, tr('Terminal de {0}: {1}', [agentId, errMsg(err)]));
      return undefined;
    }
  }

  private pump(s: Stream, source: ConversationSource, agentId: string): void {
    const r = this.pollOf(source, agentId);
    if (!r) return;
    if (r.init) this.write(s, frame('init', r.init));
    if (r.append?.length) this.write(s, frame('append', r.append));
    // O agente sumiu (demo desligado ou sessão simulada encerrada): o stream fica aberto só com pings.
    if (r.stop && s.timer) {
      clearInterval(s.timer);
      s.timer = null;
    }
  }

  private write(s: Stream, chunk: string): void {
    const res = s.res;
    if (res.destroyed || res.writableEnded) return this.drop(s);
    if (res.writableLength > MAX_BUFFERED) {
      this.drop(s);
      res.destroy();
      return;
    }
    res.write(chunk);
  }

  private drop(s: Stream): void {
    if (!this.streams.delete(s)) return;
    if (s.timer) clearInterval(s.timer);
    s.timer = null;
    if (!this.streams.size && this.pinger) {
      clearInterval(this.pinger);
      this.pinger = null;
    }
  }
}
