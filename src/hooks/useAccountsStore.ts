import { useCallback, useState } from 'react';
import { isRemovedAccount } from '@/lib/eaLinking';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { TradingAccount } from '@/types/fortify';

export interface DeletedAccount {
  account: TradingAccount;
  deletedAt: string;
  reason?: string;
}

// Local soft-delete state (no DB delete for safety)
let deletedAccounts: DeletedAccount[] = [];
const deletedListeners: Set<() => void> = new Set();

function emitDeletedChange() {
  deletedListeners.forEach(l => l());
}

function subscribeDeleted(listener: () => void) {
  deletedListeners.add(listener);
  return () => deletedListeners.delete(listener);
}

function getDeletedSnapshot() {
  return deletedAccounts;
}

function toNumeric(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function accountScore(account: TradingAccount): number {
  return (
    (account.mt5ConnectionStatus === 'connected' ? 100 : 0) +
    (account.startBalance > 0 ? 20 : 0) +
    (account.currentEquity > 0 ? 10 : 0) +
    (account.ruleSetId ? 5 : 0) +
    ((Date.parse(account.createdAt) || 0) / 1_000_000_000_000)
  );
}

function dedupeTradingAccounts(accounts: TradingAccount[]): TradingAccount[] {
  const byKey = new Map<string, TradingAccount>();

  for (const account of accounts) {
    const labelKey = account.nickname && account.broker
      ? `label:${account.nickname.trim().toLowerCase()}:${account.broker.trim().toLowerCase()}`
      : null;
    const mt5Key = account.mt5Login && account.mt5Server ? `mt5:${account.mt5Login}:${account.mt5Server}` : null;
    const key = labelKey || mt5Key || `id:${account.id}`;
    const existing = byKey.get(key);

    if (!existing || accountScore(account) >= accountScore(existing)) {
      byKey.set(key, account);
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const aTime = Date.parse(a.createdAt) || 0;
    const bTime = Date.parse(b.createdAt) || 0;
    return bTime - aTime;
  });
}

// Map Supabase snake_case to TradingAccount camelCase
function mapSupabaseToTradingAccount(row: any): TradingAccount {
  return {
    id: row.id || '',
    userId: row.user_id || '',
    nickname: row.nickname || '',
    broker: row.broker || '',
    baseCurrency: row.base_currency || 'USD',
    startBalance: toNumeric(row.start_balance),
    currentBalance: toNumeric(row.current_balance),
    currentEquity: toNumeric(row.current_equity),
    highestEquityAllTime: toNumeric(row.highest_equity),
    status: row.status || 'active',
    ruleSetId: row.rule_set_id || '',
    createdAt: row.created_at || new Date().toISOString(),
    // MT5 fields
    mt5Server: row.mt5_server || undefined,
    mt5Login: row.mt5_login || undefined,
    mt5ConnectionStatus: row.mt5_connection_status || undefined,
    mt5LastSyncAt: row.mt5_last_sync_at || undefined,
    mt5SyncError: row.mt5_sync_error || undefined,
    ruleSelectionStatus: row.rule_selection_status || undefined,
    detectedBroker: row.detected_broker || undefined,
    detectedPropFirm: row.detected_prop_firm || undefined,
    detectionConfidence: row.detection_confidence || undefined,
    eaStatus: row.ea_status || undefined,
    eaLastSeenAt: row.ea_last_seen_at || undefined,
  };
}

export function useAccountsStore() {
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const [, forceUpdate] = useState(0);

  // Subscribe to deleted accounts changes
  const setupDeletedSubscription = useCallback(() => {
    const unsubscribe = subscribeDeleted(() => {
      forceUpdate(prev => prev + 1);
    });
    return unsubscribe;
  }, []);

  // Query trading accounts from Supabase
  const { data: accounts = [], isLoading, error } = useQuery({
    queryKey: ['trading_accounts', session?.user?.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('trading_accounts')
        .select('*')
        .eq('user_id', session!.user!.id)
        .order('created_at', { ascending: false });

      if (error) throw error;

      // Excluídas saem antes da deduplicação, senão podem esconder a substituta de mesmo nome.
      const rows = ((data || []) as any[]).filter((row) => !isRemovedAccount(row.status));
      // Conta do Fortify Guard ocupa vaga: aparece sempre, para poder ser excluída.
      const guard = rows.filter((row) => row.ea_status).map(mapSupabaseToTradingAccount);
      const others = rows.filter((row) => !row.ea_status).map(mapSupabaseToTradingAccount);
      return [...guard, ...dedupeTradingAccounts(others)].sort(
        (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0),
      );
    },
    enabled: !!session?.user?.id,
  });

  // Filter out soft-deleted accounts
  const deletedIds = new Set(deletedAccounts.map(d => d.account.id));
  const activeAccounts = accounts.filter(a => !deletedIds.has(a.id) && a.status !== 'inactive');

  // Mutation to add account to Supabase
  const addAccountMutation = useMutation({
    mutationFn: async (account: Omit<TradingAccount, 'id' | 'createdAt'>) => {
      const { data, error } = await supabase
        .from('trading_accounts')
        .insert({
          user_id: account.userId,
          nickname: account.nickname,
          broker: account.broker,
          base_currency: account.baseCurrency,
          start_balance: account.startBalance,
          current_balance: account.currentBalance,
          current_equity: account.currentEquity,
          highest_equity: account.highestEquityAllTime,
          status: account.status,
          rule_set_id: account.ruleSetId,
          mt5_server: account.mt5Server,
          mt5_login: account.mt5Login,
          mt5_connection_status: account.mt5ConnectionStatus,
          mt5_last_sync_at: account.mt5LastSyncAt,
          mt5_sync_error: account.mt5SyncError,
        })
        .select()
        .single();

      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['trading_accounts'] });
    },
  });

  const addAccount = useCallback((account: TradingAccount) => {
    addAccountMutation.mutate(account);
  }, [addAccountMutation]);

  const removeAccount = useCallback(async (id: string, reason?: string) => {
    const account = activeAccounts.find(a => a.id === id);
    const userId = session?.user?.id;
    if (!account || !userId) throw new Error('Conta não encontrada.');

    // Exclusão lógica: o histórico fica. A conta vem primeiro, é ela que ocupa a vaga.
    // O .select confirma que a linha é do usuário (o RLS não devolve erro, só zero linhas).
    const { data, error } = await (supabase
      .from('trading_accounts' as any)
      .update({ status: 'inactive', ea_status: null, mt5_connection_status: 'disconnected', mt5_sync_error: null })
      .eq('id', id)
      .eq('user_id', userId)
      .select('id') as any);
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error('Não foi possível excluir esta conta.');

    const { error: connectionError } = await supabase
      .from('mt5_connections')
      .update({ connection_status: 'disconnected', sync_status: 'removed', sync_error: null })
      .eq('trading_account_id', id)
      .eq('user_id', userId);

    deletedAccounts = [...deletedAccounts, { account, deletedAt: new Date().toISOString(), reason }];
    emitDeletedChange();
    queryClient.invalidateQueries({ queryKey: ['trading_accounts'] });
    queryClient.invalidateQueries({ queryKey: ['mt5_connections'] });
    queryClient.invalidateQueries({ queryKey: ['fortify_subscription_plan'] });
    if (connectionError) throw new Error(connectionError.message);
  }, [activeAccounts, queryClient, session?.user?.id]);

  const restoreAccount = useCallback(async (id: string) => {
    const entry = deletedAccounts.find(d => d.account.id === id);
    if (entry) {
      deletedAccounts = deletedAccounts.filter(d => d.account.id !== id);
      emitDeletedChange();
      if (session?.user?.id) {
        await supabase
          .from('trading_accounts')
          .update({ status: 'active' })
          .eq('id', id)
          .eq('user_id', session.user.id);
        queryClient.invalidateQueries({ queryKey: ['trading_accounts'] });
      }
    }
  }, [queryClient, session?.user?.id]);

  const permanentlyDelete = useCallback((id: string) => {
    deletedAccounts = deletedAccounts.filter(d => d.account.id !== id);
    emitDeletedChange();
  }, []);

  // Initialize subscription on mount
  useState(() => {
    return setupDeletedSubscription();
  });

  return {
    accounts: activeAccounts,
    deletedAccounts: getDeletedSnapshot(),
    addAccount,
    removeAccount,
    restoreAccount,
    permanentlyDelete,
    isLoading,
    error,
  };
}
