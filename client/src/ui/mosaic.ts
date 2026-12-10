// Mosaico de terminais: todos os agentes principais lado a lado, cada quadro com o fim da conversa ao vivo (o mesmo
// formato do terminal, ui/terminal.ts). Uma conexão só para todos (GET /api/terminals/mosaic?ids=..., que manda um
// `init` por agente e `append` com o agentId): o navegador limita as conexões abertas por endereço, e abrir um stream
// por quadro esgotaria o limite. Quando entra ou sai alguém, a conexão é refeita com a lista nova.
// Os quadros só mostram: clicar no cabeçalho (ou Enter nele) abre o terminal completo do agente, o interativo quando a
// sessão roda dentro do Habblaud. "Ativos" mostra quem trabalha ou espera você; "Todos", também quem está parado.
// Quem espera você ganha a borda âmbar; quem trabalha, a linha verde correndo no topo do quadro.
import type { AgentInfo, MosaicAppend, TerminalEntry } from '../../../shared/types';
import { access } from '../net/access';
import type { UiComponent, UiContext } from './context';
import { h, iconButton, setHidden, setText, setTitle, setVariant } from './dom';
import { ICONS } from './icons';
import { activityFallback } from './model';
import { attachResult, buildTerminalRow, parseInit, sanitizeEntries, TerminalLog, type Copier, type ToolRefs } from './terminal';
import { createAccountChip, createStatusDot, updateAccountChip, updateStatusDot } from './widgets';
import { tr } from '../../../shared/i18n';

/** Quadros ao mesmo tempo (= MOSAIC_MAX_AGENTS do servidor). */
export const MOSAIC_MAX = 12;
/** Itens da conversa por quadro: os mais antigos saem. */
const TILE_LIMIT = 80;
/** Espera antes de refazer a conexão quando a lista muda (agentes trocando de status juntos viram uma só). */
const RECONNECT_MS = 600;
/** Distância do fim (px) que ainda conta como "no fim" para seguir as mensagens novas. */
const STICK_PX = 32;
const ES_CLOSED = 2;

export type MosaicFilter = 'active' | 'all';

/** Rota do stream do mosaico. */
export function mosaicUrl(ids: readonly string[]): string {
  return `/api/terminals/mosaic?ids=${ids.map(encodeURIComponent).join(',')}`;
}

const isActive = (a: AgentInfo) => a.status === 'working' || a.status === 'waiting';

/**
 * Agentes do mosaico: principais, fora os que saíram e os dispensados. `subscribed` = os que a conexão acompanha
 * (todos, os ativos primeiro, até MOSAIC_MAX): não depende do filtro, para a conexão não ser refeita a cada fim de
 * turno. `shown` = os quadros à vista ("Ativos" = trabalhando ou esperando você). Ambos na ordem das salas (pelo
 * nome) e, dentro da sala, de quem começou primeiro; `hidden` = quantos o limite deixou de fora do filtro atual.
 * Puro (testado em ui/mosaic.test.ts).
 */
export function mosaicAgents(
  agents: readonly AgentInfo[],
  opts: { filter: MosaicFilter; dismissed?: ReadonlySet<string>; roomName?: (roomId: string) => string },
): { shown: AgentInfo[]; subscribed: AgentInfo[]; hidden: number } {
  const room = opts.roomName ?? ((id: string) => id);
  const order = (x: AgentInfo, y: AgentInfo) => room(x.roomId).localeCompare(room(y.roomId)) || x.startedAt - y.startedAt || x.id.localeCompare(y.id);
  const open = agents.filter((a) => a.kind === 'main' && a.status !== 'offline' && !opts.dismissed?.has(a.id));
  const active = open.filter(isActive).sort(order);
  const rest = open.filter((a) => !isActive(a)).sort(order);
  const subscribed = [...active, ...rest].slice(0, MOSAIC_MAX).sort(order);
  const inFilter = opts.filter === 'all' ? [...active, ...rest] : active;
  const shown = subscribed.filter((a) => opts.filter === 'all' || isActive(a));
  return { shown, subscribed, hidden: inFilter.length - shown.length };
}

/** Os quadros não têm botão de copiar (o terminal completo tem). */
const noCopy: Copier = () => h('span', { hidden: true });

/** Um quadro: cabeçalho do agente e a conversa recente. */
class Tile {
  readonly el: HTMLElement;
  private head: HTMLElement;
  private dot: HTMLElement;
  private acc: HTMLElement;
  private name: HTMLElement;
  private room: HTMLElement;
  private doing: HTMLElement;
  private scroll: HTMLElement;
  private list: HTMLElement;
  private empty: HTMLElement;
  private log = new TerminalLog();
  private rows = new Map<string, HTMLElement>();
  private tools = new Map<string, ToolRefs>();
  private follow = true;

  constructor(
    readonly id: string,
    private ctx: UiContext,
    onOpen: (id: string) => void,
  ) {
    this.dot = createStatusDot();
    this.acc = createAccountChip('sm');
    this.name = h('strong', { class: 'ui-mosaic__name' });
    this.room = h('span', { class: 'ui-mosaic__room' });
    this.doing = h('span', { class: 'ui-mosaic__doing' });
    const open = h('span', { class: 'ui-mosaic__open', text: tr('abrir ›'), attrs: { 'aria-hidden': 'true' } });
    this.head = h(
      'button',
      { class: 'ui-mosaic__head', type: 'button', on: { click: () => onOpen(this.id) } },
      h('span', { class: 'ui-mosaic__who' }, this.dot, this.acc, this.name, this.room, open),
      this.doing,
    );
    this.list = h('div', { class: 'ui-term__list' });
    this.empty = h('p', { class: 'ui-mosaic__empty', text: tr('Carregando a conversa…') });
    this.scroll = h('div', { class: 'ui-term__scroll ui-mosaic__scroll' }, this.empty, this.list);
    this.scroll.addEventListener('scroll', () => {
      this.follow = this.scroll.scrollHeight - this.scroll.scrollTop - this.scroll.clientHeight <= STICK_PX;
    });
    // Imagens chegam depois da linha: seguindo o fim, ele continua no fim quando elas aumentam a altura.
    this.scroll.addEventListener(
      'load',
      () => {
        if (this.follow) this.scroll.scrollTop = this.scroll.scrollHeight;
      },
      true,
    );
    this.el = h('article', { class: 'ui-mosaic__tile' }, this.head, this.scroll);
  }

  /** Voltou para a grade: quem seguia o fim continua no fim. */
  restoreScroll(): void {
    if (this.follow) this.scroll.scrollTop = this.scroll.scrollHeight;
  }

  update(a: AgentInfo, roomName: string): void {
    updateStatusDot(this.dot, a.status);
    updateAccountChip(this.acc, this.ctx.account(a.account), a.account, a.provider);
    setText(this.name, a.name);
    setText(this.room, roomName);
    const doing = a.status === 'working' || a.status === 'waiting' ? (a.activity?.text ?? activityFallback(a)) : (a.title ?? '');
    setText(this.doing, doing);
    setHidden(this.doing, !doing);
    setVariant(this.el, 'is-', a.status);
    setTitle(this.head, tr('Abrir o terminal de {0}', [a.name]) + (a.title ? `\n${a.title}` : ''));
  }

  /** `init`: a conversa recente substitui a que estava no quadro. */
  reset(entries: readonly TerminalEntry[]): void {
    this.log.reset();
    this.rows.clear();
    this.tools.clear();
    this.list.replaceChildren();
    this.follow = true;
    this.ingest(entries);
    setText(this.empty, tr('Nada na conversa ainda.'));
  }

  ingest(entries: readonly TerminalEntry[]): void {
    const batch = this.log.push(entries);
    for (const key of this.log.trim(TILE_LIMIT)) {
      this.rows.get(key)?.remove();
      this.rows.delete(key);
      this.tools.delete(key);
    }
    for (const { toolKey, result } of batch.attached) {
      const refs = this.tools.get(toolKey);
      if (refs) attachResult(refs, result, noCopy);
    }
    const now = this.ctx.now();
    const frag = document.createDocumentFragment();
    for (const item of batch.added) {
      if (!this.log.get(item.key)) continue;
      const el = buildTerminalRow(item, now, noCopy, (key, refs) => this.tools.set(key, refs));
      this.rows.set(item.key, el);
      frag.append(el);
    }
    this.list.append(frag);
    setHidden(this.empty, this.log.size > 0);
    if (this.follow) this.scroll.scrollTop = this.scroll.scrollHeight;
  }
}

export class MosaicPanel implements UiComponent {
  readonly el: HTMLElement;
  readonly button: HTMLButtonElement;
  private grid: HTMLElement;
  private countEl: HTMLElement;
  private noteEl: HTMLElement;
  private stateEl: HTMLElement;
  private emptyEl: HTMLElement;
  private filterBtns: Record<MosaicFilter, HTMLButtonElement>;
  private byId = new Map<string, Tile>();
  private filter: MosaicFilter = 'active';
  private open = false;
  private source: EventSource | null = null;
  /** Lista de ids da conexão aberta (ou a caminho). */
  private connectedKey = '';
  private wantedIds: string[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private failed = false;
  private opener: HTMLElement | null = null;

  constructor(
    private ctx: UiContext,
    /** Abre o terminal completo do agente (a janela do mosaico fecha antes). */
    private openTerminal: (agentId: string) => void,
  ) {
    this.button = iconButton(MOSAIC_ICON, tr('Mosaico: todos os agentes trabalhando, lado a lado (G)'), () => this.toggle());
    this.button.setAttribute('aria-haspopup', 'dialog');
    const icon = h('span', { class: 'ui-term__icon', attrs: { 'aria-hidden': 'true' } });
    icon.innerHTML = MOSAIC_ICON;
    this.countEl = h('span', { class: 'ui-mosaic__count' });
    this.noteEl = h('span', { class: 'ui-mosaic__note', hidden: true });
    this.stateEl = h('span', { class: 'ui-mosaic__state', role: 'status' });
    const seg = (f: MosaicFilter, label: string, title: string) =>
      h('button', { class: 'ui-mosaic__seg', type: 'button', text: label, title, attrs: { 'aria-pressed': 'false' }, on: { click: () => this.setFilter(f) } });
    this.filterBtns = {
      active: seg('active', tr('Ativos'), tr('Quem está trabalhando ou esperando você')),
      all: seg('all', tr('Todos'), tr('Também quem está parado')),
    };
    const bar = h(
      'div',
      { class: 'ui-term__bar ui-mosaic__bar' },
      icon,
      h('span', { class: 'ui-term__kind', text: tr('mosaico') }),
      this.countEl,
      this.noteEl,
      this.stateEl,
      h('div', { class: 'ui-mosaic__filter', role: 'group', attrs: { 'aria-label': tr('Quem mostrar') } }, this.filterBtns.active, this.filterBtns.all),
      iconButton(ICONS.close, tr('Fechar o mosaico (Esc)'), () => this.close(), 'ui-icon-btn--sm ui-term__close'),
    );
    this.grid = h('div', { class: 'ui-mosaic__grid' });
    this.emptyEl = h('div', { class: 'ui-mosaic__none', hidden: true });
    this.el = h('section', { class: 'ui-mosaic', role: 'dialog', hidden: true, attrs: { 'aria-label': tr('Mosaico de terminais'), 'aria-modal': 'false', tabindex: '-1' } }, bar, this.grid, this.emptyEl);
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
    });
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** Dá para abrir: terminal ligado, acesso local e fora do timelapse. */
  get available(): boolean {
    return !!this.ctx.store.snapshot?.meta.terminal && !this.ctx.store.replaying && access().terminal;
  }

  toggle(): void {
    if (this.open) this.close();
    else this.show();
  }

  show(): void {
    if (this.open) return;
    if (!this.available) {
      this.ctx.announce(tr('O mosaico usa o terminal: só funciona no acesso local (http://localhost), fora do timelapse.'));
      return;
    }
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.open = true;
    this.failed = false;
    this.el.hidden = false;
    this.render();
    this.connectNow();
    // O foco vai para a janela (Tab chega nos quadros), sem o contorno de foco num quadro ao abrir.
    requestAnimationFrame(() => this.el.focus({ preventScroll: true }));
    this.ctx.invalidate();
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.el.hidden = true;
    this.disconnect();
    // Os quadros saem: na próxima abertura cada um recebe o `init` de novo.
    this.grid.replaceChildren();
    this.byId.clear();
    const back = this.opener;
    this.opener = null;
    if (back?.isConnected) back.focus();
    this.ctx.invalidate();
  }

  render(): void {
    this.button.classList.toggle('is-on', this.open);
    this.button.setAttribute('aria-expanded', String(this.open));
    this.button.disabled = !this.available && !this.open;
    if (!this.open) return;
    if (!this.available) return this.close();
    const { shown, subscribed, hidden } = mosaicAgents(this.ctx.store.snapshot?.agents ?? [], {
      filter: this.filter,
      dismissed: this.ctx.dismissed,
      roomName: (id) => this.roomName(id),
    });
    this.syncTiles(shown, subscribed);
    this.grid.dataset.n = String(Math.min(shown.length, 9));
    for (const f of ['active', 'all'] as const) this.filterBtns[f].setAttribute('aria-pressed', String(this.filter === f));
    setText(this.countEl, shown.length === 1 ? tr('1 agente') : tr('{0} agentes', [shown.length]));
    setText(this.noteEl, tr('+{0} fora (máximo de {1})', [hidden, MOSAIC_MAX]));
    setHidden(this.noteEl, hidden === 0);
    this.renderState(shown.length);
    const ids = subscribed.map((a) => a.id);
    this.wantedIds = ids;
    if (ids.join(',') !== this.connectedKey) this.scheduleReconnect();
  }

  /**
   * Um quadro por agente acompanhado (a conversa segue chegando mesmo fora do filtro); só os de `shown` ficam na
   * grade, nessa ordem. Mexe no DOM só quando a ordem ou o conjunto muda.
   */
  private syncTiles(shown: readonly AgentInfo[], subscribed: readonly AgentInfo[]): void {
    const keep = new Set(subscribed.map((a) => a.id));
    for (const id of [...this.byId.keys()]) if (!keep.has(id)) this.byId.delete(id);
    for (const a of subscribed) {
      let t = this.byId.get(a.id);
      if (!t) {
        t = new Tile(a.id, this.ctx, (id) => this.openAgent(id));
        this.byId.set(a.id, t);
      }
      t.update(a, this.roomName(a.roomId));
    }
    const els = shown.map((a) => this.byId.get(a.id)!.el);
    const current = [...this.grid.children];
    if (els.length === current.length && els.every((el, i) => el === current[i])) return;
    this.grid.replaceChildren(...els);
    // Fora do DOM a rolagem volta ao topo: quem seguia o fim volta para o fim.
    for (const a of shown) this.byId.get(a.id)!.restoreScroll();
  }

  private renderState(n: number): void {
    setText(this.stateEl, this.failed ? tr('sem conexão com o terminal') : '');
    this.grid.classList.toggle('is-empty', n === 0);
    setHidden(this.emptyEl, n > 0);
    if (n > 0) return;
    const all = this.filter === 'all';
    this.emptyEl.replaceChildren(
      h('strong', { text: all ? tr('Nenhum agente aberto') : tr('Ninguém trabalhando agora') }),
      h('span', { text: all ? tr('Quando uma sessão do Claude Code ou do Codex abrir, ela aparece aqui.') : tr('Quem estiver trabalhando ou esperando você aparece aqui, ao vivo.') }),
      all ? '' : h('button', { class: 'ui-mosaic__seg', type: 'button', text: tr('Mostrar todos'), on: { click: () => this.setFilter('all') } }),
    );
  }

  private setFilter(f: MosaicFilter): void {
    if (this.filter === f) return;
    this.filter = f;
    this.render();
  }

  private openAgent(id: string): void {
    this.close();
    this.openTerminal(id);
  }

  private roomName(roomId: string): string {
    return this.ctx.store.snapshot?.rooms.find((r) => r.id === roomId)?.name ?? '';
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.open) this.connectNow();
    }, RECONNECT_MS);
  }

  private connectNow(): void {
    this.disconnect();
    const ids = this.wantedIds;
    this.connectedKey = ids.join(',');
    if (!ids.length) return;
    let es: EventSource;
    try {
      es = new EventSource(mosaicUrl(ids));
    } catch {
      this.failed = true;
      this.ctx.invalidate();
      return;
    }
    this.source = es;
    es.addEventListener('open', () => {
      if (this.source !== es || !this.failed) return;
      this.failed = false;
      this.ctx.invalidate();
    });
    es.addEventListener('init', (ev) => {
      if (this.source !== es) return;
      const data = parseInit((ev as MessageEvent).data);
      if (data) this.byId.get(data.agentId)?.reset(data.entries);
    });
    es.addEventListener('append', (ev) => {
      if (this.source !== es) return;
      const data = parseMosaicAppend((ev as MessageEvent).data);
      if (data?.entries.length) this.byId.get(data.agentId)?.ingest(data.entries);
    });
    es.addEventListener('error', () => {
      if (this.source !== es) return;
      // Fechado = o servidor recusou (403/429); senão o navegador reconecta sozinho (e chega um `init` por agente).
      if (es.readyState === ES_CLOSED) {
        es.close();
        this.source = null;
        this.failed = true;
        this.ctx.invalidate();
      }
    });
  }

  private disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.source?.close();
    this.source = null;
    this.connectedKey = '';
  }
}

/** `append` do mosaico: { agentId, entries } com as entradas validadas (null = inválido). */
export function parseMosaicAppend(data: unknown): MosaicAppend | null {
  let raw: unknown = data;
  if (typeof data === 'string') {
    try {
      raw = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const { agentId, entries } = raw as { agentId?: unknown; entries?: unknown };
  if (typeof agentId !== 'string' || !agentId) return null;
  return { agentId, entries: sanitizeEntries(entries) };
}

/** Quatro janelas em pixels (o mesmo traço dos outros ícones da barra). */
const MOSAIC_ICON =
  '<svg class="ui-px-icon" width="20" height="20" viewBox="0 0 10 10" shape-rendering="crispEdges" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" fill-rule="evenodd" d="M0 0h4v4H0zM1 1v2h2V1zM6 0h4v4H6zM7 1v2h2V1zM0 6h4v4H0zM1 7v2h2V7zM6 6h4v4H6zM7 7v2h2V7z"/></svg>';
