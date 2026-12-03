import { lazy, Suspense, useEffect, useRef } from "react";
import { BrowserRouter, Routes, Route, Navigate, matchPath, useLocation } from "react-router-dom";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppLayout } from "@/components/AppLayout";
import { AuthProvider, useAuth, type AuthStartupError } from "@/hooks/useAuth";
import { FortifyMark } from "@/components/brand/FortifyMark";
import { ConsentBanner } from "@/components/ConsentBanner";
import { captureUtmParams } from "@/lib/analytics";
import { isAppHost } from "@/lib/hostRouting";
import { DatabaseZap, ExternalLink, Monitor, RefreshCw, Server } from "lucide-react";
import { MotionConfig } from "motion/react";
import { fortifyMotionConfig } from "@/lib/motion";
import { METAAPI_ENABLED } from "@/lib/featureFlags";

const AuthPage = lazy(() => import("./pages/AuthPage"));
const ResetPassword = lazy(() => import("./pages/ResetPassword"));
const CheckoutSuccess = lazy(() => import("./pages/CheckoutSuccess"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const Accounts = lazy(() => import("./pages/Accounts"));
const AccountRuleManagement = lazy(() => import("./pages/AccountRuleManagement"));
const AccountDashboard = lazy(() => import("./pages/AccountDashboard"));
const AccountChecklist = lazy(() => import("./pages/AccountChecklist"));
const AccountCoach = lazy(() => import("./pages/AccountCoach"));
const Coach = lazy(() => import("./pages/Coach"));
const RuleManager = lazy(() => import("./pages/RuleManager"));
const Performance = lazy(() => import("./pages/Performance"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const PricingPage = lazy(() => import("./pages/PricingPage"));
const SalesLandingPage = lazy(() => import("./pages/SalesLandingPage"));
const ComoFuncionaPage = lazy(() => import("./pages/landing/ComoFuncionaPage"));
const RecursosPage = lazy(() => import("./pages/landing/RecursosPage"));
const MesasPage = lazy(() => import("./pages/landing/MesasPage"));
const FaqPage = lazy(() => import("./pages/landing/FaqPage"));
const QuemSomosPage = lazy(() => import("./pages/landing/QuemSomosPage"));
const PlanosPage = lazy(() => import("./pages/landing/PlanosPage"));
const GrupoVipPage = lazy(() => import("./pages/landing/GrupoVipPage"));
const BlackFridayPage = lazy(() => import("./pages/landing/BlackFridayPage"));
const OfertaAnualPage = lazy(() => import("./pages/landing/OfertaAnualPage"));
const BlogIndex = lazy(() => import("./pages/BlogIndex"));
const BlogPost = lazy(() => import("./pages/BlogPost"));
const SubscriptionManagementPage = lazy(() => import("./pages/SubscriptionManagementPage"));
const AdminPage = lazy(() => import("./pages/AdminPage"));
const CreateAccount = lazy(() => import("./pages/CreateAccount"));
const PropFirmLibrary = lazy(() => import("./pages/PropFirmLibrary"));
const MT5Dashboard = lazy(() => import("./pages/MT5Dashboard"));
const RiskCalculator = lazy(() => import("./pages/RiskCalculator"));
const RuleEngineDemo = lazy(() => import("./pages/RuleEngineDemo"));
const NotFound = lazy(() => import("./pages/NotFound"));
const FortifyGuardPage = lazy(() => import("./pages/FortifyGuardPage"));

const queryClient = new QueryClient();

function AuthLoadingScreen() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-4">
        <FortifyMark className="w-12 h-12 text-foreground animate-pulse" />
        <p className="text-xs text-muted-foreground uppercase tracking-wider">Carregando...</p>
      </div>
    </div>
  );
}

function SupabaseStartupDiagnostic({
  error,
  onRetry,
}: {
  error: AuthStartupError;
  onRetry: () => void;
}) {
  return (
    <main className="min-h-screen bg-background px-4 py-10 text-foreground flex items-center justify-center">
      <section className="w-full max-w-2xl rounded-lg border border-destructive/35 bg-card p-6 shadow-2xl shadow-black/30 sm:p-8">
        <div className="flex items-start gap-4">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md border border-destructive/35 bg-destructive/10">
            <DatabaseZap className="h-5 w-5 text-destructive" aria-hidden="true" />
          </div>
          <div>
            <p className="text-xs font-semibold uppercase text-destructive">Falha de inicialização</p>
            <h1 className="mt-1 text-xl font-semibold sm:text-2xl">Não foi possível conectar ao Supabase.</h1>
          </div>
        </div>

        <div className="mt-6 space-y-3 text-sm leading-6 text-muted-foreground">
          <p>
            Verifique se o projeto Supabase está ativo e se as variáveis VITE_SUPABASE_URL e
            VITE_SUPABASE_ANON_KEY estão corretas.
          </p>
          <p>
            Neste projeto, a chave pública também pode estar configurada como
            VITE_SUPABASE_PUBLISHABLE_KEY.
          </p>
          <p className="font-medium text-foreground">
            Frontend e Gateway estão rodando, mas a autenticação depende do Supabase.
          </p>
          {error.host && (
            <p className="break-all text-xs text-muted-foreground">
              Host configurado: <span className="font-mono text-foreground">{error.host}</span>
            </p>
          )}
        </div>

        <div className="mt-6 divide-y divide-border rounded-md border border-border bg-background/50">
          <a
            href="http://localhost:8080"
            className="flex items-center justify-between gap-4 px-4 py-3 text-sm hover:bg-muted/40"
          >
            <span className="flex items-center gap-3"><Monitor className="h-4 w-4 text-primary" />Frontend local</span>
            <span className="font-mono text-xs text-muted-foreground">localhost:8080</span>
          </a>
          <a
            href="http://localhost:3001/health"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between gap-4 px-4 py-3 text-sm hover:bg-muted/40"
          >
            <span className="flex items-center gap-3"><Server className="h-4 w-4 text-primary" />Gateway health</span>
            <ExternalLink className="h-4 w-4 text-muted-foreground" />
          </a>
          <a
            href="https://supabase.com/dashboard/projects"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between gap-4 px-4 py-3 text-sm hover:bg-muted/40"
          >
            <span className="flex items-center gap-3"><DatabaseZap className="h-4 w-4 text-primary" />Verificar projeto no Supabase</span>
            <ExternalLink className="h-4 w-4 text-muted-foreground" />
          </a>
        </div>

        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">
            Nenhuma credencial ou chave é exibida nesta tela.
          </p>
          <Button type="button" onClick={onRetry} className="sm:min-w-36">
            <RefreshCw className="mr-2 h-4 w-4" />
            Tentar novamente
          </Button>
        </div>
      </section>
    </main>
  );
}

function Mt5Redirect() {
  const location = useLocation();
  return <Navigate to={`/accounts${location.search}`} replace />;
}

/**
 * Rotas do produto, em UMA lista só.
 *
 * A lista tem dois consumidores: o <Routes> de quem tem sessão, e a decisão
 * que se toma com quem não tem. Como é a mesma fonte, não existe o risco de
 * uma rota nova entrar no <Routes> e ficar de fora da checagem de sessão.
 *
 * A Biblioteca de Mesas é o que o trader vê ao entrar — o Painel tem caminho
 * próprio, alcançado pelo botão da biblioteca e pela barra lateral.
 */
const ROTAS_DO_PRODUTO = [
  { path: "/", element: <PropFirmLibrary /> },
  { path: "/dashboard", element: <Dashboard /> },
  { path: "/calculator", element: <Navigate to="/risk-calculator" replace /> },
  { path: "/risk-calculator", element: <RiskCalculator /> },
  { path: "/fortify-guard", element: <FortifyGuardPage /> },
  { path: "/coach", element: <Coach /> },
  { path: "/accounts", element: <Accounts /> },
  // Cadastro com login e senha do MT5 (MetaApi): escondido enquanto o EA é a fonte de dados.
  { path: "/accounts/new", element: METAAPI_ENABLED ? <CreateAccount /> : <Navigate to="/" replace /> },
  { path: "/accounts/:id", element: <AccountDashboard /> },
  { path: "/accounts/:id/checklist", element: <AccountChecklist /> },
  { path: "/accounts/:id/coach", element: <AccountCoach /> },
  { path: "/accounts/:accountId/rules", element: <AccountRuleManagement /> },
  { path: "/performance", element: <Performance /> },
  { path: "/rules", element: <Navigate to="/" replace /> },
  { path: "/rules/demo", element: <RuleEngineDemo /> },
  { path: "/rules/manage", element: <RuleManager /> },
  { path: "/library", element: <Navigate to="/" replace /> },
  { path: "/integrations/mt5", element: <Navigate to="/mt5" replace /> },
  { path: "/mt5", element: <Mt5Redirect /> },
  { path: "/mt5/:connectionId", element: <MT5Dashboard /> },
  { path: "/settings", element: <SettingsPage /> },
  { path: "/pricing", element: <PricingPage /> },
  { path: "/subscription", element: <SubscriptionManagementPage /> },
  { path: "/adm", element: <AdminPage /> },
  { path: "/admin", element: <Navigate to="/adm" replace /> },
];

/** A URL é de uma rota que existe no produto? */
export function eRotaDoProduto(pathname: string) {
  return ROTAS_DO_PRODUTO.some(({ path }) => matchPath(path, pathname) !== null);
}

function ProtectedRoutes() {
  const { session } = useAuth();
  const { pathname } = useLocation();

  if (!session) {
    // A raiz é onde cai quem digita só o domínio, ou recebe a indicação de um
    // amigo sem caminho nenhum. No domínio de vendas essa pessoa tem que ver
    // o site, não um formulário pedindo a senha de uma conta que ela não tem.
    // No subdomínio do produto (VITE_APP_HOSTS) vale o oposto: quem chega ali
    // já é usuário, então "/" manda direto para o login.
    if (pathname === "/") return <Navigate to={isAppHost() ? "/auth" : "/vendas"} replace />;

    // Rota real do produto: pede login. URL que não existe: 404 de verdade.
    // Antes tudo virava login, então um link de anúncio errado ou antigo
    // mostrava um muro de senha em vez de dizer que a página não existe.
    return eRotaDoProduto(pathname) ? <Navigate to="/auth" replace /> : <NotFound />;
  }

  return (
    <AppLayout>
      <Suspense fallback={<AuthLoadingScreen />}>
        <Routes>
          {ROTAS_DO_PRODUTO.map(({ path, element }) => (
            <Route key={path} path={path} element={element} />
          ))}
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </AppLayout>
  );
}

function PricingRoute() {
  const { session } = useAuth();
  if (session) {
    return (
      <AppLayout>
        <PricingPage />
      </AppLayout>
    );
  }
  return <PricingPage />;
}

/** Link curto da campanha: /cadastro?promo=guard3d abre o cadastro levando o código junto. */
function CadastroRedirect() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  params.set('intent', 'signup');
  return <Navigate to={`/auth?${params.toString()}`} replace />;
}

/** Exportado para teste: é ele que decide se /auth abre a tela ou manda
 *  para o painel, e foi exatamente aí que o CTA de cadastro quebrava. */
export function AuthGuard() {
  const { session } = useAuth();
  // Pedido explícito de abrir a tela de autenticação (veio de um CTA do
  // site). Sem isso, quem já tem sessão é mandado direto para o painel e
  // nunca consegue chegar na tela — nem para entrar com outra conta.
  //
  // Lido do router, e não de window.location: dentro de uma rota é o router
  // que tem a URL corrente.
  const { search } = useLocation();
  const pediuTelaDeAuth = new URLSearchParams(search).has('intent');

  // Havia sessão quando esta tela montou?
  //
  // O `intent` sozinho não serve para decidir: ele fica na URL a viagem
  // inteira. Quem chegava por um CTA, entrava aqui e autenticava continuava
  // preso, olhando o mesmo formulário depois de já estar logado.
  //
  // A distinção é a origem da sessão: se já existia ao abrir, o visitante
  // pediu a tela de propósito e fica nela; se apareceu depois, ele acabou de
  // autenticar AQUI e tem que passar. Dá para confiar no valor do primeiro
  // render porque AppContent só monta o router depois que o auth resolve.
  const jaTinhaSessaoAoAbrir = useRef(Boolean(session));
  const acabouDeAutenticar = !jaTinhaSessaoAoAbrir.current && Boolean(session);

  if (session && (!pediuTelaDeAuth || acabouDeAutenticar)) {
    const intendedPlan = window.sessionStorage.getItem('intended_plan_slug') || window.sessionStorage.getItem('fortify_intended_plan');
    if (intendedPlan) {
      // Volta para a página de onde o checkout partiu. Lista fechada de
      // destinos: o valor vem do sessionStorage, então não pode virar um
      // redirecionamento aberto.
      const origem = window.sessionStorage.getItem('fortify_checkout_return_path');
      const destino = origem === '/vendas/planos' ? '/vendas/planos' : '/pricing';
      window.sessionStorage.removeItem('fortify_checkout_return_path');
      return <Navigate to={`${destino}?checkoutPlan=${encodeURIComponent(intendedPlan)}`} replace />;
    }
    return <Navigate to="/" replace />;
  }
  return <AuthPage />;
}

/**
 * Páginas de campanha que não usam login. Ficam fora da espera do Supabase:
 * quem chega pelo anúncio vê a primeira dobra na hora, sem tela de carregamento,
 * e a página continua de pé mesmo se o Supabase estiver fora do ar.
 */
const ROTAS_DE_CAMPANHA = new Set(["/grupo-vip", "/vip", "/black-friday", "/bf", "/anual"]);

function CampaignRoutes() {
  return (
    <BrowserRouter>
      <Suspense fallback={<div className="min-h-screen bg-black" />}>
        <Routes>
          <Route path="/grupo-vip" element={<GrupoVipPage />} />
          <Route path="/vip" element={<Navigate to={{ pathname: "/grupo-vip", search: window.location.search }} replace />} />
          <Route path="/black-friday" element={<BlackFridayPage />} />
          <Route path="/bf" element={<Navigate to={{ pathname: "/black-friday", search: window.location.search }} replace />} />
          <Route path="/anual" element={<OfertaAnualPage />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}

function AppContent() {
  const { loading, startupError, retryStartup } = useAuth();

  if (ROTAS_DE_CAMPANHA.has(window.location.pathname.replace(/\/+$/, "") || "/")) return <CampaignRoutes />;

  if (loading) return <AuthLoadingScreen />;
  if (startupError) return <SupabaseStartupDiagnostic error={startupError} onRetry={retryStartup} />;

  return (
    <BrowserRouter>
      <Suspense fallback={<AuthLoadingScreen />}>
        <Routes>
          <Route path="/vendas" element={<SalesLandingPage />} />
          <Route path="/vendas/como-funciona" element={<ComoFuncionaPage />} />
          <Route path="/vendas/recursos" element={<RecursosPage />} />
          <Route path="/vendas/mesas" element={<MesasPage />} />
          <Route path="/vendas/faq" element={<FaqPage />} />
          <Route path="/vendas/quem-somos" element={<QuemSomosPage />} />
          <Route path="/vendas/planos" element={<PlanosPage />} />
          {/* /grupo-vip e /vip: atendidas por CampaignRoutes, antes da espera do Supabase.
              Repetidas aqui para quem chega a elas navegando dentro do app. */}
          <Route path="/grupo-vip" element={<GrupoVipPage />} />
          <Route path="/vip" element={<Navigate to="/grupo-vip" replace />} />
          {/* /black-friday e /bf: idem, atendidas antes por CampaignRoutes. */}
          <Route path="/black-friday" element={<BlackFridayPage />} />
          <Route path="/bf" element={<Navigate to={{ pathname: "/black-friday", search: window.location.search }} replace />} />
          <Route path="/anual" element={<OfertaAnualPage />} />
          {/* Aliases em inglês: rotas canônicas são as em português (convenção
              já existente em /vendas/*), estas existem só para links externos. */}
          <Route path="/about" element={<Navigate to="/vendas/quem-somos" replace />} />
          <Route path="/how-it-works" element={<Navigate to="/vendas/como-funciona" replace />} />
          <Route path="/pricing" element={<PricingRoute />} />
          <Route path="/blog" element={<BlogIndex />} />
          <Route path="/blog/:slug" element={<BlogPost />} />
          <Route path="/auth" element={<AuthGuard />} />
          <Route path="/cadastro" element={<CadastroRedirect />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/checkout/sucesso" element={<CheckoutSuccess />} />
          <Route path="/*" element={<ProtectedRoutes />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}

const App = () => {
  useEffect(() => {
    captureUtmParams();
  }, []);

  return (
    <MotionConfig transition={fortifyMotionConfig} reducedMotion="user">
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <TooltipProvider>
            <Toaster />
            <Sonner />
            <ConsentBanner />
            <AppContent />
          </TooltipProvider>
        </AuthProvider>
      </QueryClientProvider>
    </MotionConfig>
  );
};

export default App;
