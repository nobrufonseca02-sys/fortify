import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { countAccountSlots, isWithinPlanCapacity, pickByLogin } from '@/lib/eaLinking';
import { useAccountsStore } from '@/hooks/useAccountsStore';

const db = vi.hoisted(() => ({
  rows: [] as any[],
  updates: [] as Array<{ table: string; patch: any; filters: Record<string, unknown> }>,
}));

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ session: { user: { id: 'u1' } } }) }));
vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    from: (table: string) => {
      let patch: any = null;
      const filters: Record<string, unknown> = {};
      const run = () => {
        if (!patch) return { data: db.rows, error: null };
        db.updates.push({ table, patch, filters });
        // Como o RLS: só altera linha do próprio usuário e não devolve erro.
        const hit = db.rows.filter((row) => row.id === (filters.id ?? filters.trading_account_id) && row.user_id === filters.user_id);
        if (table === 'trading_accounts') hit.forEach((row) => Object.assign(row, patch));
        return { data: hit.map((row) => ({ id: row.id })), error: null };
      };
      const query: any = {
        select: () => query,
        order: () => query,
        update: (value: any) => ((patch = value), query),
        eq: (column: string, value: unknown) => ((filters[column] = value), query),
        then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject),
      };
      return query;
    },
  },
}));

const linked = (id: string, at = '2026-12-01T00:00:00Z') => ({ id, status: 'active', ea_status: 'linked', ea_linked_at: at });

describe('vagas do plano', () => {
  it.each([1, 3, 5, 10])('plano com %i contas: excluir libera uma vaga e só uma', (limit) => {
    const accounts = Array.from({ length: limit }, (_, i) => linked(`a${String(i).padStart(2, '0')}`));
    const used = () => countAccountSlots(accounts, [], { includePending: true });
    expect(used()).toBe(limit);
    accounts[0].status = 'inactive';
    expect(used()).toBe(limit - 1);
    expect(isWithinPlanCapacity(accounts, accounts[0].id, limit)).toBe(false);
    accounts.push(linked('zz-substituta', '2026-12-05T00:00:00Z'));
    expect(used()).toBe(limit);
    expect(isWithinPlanCapacity(accounts, 'zz-substituta', limit)).toBe(true);
  });

  it('duas ligadas ao mesmo tempo no Beginner: só uma vale', () => {
    const accounts = [linked('b'), linked('a')];
    expect(isWithinPlanCapacity(accounts, 'a', 1)).toBe(true);
    expect(isWithinPlanCapacity(accounts, 'b', 1)).toBe(false);
  });

  it('login de conta excluída não pega a conta que aguarda o EA; digitado na nova, volta a valer', () => {
    expect(pickByLogin([{ status: 'inactive' }])).toEqual({ kind: 'removed' });
    expect(pickByLogin([{ status: 'active' }, { status: 'inactive' }]).kind).toBe('active');
    expect(pickByLogin([])).toEqual({ kind: 'unknown' });
  });
});

describe('excluir conta', () => {
  const row = (extra: object) => ({ id: 'c1', user_id: 'u1', nickname: 'FTMO $100K', broker: 'FTMO', status: 'active', ea_status: 'linked', ...extra });
  const render = () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    return renderHook(() => useAccountsStore(), { wrapper });
  };

  beforeEach(() => {
    db.updates = [];
  });

  it('desliga o vínculo sem apagar nada e a substituta de mesmo nome aparece', async () => {
    db.rows = [row({ id: 'velha' }), row({ id: 'nova', ea_status: 'pending' })];
    const { result } = render();
    await waitFor(() => expect(result.current.accounts).toHaveLength(2));
    await act(() => result.current.removeAccount('velha'));
    await waitFor(() => expect(result.current.accounts.map((a) => a.id)).toEqual(['nova']));
    expect(db.updates[0].patch).toMatchObject({ status: 'inactive', ea_status: null });
    expect(db.rows).toHaveLength(2);
  });

  it('conta de outro usuário: falha em vez de fingir que excluiu', async () => {
    db.rows = [row({ id: 'alheia', user_id: 'outro' })];
    const { result } = render();
    await waitFor(() => expect(result.current.accounts).toHaveLength(1));
    await expect(result.current.removeAccount('alheia')).rejects.toThrow('Não foi possível excluir');
    expect(db.rows[0].status).toBe('active');
  });
});
