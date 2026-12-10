// Mosaico: quem entra (principais abertos, fora os dispensados; "Ativos" = trabalhando ou esperando), a ordem
// (sala, depois quem começou primeiro), o limite de quadros e o `append` com o agentId.
import { describe, expect, it } from 'vitest';
import type { AgentInfo, AgentStatus } from '../../../shared/types';
import { MOSAIC_MAX, mosaicAgents, mosaicUrl, parseMosaicAppend } from './mosaic';

const agent = (id: string, status: AgentStatus, roomId = 'r1', startedAt = 0, kind: AgentInfo['kind'] = 'main'): AgentInfo =>
  ({ id, kind, roomId, status, startedAt, name: id }) as AgentInfo;

describe('mosaicAgents', () => {
  const rooms: Record<string, string> = { r1: 'site', r2: 'api' };
  const roomName = (id: string) => rooms[id] ?? id;

  it('Ativos: só principais trabalhando ou esperando; sem dispensados nem quem saiu', () => {
    const list = [
      agent('a', 'working'),
      agent('b', 'idle'),
      agent('c', 'waiting'),
      agent('d', 'offline'),
      agent('e', 'working', 'r1', 0, 'sub'),
      agent('f', 'working'),
    ];
    const { shown, hidden } = mosaicAgents(list, { filter: 'active', dismissed: new Set(['f']), roomName });
    expect(shown.map((a) => a.id)).toEqual(['a', 'c']);
    expect(hidden).toBe(0);
    expect(mosaicAgents(list, { filter: 'all', roomName }).shown.map((a) => a.id)).toEqual(['a', 'b', 'c', 'f']);
  });

  it('ordem: nome da sala, depois quem começou primeiro', () => {
    const list = [agent('x', 'working', 'r1', 5), agent('y', 'working', 'r2', 9), agent('z', 'working', 'r1', 1), agent('w', 'working', 'r2', 2)];
    expect(mosaicAgents(list, { filter: 'active', roomName }).shown.map((a) => a.id)).toEqual(['w', 'y', 'z', 'x']);
  });

  it(`no máximo ${MOSAIC_MAX} quadros; os de fora contam em hidden`, () => {
    const list = Array.from({ length: MOSAIC_MAX + 3 }, (_, i) => agent(`a${i}`, 'working', 'r1', i));
    const { shown, hidden } = mosaicAgents(list, { filter: 'active' });
    expect(shown).toHaveLength(MOSAIC_MAX);
    expect(hidden).toBe(3);
  });

  it('a conexão acompanha todos os abertos, qualquer que seja o filtro (fim de turno não refaz a conexão)', () => {
    const list = [agent('a', 'working', 'r1', 1), agent('b', 'idle', 'r1', 2), agent('c', 'waiting', 'r1', 3)];
    const active = mosaicAgents(list, { filter: 'active' });
    const all = mosaicAgents(list, { filter: 'all' });
    expect(active.subscribed.map((a) => a.id)).toEqual(['a', 'b', 'c']);
    expect(all.subscribed.map((a) => a.id)).toEqual(['a', 'b', 'c']);
    expect(active.shown.map((a) => a.id)).toEqual(['a', 'c']);
  });

  it(`acima de ${MOSAIC_MAX}: os ativos entram primeiro na conexão`, () => {
    const idle = Array.from({ length: MOSAIC_MAX }, (_, i) => agent(`i${i}`, 'idle', 'r1', i));
    const list = [...idle, agent('w', 'working', 'r2', 99)];
    const { subscribed, shown, hidden } = mosaicAgents(list, { filter: 'active' });
    expect(subscribed).toHaveLength(MOSAIC_MAX);
    expect(subscribed.some((a) => a.id === 'w')).toBe(true);
    expect(shown.map((a) => a.id)).toEqual(['w']);
    expect(hidden).toBe(0);
    expect(mosaicAgents(list, { filter: 'all' }).hidden).toBe(1);
  });
});

describe('mosaico: rota e append', () => {
  it('mosaicUrl codifica cada id', () => {
    expect(mosaicUrl(['acc:1', 'a,b'])).toBe('/api/terminals/mosaic?ids=acc%3A1,a%2Cb');
  });

  it('parseMosaicAppend valida o agentId e as entradas', () => {
    const ok = { kind: 'user', id: 'u1', at: 1, text: 'oi' };
    expect(parseMosaicAppend(JSON.stringify({ agentId: 'acc:1', entries: [ok, { kind: 'nada' }] }))).toEqual({ agentId: 'acc:1', entries: [ok] });
    expect(parseMosaicAppend(JSON.stringify({ entries: [ok] }))).toBeNull();
    expect(parseMosaicAppend('{quebrado')).toBeNull();
  });
});
