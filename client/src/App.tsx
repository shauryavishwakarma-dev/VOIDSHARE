import { useEffect, useState } from 'react';
import { Layout } from './components/Layout';
import { ReceiveView } from './pages/ReceiveView';
import { SendView } from './pages/SendView';

function parseRoute(pathname: string): { route: 'send' } | { route: 'receive'; id: string } {
  const match = pathname.match(/^\/d\/([^/]+)\/?$/);
  if (match && match[1]) {
    return { route: 'receive', id: decodeURIComponent(match[1]) };
  }
  return { route: 'send' };
}

export function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigateHome = () => {
    if (window.location.pathname !== '/') {
      window.history.pushState({}, '', '/');
      setPathname('/');
    }
  };

  const parsed = parseRoute(pathname);

  return (
    <Layout
      showNewTransfer={parsed.route === 'receive'}
      onNavigateHome={navigateHome}
    >
      {parsed.route === 'receive' ? (
        <ReceiveView transferId={parsed.id} />
      ) : (
        <SendView />
      )}
    </Layout>
  );
}

export default App;
