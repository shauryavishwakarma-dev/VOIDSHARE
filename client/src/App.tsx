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
  const [locationKey, setLocationKey] = useState(
    () => `${window.location.pathname}${window.location.hash}`
  );

  useEffect(() => {
    const onPopState = () =>
      setLocationKey(`${window.location.pathname}${window.location.hash}`);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = (pathWithHash: string) => {
    window.history.pushState({}, '', pathWithHash);
    setLocationKey(`${window.location.pathname}${window.location.hash}`);
  };

  const navigateHome = () => {
    if (window.location.pathname !== '/') {
      navigate('/');
    }
  };

  const pathname = locationKey.split('#')[0] || '/';
  const parsed = parseRoute(pathname);

  return (
    <Layout
      showNewTransfer={parsed.route === 'receive'}
      onNavigateHome={navigateHome}
    >
      {parsed.route === 'receive' ? (
        <ReceiveView key={locationKey} transferId={parsed.id} />
      ) : (
        <SendView onNavigate={navigate} />
      )}
    </Layout>
  );
}

export default App;
